import assert from "node:assert/strict";
import { test } from "node:test";
import { NombaError } from "@nomba/node-sdk";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
const { post } = await import("../src/ledger.js");
const { nomba } = await import("../src/nomba.js");
const { recordDelivery } = await import("../src/payouts.js");
const { approveRun, executeRun, prepareRun, releasePayout, reissuePayout, summarize } = await import("../src/payout-runs.js");

// Give the Nomba account plenty of money to pay riders from.
post({ reference: "seed", description: "test", entries: [{ account: "nomba_balance", debit: 10_000_000_00 }, { account: "sales_revenue", credit: 10_000_000_00 }] });

function addRider(name: string, accountNumber: string, bankCode: string, accountName: string) {
  const { lastInsertRowid } = db
    .prepare("INSERT INTO riders (name, account_number, bank_code, account_name) VALUES (?, ?, ?, ?)")
    .run(name, accountNumber, bankCode, accountName);
  return Number(lastInsertRowid);
}

function stubHappyPath() {
  nomba.accounts.getParentBalance = (async () => ({ amount: "1000000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getParentBalance;
  nomba.transfers.lookupBankAccount = (async ({ accountNumber }: { accountNumber: string }) => {
    const matching = db.prepare("SELECT account_name FROM riders WHERE account_number = ?").get(accountNumber) as
      | { account_name: string }
      | undefined;
    return { accountNumber, accountName: matching?.account_name ?? "Someone Else" };
  }) as typeof nomba.transfers.lookupBankAccount;
  nomba.transfers.bankTransfer = (async (_params: unknown, options: { onSuccess?: (data: unknown) => unknown }) =>
    options.onSuccess?.({ status: "SUCCESS" })) as typeof nomba.transfers.bankTransfer;
}

test("a run over the auto-approve limit needs a second person, who can't be the preparer", () => {
  const rider = addRider("Tunde", "0000000001", "058", "Tunde Okafor");
  recordDelivery({ riderId: rider, feeNaira: 600_000, date: "2026-12-07" });

  const run = prepareRun("2026-12-07", "ada");
  assert.equal(run.status, "AWAITING_APPROVAL");
  assert.throws(() => approveRun("2026-12-07", "ada"), /can't approve it/);
  approveRun("2026-12-07", "tunde");

  const after = db.prepare("SELECT status FROM payout_runs WHERE run_date = ?").get("2026-12-07") as { status: string };
  assert.equal(after.status, "APPROVED");
});

test("a small run approves itself", () => {
  const rider = addRider("Chidi", "0000000002", "058", "Chidi Eze");
  recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-08" });

  const run = prepareRun("2026-12-08", "ada");
  assert.equal(run.status, "APPROVED");
});

test("executeRun pays the smallest payouts first and holds the rest as INSUFFICIENT_FUNDS", async () => {
  const r1 = addRider("Rider A", "1111111111", "058", "Rider A");
  const r2 = addRider("Rider B", "2222222222", "058", "Rider B");
  recordDelivery({ riderId: r1, feeNaira: 2_000, date: "2026-12-09" });
  recordDelivery({ riderId: r2, feeNaira: 100_000, date: "2026-12-09" });
  prepareRun("2026-12-09", "ada");

  // ₦25,000 live, minus the ₦20,000 reserve, leaves ₦5,000: enough for the ₦2,000 payout, not the ₦100,000 one.
  nomba.accounts.getParentBalance = (async () => ({ amount: "25000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getParentBalance;
  nomba.transfers.lookupBankAccount = (async ({ accountNumber }: { accountNumber: string }) => {
    const matching = db.prepare("SELECT account_name FROM riders WHERE account_number = ?").get(accountNumber) as
      | { account_name: string }
      | undefined;
    return { accountNumber, accountName: matching?.account_name ?? "" };
  }) as typeof nomba.transfers.lookupBankAccount;
  nomba.transfers.bankTransfer = (async (_params: unknown, options: { onSuccess?: (data: unknown) => unknown }) =>
    options.onSuccess?.({ status: "SUCCESS" })) as typeof nomba.transfers.bankTransfer;

  const summary = await executeRun("2026-12-09");
  assert.equal(summary.SUCCESS?.count, 1, "only the smaller payout fit after the reserve");
  assert.equal(summary["HELD (INSUFFICIENT_FUNDS)"]?.count, 1);
});

test("a name mismatch holds the payout instead of sending it", async () => {
  const rider = addRider("Rider C", "3333333333", "058", "Rider C");
  recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-10" });
  prepareRun("2026-12-10", "ada");

  nomba.accounts.getParentBalance = (async () => ({ amount: "1000000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getParentBalance;
  nomba.transfers.lookupBankAccount = (async () => ({ accountNumber: "3333333333", accountName: "Somebody Else" })) as typeof nomba.transfers.lookupBankAccount;

  const summary = await executeRun("2026-12-10");
  assert.ok(Object.keys(summary).some((k) => k.startsWith("HELD (NAME_MISMATCH")));
});

test("the breaker stops hammering a bank after 3 failures in a row, instead of trying every rider", async () => {
  const riderCount = 20;
  for (let i = 0; i < riderCount; i++) {
    const rider = addRider(`Rider bank-${i}`, `40000000${String(i).padStart(2, "0")}`, "999", `Rider bank-${i}`);
    recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-11" });
  }
  prepareRun("2026-12-11", "ada");

  nomba.accounts.getParentBalance = (async () => ({ amount: "1000000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getParentBalance;
  let lookups = 0;
  nomba.transfers.lookupBankAccount = (async () => {
    lookups++;
    throw new NombaError(400, "LOOKUP_FAILED", "Bank unavailable");
  }) as typeof nomba.transfers.lookupBankAccount;

  const summary = await executeRun("2026-12-11");
  assert.ok(lookups < riderCount, `the breaker should stop well before all ${riderCount} riders are attempted, but it tried ${lookups} times`);
  const paused = Object.entries(summary).find(([k]) => k.startsWith("HELD (BANK_PAUSED"));
  assert.ok(paused, "at least one payout was held as bank-paused after the breaker tripped");
});

test("release lets a held payout go out again; reissue is only for FAILED or REFUNDED payouts", async () => {
  const rider = addRider("Rider D", "5555555555", "058", "Rider D");
  recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-12" });
  prepareRun("2026-12-12", "ada");

  nomba.accounts.getParentBalance = (async () => ({ amount: "1000000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getParentBalance;
  nomba.transfers.lookupBankAccount = (async () => ({ accountNumber: "5555555555", accountName: "Somebody Else" })) as typeof nomba.transfers.lookupBankAccount;

  await executeRun("2026-12-12");
  const ref = `ezm-payout-r${rider}-2026-12-12`;
  assert.throws(() => reissuePayout(ref), /only FAILED or REFUNDED/);

  stubHappyPath();
  releasePayout(ref); // reopens the run (SENT -> APPROVED) so execute can send it again
  const summary = await executeRun("2026-12-12");
  assert.equal(summary.SUCCESS?.count, 1);
});
