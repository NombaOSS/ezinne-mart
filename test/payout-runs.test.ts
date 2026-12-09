import assert from "node:assert/strict";
import { test } from "node:test";
import { NombaError } from "@nomba/node-sdk";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
const { balanceOf, post } = await import("../src/ledger.js");
const { nomba } = await import("../src/nomba.js");
const { recordDelivery } = await import("../src/payouts.js");
const { approveRun, executeRun, prepareRun, releasePayout, reissuePayout, summarize } = await import("../src/payout-runs.js");

// Give the Nomba account plenty of money to pay riders from.
post({ reference: "seed", description: "test", entries: [{ account: "nomba_balance", debit: 10_000_000_00 }, { account: "sales_revenue", credit: 10_000_000_00 }] });

// Every test stubs out whichever nomba.* methods it needs; restore the originals afterwards so
// one test's stub can never leak into the next.
const originalNomba = {
  getParentBalance: nomba.accounts.getParentBalance,
  lookupBankAccount: nomba.transfers.lookupBankAccount,
  bankTransfer: nomba.transfers.bankTransfer,
  fetchParentTransaction: nomba.requery.fetchParentTransaction,
};
test.afterEach(() => {
  nomba.accounts.getParentBalance = originalNomba.getParentBalance;
  nomba.transfers.lookupBankAccount = originalNomba.lookupBankAccount;
  nomba.transfers.bankTransfer = originalNomba.bankTransfer;
  nomba.requery.fetchParentTransaction = originalNomba.fetchParentTransaction;
});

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
    // A 5xx, not a 4xx: this must look like the bank itself being down, not one rider's bad
    // account data or our own request being rejected, or the breaker should not trip on it.
    throw new NombaError(503, "LOOKUP_FAILED", "Bank unavailable");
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
  await assert.rejects(() => reissuePayout(ref), /only FAILED or REFUNDED/);

  stubHappyPath();
  releasePayout(ref); // reopens the run (SENT -> APPROVED) so execute can send it again
  const summary = await executeRun("2026-12-12");
  assert.equal(summary.SUCCESS?.count, 1);
});

