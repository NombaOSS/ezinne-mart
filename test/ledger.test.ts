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

const { walletFunded, cardSale, cardRefund, billSettled, deliveryEarned, payoutSent, payoutSettled, payoutRefunded } = await import(
  "../src/accounting.js"
);
const { riderPayable } = await import("../src/ledger.js");

test("walletFunded splits Nomba's fee out of what the customer's wallet gets", () => {
  customerWallet(201);
  walletFunded({ customerId: 201, transactionId: "wf-1", amountKobo: 10000, feeKobo: 50 });
  assert.equal(balanceOf("customer_wallet:201"), 10000, "the customer gets the full amount, fee or not");
  assert.equal(balanceOf("nomba_balance") > 0, true);
});

test("walletFunded still balances when the fee equals or exceeds the amount credited", () => {
  customerWallet(202);
  const before = balanceOf("nomba_balance");
  walletFunded({ customerId: 202, transactionId: "wf-2", amountKobo: 100, feeKobo: 100 });
  assert.equal(balanceOf("customer_wallet:202"), 100);
  assert.equal(balanceOf("nomba_balance"), before, "fee equal to the amount: no net change to nomba_balance");

  customerWallet(203);
  const beforeOver = balanceOf("nomba_balance");
  walletFunded({ customerId: 203, transactionId: "wf-3", amountKobo: 100, feeKobo: 150 });
  assert.equal(balanceOf("customer_wallet:203"), 100);
  assert.equal(balanceOf("nomba_balance"), beforeOver - 50, "fee bigger than the amount: nomba_balance drops by the difference");
});

test("a card sale, refund and bill settlement each move nomba_balance the right way", () => {
  const before = balanceOf("nomba_balance");
  cardSale({ reference: "order-1", amountKobo: 2000, description: "test sale" });
  assert.equal(balanceOf("nomba_balance"), before + 2000);

  cardRefund({ reference: "order-1:refund", amountKobo: 500 });
  assert.equal(balanceOf("nomba_balance"), before + 1500);

  billSettled({ merchantTxRef: "bill-1", amountKobo: 300 });
  assert.equal(balanceOf("nomba_balance"), before + 1200);
});

test("a rider payout's full lifecycle returns payouts_in_flight to zero", () => {
  riderPayable(55);
  deliveryEarned({ deliveryId: 900, riderId: 55, feeKobo: 1000 });
  assert.equal(balanceOf("rider_payable:55"), 1000);

  payoutSent({ ref: "payout-1", riderId: 55, amountKobo: 1000 });
  assert.equal(balanceOf("rider_payable:55"), 0, "sent: no longer owed");
  assert.equal(balanceOf("payouts_in_flight"), 1000);

  payoutSettled({ ref: "payout-1", amountKobo: 1000 });
  assert.equal(balanceOf("payouts_in_flight"), 0, "settled: back to zero, nothing stuck in flight");
});

test("a refunded payout goes back to owed, not vanished", () => {
  riderPayable(56);
  deliveryEarned({ deliveryId: 901, riderId: 56, feeKobo: 800 });
  payoutSent({ ref: "payout-2", riderId: 56, amountKobo: 800 });

  payoutRefunded({ ref: "payout-2", riderId: 56, amountKobo: 800 });
  assert.equal(balanceOf("payouts_in_flight"), 0);
  assert.equal(balanceOf("rider_payable:56"), 800, "the rider is owed again, since the payout never actually landed");
});
