import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
const { balanceOf, credit } = await import("../src/wallet.js");
const { payWithWallet, refundOrder } = await import("../src/orders.js");

db.prepare("INSERT INTO customers (name, email) VALUES ('Adaeze Obi', 'ada@example.com')").run();
credit(1, 1000000, "wallet_funding", "seed");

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
