import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { db } from "./db.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS locks (
    name TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
`);

const me = `${process.pid}-${randomUUID().slice(0, 8)}`;

// Takes the lock if it's free or its holder's time is up. Returns true if we got it.
function tryAcquire(name: string, ttlMs: number): boolean {
  const now = Date.now();
  const result = db
    .prepare(
      `INSERT INTO locks (name, owner, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
       WHERE locks.expires_at < ?`
    )
    .run(name, me, now + ttlMs, now);
  return result.changes === 1;
}

function release(name: string): void {
  db.prepare("DELETE FROM locks WHERE name = ? AND owner = ?").run(name, me);
}

// Runs fn while holding the lock, waiting up to waitMs for it.
// Every lock expires after ttlMs, so a process that crashes while holding it can't block the others forever.
export async function withLock<T>(
  name: string,
  fn: () => Promise<T>,
  { ttlMs = 30_000, waitMs = 30_000 }: { ttlMs?: number; waitMs?: number } = {}
): Promise<T> {
  const deadline = Date.now() + waitMs;
  while (!tryAcquire(name, ttlMs)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for lock "${name}"`);
    await sleep(50 + Math.random() * 50);
  }
  try {
    return await fn();
  } finally {
    release(name);
  }
}

// For scheduled jobs: if another instance is already running it, don't wait, just skip.
// ponytail: no heartbeat or fencing, so a job over ttlMs loses exclusivity silently, and a
// script that calls process.exit() skips the finally and holds the lock until ttlMs anyway.
// Upgrade path if that bites: renew the lock's expiry partway through a long-running fn.
export async function runExclusive<T>(
  name: string,
  fn: () => Promise<T>,
  { ttlMs = 30 * 60_000 }: { ttlMs?: number } = {}
): Promise<{ skipped: true } | { skipped: false; result: T }> {
  if (!tryAcquire(name, ttlMs)) return { skipped: true };
  try {
    return { skipped: false, result: await fn() };
  } finally {
    release(name);
  }
}
