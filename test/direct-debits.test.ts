import assert from "node:assert/strict";
import { test } from "node:test";
import { NombaError, OutcomeUnknownError } from "@nomba/node-sdk";

process.env.DATABASE_PATH = ":memory:";
process.env.NOMBA_CLIENT_ID ??= "test-client";
process.env.NOMBA_CLIENT_SECRET ??= "test-secret";
process.env.NOMBA_ACCOUNT_ID ??= "test-account";

const { nomba } = await import("../src/nomba.js");
const { debitMandateThisWeek, weekStart } = await import("../src/direct-debits.js");

const directDebits = nomba.directDebits as unknown as Record<string, unknown>;
let debits = 0;
function stub({ status = "ACTIVE", advice = "ADVICE_SENT", debit = async () => ({ status: "SUCCESS" }) as unknown } = {}) {
  debits = 0;
  directDebits.getMandateStatus = async (mandateId: string) => ({
    mandateId,
    mandateStatus: status,
    mandateAdviceStatus: advice,
    customerAccountName: "Ada Obi",
    customerAccountNumber: "0123456789",
  });
  directDebits.debitMandate = async () => {
    debits++;
    return debit();
  };
}

test("weekStart is the Monday of the week, in Lagos time", () => {
  assert.equal(weekStart(new Date("2026-12-10T12:00:00Z")), "2026-12-07"); // a Thursday
  assert.equal(weekStart(new Date("2026-12-06T23:30:00Z")), "2026-12-07"); // already Monday in Lagos
});

test("a mandate that isn't active yet is not debited", async () => {
  stub({ status: "PENDING", advice: "" });
  const result = await debitMandateThisWeek("mandate-1", 5000);
  assert.equal(result.outcome, "NOT_READY");
  assert.equal(debits, 0);
});

test("the status check accepts Nomba's other spelling", async () => {
  stub({ status: "Active", advice: "Advice Sent" });
  assert.equal((await debitMandateThisWeek("mandate-2", 5000)).outcome, "DEBITED");
});

test("running the debit twice in a week debits once", async () => {
  stub();
  assert.equal((await debitMandateThisWeek("mandate-3", 5000)).outcome, "DEBITED");
  assert.equal((await debitMandateThisWeek("mandate-3", 5000)).outcome, "ALREADY_DONE");
  assert.equal(debits, 1);
});

test("an unknown outcome blocks the week instead of retrying blind", async () => {
  stub({
    debit: async () => {
      throw new OutcomeUnknownError("POST", "/v1/direct-debits/debit-mandate", "key-1", 1, new Error("socket hang up"));
    },
  });
  assert.equal((await debitMandateThisWeek("mandate-4", 5000)).outcome, "UNKNOWN");
  stub();
  assert.equal((await debitMandateThisWeek("mandate-4", 5000)).outcome, "ALREADY_DONE");
  assert.equal(debits, 0);
});

test("a definite refusal can be tried again the same week", async () => {
  stub({
    debit: async () => {
      throw new NombaError(400, "400", "Insufficient funds");
    },
  });
  assert.equal((await debitMandateThisWeek("mandate-5", 5000)).outcome, "FAILED");
  stub();
  assert.equal((await debitMandateThisWeek("mandate-5", 5000)).outcome, "DEBITED");
});
