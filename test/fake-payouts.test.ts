// Deep dive 1 and 2's payout guarantees, exercised through the real SDK against the fake Nomba
// (not by stubbing our own functions), so a change to the SDK's retry or outcome logic would
// show up here too.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { TokenError } from "@nomba/node-sdk";

process.env.DATABASE_PATH = ":memory:";
const { db, row } = await import("../src/db.js");
const { addRider, createDailyPayouts, resolvePayouts, sendPayout } = await import("../src/payouts.js");
const { ageOutPayout, assertBooksBalance, inFlight, owedToRider, payoutStatus, riderWithDelivery, startFakeNomba } = await import(
  "./helpers.js"
);
const { FakeNomba } = await import("./fake-nomba.js");
const { nomba: client } = await import("../src/nomba.js");

const TRANSFER = "/v2/transfers/bank";
const LOOKUP = "/v1/transfers/bank/lookup";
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

test("creating the day's payouts twice creates nothing the second time", async () => {
  const { date, ref } = await riderWithDelivery();
  assert.deepEqual(createDailyPayouts(date), [ref]);
  assert.deepEqual(createDailyPayouts(date), []);
});

test("two workers racing the same payout: only one sends", async () => {
  const { date, ref } = await riderWithDelivery();
  createDailyPayouts(date);
  const [first, second] = await Promise.all([sendPayout(ref), sendPayout(ref)]);
  assert.ok((first === "SUCCESS" && second === null) || (first === null && second === "SUCCESS"));
  assert.equal(nomba.callsTo("POST", TRANSFER).length, 1);
});

test("the claim is a real compare-and-set: only one of two concurrent attempts can ever win", () => {
  // sendPayout()'s whole safety rests on this one UPDATE ... WHERE being atomic. Promise.all above
  // can't actually prove that (sendPayout claims before its first await, so the two calls just
  // run one after another in this single-threaded process; a naive check-then-act would pass
  // the same way). Exercise the primitive itself twice against the same row instead.
  db.prepare(
    "INSERT INTO payouts (merchant_tx_ref, rider_id, amount_kobo, status) VALUES ('ezm-payout-cas-test', 1, 10000, 'CREATED')"
  ).run();
  const claim = () =>
    db
      .prepare(
        `UPDATE payouts SET status = 'SENDING', attempts = attempts + 1, updated_at = datetime('now')
         WHERE merchant_tx_ref = 'ezm-payout-cas-test' AND status = 'CREATED' AND attempts < 3`
      )
      .run();

  const [a, b] = [claim(), claim()];
  assert.ok((a.changes === 1 && b.changes === 0) || (a.changes === 0 && b.changes === 1), "exactly one claim succeeds");
  db.prepare("DELETE FROM payouts WHERE merchant_tx_ref = 'ezm-payout-cas-test'").run();
});

test("a late delivery after the day's payout already started moving rolls into a new payout", async () => {
  const { riderId, date, ref } = await riderWithDelivery(800);
  createDailyPayouts(date);
  db.prepare("UPDATE payouts SET status = 'SENDING' WHERE merchant_tx_ref = ?").run(ref);

  // A delivery for the same day inserted after the payout was already created and started
  // moving: must not be silently dropped with payout_ref left NULL forever.
  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (?, 30000, ?)").run(riderId, date);
  const created = createDailyPayouts(date);

  assert.equal(created.length, 1);
  assert.notEqual(created[0], ref, "a new reference, not the one already sending");
  const late = row<{ payout_ref: string }>(
    db.prepare("SELECT payout_ref FROM deliveries WHERE delivered_on = ? AND fee_kobo = 30000").get(date)
  );
  assert.equal(late.payout_ref, created[0]!);
});

test("a late delivery before the day's payout is sent folds into the same payout", async () => {
  const { riderId, date, ref } = await riderWithDelivery(700);
  createDailyPayouts(date);

  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (?, 15000, ?)").run(riderId, date);
  const created = createDailyPayouts(date);

  assert.deepEqual(created, [], "no new payout: still CREATED, so the late delivery folds in");
  const payout = row<{ amount_kobo: number }>(db.prepare("SELECT amount_kobo FROM payouts WHERE merchant_tx_ref = ?").get(ref));
  assert.equal(payout.amount_kobo, 85000);
});

test("addRider refuses a lookup with no confirmed account name", async () => {
  await riderWithDelivery(); // warm up this fake's token first, so the queued fault below hits
  // the real lookup call, not a stale-token 401 the SDK retries transparently.
  nomba.failNext(LOOKUP, "no_name");
  await assert.rejects(() => addRider({ name: "New Rider", accountNumber: "0000000000", bankCode: "000" }));
});

test("a status stuck at PAYMENT_FAILED on every requery is eventually escalated, not requeried forever", async () => {
  const { date, ref } = await riderWithDelivery(400);
  createDailyPayouts(date);
  nomba.failNext(TRANSFER, "processing");
  assert.equal(await sendPayout(ref), "PENDING");

  // Three checks in a row come back stuck at PAYMENT_FAILED: escalate instead of requerying forever.
  for (let i = 0; i < 3; i++) {
    nomba.settle(ref, "PAYMENT_FAILED");
    await resolvePayouts();
  }
  assert.equal(payoutStatus(ref), "NEEDS_REVIEW");
});

test("repeated TokenErrors escalate to NEEDS_REVIEW instead of being stranded in CREATED", async () => {
  // ponytail: a TokenError comes from the SDK's own token issue/refresh path, which the fake's
  // in-process token cache doesn't exercise once a token's already been issued - stub the SDK
  // call directly here rather than teaching the fake a whole token-expiry lifecycle for one test.
  const { date, ref } = await riderWithDelivery(300);
  createDailyPayouts(date);
  client.transfers.bankTransfer = (async () => {
    throw new TokenError(new Error("auth failed"));
  }) as typeof client.transfers.bankTransfer;

  for (let i = 0; i < 5; i++) {
    await sendPayout(ref);
  }
  const payout = row<{ status: string; attempts: number }>(
    db.prepare("SELECT status, attempts FROM payouts WHERE merchant_tx_ref = ?").get(ref)
  );
  assert.equal(payout.status, "NEEDS_REVIEW", "escalated instead of being silently unclaimable forever");
});
