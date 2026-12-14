import type { TokenData, TokenStore } from "@nomba/node-sdk";
import { db } from "./db.js";
import { withLock } from "./locks.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS nomba_token (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// One Nomba token, shared by every process that uses this database.
// Nomba allows one active session per API client, so without this, each process that
// authenticates logs the others out.
//
// For servers on different machines, implement the same four methods over Redis
// (GET / SET / DEL, and SET NX PX for the lock) or your main database.
export class SqliteTokenStore implements TokenStore {
  get(): TokenData | undefined {
    const row = db.prepare("SELECT data FROM nomba_token WHERE id = 1").get() as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }

  set(token: TokenData): void {
    db.prepare(
      "INSERT INTO nomba_token (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = datetime('now')"
    ).run(JSON.stringify(token));
  }

  clear(): void {
    db.prepare("DELETE FROM nomba_token WHERE id = 1").run();
  }

  // The SDK runs every issue, refresh and revoke inside this, so only one process
  // talks to Nomba's auth endpoints at a time. The lock outlives the SDK's 30-second request
  // timeout, and expires after 60 seconds if its holder dies.
  lock<T>(fn: () => Promise<T>): Promise<T> {
    return withLock("nomba-auth", fn, { ttlMs: 60_000, waitMs: 75_000 });
  }
}
