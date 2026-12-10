import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.NOMBA_CLIENT_ID ??= "test-client";
process.env.NOMBA_CLIENT_SECRET ??= "test-secret";
process.env.NOMBA_ACCOUNT_ID ??= "test-account";

const { db } = await import("../src/db.js");
const { nomba } = await import("../src/nomba.js");
const { processInbox, saveEvent } = await import("../src/inbox.js");

test("the same requestId is only ever saved once", () => {
  const event = { event_type: "payment_success", requestId: "req-1", data: {} };
  assert.equal(saveEvent(event), true);
  assert.equal(saveEvent(event), false, "a retried delivery is not stored twice");

  const stored = db.prepare("SELECT COUNT(*) AS n FROM webhook_inbox WHERE request_id = 'req-1'").get() as { n: number };
  assert.equal(stored.n, 1);
});

test("an event the handler accepts is marked processed", async () => {
  saveEvent({ event_type: "unknown_event_type", requestId: "req-2", data: {} });

  await processInbox(); // handleNombaEvent logs "Ignoring ..." and succeeds for an unknown type
  const row = db.prepare("SELECT processed_at, attempts FROM webhook_inbox WHERE request_id = 'req-2'").get() as {
    processed_at: string | null;
    attempts: number;
  };
  assert.ok(row.processed_at, "an event the handler accepts is marked processed");
  assert.equal(row.attempts, 0);
});

test("a handler that throws is retried, with the error recorded", async () => {
  // A payment_success/VIRTUAL event for a known account makes handleNombaEvent call out to
  // Nomba to confirm it; stub that call to fail, which is exactly the "handler throws" case
  // this test needs.
  db.prepare("INSERT INTO customers (name, email, account_ref, account_number) VALUES (?, ?, ?, ?)").run(
    "Ada Obi",
    "ada@example.com",
    "ref-1",
    "1000000099"
  );
  (nomba.transactions as { listVirtualAccountTransactions: unknown }).listVirtualAccountTransactions = async () => {
    throw new Error("simulated network failure");
  };
  saveEvent({
    event_type: "payment_success",
    requestId: "req-3",
    data: { transaction: { transactionId: "tx-1", aliasAccountType: "VIRTUAL", aliasAccountNumber: "1000000099", transactionAmount: 500 } },
  });

  await processInbox();

  const row = db.prepare("SELECT processed_at, attempts, last_error FROM webhook_inbox WHERE request_id = 'req-3'").get() as {
    processed_at: string | null;
    attempts: number;
    last_error: string | null;
  };
  assert.equal(row.processed_at, null, "a failed handler leaves the event unprocessed");
  assert.equal(row.attempts, 1);
  assert.ok(row.last_error, "the error is recorded");
});

test("a requestId is required: there is nothing to dedupe or retry on without it", () => {
  assert.throws(() => saveEvent({ event_type: "payment_success", data: {} }), RangeError);
});

test("processInbox ignores a concurrent call instead of processing the same row twice", async () => {
  saveEvent({ event_type: "unknown_event_type", requestId: "req-4", data: {} });

  const [a, b] = [processInbox(), processInbox()];
  await Promise.all([a, b]);

  const row = db.prepare("SELECT processed_at FROM webhook_inbox WHERE request_id = 'req-4'").get() as {
    processed_at: string | null;
  };
  assert.ok(row.processed_at);
});

test("a payment Nomba hasn't listed yet is credited on the inbox's next try", async () => {
  db.prepare("INSERT INTO customers (name, email, account_ref, account_number) VALUES (?, ?, ?, ?)").run(
    "Bayo Ade",
    "bayo@example.com",
    "ref-late",
    "1000000098"
  );
  const { balanceOf } = await import("../src/wallet.js");
  const customer = db.prepare("SELECT id FROM customers WHERE account_number = '1000000098'").get() as { id: number };
  let listed: Array<Record<string, unknown>> = [];
  (nomba.transactions as { listVirtualAccountTransactions: unknown }).listVirtualAccountTransactions = async () => ({
    results: listed,
    cursor: "",
  });
  saveEvent({
    event_type: "payment_success",
    requestId: "req-late",
    data: { transaction: { transactionId: "tx-late", aliasAccountType: "VIRTUAL", aliasAccountNumber: "1000000098", transactionAmount: 700 } },
  });

  await processInbox(); // Nomba hasn't listed it yet.
  assert.equal(balanceOf(customer.id), 0);

  listed = [{ id: "tx-late", status: "SUCCESS", amount: "700.00" }];
  await processInbox(); // The retry finds it.
  assert.equal(balanceOf(customer.id), 70000);
});
