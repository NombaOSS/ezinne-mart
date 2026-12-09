import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
const { balanceOf, credit, debit } = await import("../src/wallet.js");
const { markBillFailed, markBillSucceeded } = await import("../src/bills.js");

db.prepare("INSERT INTO customers (name, email) VALUES ('Adaeze Obi', 'ada@example.com')").run();
credit(1, 500000, "wallet_funding", "seed");

test("a failed bill purchase refunds the wallet exactly once, even if marked failed twice", () => {
  debit(1, 100000, "bill:airtime", "ezm-airtime-1");
  db.prepare(
    "INSERT INTO bill_purchases (merchant_tx_ref, customer_id, product, amount_kobo, status) VALUES ('ezm-airtime-1', 1, 'airtime', 100000, 'PROCESSING')"
  ).run();
  assert.equal(balanceOf(1), 400000);

  markBillFailed("ezm-airtime-1", "Invalid phone number");
  assert.equal(balanceOf(1), 500000, "the debit is refunded");

  markBillFailed("ezm-airtime-1", "Invalid phone number"); // e.g. a retried webhook
  assert.equal(balanceOf(1), 500000, "refunding twice doesn't pay twice");
});

test("a succeeded purchase keeps the money and records the result", () => {
  debit(1, 50000, "bill:data", "ezm-data-1");
  db.prepare(
    "INSERT INTO bill_purchases (merchant_tx_ref, customer_id, product, amount_kobo, status) VALUES ('ezm-data-1', 1, 'data', 50000, 'PROCESSING')"
  ).run();

  markBillSucceeded("ezm-data-1", { productId: "mtn1" });
  assert.equal(balanceOf(1), 450000, "no refund on success");

  const purchase = db.prepare("SELECT status, details FROM bill_purchases WHERE merchant_tx_ref = ?").get("ezm-data-1") as {
    status: string;
    details: string;
  };
  assert.equal(purchase.status, "SUCCESS");
  assert.deepEqual(JSON.parse(purchase.details), { productId: "mtn1" });
});

test("a late failure for a purchase already marked succeeded does not refund", () => {
  debit(1, 20000, "bill:airtime", "ezm-airtime-2");
  db.prepare(
    "INSERT INTO bill_purchases (merchant_tx_ref, customer_id, product, amount_kobo, status) VALUES ('ezm-airtime-2', 1, 'airtime', 20000, 'PROCESSING')"
  ).run();
  markBillSucceeded("ezm-airtime-2", {});
  const balanceAfterSuccess = balanceOf(1);

  // A late requery/webhook disagreeing with a result we already settled: the customer keeps
  // what they were sold and must not also be refunded.
  markBillFailed("ezm-airtime-2", "late disagreement");
  assert.equal(balanceOf(1), balanceAfterSuccess, "a SUCCESS purchase is never refunded afterwards");

  const purchase = db.prepare("SELECT status FROM bill_purchases WHERE merchant_tx_ref = ?").get("ezm-airtime-2") as {
    status: string;
  };
  assert.equal(purchase.status, "SUCCESS", "the terminal status is not overwritten");
});
