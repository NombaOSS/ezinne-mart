import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.NOMBA_CLIENT_ID ??= "test-client";
process.env.NOMBA_CLIENT_SECRET ??= "test-secret";
process.env.NOMBA_ACCOUNT_ID ??= "test-account";

const { TokenError } = await import("@nomba/node-sdk");
const { db } = await import("../src/db.js");
const { nomba } = await import("../src/nomba.js");
const { balanceOf, credit } = await import("../src/wallet.js");
const {
  cancelOrder,
  confirmCardPayment,
  payWithCard,
  payWithWallet,
  refundOrder,
  stuckRefunds,
} = await import("../src/orders.js");

db.prepare("INSERT INTO customers (name, email) VALUES ('Adaeze Obi', 'ada@example.com')").run();
credit(1, 1000000, "wallet_funding", "seed");

function stubCheckout(stubs: {
  createOrder?: (params: unknown) => unknown;
  fetchTransaction?: (params: unknown) => unknown;
  cancelOrder?: (reference: string) => unknown;
  refund?: (params: unknown, outcomes: Record<string, (arg: unknown) => unknown>) => unknown;
}) {
  const checkout = nomba.checkout as unknown as Record<string, unknown>;
  if (stubs.createOrder) checkout.createOrder = async (p: unknown) => stubs.createOrder!(p);
  if (stubs.fetchTransaction) checkout.fetchTransaction = async (p: unknown) => stubs.fetchTransaction!(p);
  if (stubs.cancelOrder) checkout.cancelOrder = async (ref: string) => stubs.cancelOrder!(ref);
  if (stubs.refund) checkout.refund = async (p: unknown, o: Record<string, (arg: unknown) => unknown>) => stubs.refund!(p, o);
}

