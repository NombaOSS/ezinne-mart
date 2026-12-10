import assert from "node:assert/strict";
import { test } from "node:test";
import { NombaError } from "@nomba/node-sdk";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
const { nomba } = await import("../src/nomba.js");
const { createDailyPayouts, resolvePayouts, sendPayout } = await import("../src/payouts.js");

db.prepare("INSERT INTO riders (name, account_number, bank_code, account_name) VALUES ('Tunde', '0123456789', '058', 'Tunde Okafor')").run();
db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (1, 270000, '2026-12-07')").run();

test("creating the day's payouts twice creates nothing the second time", () => {
  assert.deepEqual(createDailyPayouts("2026-12-07"), ["ezm-payout-r1-2026-12-07"]);
  assert.deepEqual(createDailyPayouts("2026-12-07"), []);
});

test("two workers racing the same payout: only one sends", async () => {
  nomba.transfers.bankTransfer = (async (_params: unknown, options: { onSuccess?: (data: unknown) => unknown }) =>
    options.onSuccess?.({ status: "SUCCESS" })) as typeof nomba.transfers.bankTransfer;
  const [first, second] = await Promise.all([
    sendPayout("ezm-payout-r1-2026-12-07"),
    sendPayout("ezm-payout-r1-2026-12-07"),
  ]);
  assert.ok((first === "SUCCESS" && second === null) || (first === null && second === "SUCCESS"));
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
});

test("a late delivery after the day's payout already started moving rolls into a new payout", () => {
  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (1, 80000, '2026-12-11')").run();
  const [ref] = createDailyPayouts("2026-12-11");
  db.prepare("UPDATE payouts SET status = 'SENDING' WHERE merchant_tx_ref = ?").run(ref!);

  // A delivery for the same day inserted after the payout was already created and started
  // moving: must not be silently dropped with payout_ref left NULL forever.
  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (1, 30000, '2026-12-11')").run();
  const created = createDailyPayouts("2026-12-11");

  assert.equal(created.length, 1);
  assert.notEqual(created[0], ref, "a new reference, not the one already sending");
  const late = db.prepare("SELECT payout_ref FROM deliveries WHERE delivered_on = '2026-12-11' AND fee_kobo = 30000").get() as {
    payout_ref: string;
  };
  assert.equal(late.payout_ref, created[0]!);
});

test("a late delivery before the day's payout is sent folds into the same payout", () => {
  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (1, 70000, '2026-12-12')").run();
  const [ref] = createDailyPayouts("2026-12-12");

  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (1, 15000, '2026-12-12')").run();
  const created = createDailyPayouts("2026-12-12");

  assert.deepEqual(created, [], "no new payout: still CREATED, so the late delivery folds in");
  const payout = db.prepare("SELECT amount_kobo FROM payouts WHERE merchant_tx_ref = ?").get(ref!) as {
    amount_kobo: number;
  };
  assert.equal(payout.amount_kobo, 85000);
});

test("repeated TokenErrors escalate to NEEDS_REVIEW instead of being stranded in CREATED", async () => {
  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (1, 20000, '2026-12-13')").run();
  createDailyPayouts("2026-12-13");
  const ref = "ezm-payout-r1-2026-12-13";

  const { TokenError } = await import("@nomba/node-sdk");
  nomba.transfers.bankTransfer = (async () => {
    throw new TokenError(new Error("auth failed"));
  }) as typeof nomba.transfers.bankTransfer;

  for (let i = 0; i < 5; i++) {
    await sendPayout(ref);
  }
  const payout = db.prepare("SELECT status, attempts FROM payouts WHERE merchant_tx_ref = ?").get(ref) as {
    status: string;
    attempts: number;
  };
  assert.equal(payout.status, "NEEDS_REVIEW", "escalated instead of being silently unclaimable forever");
});

test("a status stuck at PAYMENT_FAILED on every requery is eventually escalated, not requeried forever", async () => {
  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (1, 40000, '2026-12-14')").run();
  createDailyPayouts("2026-12-14");
  const ref = "ezm-payout-r1-2026-12-14";
  db.prepare("UPDATE payouts SET status = 'PENDING', attempts = 3 WHERE merchant_tx_ref = ?").run(ref);

  nomba.requery.fetchParentTransaction = (async () =>
    ({ status: "PAYMENT_FAILED" }) as Awaited<ReturnType<typeof nomba.requery.fetchParentTransaction>>) as typeof nomba.requery.fetchParentTransaction;

  await resolvePayouts();

  const payout = db.prepare("SELECT status FROM payouts WHERE merchant_tx_ref = ?").get(ref) as { status: string };
  assert.equal(payout.status, "NEEDS_REVIEW");
});

