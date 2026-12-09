import { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";

export const db = new DatabaseSync(config.databasePath);

// Enforced here, not in whichever module happens to declare a REFERENCES column, so it's on
// regardless of import order.
db.exec("PRAGMA foreign_keys = ON");

// Several processes (web servers, scheduled jobs) share this file in production.
// WAL lets readers and a writer work at the same time; busy_timeout makes a writer wait
// briefly for another writer instead of failing immediately.
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA busy_timeout = 5000");

db.exec(`
  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    account_ref TEXT UNIQUE,
    account_number TEXT UNIQUE
  );

  CREATE TABLE IF NOT EXISTS wallet_entries (
    id INTEGER PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    amount_kobo INTEGER NOT NULL,
    reason TEXT NOT NULL,
    reference TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

export interface CustomerRow {
  id: number;
  name: string;
  email: string;
  account_ref: string | null;
  account_number: string | null;
}

export interface WalletEntryRow {
  id: number;
  customer_id: number;
  amount_kobo: number;
  reason: string;
  reference: string;
  created_at: string;
}

// node:sqlite returns untyped rows (Record<string, SQLOutputValue>). Ezinne Mart's code
// knows its own schema, so this casts a query result to the row type it expects.
export function row<T>(value: unknown): T {
  return value as T;
}

// SQLite has no "ADD COLUMN IF NOT EXISTS"; this is the one place that checks before adding one,
// instead of every module that extends another's table repeating its own PRAGMA table_info check.
export function addColumnIfMissing(table: string, column: string, definition: string): void {
  const columns = row<{ name: string }[]>(db.prepare(`PRAGMA table_info(${table})`).all()).map((c) => c.name);
  if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

let transactionDepth = 0;

// The one way to run several statements as a unit in this codebase. Nests via SAVEPOINT, so a
// caller that is already inside a transaction can call a function that also uses atomically().
export function atomically<T>(fn: () => T, options: { immediate?: boolean } = {}): T {
  const depth = transactionDepth++;
  db.exec(depth === 0 ? (options.immediate ? "BEGIN IMMEDIATE" : "BEGIN") : `SAVEPOINT sp${depth}`);
  try {
    const result = fn();
    db.exec(depth === 0 ? "COMMIT" : `RELEASE sp${depth}`);
    return result;
  } catch (error) {
    db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO sp${depth}`);
    throw error;
  } finally {
    transactionDepth = depth;
  }
}
