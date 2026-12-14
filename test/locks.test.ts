import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { db } = await import("../src/db.js");
const { runExclusive, withLock } = await import("../src/locks.js");

test("runExclusive skips when another holder already has the lock", async () => {
  db.prepare("INSERT INTO locks (name, owner, expires_at) VALUES ('job:test', 'someone-else', ?)").run(
    Date.now() + 60_000
  );

  const outcome = await runExclusive("job:test", async () => "ran");
  assert.deepEqual(outcome, { skipped: true });
});

test("runExclusive runs once the holder's lock has expired", async () => {
  db.prepare("INSERT INTO locks (name, owner, expires_at) VALUES ('job:expired', 'dead-process', ?)").run(
    Date.now() - 1000
  );

  const outcome = await runExclusive("job:expired", async () => "ran");
  assert.deepEqual(outcome, { skipped: false, result: "ran" });
});

test("withLock waits for an expiring lock instead of failing immediately", async () => {
  db.prepare("INSERT INTO locks (name, owner, expires_at) VALUES ('nomba-auth', 'dead-process', ?)").run(
    Date.now() + 100
  );

  const result = await withLock("nomba-auth", async () => "got it", { waitMs: 2000 });
  assert.equal(result, "got it");
});
