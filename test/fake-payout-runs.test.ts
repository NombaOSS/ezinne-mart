// Deep dive 8's payout runs (approval, the bank circuit breaker, release/reissue), exercised
// through the real SDK against the fake Nomba, the way fake-payouts.test.ts exercises payouts.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
const { balanceOf, post } = await import("../src/ledger.js");
const { recordDelivery } = await import("../src/payouts.js");
const { approveRun, executeRun, prepareRun, releasePayout, reissuePayout } = await import("../src/payout-runs.js");
const { assertBooksBalance, startFakeNomba } = await import("./helpers.js");
const { FakeNomba } = await import("./fake-nomba.js");

// Give the Nomba account plenty of money to pay riders from.
post({ reference: "seed", description: "test", entries: [{ account: "nomba_balance", debit: 10_000_000_00 }, { account: "sales_revenue", credit: 10_000_000_00 }] });

const LOOKUP = "/v1/transfers/bank/lookup";
const TRANSFER = "/v2/transfers/bank";
let nomba: InstanceType<typeof FakeNomba>;
beforeEach(() => (nomba = startFakeNomba()));
afterEach(assertBooksBalance);

// The fake's bank lookup always confirms "RIDER <last 4 digits> OKAFOR" for a 10-digit account
// number; that normalizes (letters only, sorted) to the same "OKAFOR RIDER" every time, which is
// what this name also normalizes to - so, by default, every rider's name checks out.
function addRider(accountNumber: string, bankCode = "058", accountName = "Okafor Rider"): number {
  const { lastInsertRowid } = db
    .prepare("INSERT INTO riders (name, account_number, bank_code, account_name) VALUES (?, ?, ?, ?)")
    .run(`Rider ${accountNumber}`, accountNumber, bankCode, accountName);
  return Number(lastInsertRowid);
}

