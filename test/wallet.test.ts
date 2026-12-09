import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { formatNaira, toKobo, toNaira } = await import("../src/money.js");
const { db } = await import("../src/db.js");
const { balanceOf, credit, debit, InsufficientFundsError } = await import("../src/wallet.js");

test("money conversions are exact in kobo", () => {
  assert.equal(toKobo(10), 1000);
  assert.equal(toKobo("5.5"), 550);
  assert.equal(toNaira(1050), 10.5);
  assert.equal(formatNaira(500000), "₦5,000.00");
});

test("credit is idempotent on its reference, debit checks the balance", () => {
  db.prepare("INSERT INTO customers (name, email) VALUES ('Adaeze Obi', 'ada@example.com')").run();
  const customerId = 1;

  assert.equal(credit(customerId, 500000, "wallet_funding", "tx-1"), true);
  assert.equal(credit(customerId, 500000, "wallet_funding", "tx-1"), false, "the same reference is only credited once");
  assert.equal(balanceOf(customerId), 500000);

  assert.equal(debit(customerId, 100000, "bill:airtime", "tx-2"), true);
  assert.equal(balanceOf(customerId), 400000);

  assert.throws(() => debit(customerId, 1_000_000, "bill:airtime", "tx-3"), InsufficientFundsError);
  assert.equal(balanceOf(customerId), 400000, "a failed debit changes nothing");
});
