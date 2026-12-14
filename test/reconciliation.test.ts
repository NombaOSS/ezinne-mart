import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
await import("../src/orders.js");
await import("../src/payouts.js");
await import("../src/bills.js");
await import("../src/counter.js");
const { post } = await import("../src/ledger.js");
const { cashEffect, postCorrection, proveBalance, reconcile } = await import("../src/reconciliation.js");
const { startFakeNomba } = await import("./helpers.js");

beforeEach(() => startFakeNomba());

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
  assert.equal(cashEffect({ transaction_type: "CREDIT", status: "SUCCESS", amount_kobo: 10000, fee_kobo: 50 }), 9950);
  assert.equal(cashEffect({ transaction_type: "DEBIT", status: "SUCCESS", amount_kobo: 10000, fee_kobo: 50 }), -10050);
});

test("cashEffect is zero for a line that was never actually settled", () => {
  for (const status of ["PENDING_BILLING", "CANCELLED", "PAYMENT_FAILED", "REVERSED_BY_VENDOR"]) {
    assert.equal(cashEffect({ transaction_type: "CREDIT", status, amount_kobo: 10000, fee_kobo: 50 }), 0, status);
  }
  assert.equal(cashEffect({ transaction_type: "CREDIT", status: "REFUND", amount_kobo: 10000, fee_kobo: 0 }), 10000);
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

test("postCorrection refuses a key that's still in flight, so it can't be booked twice", () => {
  db.prepare("INSERT INTO riders (name, account_number, bank_code, account_name) VALUES ('Tunde', '001', '058', 'Tunde Bello')").run();
  db.prepare(
    "INSERT INTO payouts (merchant_tx_ref, rider_id, amount_kobo, status) VALUES ('ezm-payout-r1-2026-12-08', 1, 50000, 'SENDING')"
  ).run();

  assert.throws(() => postCorrection("ezm-payout-r1-2026-12-08", "operating_expenses", "Looked fine at a glance"), /in flight/);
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
  // Compute the two sides independently of proveBalance(), straight from the tables it reads, so
  // this isn't just proveBalance's own formula checked against itself.
  const ledgerKobo = db
    .prepare(
      `SELECT COALESCE(SUM(CASE e.direction WHEN 'debit' THEN e.amount_kobo ELSE -e.amount_kobo END), 0) AS kobo
       FROM ledger_entries e WHERE e.account_code = 'nomba_balance'`
    )
    .get() as { kobo: number };
  const openDiff = db
    .prepare(
      `SELECT COALESCE(SUM(COALESCE(statement_kobo, 0) - COALESCE(ledger_kobo, 0)), 0) AS diff
       FROM recon_items r WHERE category NOT IN ('MATCHED', 'ADJUSTED')
       AND run_date = (SELECT MAX(run_date) FROM recon_items r2 WHERE r2.match_key = r.match_key)`
    )
    .get() as { diff: number };

  // Pick a Nomba balance that is exactly the ledger's balance plus every open item's diff - the
  // only value for which the proof should actually hold. Give it the latest time_updated of any
  // statement line inserted so far, so proveBalance's "most recent wallet balance" picks it up.
  const nombaKobo = ledgerKobo.kobo + openDiff.diff;
  insertStatementLine({
    transaction_id: "nid-proof-balance",
    match_key: "ezm-proof-balance",
    wallet_balance_kobo: nombaKobo,
    time_updated: "2026-12-31T23:59:59",
  });

  const proof = await proveBalance();
  assert.equal(proof.nombaKobo, nombaKobo);
  assert.equal(proof.differenceKobo, openDiff.diff, "the difference from Nomba must equal the open items' total diff");
  assert.equal(proof.differenceKobo, proof.explainedKobo, "every naira of difference must be explained by an open item");
  assert.ok(proof.openItems.every((i) => i.category !== "MATCHED" && i.category !== "ADJUSTED"), "only open items count as explained");
});

test("the proof fails loudly when Nomba's balance doesn't match what the open items explain", async () => {
  insertStatementLine({
    transaction_id: "nid-proof-mismatch",
    match_key: "ezm-proof-mismatch",
    wallet_balance_kobo: 99999999,
    time_updated: "2027-01-01T00:00:00",
  });

  const proof = await proveBalance();
  assert.notEqual(proof.differenceKobo, proof.explainedKobo, "an arbitrary real balance should not coincidentally match");
});

test("the proof refuses to run before any statement has been imported", async () => {
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM nomba_statement");
    await assert.rejects(() => proveBalance(), /No imported statement line carries a wallet balance yet/);
  } finally {
    db.exec("ROLLBACK");
  }
});