test("a run over the auto-approve limit needs a second person, who can't be the preparer", () => {
  const rider = addRider("0000000001");
  recordDelivery({ riderId: rider, feeNaira: 600_000, date: "2026-12-07" });

  const run = prepareRun("2026-12-07", "ada");
  assert.equal(run.status, "AWAITING_APPROVAL");
  assert.throws(() => approveRun("2026-12-07", "ada"), /can't approve it/);
  approveRun("2026-12-07", "tunde");

  const after = db.prepare("SELECT status FROM payout_runs WHERE run_date = ?").get("2026-12-07") as { status: string };
  assert.equal(after.status, "APPROVED");
});

test("a small run approves itself", () => {
  const rider = addRider("0000000002");
  recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-08" });

  const run = prepareRun("2026-12-08", "ada");
  assert.equal(run.status, "APPROVED");
});

test("executeRun pays the smallest payouts first and holds the rest as INSUFFICIENT_FUNDS", async () => {
  const r1 = addRider("1111111111");
  const r2 = addRider("2222222222");
  recordDelivery({ riderId: r1, feeNaira: 2_000, date: "2026-12-09" });
  recordDelivery({ riderId: r2, feeNaira: 100_000, date: "2026-12-09" });
  prepareRun("2026-12-09", "ada");

  // ₦25,000 live, minus the ₦20,000 reserve, leaves ₦5,000: enough for the ₦2,000 payout, not the ₦100,000 one.
  nomba.balanceNaira = 25_000;

  const summary = await executeRun("2026-12-09");
  assert.equal(summary.SUCCESS?.count, 1, "only the smaller payout fit after the reserve");
  assert.equal(summary["HELD (INSUFFICIENT_FUNDS)"]?.count, 1);
});

test("a name mismatch holds the payout instead of sending it", async () => {
  const rider = addRider("3333333333", "058", "Somebody Else");
  recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-10" });
  prepareRun("2026-12-10", "ada");

  const summary = await executeRun("2026-12-10");
  assert.ok(Object.keys(summary).some((k) => k.startsWith("HELD (NAME_MISMATCH")));
});

test("the breaker stops hammering a bank after 3 failures in a row, instead of trying every rider", async () => {
  const riderCount = 20;
  for (let i = 0; i < riderCount; i++) {
    const rider = addRider(`40000000${String(i).padStart(2, "0")}`, "999");
    recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-11" });
  }
  prepareRun("2026-12-11", "ada");

  // A 5xx, not a 4xx: this must look like the bank itself being down, not one rider's bad
  // account data or our own request being rejected, or the breaker should not trip on it. Every
  // lookup fails, so the outcome doesn't depend on which riders the worker pool happens to reach
  // before the breaker trips.
  for (let i = 0; i < riderCount; i++) nomba.failNext(LOOKUP, 500);

  const summary = await executeRun("2026-12-11");
  const lookups = nomba.callsTo("POST", LOOKUP).length;
  assert.ok(lookups < riderCount, `the breaker should stop well before all ${riderCount} riders are attempted, but it tried ${lookups} times`);
  const paused = Object.entries(summary).find(([k]) => k.startsWith("HELD (BANK_PAUSED"));
  assert.ok(paused, "at least one payout was held as bank-paused after the breaker tripped");
});

test("release lets a held payout go out again; reissue is only for FAILED or REFUNDED payouts", async () => {
  const rider = addRider("5555555555", "058", "Somebody Else");
  recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-12" });
  prepareRun("2026-12-12", "ada");

  await executeRun("2026-12-12");
  const ref = `ezm-payout-r${rider}-2026-12-12`;
  await assert.rejects(() => reissuePayout(ref), /only FAILED or REFUNDED/);

  // Someone checks the rider's bank details and fixes our record of their name.
  db.prepare("UPDATE riders SET account_name = ? WHERE id = ?").run("Okafor Rider", rider);
  releasePayout(ref); // reopens the run (SENT -> APPROVED) so execute can send it again
  const summary = await executeRun("2026-12-12");
  assert.equal(summary.SUCCESS?.count, 1);
});

test("a rejected payout moves money back to rider_payable, and reissuing it books the resend", async () => {
  // payouts_in_flight is shared across every rider and every test in this file, so it's compared
  // by how much it moves, not by an absolute value; rider_payable:<rider> is this rider's alone.
  const inFlight = () => balanceOf("payouts_in_flight");
  const baseline = inFlight();

  const rider = addRider("6666666666");
  recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-13" });
  prepareRun("2026-12-13", "ada");
  const ref = `ezm-payout-r${rider}-2026-12-13`;

  assert.equal(balanceOf(`rider_payable:${rider}`), 0, "owed money is 'in flight' as soon as the payout is created");
  assert.equal(inFlight(), baseline + 270000);

  nomba.failNext(TRANSFER, 400); // rejected outright, not a duplicate: a genuine first-attempt FAILED

  await executeRun("2026-12-13");
  const payout = db.prepare("SELECT status FROM payouts WHERE merchant_tx_ref = ?").get(ref) as { status: string };
  assert.equal(payout.status, "FAILED");
  assert.equal(balanceOf(`rider_payable:${rider}`), 270000, "payoutRejected moved it back to owed");
  assert.equal(inFlight(), baseline, "nothing of this payout is in flight any more");

  // Reissuing requeries Nomba first; a confirmed 404 means it's safe (nothing was ever sent) -
  // and the fake genuinely never recorded a transfer for a reference it rejected outright.
  const newRef = await reissuePayout(ref);
  assert.equal(balanceOf(`rider_payable:${rider}`), 0, "the reissue is booked as sent too, same as the original creation");
  assert.equal(inFlight(), baseline + 270000);

  const delivery = db.prepare("SELECT payout_ref FROM deliveries WHERE rider_id = ? AND delivered_on = ?").get(rider, "2026-12-13") as {
    payout_ref: string;
  };
  assert.equal(delivery.payout_ref, newRef, "the delivery now points at the reissued payout, not the failed one");

  const summary = await executeRun("2026-12-13");
  assert.equal(summary.SUCCESS?.count, 1);
  assert.equal(balanceOf(`rider_payable:${rider}`), 0);
  assert.equal(inFlight(), baseline, "fully settled: nothing left in flight");
});

test("reissuing a FAILED payout refuses when Nomba's own record says it actually succeeded", async () => {
  const rider = addRider("7777777777");
  recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-14" });
  prepareRun("2026-12-14", "ada");
  const ref = `ezm-payout-r${rider}-2026-12-14`;

  nomba.failNext(TRANSFER, 400);
  await executeRun("2026-12-14");

  // A resend's rejection doesn't mean the very first attempt never landed - here, Nomba's own
  // record (set up directly, the way a human checking the dashboard would discover it) says it
  // actually went through.
  nomba.transfers.set(ref, { id: "ext-1", status: "SUCCESS", amount: 2700, fee: 0, meta: { merchantTxRef: ref }, timeCreated: new Date().toISOString() });
  await assert.rejects(() => reissuePayout(ref), /Nomba shows SUCCESS/);
});

test("the breaker also trips on UNKNOWN transfer outcomes, not only outright rejections", async () => {
  const riderCount = 20;
  for (let i = 0; i < riderCount; i++) {
    const rider = addRider(`80000000${String(i).padStart(2, "0")}`, "999");
    recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-15" });
  }
  prepareRun("2026-12-15", "ada");

  // No answer at all - a timeout - comes back as UNKNOWN, the typical sign of a bank actually
  // being down, same as an outright rejection. Every transfer times out, same reasoning as above.
  for (let i = 0; i < riderCount; i++) nomba.failNext(TRANSFER, "timeout");

  const summary = await executeRun("2026-12-15");
  const transfers = nomba.callsTo("POST", TRANSFER).length;
  assert.ok(transfers < riderCount, `the breaker should stop well before all ${riderCount} riders, but it tried ${transfers} times`);
  assert.ok(Object.keys(summary).some((k) => k.startsWith("HELD (BANK_PAUSED")));
});

test("executing a run that grew after approval is refused until it's re-prepared and re-approved", async () => {
  const rider = addRider("9999999999");
  recordDelivery({ riderId: rider, feeNaira: 2_700, date: "2026-12-16" });
  const run = prepareRun("2026-12-16", "ada");
  assert.equal(run.status, "APPROVED", "small run, auto-approved");

  // More deliveries for a new rider land on the same date before the run executes.
  const latecomer = addRider("8888888888");
  recordDelivery({ riderId: latecomer, feeNaira: 50_000, date: "2026-12-16" });
  prepareRun("2026-12-16", "ada"); // tags the new payout onto the same run_date; total_kobo is unchanged

  await assert.rejects(() => executeRun("2026-12-16"), /grew from/);
});
