import { TokenError } from "@nomba/node-sdk";
import { cardRefund, cardSale } from "./accounting.js";
import { config } from "./config.js";
import { atomically, db, row } from "./db.js";
import { formatNaira, parseAmountToKobo, toKobo, toNaira } from "./money.js";
import { nomba } from "./nomba.js";
import { credit, debit } from "./wallet.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    reference TEXT PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    amount_kobo INTEGER NOT NULL,
    payment_method TEXT NOT NULL,
    status TEXT NOT NULL,
    nomba_transaction_id TEXT,
    refunded_kobo INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

export interface OrderRow {
  reference: string;
  customer_id: number;
  amount_kobo: number;
  payment_method: "wallet" | "card";
  status: string;
  nomba_transaction_id: string | null;
  refunded_kobo: number;
  created_at: string;
}

const getOrder = (reference: string) => row<OrderRow>(db.prepare("SELECT * FROM orders WHERE reference = ?").get(reference));
const setStatus = (reference: string, status: string) =>
  db.prepare("UPDATE orders SET status = ? WHERE reference = ?").run(status, reference);

// ---------- Paying ----------

export function payWithWallet({ customerId, amount }: { customerId: number; amount: number }): { reference: string } {
  const reference = `ezm-order-${crypto.randomUUID()}`;
  const amountKobo = parseAmountToKobo(amount);
  // One transaction, so a crash between the debit and the order row can never leave a customer
  // debited with no order to show for it.
  atomically(() => {
    debit(customerId, amountKobo, "order", reference);
    db.prepare(
      "INSERT INTO orders (reference, customer_id, amount_kobo, payment_method, status) VALUES (?, ?, ?, 'wallet', 'PAID')"
    ).run(reference, customerId, amountKobo);
  });
  return { reference };
}

export async function payWithCard({
  customerId,
  amount,
}: {
  customerId: number;
  amount: number;
}): Promise<{ reference: string; checkoutLink: string }> {
  const customer = row<{ email: string }>(db.prepare("SELECT * FROM customers WHERE id = ?").get(customerId));
  const reference = `ezm-order-${crypto.randomUUID()}`;
  const amountKobo = parseAmountToKobo(amount);

  db.prepare(
    "INSERT INTO orders (reference, customer_id, amount_kobo, payment_method, status) VALUES (?, ?, ?, 'card', 'AWAITING_PAYMENT')"
  ).run(reference, customerId, amountKobo);

  // Send the amount we actually stored, not the caller's raw input, so the two can never
  // disagree (e.g. a value with more than 2 decimal places).
  const { checkoutLink } = await nomba.checkout.createOrder({
    order: {
      orderReference: reference,
      customerEmail: customer.email,
      amount: toNaira(amountKobo),
      currency: "NGN",
      callbackUrl: `${config.appUrl}/orders/${reference}`,
    },
  });

  return { reference, checkoutLink };
}

// ---------- Confirming ----------

// Called from the webhook handler. Never mark an order paid from the redirect alone.
export async function confirmCardPayment(reference: string): Promise<void> {
  const order = getOrder(reference);
  if (!order) return;

  if (order.status !== "AWAITING_PAYMENT") {
    // A payment that lands after the order was cancelled - the customer was still on the
    // checkout page when it got cancelled - would otherwise be silently kept with nobody
    // refunding it or even knowing. Flag it instead of guessing at an automatic refund.
    if (order.status === "CANCELLED") {
      const check = await nomba.checkout.fetchTransaction({ idType: "ORDER_REFERENCE", id: reference });
      if (check.transactionDetails?.status === "PAYMENT SUCCESSFUL") {
        db.prepare("UPDATE orders SET status = 'NEEDS_REVIEW' WHERE reference = ?").run(reference);
        console.error(`ALERT: order ${reference} was CANCELLED but Nomba says it was paid. Needs a manual refund.`);
      }
    }
    return;
  }

  const check = await nomba.checkout.fetchTransaction({ idType: "ORDER_REFERENCE", id: reference });
  const paid = check.transactionDetails?.status === "PAYMENT SUCCESSFUL";
  const rightAmount = toKobo(check.order?.amount ?? 0) === order.amount_kobo;
  // The webhook's own transactionId isn't signed for a checkout order; take the identifier from
  // the confirmed record we just fetched instead, and refuse to mark the order paid without one
  // (there would be nothing to refund against later).
  const nombaTransactionId = check.transactionDetails?.paymentVendorReference;

  if (paid && rightAmount && nombaTransactionId) {
    atomically(() => {
      db.prepare("UPDATE orders SET status = 'PAID', nomba_transaction_id = ? WHERE reference = ?").run(
        nombaTransactionId,
        reference
      );
      cardSale({ reference, amountKobo: order.amount_kobo, description: "Card order paid" });
    });
    console.log(`Order ${reference} paid: ${formatNaira(order.amount_kobo)}`);
  } else {
    console.warn(`Order ${reference} webhook did not match Nomba's record, not marking as paid`);
  }
}

