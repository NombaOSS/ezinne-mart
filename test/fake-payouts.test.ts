// Deep dive 1 and 2's payout guarantees, exercised through the real SDK against the fake Nomba
// (not by stubbing our own functions), so a change to the SDK's retry or outcome logic would
// show up here too.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
const { createDailyPayouts, resolvePayouts, sendPayout } = await import("../src/payouts.js");
const { ageOutPayout, assertBooksBalance, inFlight, owedToRider, payoutStatus, riderWithDelivery, startFakeNomba } = await import(
  "./helpers.js"
);
const { FakeNomba } = await import("./fake-nomba.js");

const TRANSFER = "/v2/transfers/bank";
let nomba: InstanceType<typeof FakeNomba>;
beforeEach(() => (nomba = startFakeNomba()));
afterEach(assertBooksBalance);

test("a normal payout pays the rider once", async () => {
  const { riderId, date, ref } = await riderWithDelivery(1500);
  createDailyPayouts(date);

  assert.equal(await sendPayout(ref), "SUCCESS");
  assert.equal(payoutStatus(ref), "SUCCESS");
  assert.equal(nomba.transfers.get(ref)!.amount, 1500);
  assert.equal(owedToRider(riderId), 0);
});

test("sending the same payout again does nothing", async () => {
  const { date, ref } = await riderWithDelivery();
  createDailyPayouts(date);
  await sendPayout(ref);

  assert.equal(await sendPayout(ref), null); // the claim fails: it's no longer CREATED
  createDailyPayouts(date); // and running the day again creates nothing new
  assert.equal(nomba.callsTo("POST", TRANSFER).length, 1);
});

test("a timeout is UNKNOWN, and the requery finds the money went out", async () => {
  const { riderId, date, ref } = await riderWithDelivery(2000);
  createDailyPayouts(date);
  nomba.failNext(TRANSFER, "timeout"); // Nomba sends the money; the answer is lost

  assert.equal(await sendPayout(ref), "UNKNOWN");
  const before = inFlight();
  assert.ok(before >= 2000_00, "on its way, not settled, until we know");

  await resolvePayouts();
  assert.equal(payoutStatus(ref), "SUCCESS");
  assert.equal(inFlight(), before - 2000_00);
  assert.equal(owedToRider(riderId), 0);

  await resolvePayouts(); // running it again changes nothing
  assert.equal(nomba.callsTo("POST", TRANSFER).length, 1, "the rider was paid exactly once");
});

test("a request that never arrived is resent with the same reference, but only after a wait", async () => {
  const { riderId, date, ref } = await riderWithDelivery();
  createDailyPayouts(date);
  nomba.failNext(TRANSFER, "lost");

  assert.equal(await sendPayout(ref), "UNKNOWN");

  await resolvePayouts(); // Nomba has no record, but it's too soon to be sure
  assert.equal(nomba.callsTo("POST", TRANSFER).length, 1);

  ageOutPayout(ref, 6);
  await resolvePayouts();
  const sends = nomba.callsTo("POST", TRANSFER);
  assert.equal(sends.length, 2);
  assert.equal(sends[1]!.body!.merchantTxRef, ref, "same reference, so Nomba can't pay twice");
  assert.equal(payoutStatus(ref), "SUCCESS");
  assert.equal(owedToRider(riderId), 0);
});

test("a duplicate rejection is UNKNOWN, not FAILED", async () => {
  const { riderId, date, ref } = await riderWithDelivery(1200);
  createDailyPayouts(date);
  nomba.failNext(TRANSFER, "timeout"); // Nomba has the transfer; we don't know that
  await sendPayout(ref);

  // The payout gets sent again with the same reference (a bug, or someone fixing it by hand).
  db.prepare("UPDATE payouts SET status = 'CREATED' WHERE merchant_tx_ref = ?").run(ref);
  assert.equal(await sendPayout(ref), "UNKNOWN");
  assert.equal(payoutStatus(ref), "UNKNOWN", "not FAILED, so nothing reissues it");
  assert.equal(owedToRider(riderId), 0, "and the money wasn't put back as owed");

  await resolvePayouts();
  assert.equal(payoutStatus(ref), "SUCCESS");
  assert.equal(nomba.transfers.size, 1);
});

test("processing, then refunded: the rider is owed again", async () => {
  const { riderId, date, ref } = await riderWithDelivery(1800);
  createDailyPayouts(date);
  nomba.failNext(TRANSFER, "processing");

  assert.equal(await sendPayout(ref), "PENDING");

  await resolvePayouts();
  assert.equal(payoutStatus(ref), "PENDING", "PENDING_BILLING is not an answer yet");

  nomba.settle(ref, "REFUND"); // the receiving bank sent it back
  await resolvePayouts();
  assert.equal(payoutStatus(ref), "REFUNDED");
  assert.equal(owedToRider(riderId), 1800_00);
});

test("a 429 is retried by the SDK and pays once", async () => {
  const { date, ref } = await riderWithDelivery();
  createDailyPayouts(date);
  nomba.failNext(TRANSFER, 429);

  assert.equal(await sendPayout(ref), "SUCCESS");
  assert.equal(nomba.callsTo("POST", TRANSFER).length, 2, "one rate-limited attempt, one real one");
  assert.equal(nomba.transfers.size, 1);
});

test("a 500 is UNKNOWN: the SDK doesn't guess on money", async () => {
  const { date, ref } = await riderWithDelivery();
  createDailyPayouts(date);
  nomba.failNext(TRANSFER, 500);

  assert.equal(await sendPayout(ref), "UNKNOWN");
  assert.equal(nomba.callsTo("POST", TRANSFER).length, 1, "no automatic retry of a transfer");
});
