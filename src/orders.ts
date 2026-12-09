import { db, row } from "./db.js";
import { formatNaira, toKobo, toNaira } from "./money.js";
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
  debit(customerId, toKobo(amount), "order", reference);
  db.prepare(
    "INSERT INTO orders (reference, customer_id, amount_kobo, payment_method, status) VALUES (?, ?, ?, 'wallet', 'PAID')"
  ).run(reference, customerId, toKobo(amount));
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

  db.prepare(
    "INSERT INTO orders (reference, customer_id, amount_kobo, payment_method, status) VALUES (?, ?, ?, 'card', 'AWAITING_PAYMENT')"
  ).run(reference, customerId, toKobo(amount));

  const { checkoutLink } = await nomba.checkout.createOrder({
    order: {
      orderReference: reference,
      customerEmail: customer.email,
      amount,
      currency: "NGN",
      callbackUrl: `${process.env.APP_URL}/orders/${reference}`,
    },
  });

  return { reference, checkoutLink };
}

// ---------- Confirming ----------

// Called from the webhook handler. Never mark an order paid from the redirect alone.
export async function confirmCardPayment(reference: string, nombaTransactionId?: string): Promise<void> {
  const order = getOrder(reference);
  if (!order || order.status !== "AWAITING_PAYMENT") return;

  const check = await nomba.checkout.fetchTransaction({ idType: "ORDER_REFERENCE", id: reference });
  const paid = check.transactionDetails?.status === "PAYMENT SUCCESSFUL";
  const rightAmount = toKobo(check.order?.amount ?? 0) === order.amount_kobo;

  if (paid && rightAmount) {
    db.prepare("UPDATE orders SET status = 'PAID', nomba_transaction_id = ? WHERE reference = ?").run(
      nombaTransactionId ?? null,
      reference
    );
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
  const refundKobo = amount ? toKobo(amount) : order.amount_kobo - order.refunded_kobo;

  if (!["PAID", "PARTIALLY_REFUNDED"].includes(order.status)) {
    throw new Error(`Order ${reference} is ${order.status}, it can't be refunded`);
  }
  if (refundKobo <= 0 || order.refunded_kobo + refundKobo > order.amount_kobo) {
    throw new Error(`Can't refund ${formatNaira(refundKobo)} on a ${formatNaira(order.amount_kobo)} order`);
  }

  const settle = (status: string) => {
    db.prepare("UPDATE orders SET refunded_kobo = refunded_kobo + ?, status = ? WHERE reference = ?").run(
      refundKobo,
      status,
      reference
    );
    return status;
  };
  const fullyRefunded = order.refunded_kobo + refundKobo === order.amount_kobo;
  const refundedStatus = fullyRefunded ? "REFUNDED" : "PARTIALLY_REFUNDED";

  // Wallet orders: the money never left Ezinne Mart, so put it straight back.
  if (order.payment_method === "wallet") {
    credit(order.customer_id, refundKobo, "order_refund", `${reference}:refund:${order.refunded_kobo}`);
    return settle(refundedStatus);
  }

  // Card orders: ask Nomba. Lock the order first so a double click can't send two refunds.
  setStatus(reference, "REFUND_PENDING");

  // Every closure below returns a string, so the result is always a string, never Nomba's
  // raw CheckoutResult; the SDK's return type stays a union because closures are optional.
  const result = await nomba.checkout.refund<string>(
    {
      transactionId: order.nomba_transaction_id!,
      amount: fullyRefunded && order.refunded_kobo === 0 ? undefined : toNaira(refundKobo),
      accountNumber,
      bankCode,
    },
    {
      onSuccess: () => settle(refundedStatus),
      onPending: () => "REFUND_PENDING", // Stay locked. Check on it before trying again.
      onFailed: ({ error }) => {
        setStatus(reference, order.status); // Unlock: nothing happened.
        throw new Error(`Refund rejected: ${error.description}`);
      },
    }
  );
  return result as string;
}
