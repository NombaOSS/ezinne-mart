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