// ---------- Cancelling ----------

export async function cancelOrder(reference: string): Promise<string> {
  const order = getOrder(reference);

  if (order.status === "AWAITING_PAYMENT") {
    await nomba.checkout.cancelOrder(reference);
    setStatus(reference, "CANCELLED");
    return "CANCELLED";
  }

  // Already paid: cancelling means refunding the full amount.
  return refundOrder(reference);
}

// ---------- Refunding ----------

export async function refundOrder(
  reference: string,
  { amount, accountNumber, bankCode }: { amount?: number; accountNumber?: string; bankCode?: string } = {}
): Promise<string> {
  const order = getOrder(reference);
  // amount is undefined only when the caller wants "the rest of it"; 0 or an invalid value must
  // never silently fall back to refunding everything.
  const refundKobo = amount === undefined ? order.amount_kobo - order.refunded_kobo : parseAmountToKobo(amount);

  if (!["PAID", "PARTIALLY_REFUNDED"].includes(order.status)) {
    throw new Error(`Order ${reference} is ${order.status}, it can't be refunded`);
  }
  if (order.refunded_kobo + refundKobo > order.amount_kobo) {
    throw new Error(`Can't refund ${formatNaira(refundKobo)} on a ${formatNaira(order.amount_kobo)} order`);
  }

  const fullyRefunded = order.refunded_kobo + refundKobo === order.amount_kobo;
  const refundedStatus = fullyRefunded ? "REFUNDED" : "PARTIALLY_REFUNDED";

  // Wallet orders: the money never left Ezinne Mart, so put it straight back. One transaction,
  // so a retry after a crash sees "already credited" and does not count the refund twice.
  if (order.payment_method === "wallet") {
    return atomically(() => {
      const credited = credit(order.customer_id, refundKobo, "order_refund", `${reference}:refund:${order.refunded_kobo}`);
      if (!credited) return getOrder(reference).status; // Already applied by an earlier attempt.
      db.prepare("UPDATE orders SET refunded_kobo = refunded_kobo + ?, status = ? WHERE reference = ?").run(
        refundKobo,
        refundedStatus,
        reference
      );
      return refundedStatus;
    });
  }

  // Card orders: ask Nomba. Lock the order first, atomically - checking the status and locking
  // it must be one statement, or two concurrent calls can both read PAID and both refund.
  const locked = db
    .prepare("UPDATE orders SET status = 'REFUND_PENDING' WHERE reference = ? AND status IN ('PAID', 'PARTIALLY_REFUNDED')")
    .run(reference);
  if (locked.changes !== 1) {
    throw new Error(`Order ${reference} is already being refunded`);
  }

  if (!order.nomba_transaction_id) {
    setStatus(reference, order.status); // Unlock: there's nothing to refund against.
    throw new Error(`Order ${reference} has no confirmed Nomba transaction, refusing to refund`);
  }

  try {
    // Every closure below returns a string, so the result is always a string, never Nomba's
    // raw CheckoutResult; the SDK's return type stays a union because closures are optional.
    const result = await nomba.checkout.refund<string>(
      {
        transactionId: order.nomba_transaction_id,
        amount: fullyRefunded && order.refunded_kobo === 0 ? undefined : toNaira(refundKobo),
        accountNumber,
        bankCode,
      },
      {
        onSuccess: () =>
          atomically(() => {
            cardRefund({ reference: `${reference}:refund:${order.refunded_kobo}`, amountKobo: refundKobo });
            db.prepare("UPDATE orders SET refunded_kobo = refunded_kobo + ?, status = ? WHERE reference = ?").run(
              refundKobo,
              refundedStatus,
              reference
            );
            return refundedStatus;
          }),
        onPending: () => "REFUND_PENDING", // Stay locked. Check on it before trying again.
        onFailed: ({ error }) => {
          setStatus(reference, order.status); // Unlock: nothing happened.
          throw new Error(`Refund rejected: ${error.description}`);
        },
      }
    );
    return result as string;
  } catch (error) {
    if (error instanceof TokenError) {
      // The request never left our server: safe to unlock and let the caller retry.
      setStatus(reference, order.status);
    }
    // Anything else (a network error, a timeout): we don't know whether Nomba received the
    // refund. Stay REFUND_PENDING; reconciliation must requery before trying again, never guess.
    throw error;
  }
}

// refundOrder() always resolves REFUND_PENDING by the time it returns, except for a transport
// failure (not a TokenError, which unlocks on its own) where it genuinely does not know what
// happened. Anything still REFUND_PENDING here is exactly that case, and needs a human: there's
// no documented way to requery a checkout refund's outcome.
export function stuckRefunds(): OrderRow[] {
  return row<OrderRow[]>(db.prepare("SELECT * FROM orders WHERE status = 'REFUND_PENDING'").all());
}
