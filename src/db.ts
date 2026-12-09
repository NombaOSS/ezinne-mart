import { DatabaseSync } from "node:sqlite";

export const db = new DatabaseSync(process.env.DATABASE_PATH ?? "ezinne-mart.db");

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
