import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
const { balanceOf, customerWallet, ensureAccount, post, trialBalance, UnbalancedTransactionError } = await import("../src/ledger.js");

ensureAccount("test_asset", "asset", "Test asset account");
ensureAccount("test_revenue", "revenue", "Test revenue account");

test("a balanced transaction posts and moves both accounts", () => {
  post({ reference: "t1", description: "test", entries: [{ account: "test_asset", debit: 1000 }, { account: "test_revenue", credit: 1000 }] });
  assert.equal(balanceOf("test_asset"), 1000);
  assert.equal(balanceOf("test_revenue"), 1000);
});

test("posting the same reference twice writes nothing the second time", () => {
  const first = post({ reference: "t2", description: "test", entries: [{ account: "test_asset", debit: 500 }, { account: "test_revenue", credit: 500 }] });
  const second = post({ reference: "t2", description: "test", entries: [{ account: "test_asset", debit: 500 }, { account: "test_revenue", credit: 500 }] });
  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal(balanceOf("test_asset"), 1500, "only posted once");
});

test("unbalanced debits and credits are rejected before anything is written", () => {
  assert.throws(
    () => post({ reference: "t3", description: "test", entries: [{ account: "test_asset", debit: 100 }, { account: "test_revenue", credit: 90 }] }),
    UnbalancedTransactionError
  );
  assert.equal(balanceOf("test_asset"), 1500, "nothing was written");
});

test("posting to an account that doesn't exist fails the foreign key", () => {
  assert.throws(() => post({ reference: "t4", description: "test", entries: [{ account: "nonexistent", debit: 100 }, { account: "test_revenue", credit: 100 }] }));
});

test("ledger entries are immutable", () => {
  const entry = db.prepare("SELECT id FROM ledger_entries LIMIT 1").get() as { id: number };
  assert.throws(() => db.prepare("UPDATE ledger_entries SET amount_kobo = 1 WHERE id = ?").run(entry.id), /immutable/);
  assert.throws(() => db.prepare("DELETE FROM ledger_entries WHERE id = ?").run(entry.id), /immutable/);
});

test("the trial balance always balances: total debits equal total credits", () => {
  customerWallet(99);
  post({ reference: "t5", description: "test", entries: [{ account: "test_asset", debit: 250 }, { account: "customer_wallet:99", credit: 250 }] });

  const rows = trialBalance();
  const totalDebits = rows.reduce((sum, r) => sum + r.debits, 0);
  const totalCredits = rows.reduce((sum, r) => sum + r.credits, 0);
  assert.equal(totalDebits, totalCredits);
});
