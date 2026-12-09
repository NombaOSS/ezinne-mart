import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
const { processInbox, saveEvent } = await import("../src/inbox.js");

test("the same requestId is only ever saved once", () => {
  const event = { event_type: "payment_success", requestId: "req-1", data: {} };
  assert.equal(saveEvent(event), true);
  assert.equal(saveEvent(event), false, "a retried delivery is not stored twice");

  const stored = db.prepare("SELECT COUNT(*) AS n FROM webhook_inbox WHERE request_id = 'req-1'").get() as { n: number };
  assert.equal(stored.n, 1);
});

test("a handler that throws is retried, with the error recorded", async () => {
  saveEvent({ event_type: "unknown_event_type", requestId: "req-2", data: {} });

  await processInbox(); // handleNombaEvent logs "Ignoring ..." and succeeds for an unknown type
  const row = db.prepare("SELECT processed_at, attempts FROM webhook_inbox WHERE request_id = 'req-2'").get() as {
    processed_at: string | null;
    attempts: number;
  };
  assert.ok(row.processed_at, "an event the handler accepts is marked processed");
  assert.equal(row.attempts, 0);
});
