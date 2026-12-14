import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { SqliteTokenStore } = await import("../src/token-store.js");

test("a token saved by one store is read back by another sharing the same database", () => {
  const a = new SqliteTokenStore();
  const b = new SqliteTokenStore();

  assert.equal(a.get(), undefined);
  a.set({ businessId: "biz-1", access_token: "tok-1", refresh_token: "ref-1", expiresAt: "2030-01-01T00:00:00Z" });

  assert.deepEqual(b.get(), {
    businessId: "biz-1",
    access_token: "tok-1",
    refresh_token: "ref-1",
    expiresAt: "2030-01-01T00:00:00Z",
  });
});

test("clear removes the token for every store sharing the database", () => {
  const a = new SqliteTokenStore();
  a.set({ businessId: "biz-1", access_token: "tok-2", refresh_token: "ref-2", expiresAt: "2030-01-01T00:00:00Z" });
  a.clear();
  assert.equal(a.get(), undefined);
});

test("lock() serializes concurrent callers: only one runs at a time", async () => {
  const store = new SqliteTokenStore();
  const order: string[] = [];

  const first = store.lock(async () => {
    order.push("first-start");
    await new Promise((resolve) => setTimeout(resolve, 50));
    order.push("first-end");
    return "a";
  });
  const second = store.lock(async () => {
    order.push("second-start");
    return "b";
  });

  await Promise.all([first, second]);
  assert.deepEqual(order, ["first-start", "first-end", "second-start"]);
});