test("addRider refuses a lookup with no confirmed account name", async () => {
  nomba.transfers.lookupBankAccount = (async () => ({ accountName: undefined }) as Awaited<
    ReturnType<typeof nomba.transfers.lookupBankAccount>
  >) as typeof nomba.transfers.lookupBankAccount;

  const { addRider } = await import("../src/payouts.js");
  await assert.rejects(() => addRider({ name: "New Rider", accountNumber: "0000000000", bankCode: "000" }));
});

test("a payout stuck pending is left alone; one stuck unknown is resent with the same reference", async () => {
  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (1, 150000, '2026-12-08')").run();
  createDailyPayouts("2026-12-08");
  const ref = "ezm-payout-r1-2026-12-08";
  db.prepare("UPDATE payouts SET status = 'UNKNOWN', updated_at = datetime('now', '-10 minutes') WHERE merchant_tx_ref = ?").run(ref);

  nomba.requery.fetchParentTransaction = (async () => {
    throw new NombaError(404, "NOT_FOUND", "not found");
  }) as typeof nomba.requery.fetchParentTransaction;
  nomba.transfers.bankTransfer = (async (_params: unknown, options: { onSuccess?: (data: unknown) => unknown }) =>
    options.onSuccess?.({ status: "SUCCESS" })) as typeof nomba.transfers.bankTransfer;

  await resolvePayouts();

  const payout = db.prepare("SELECT status FROM payouts WHERE merchant_tx_ref = ?").get(ref) as { status: string };
  assert.equal(payout.status, "SUCCESS");
});

test("resolving too early leaves an unsure payout untouched", async () => {
  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (1, 90000, '2026-12-09')").run();
  createDailyPayouts("2026-12-09");
  const ref = "ezm-payout-r1-2026-12-09";
  db.prepare("UPDATE payouts SET status = 'UNKNOWN' WHERE merchant_tx_ref = ?").run(ref);

  nomba.requery.fetchParentTransaction = (async () => {
    throw new NombaError(404, "NOT_FOUND", "not found");
  }) as typeof nomba.requery.fetchParentTransaction;

  await resolvePayouts();

  const payout = db.prepare("SELECT status FROM payouts WHERE merchant_tx_ref = ?").get(ref) as { status: string };
  assert.equal(payout.status, "UNKNOWN", "not resent before 5 quiet minutes");
});

test("a REFUND requery marks the payout refunded, not success", async () => {
  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (1, 60000, '2026-12-10')").run();
  createDailyPayouts("2026-12-10");
  const ref = "ezm-payout-r1-2026-12-10";
  db.prepare("UPDATE payouts SET status = 'PENDING' WHERE merchant_tx_ref = ?").run(ref);

  nomba.requery.fetchParentTransaction = (async () =>
    ({ status: "REFUND" }) as Awaited<ReturnType<typeof nomba.requery.fetchParentTransaction>>) as typeof nomba.requery.fetchParentTransaction;

  await resolvePayouts();

  const payout = db.prepare("SELECT status FROM payouts WHERE merchant_tx_ref = ?").get(ref) as { status: string };
  assert.equal(payout.status, "REFUNDED");
});

test("a 400 on a resend is treated as a possible duplicate, whatever the wording", async () => {
  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (1, 40000, '2026-12-20')").run();
  const [ref] = createDailyPayouts("2026-12-20");
  // The first attempt went out, and its answer was lost.
  db.prepare("UPDATE payouts SET attempts = 1 WHERE merchant_tx_ref = ?").run(ref!);

  nomba.transfers.bankTransfer = (async (_params: unknown, options: { onFailed?: (info: unknown) => unknown }) =>
    options.onFailed?.({ error: new NombaError(400, "400", "Transaction rejected"), code: "400" })) as typeof nomba.transfers.bankTransfer;

  assert.equal(await sendPayout(ref!), "UNKNOWN", "not FAILED: the original may still be processing");
});

test("a 400 on the very first send is a real rejection", async () => {
  db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (1, 40000, '2026-12-21')").run();
  const [ref] = createDailyPayouts("2026-12-21");

  nomba.transfers.bankTransfer = (async (_params: unknown, options: { onFailed?: (info: unknown) => unknown }) =>
    options.onFailed?.({ error: new NombaError(400, "400", "Invalid account"), code: "400" })) as typeof nomba.transfers.bankTransfer;

  assert.equal(await sendPayout(ref!), "FAILED");
});