test("a wallet order is refunded instantly, in full or in part, never past what was paid", async () => {
  const { reference } = payWithWallet({ customerId: 1, amount: 2000 });
  assert.equal(balanceOf(1), 800000);

  assert.equal(await refundOrder(reference, { amount: 500 }), "PARTIALLY_REFUNDED");
  assert.equal(balanceOf(1), 850000);

  assert.equal(await refundOrder(reference), "REFUNDED"); // the rest
  assert.equal(balanceOf(1), 1000000);

  await assert.rejects(() => refundOrder(reference), /it can't be refunded/);
});

test("refunding more than was paid is rejected", async () => {
  const { reference } = payWithWallet({ customerId: 1, amount: 1000 });
  await assert.rejects(() => refundOrder(reference, { amount: 5000 }), /Can't refund/);
});

test("refunding 0 or an invalid amount does not refund the whole order", async () => {
  const { reference } = payWithWallet({ customerId: 1, amount: 2000 });
  const balanceAfterPay = balanceOf(1);

  await assert.rejects(() => refundOrder(reference, { amount: 0 }), RangeError);
  assert.equal(balanceOf(1), balanceAfterPay, "a 0 amount refunded nothing");

  await assert.rejects(() => refundOrder(reference, { amount: Number("abc") }), RangeError);
  assert.equal(balanceOf(1), balanceAfterPay, "an invalid amount refunded nothing");

  assert.equal(await refundOrder(reference, { amount: 500 }), "PARTIALLY_REFUNDED");
});

test("a card order confirmed, refunded and double-refund-locked", async () => {
  stubCheckout({
    createOrder: () => ({ checkoutLink: "https://pay.example/abc", orderReference: "abc" }),
  });
  const { reference } = await payWithCard({ customerId: 1, amount: 3000 });

  stubCheckout({
    fetchTransaction: () => ({
      order: { amount: 3000 },
      transactionDetails: { status: "PAYMENT SUCCESSFUL", paymentVendorReference: "pvr-1" },
    }),
  });
  await confirmCardPayment(reference);

  const order = db.prepare("SELECT status, nomba_transaction_id FROM orders WHERE reference = ?").get(reference) as {
    status: string;
    nomba_transaction_id: string;
  };
  assert.equal(order.status, "PAID");
  assert.equal(order.nomba_transaction_id, "pvr-1", "the id comes from Nomba's confirmed record, not the webhook");

  stubCheckout({
    refund: (_params, outcomes) => outcomes.onSuccess!({ success: true }),
  });
  assert.equal(await refundOrder(reference), "REFUNDED");

  // The lock is check-then-act via one UPDATE ... WHERE status IN (...): a retry after the
  // order is no longer PAID/PARTIALLY_REFUNDED must be rejected, not silently proceed.
  await assert.rejects(() => refundOrder(reference), /already being refunded|it can't be refunded/);
});

test("a TokenError unlocks the order for a retry instead of leaving it stuck", async () => {
  stubCheckout({
    createOrder: () => ({ checkoutLink: "https://pay.example/def", orderReference: "def" }),
  });
  const { reference } = await payWithCard({ customerId: 1, amount: 1500 });
  stubCheckout({
    fetchTransaction: () => ({
      order: { amount: 1500 },
      transactionDetails: { status: "PAYMENT SUCCESSFUL", paymentVendorReference: "pvr-2" },
    }),
  });
  await confirmCardPayment(reference);

  stubCheckout({
    refund: () => {
      throw new TokenError(new Error("auth failed"));
    },
  });
  await assert.rejects(() => refundOrder(reference), TokenError);

  const order = db.prepare("SELECT status FROM orders WHERE reference = ?").get(reference) as { status: string };
  assert.equal(order.status, "PAID", "a TokenError unlocks the order: nothing was sent");
  assert.deepEqual(stuckRefunds(), []);
});

test("a network error during refund leaves the order locked for a human to review", async () => {
  stubCheckout({
    createOrder: () => ({ checkoutLink: "https://pay.example/ghi", orderReference: "ghi" }),
  });
  const { reference } = await payWithCard({ customerId: 1, amount: 1200 });
  stubCheckout({
    fetchTransaction: () => ({
      order: { amount: 1200 },
      transactionDetails: { status: "PAYMENT SUCCESSFUL", paymentVendorReference: "pvr-3" },
    }),
  });
  await confirmCardPayment(reference);

  stubCheckout({
    refund: () => {
      throw new Error("ECONNRESET");
    },
  });
  await assert.rejects(() => refundOrder(reference));

  const order = db.prepare("SELECT status FROM orders WHERE reference = ?").get(reference) as { status: string };
  assert.equal(order.status, "REFUND_PENDING", "an unknown outcome stays locked, it is never guessed at");
  assert.ok(stuckRefunds().some((o) => o.reference === reference));
});

test("a refund request with no confirmed Nomba transaction is refused and unlocked", async () => {
  // A wallet order has no nomba_transaction_id and never reaches PAID via confirmCardPayment,
  // so force a card order into PAID without one to exercise the guard directly.
  stubCheckout({
    createOrder: () => ({ checkoutLink: "https://pay.example/jkl", orderReference: "jkl" }),
  });
  const { reference } = await payWithCard({ customerId: 1, amount: 900 });
  db.prepare("UPDATE orders SET status = 'PAID' WHERE reference = ?").run(reference);

  await assert.rejects(() => refundOrder(reference), /no confirmed Nomba transaction/);
  const order = db.prepare("SELECT status FROM orders WHERE reference = ?").get(reference) as { status: string };
  assert.equal(order.status, "PAID", "unlocked back to its prior status");
});

test("a payment that lands after the order is cancelled is flagged, not silently kept", async () => {
  stubCheckout({
    createOrder: () => ({ checkoutLink: "https://pay.example/mno", orderReference: "mno" }),
    cancelOrder: () => ({ success: true, message: "ok" }),
  });
  const { reference } = await payWithCard({ customerId: 1, amount: 700 });
  assert.equal(await cancelOrder(reference), "CANCELLED");

  stubCheckout({
    fetchTransaction: () => ({
      order: { amount: 700 },
      transactionDetails: { status: "PAYMENT SUCCESSFUL", paymentVendorReference: "pvr-4" },
    }),
  });
  await confirmCardPayment(reference);

  const order = db.prepare("SELECT status FROM orders WHERE reference = ?").get(reference) as { status: string };
  assert.equal(order.status, "NEEDS_REVIEW");
});
