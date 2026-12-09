import { db, row } from "./db.js";
import { formatNaira, toKobo, toNaira } from "./money.js";
import { nomba } from "./nomba.js";
import type { NombaEvent } from "./events.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS subscriptions (
    id INTEGER PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    basket TEXT NOT NULL,
    amount_kobo INTEGER NOT NULL,
    status TEXT NOT NULL,
    card_email TEXT,
    token_key TEXT,
    card_pan TEXT,
    next_charge_on TEXT,
    attempt INTEGER NOT NULL DEFAULT 0,
    pending_reference TEXT
  );
`);

export interface SubscriptionRow {
  id: number;
  customer_id: number;
  basket: string;
  amount_kobo: number;
  status: string;
  card_email: string | null;
  token_key: string | null;
  card_pan: string | null;
  next_charge_on: string | null;
  attempt: number;
  pending_reference: string | null;
}

const today = () => new Date().toISOString().slice(0, 10);

// Step 1: the first week is paid through Nomba Checkout, which saves the card.
export async function startSubscription({
  customerId,
  basket,
  amount,
}: {
  customerId: number;
  basket: string;
  amount: number;
}): Promise<{ id: number; checkoutLink: string }> {
  const customer = row<{ email: string }>(db.prepare("SELECT * FROM customers WHERE id = ?").get(customerId));
  const { lastInsertRowid } = db
    .prepare(
      "INSERT INTO subscriptions (customer_id, basket, amount_kobo, status, card_email) VALUES (?, ?, ?, 'AWAITING_FIRST_PAYMENT', ?)"
    )
    .run(customerId, basket, toKobo(amount), customer.email);
  const id = Number(lastInsertRowid);

  const { checkoutLink } = await nomba.checkout.createOrder({
    order: {
      orderReference: `ezm-sub-${id}-first`,
      customerEmail: customer.email,
      amount,
      currency: "NGN",
      callbackUrl: `${process.env.APP_URL}/subscriptions/${id}`,
    },
    tokenizeCard: true,
  });

  return { id, checkoutLink };
}

// Step 2: the payment_success webhook for that first order carries the card token.
export async function saveCardFromWebhook(event: NombaEvent): Promise<void> {
  const orderReference = event.data?.order?.orderReference ?? "";
  const id = Number(orderReference.split("-")[2]);
  const subscription = row<SubscriptionRow | undefined>(db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(id));
  if (!subscription || subscription.status !== "AWAITING_FIRST_PAYMENT") return;

  let card = (event.data as { tokenizedCardData?: { tokenKey?: string; cardPan?: string } } | undefined)?.tokenizedCardData;

  // If the bank approved without an OTP, the card can be saved a few seconds later.
  if (!card?.tokenKey || card.tokenKey === "N/A") {
    const saved = await nomba.checkout.listTokenizedCards({ customerEmail: subscription.card_email ?? undefined });
    card = saved.tokenizedCardDataList?.[0];
  }
  if (!card?.tokenKey) throw new Error(`No saved card yet for subscription ${id}`); // The inbox retries.

  const nextWeek = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  db.prepare(
    "UPDATE subscriptions SET status = 'ACTIVE', token_key = ?, card_pan = ?, next_charge_on = ? WHERE id = ?"
  ).run(card.tokenKey, card.cardPan ?? null, nextWeek, id);
  console.log(`Subscription ${id} active. Next charge on ${nextWeek} to ${card.cardPan ?? "saved card"}`);
}

// Step 3: every week, charge the saved card. Run this once a day.
export async function chargeDueSubscriptions(): Promise<void> {
  // First, check on charges that were waiting for the customer's OTP.
  const waitingForOtp = row<SubscriptionRow[]>(
    db.prepare("SELECT * FROM subscriptions WHERE status = 'AWAITING_OTP'").all()
  );
  for (const sub of waitingForOtp) {
    await confirmCharge(sub, sub.pending_reference!);
  }

  const due = row<SubscriptionRow[]>(
    db.prepare("SELECT * FROM subscriptions WHERE status = 'ACTIVE' AND next_charge_on <= ?").all(today())
  );

  for (const sub of due) {
    // The same reference for the same attempt: if we crash and re-run, Nomba won't charge twice.
    const orderReference = `ezm-sub-${sub.id}-${sub.next_charge_on}-a${sub.attempt}`;

    const result = await nomba.checkout.chargeTokenizedCard({
      tokenKey: sub.token_key!,
      order: {
        orderReference,
        customerEmail: sub.card_email!, // Must be the email the card was saved with.
        amount: toNaira(sub.amount_kobo),
        currency: "NGN",
        callbackUrl: `${process.env.APP_URL}/subscriptions/${sub.id}`,
      },
    });

    if (result.otpRequired) {
      db.prepare("UPDATE subscriptions SET status = 'AWAITING_OTP', pending_reference = ? WHERE id = ?").run(
        orderReference,
        sub.id
      );
      console.log(`Subscription ${sub.id}: bank wants an OTP. Ask the customer to enter it within 15 minutes.`);
    } else if (result.status) {
      await confirmCharge(sub, orderReference);
    } else {
      // Declined. Try again tomorrow with a new reference; give up after 3 tries.
      const status = sub.attempt >= 2 ? "PAUSED" : "ACTIVE";
      const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      db.prepare("UPDATE subscriptions SET attempt = attempt + 1, next_charge_on = ?, status = ? WHERE id = ?").run(
        tomorrow,
        status,
        sub.id
      );
      console.log(
        `Subscription ${sub.id} declined: ${result.message}. ${status === "PAUSED" ? "Paused." : "Retrying tomorrow."}`
      );
    }
  }
}

// An approval is not a payment until Nomba confirms it.
async function confirmCharge(sub: SubscriptionRow, orderReference: string): Promise<void> {
  const check = await nomba.checkout.fetchTransaction({ idType: "ORDER_REFERENCE", id: orderReference });
  if (check.transactionDetails?.status !== "PAYMENT SUCCESSFUL") {
    console.log(`Subscription ${sub.id}: charge not confirmed yet (${check.transactionDetails?.status}), will check again`);
    return;
  }

  const next = new Date(new Date(sub.next_charge_on!).getTime() + 7 * 86_400_000).toISOString().slice(0, 10);
  db.prepare(
    "UPDATE subscriptions SET status = 'ACTIVE', next_charge_on = ?, attempt = 0, pending_reference = NULL WHERE id = ?"
  ).run(next, sub.id);
  console.log(`Subscription ${sub.id}: charged ${formatNaira(sub.amount_kobo)} for ${sub.basket}. Next: ${next}`);
}