test("a rejected payout moves money back to rider_payable, and reissuing it books the resend", async () => {
  // payouts_in_flight is shared across every rider and every test in this file, so it's compared
  // by how much it moves, not by an absolute value; rider_payable:<rider> is this rider's alone.
  const inFlight = () => balanceOf("payouts_in_flight");
  const baseline = inFlight();

  const rider = addRider("Rider E", "6666666666", "058", "Rider E");
  recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-13" });
  prepareRun("2026-12-13", "ada");
  const ref = `ezm-payout-r${rider}-2026-12-13`;

  assert.equal(balanceOf(`rider_payable:${rider}`), 0, "owed money is 'in flight' as soon as the payout is created");
  assert.equal(inFlight(), baseline + 270000);

  nomba.accounts.getParentBalance = (async () => ({ amount: "1000000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getParentBalance;
  nomba.transfers.lookupBankAccount = (async () => ({ accountNumber: "6666666666", accountName: "Rider E" })) as typeof nomba.transfers.lookupBankAccount;
  nomba.transfers.bankTransfer = (async (_params: unknown, options: { onFailed?: (o: { error: { description?: string } }) => unknown }) =>
    options.onFailed?.({ error: { description: "Invalid account" } })) as typeof nomba.transfers.bankTransfer;

  await executeRun("2026-12-13");
  const payout = db.prepare("SELECT status FROM payouts WHERE merchant_tx_ref = ?").get(ref) as { status: string };
  assert.equal(payout.status, "FAILED");
  assert.equal(balanceOf(`rider_payable:${rider}`), 270000, "payoutRejected moved it back to owed");
  assert.equal(inFlight(), baseline, "nothing of this payout is in flight any more");

  // Reissuing requeries Nomba first; a confirmed 404 means it's safe (nothing was ever sent).
  nomba.requery.fetchParentTransaction = (async () => {
    throw new NombaError(404, "NOT_FOUND", "no such transaction");
  }) as typeof nomba.requery.fetchParentTransaction;

  const newRef = await reissuePayout(ref);
  assert.equal(balanceOf(`rider_payable:${rider}`), 0, "the reissue is booked as sent too, same as the original creation");
  assert.equal(inFlight(), baseline + 270000);

  const delivery = db.prepare("SELECT payout_ref FROM deliveries WHERE rider_id = ? AND delivered_on = ?").get(rider, "2026-12-13") as {
    payout_ref: string;
  };
  assert.equal(delivery.payout_ref, newRef, "the delivery now points at the reissued payout, not the failed one");

  stubHappyPath();
  const summary = await executeRun("2026-12-13");
  assert.equal(summary.SUCCESS?.count, 1);
  assert.equal(balanceOf(`rider_payable:${rider}`), 0);
  assert.equal(inFlight(), baseline, "fully settled: nothing left in flight");
});

test("reissuing a FAILED payout refuses when Nomba's own record says it actually succeeded", async () => {
  const rider = addRider("Rider F", "7777777777", "058", "Rider F");
  recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-14" });
  prepareRun("2026-12-14", "ada");
  const ref = `ezm-payout-r${rider}-2026-12-14`;

  nomba.accounts.getParentBalance = (async () => ({ amount: "1000000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getParentBalance;
  nomba.transfers.lookupBankAccount = (async () => ({ accountNumber: "7777777777", accountName: "Rider F" })) as typeof nomba.transfers.lookupBankAccount;
  nomba.transfers.bankTransfer = (async (_params: unknown, options: { onFailed?: (o: { error: { description?: string } }) => unknown }) =>
    options.onFailed?.({ error: { description: "Rejected" } })) as typeof nomba.transfers.bankTransfer;
  await executeRun("2026-12-14");

  // A resend's rejection doesn't mean the very first attempt never landed - Nomba's own record
  // says it did.
  nomba.requery.fetchParentTransaction = (async () => ({ status: "SUCCESS" })) as unknown as typeof nomba.requery.fetchParentTransaction;
  await assert.rejects(() => reissuePayout(ref), /Nomba shows SUCCESS/);
});

test("the breaker also trips on UNKNOWN transfer outcomes, not only outright rejections", async () => {
  const riderCount = 20;
  for (let i = 0; i < riderCount; i++) {
    const rider = addRider(`Rider timeout-${i}`, `80000000${String(i).padStart(2, "0")}`, "999", `Rider timeout-${i}`);
    recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-15" });
  }
  prepareRun("2026-12-15", "ada");

  nomba.accounts.getParentBalance = (async () => ({ amount: "1000000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getParentBalance;
  nomba.transfers.lookupBankAccount = (async ({ accountNumber }: { accountNumber: string }) => {
    const matching = db.prepare("SELECT account_name FROM riders WHERE account_number = ?").get(accountNumber) as
      | { account_name: string }
      | undefined;
    return { accountNumber, accountName: matching?.account_name ?? "" };
  }) as typeof nomba.transfers.lookupBankAccount;
  let transfers = 0;
  nomba.transfers.bankTransfer = (async (_params: unknown, options: { onPending?: (o: { cause?: unknown }) => unknown }) => {
    transfers++;
    // No answer at all - a timeout - comes back as UNKNOWN, the typical sign of a bank actually
    // being down, same as an outright rejection.
    return options.onPending?.({ cause: new Error("timeout") });
  }) as typeof nomba.transfers.bankTransfer;

  const summary = await executeRun("2026-12-15");
  assert.ok(transfers < riderCount, `the breaker should stop well before all ${riderCount} riders, but it tried ${transfers} times`);
  assert.ok(Object.keys(summary).some((k) => k.startsWith("HELD (BANK_PAUSED")));
});

test("executing a run that grew after approval is refused until it's re-prepared and re-approved", async () => {
  const rider = addRider("Rider G", "9999999999", "058", "Rider G");
  recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-16" });
  const run = prepareRun("2026-12-16", "ada");
  assert.equal(run.status, "APPROVED", "small run, auto-approved");

  // More deliveries for a new rider land on the same date before the run executes.
  const latecomer = addRider("Rider H", "8888888888", "058", "Rider H");
  recordDelivery({ riderId: latecomer, feeNaira: 50_000, date: "2026-12-16" });
  prepareRun("2026-12-16", "ada"); // tags the new payout onto the same run_date; total_kobo is unchanged

  stubHappyPath();
  await assert.rejects(() => executeRun("2026-12-16"), /grew from/);
});
