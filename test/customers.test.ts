import assert from "node:assert/strict";
import { test } from "node:test";
import { NombaError } from "@nomba/node-sdk";

process.env.DATABASE_PATH = ":memory:";
process.env.NOMBA_CLIENT_ID ??= "test-client";
process.env.NOMBA_CLIENT_SECRET ??= "test-secret";
process.env.NOMBA_ACCOUNT_ID ??= "test-account";

const { db, row } = await import("../src/db.js");
const { nomba } = await import("../src/nomba.js");
const { ensureCustomerAccount } = await import("../src/customers.js");

function stubVirtualAccounts(get: (ref: string) => Promise<unknown>, create: (params: unknown) => Promise<unknown>) {
  (nomba.virtualAccounts as { get: unknown; create: unknown }).get = get;
  (nomba.virtualAccounts as { get: unknown; create: unknown }).create = create;
}

test("rejects a name outside Nomba's 8-64 character accountName range", async () => {
  await assert.rejects(() => ensureCustomerAccount("Ada", "ada@example.com"), RangeError);
});

test("a reset database never reissues someone else's reference: each customer gets a fresh UUID ref", async () => {
  stubVirtualAccounts(
    async () => {
      throw new NombaError(404, "NOT_FOUND", "no such account");
    },
    async (params) => ({ ...(params as object), bankAccountNumber: "1000000001", bankName: "Nomba MFB" })
  );

  const first = await ensureCustomerAccount("Adaeze Obi", "ada@example.com");
  const refOfFirst = row<{ account_ref: string }>(
    db.prepare("SELECT account_ref FROM customers WHERE id = ?").get(first.id)
  ).account_ref;

  db.prepare("DELETE FROM customers").run();

  const second = await ensureCustomerAccount("Bola Ade", "bola@example.com");
  const refOfSecond = row<{ account_ref: string }>(
    db.prepare("SELECT account_ref FROM customers WHERE id = ?").get(second.id)
  ).account_ref;

  assert.notEqual(refOfSecond, refOfFirst, "a reused row id must not reuse the previous customer's reference");
});

test("refuses to link an account that belongs to someone else", async () => {
  stubVirtualAccounts(
    async () => ({ accountName: "Someone Else", bankAccountNumber: "1000000002", bankName: "Nomba MFB" }),
    async () => {
      throw new Error("should not create: get() already returned an account");
    }
  );

  await assert.rejects(() => ensureCustomerAccount("Chidi Eze", "chidi@example.com"), /belongs to "Someone Else"/);
});

test("a non-404 error from the lookup is not treated as not-found", async () => {
  stubVirtualAccounts(
    async () => {
      throw new NombaError(500, "SERVER_ERROR", "try again");
    },
    async () => {
      throw new Error("should not create: the lookup failed, it did not say not-found");
    }
  );

  await assert.rejects(() => ensureCustomerAccount("Emeka Obi", "emeka@example.com"), NombaError);
});
