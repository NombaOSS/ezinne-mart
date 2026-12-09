import { randomUUID } from "node:crypto";
import { cardSale } from "./accounting.js";
import { atomically, db, row } from "./db.js";
import { formatNaira, toKobo, toNaira } from "./money.js";
import { nomba } from "./nomba.js";
import type { NombaEvent } from "./events.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS subscriptions (
    id INTEGER PRIMARY KEY,
    public_id TEXT UNIQUE,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    basket TEXT NOT NULL,
    amount_kobo INTEGER NOT NULL,
    status TEXT NOT NULL,
    card_email TEXT,
    token_key TEXT,
    card_pan TEXT,
    next_charge_on TEXT,
    attempt INTEGER NOT NULL DEFAULT 0,
    pending_reference TEXT,
    pending_transaction_id TEXT,
    otp_requested_at TEXT
  );
`);

export interface SubscriptionRow {
  id: number;
  public_id: string;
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
  pending_transaction_id: string | null;
  otp_requested_at: string | null;
}

const OTP_WINDOW_MS = 15 * 60_000;

const today = () => new Date().toISOString().slice(0, 10);
const addDays = (dateStr: string, days: number) => new Date(new Date(dateStr).getTime() + days * 86_400_000).toISOString().slice(0, 10);

const getByPublicId = (publicId: string) =>
  row<SubscriptionRow | undefined>(db.prepare("SELECT * FROM subscriptions WHERE public_id = ?").get(publicId));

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
  const customer = row<{ email: string } | undefined>(db.prepare("SELECT * FROM customers WHERE id = ?").get(customerId));
  if (!customer) throw new Error(`No customer ${customerId}`);

  const publicId = randomUUID();
  const { lastInsertRowid } = db
    .prepare(
      "INSERT INTO subscriptions (public_id, customer_id, basket, amount_kobo, status, card_email) VALUES (?, ?, ?, ?, 'AWAITING_FIRST_PAYMENT', ?)"
    )
    .run(publicId, customerId, basket, toKobo(amount), customer.email);
  const id = Number(lastInsertRowid);

  try {
    const { checkoutLink } = await nomba.checkout.createOrder({
      order: {
        orderReference: `ezm-sub-${id}-first`,
        customerEmail: customer.email,
        amount,
        currency: "NGN",
        // Unguessable, not the sequential row id: this is shown in the browser URL after
        // checkout, and a sequential id would let anyone enumerate subscriptions and baskets.
        callbackUrl: `${process.env.APP_URL}/subscriptions/${publicId}`,
      },
      tokenizeCard: true,
    });
    return { id, checkoutLink };
  } catch (error) {
    // Nothing was charged: don't leave an orphan row behind.
    db.prepare("DELETE FROM subscriptions WHERE id = ?").run(id);
    throw error;
  }
}

// Step 2: the payment_success webhook for that first order carries the card token.
export async function saveCardFromWebhook(event: NombaEvent): Promise<void> {
  const orderReference = event.data?.order?.orderReference ?? "";
  const id = Number(orderReference.split("-")[2]);
  const subscription = row<SubscriptionRow | undefined>(db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(id));
  if (!subscription || subscription.status !== "AWAITING_FIRST_PAYMENT") return;

  // The order/transaction fields on this webhook aren't signed. Confirm with Nomba before
  // activating anything, the same way confirmCardPayment does for a regular order.
  const check = await nomba.checkout.fetchTransaction({ idType: "ORDER_REFERENCE", id: orderReference });
  if (check.transactionDetails?.status !== "PAYMENT SUCCESSFUL") {
    throw new Error(`Order ${orderReference} is not confirmed paid yet`); // The inbox retries.
  }
  // Unlike "not paid yet", a wrong amount will never fix itself on retry: the customer has
  // already been charged, so this needs a human, not another webhook attempt.
  if (toKobo(check.order?.amount ?? 0) !== subscription.amount_kobo) {
    db.prepare("UPDATE subscriptions SET status = 'NEEDS_REVIEW' WHERE id = ?").run(id);
    console.warn(`SECURITY: subscription ${id} expected ${subscription.amount_kobo} kobo, Nomba confirms a different amount`);
    return;
  }

  let card = (event.data as { tokenizedCardData?: { tokenKey?: string; cardPan?: string } } | undefined)?.tokenizedCardData;

  // If the bank approved without an OTP, the card can be saved a few seconds later. Only accept
  // a token Nomba itself lists for this customer, matched to the card it confirmed was used -
  // never one quoted back to us from the webhook body, and never just any card on this email.
  if (!card?.tokenKey || card.tokenKey === "N/A") {
    const saved = await nomba.checkout.listTokenizedCards({ customerEmail: subscription.card_email ?? undefined });
    const wantedPan = check.cardDetails?.cardPan;
    card = wantedPan ? saved.tokenizedCardDataList?.find((c) => c.cardPan === wantedPan) : saved.tokenizedCardDataList?.[0];
  }
  if (!card?.tokenKey) throw new Error(`No saved card yet for subscription ${id}`); // The inbox retries.

  const nextWeek = addDays(today(), 7);
  db.prepare(
    "UPDATE subscriptions SET status = 'ACTIVE', token_key = ?, card_pan = ?, next_charge_on = ? WHERE id = ?"
  ).run(card.tokenKey, card.cardPan ?? null, nextWeek, id);
  console.log(`Subscription ${id} active. Next charge on ${nextWeek} to ${card.cardPan ?? "saved card"}`);
}

function scheduleRetry(sub: SubscriptionRow, reason: string): void {
  const status = sub.attempt >= 2 ? "PAUSED" : "ACTIVE";
  const tomorrow = addDays(today(), 1);
  db.prepare(
    `UPDATE subscriptions
     SET attempt = attempt + 1, next_charge_on = ?, status = ?,
         pending_reference = NULL, pending_transaction_id = NULL, otp_requested_at = NULL
     WHERE id = ?`
  ).run(tomorrow, status, sub.id);
  console.log(`Subscription ${sub.id} ${reason}. ${status === "PAUSED" ? "Paused." : "Retrying tomorrow."}`);
}

function otpExpired(sub: SubscriptionRow): boolean {
  if (!sub.otp_requested_at) return true;
  return Date.now() - new Date(`${sub.otp_requested_at.replace(" ", "T")}Z`).getTime() > OTP_WINDOW_MS;
}

// Step 3: every week, charge the saved card. Run this once a day.
export async function chargeDueSubscriptions(): Promise<void> {
  // Subscriptions confirmed below, in this same run, whose next_charge_on just moved to a date
  // that can already be <= today (a late confirmation, or a run after an outage longer than a
  // week): skip them in the "due" pass further down so the same run never charges them twice.
  const confirmedThisRun = new Set<number>();

  // First, check on charges that were waiting for the customer's OTP.
  const waitingForOtp = row<SubscriptionRow[]>(
    db.prepare("SELECT * FROM subscriptions WHERE status = 'AWAITING_OTP'").all()
  );
  for (const sub of waitingForOtp) {
    if (otpExpired(sub)) {
      scheduleRetry(sub, "did not enter the OTP in time");
      continue;
    }
    if (await confirmCharge(sub, sub.pending_reference!)) confirmedThisRun.add(sub.id);
  }

  const due = row<SubscriptionRow[]>(
    db.prepare("SELECT * FROM subscriptions WHERE status = 'ACTIVE' AND next_charge_on <= ?").all(today())
  );

  for (const sub of due) {
    if (confirmedThisRun.has(sub.id)) continue;

    // The same reference for the same attempt: if we crash and re-run, Nomba won't charge twice.
    const orderReference = `ezm-sub-${sub.id}-${sub.next_charge_on}-a${sub.attempt}`;

    const result = await nomba.checkout.chargeTokenizedCard({
      tokenKey: sub.token_key!,
      order: {
        orderReference,
        customerEmail: sub.card_email!, // Must be the email the card was saved with.
        amount: toNaira(sub.amount_kobo),
        currency: "NGN",
        callbackUrl: `${process.env.APP_URL}/subscriptions/${sub.public_id}`,
      },
    });

    if (result.otpRequired) {
      db.prepare(
        "UPDATE subscriptions SET status = 'AWAITING_OTP', pending_reference = ?, pending_transaction_id = ?, otp_requested_at = datetime('now') WHERE id = ?"
      ).run(orderReference, result.transactionId ?? null, sub.id);
      console.log(`Subscription ${sub.id}: bank wants an OTP. Ask the customer to enter it within 15 minutes.`);
    } else if (result.status) {
      if (await confirmCharge(sub, orderReference)) confirmedThisRun.add(sub.id);
    } else {
      scheduleRetry(sub, `declined: ${result.message}`);
    }
  }
}

// Called from the subscription's OTP page.
export async function submitSubscriptionOtp(publicId: string, otp: string): Promise<void> {
  const sub = getByPublicId(publicId);
  if (!sub || sub.status !== "AWAITING_OTP") throw new Error(`Subscription ${publicId} is not awaiting an OTP`);
  if (!sub.pending_transaction_id) throw new Error(`Subscription ${publicId} has no pending transaction to confirm`);

  const result = await nomba.charge.submitCardOtp({
    otp,
    orderReference: sub.pending_reference!,
    transactionId: sub.pending_transaction_id,
  });

  if (!result.status) throw new Error(result.message || "OTP rejected");
  await confirmCharge(sub, sub.pending_reference!);
}

export async function resendSubscriptionOtp(publicId: string): Promise<void> {
  const sub = getByPublicId(publicId);
  if (!sub || sub.status !== "AWAITING_OTP") throw new Error(`Subscription ${publicId} is not awaiting an OTP`);
  await nomba.charge.resendOtp(sub.pending_reference!);
}

// An approval is not a payment until Nomba confirms it. Returns whether it just confirmed (and
// so rolled next_charge_on forward) a charge.
async function confirmCharge(sub: SubscriptionRow, orderReference: string): Promise<boolean> {
  const check = await nomba.checkout.fetchTransaction({ idType: "ORDER_REFERENCE", id: orderReference });
  if (check.transactionDetails?.status !== "PAYMENT SUCCESSFUL") {
    console.log(`Subscription ${sub.id}: charge not confirmed yet (${check.transactionDetails?.status}), will check again`);
    return false;
  }

  // Count the next charge from today, not from the (possibly stale) next_charge_on it was due
  // on: a late confirmation or a cron outage longer than a week must not land in the past.
  const next = addDays(today(), 7);
  atomically(() => {
    db.prepare(
      `UPDATE subscriptions
       SET status = 'ACTIVE', next_charge_on = ?, attempt = 0, pending_reference = NULL, pending_transaction_id = NULL, otp_requested_at = NULL
       WHERE id = ?`
    ).run(next, sub.id);
    cardSale({ reference: orderReference, amountKobo: sub.amount_kobo, description: `Subscription charge: ${sub.basket}` });
  });
  console.log(`Subscription ${sub.id}: charged ${formatNaira(sub.amount_kobo)} for ${sub.basket}. Next: ${next}`);
  return true;
}
