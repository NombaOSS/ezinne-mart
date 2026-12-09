import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
await import("../src/orders.js");
await import("../src/payouts.js");
await import("../src/bills.js");
await import("../src/counter.js");
const { post } = await import("../src/ledger.js");
const { nomba } = await import("../src/nomba.js");
const { cashEffect, postCorrection, proveBalance, reconcile } = await import("../src/reconciliation.js");

function insertStatementLine(overrides: Partial<Record<string, unknown>>) {
  const line = {
    transaction_id: "nid-1",
    match_key: "ezm-airtime-1",
    transaction_type: "DEBIT",
    status: "SUCCESS",
    amount_kobo: 100000,
    fee_kobo: 0,
    wallet_balance_kobo: null,
    time_updated: "2026-12-08T10:00:00",
    raw: "{}",
    ...overrides,
  };
  db.prepare(
    `INSERT INTO nomba_statement
       (transaction_id, match_key, transaction_type, status, amount_kobo, fee_kobo, wallet_balance_kobo, time_updated, raw)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    line.transaction_id,
    line.match_key,
    line.transaction_type,
    line.status,
    line.amount_kobo,
    line.fee_kobo,
    line.wallet_balance_kobo,
    line.time_updated,
    line.raw
  );
}

test("cashEffect nets a fee off credits and adds it to debits", () => {
  assert.equal(cashEffect({ transaction_type: "CREDIT", amount_kobo: 10000, fee_kobo: 50 }), 9950);
  assert.equal(cashEffect({ transaction_type: "DEBIT", amount_kobo: 10000, fee_kobo: 50 }), -10050);
});

test("a key on both sides for the same amount is MATCHED", () => {
  post({
    reference: "ezm-airtime-1:settled",
    description: "test",
    entries: [{ account: "bills_in_flight", debit: 100000 }, { account: "nomba_balance", credit: 100000 }],
  });
  insertStatementLine({ transaction_id: "nid-matched", match_key: "ezm-airtime-1", amount_kobo: 100000, fee_kobo: 0 });

  const items = reconcile("2026-12-08");
  const item = items.find((i) => i.key === "ezm-airtime-1");
  assert.equal(item?.category, "MATCHED");
});

test("a difference that is exactly Nomba's fee is ADJUSTED automatically", () => {
  post({
    reference: "ezm-counter-2:paid",
    description: "test",
    entries: [{ account: "nomba_balance", debit: 100000 }, { account: "sales_revenue", credit: 100000 }],
  });
  insertStatementLine({
    transaction_id: "nid-fee",
    match_key: "ezm-counter-2",
    transaction_type: "CREDIT",
    amount_kobo: 100000,
    fee_kobo: 500,
    time_updated: "2026-12-08T11:00:00",
  });

  const items = reconcile("2026-12-08");
  const item = items.find((i) => i.key === "ezm-counter-2");
  assert.equal(item?.category, "ADJUSTED");

  // Running the same day again doesn't double-book the fee.
  const again = reconcile("2026-12-08");
  assert.equal(again.find((i) => i.key === "ezm-counter-2")?.category, "MATCHED");
});

test("money Nomba moved that the ledger never heard of is STATEMENT_ONLY", () => {
  insertStatementLine({
    transaction_id: "nid-dashboard",
    match_key: "API-P2P-DASH-1",
    transaction_type: "DEBIT",
    amount_kobo: 300000,
    fee_kobo: 0,
    time_updated: "2026-12-08T12:00:00",
  });

  const items = reconcile("2026-12-08");
  const item = items.find((i) => i.key === "API-P2P-DASH-1");
  assert.equal(item?.category, "STATEMENT_ONLY");

  postCorrection("API-P2P-DASH-1", "operating_expenses", "Generator repair");
  const after = reconcile("2026-12-08");
  assert.equal(after.find((i) => i.key === "API-P2P-DASH-1")?.category, "MATCHED");
});

test("money the ledger moved that Nomba's statement never shows is LEDGER_ONLY", () => {
  // Insert directly, back-dated into the day under test (ledger_transactions is immutable,
  // and post() always stamps "now", which may not be the fixed date these tests use).
  const tx = db
    .prepare("INSERT INTO ledger_transactions (reference, description, created_at) VALUES (?, ?, ?)")
    .run("ezm-airtime-9:settled", "test", "2026-12-08 13:00:00");
  const insertEntry = db.prepare(
    "INSERT INTO ledger_entries (transaction_id, account_code, direction, amount_kobo) VALUES (?, ?, ?, ?)"
  );
  insertEntry.run(tx.lastInsertRowid, "bills_in_flight", "debit", 40000);
  insertEntry.run(tx.lastInsertRowid, "nomba_balance", "credit", 40000);

  const items = reconcile("2026-12-08");
  const item = items.find((i) => i.key === "ezm-airtime-9");
  assert.equal(item?.category, "LEDGER_ONLY");
});

test("the proof holds: Nomba minus the ledger equals every open item's difference", async () => {
  nomba.accounts.getParentBalance = (async () => ({
    amount: "0",
    currency: "NGN",
    timeCreated: "2026-12-08",
  })) as typeof nomba.accounts.getParentBalance;

  const proof = await proveBalance();
  const expectedDiff = proof.openItems.reduce((sum, i) => sum + (i.statement_kobo ?? 0) - (i.ledger_kobo ?? 0), 0);
  assert.equal(proof.explainedKobo, expectedDiff);
  assert.ok(proof.openItems.every((i) => i.category !== "MATCHED" && i.category !== "ADJUSTED"), "only open items count as explained");
});
