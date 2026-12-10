import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
const { checkCounterSale } = await import("../src/counter.js");

test("a sale already settled returns its saved status without calling Nomba again", async () => {
  db.prepare(
    "INSERT INTO counter_sales (merchant_tx_ref, terminal_id, amount_kobo, status) VALUES ('ezm-counter-1', '2KUD0001', 1500000, 'PAID')"
  ).run();

  assert.equal(await checkCounterSale("ezm-counter-1"), "PAID");
});

test("checking an unknown reference fails with a clear error, not a crash", async () => {
  await assert.rejects(() => checkCounterSale("ezm-counter-does-not-exist"), /No counter sale with reference/);
});
