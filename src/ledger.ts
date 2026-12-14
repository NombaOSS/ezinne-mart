import { atomically, db, row } from "./db.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS ledger_accounts (
    code TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('asset', 'liability', 'revenue', 'expense')),
    normal_balance TEXT NOT NULL CHECK (normal_balance IN ('debit', 'credit')),
    name TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ledger_transactions (
    id INTEGER PRIMARY KEY,
    reference TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS ledger_entries (
    id INTEGER PRIMARY KEY,
    transaction_id INTEGER NOT NULL REFERENCES ledger_transactions(id),
    account_code TEXT NOT NULL REFERENCES ledger_accounts(code),
    direction TEXT NOT NULL CHECK (direction IN ('debit', 'credit')),
    amount_kobo INTEGER NOT NULL CHECK (amount_kobo > 0)
  );

  CREATE INDEX IF NOT EXISTS ledger_entries_by_account ON ledger_entries(account_code);

  -- History is never edited. Mistakes are fixed by posting a correcting transaction.
  CREATE TRIGGER IF NOT EXISTS ledger_entries_no_update BEFORE UPDATE ON ledger_entries
    BEGIN SELECT RAISE(ABORT, 'Ledger entries are immutable. Post a correcting transaction.'); END;
  CREATE TRIGGER IF NOT EXISTS ledger_entries_no_delete BEFORE DELETE ON ledger_entries
    BEGIN SELECT RAISE(ABORT, 'Ledger entries are immutable. Post a correcting transaction.'); END;
  CREATE TRIGGER IF NOT EXISTS ledger_transactions_no_update BEFORE UPDATE ON ledger_transactions
    BEGIN SELECT RAISE(ABORT, 'Ledger transactions are immutable.'); END;
  CREATE TRIGGER IF NOT EXISTS ledger_transactions_no_delete BEFORE DELETE ON ledger_transactions
    BEGIN SELECT RAISE(ABORT, 'Ledger transactions are immutable.'); END;
`);

export type AccountType = "asset" | "liability" | "revenue" | "expense";
export type Direction = "debit" | "credit";

export interface LedgerAccountRow {
  code: string;
  type: AccountType;
  normal_balance: Direction;
  name: string;
}

export interface TrialBalanceRow {
  code: string;
  type: AccountType;
  normal_balance: Direction;
  debits: number;
  credits: number;
}

// ---------- Accounts ----------

const NORMAL_BALANCE: Record<AccountType, Direction> = {
  asset: "debit",
  expense: "debit",
  liability: "credit",
  revenue: "credit",
};

export function ensureAccount(
  code: string,
  type: AccountType,
  name: string,
  normalBalance: Direction = NORMAL_BALANCE[type]
): string {
  db.prepare(
    "INSERT INTO ledger_accounts (code, type, normal_balance, name) VALUES (?, ?, ?, ?) ON CONFLICT(code) DO NOTHING"
  ).run(code, type, normalBalance, name);
  return code;
}

// Ezinne Mart's chart of accounts.
ensureAccount("nomba_balance", "asset", "Money held in Ezinne Mart's Nomba account");
ensureAccount("bills_in_flight", "liability", "Bill payments sent to Nomba, not yet confirmed");
ensureAccount("payouts_in_flight", "liability", "Rider payouts sent to Nomba, not yet confirmed");
ensureAccount("sales_revenue", "revenue", "Sales of groceries");
ensureAccount("sales_refunds", "revenue", "Refunds on sales (reduces revenue)", "debit");
ensureAccount("delivery_costs", "expense", "Delivery fees earned by riders");
ensureAccount("nomba_fees", "expense", "Fees charged by Nomba");
ensureAccount("internal_transfers_in_flight", "asset", "Money moving between Ezinne Mart's own Nomba accounts");

export const customerWallet = (customerId: number): string =>
  ensureAccount(`customer_wallet:${customerId}`, "liability", `Wallet of customer #${customerId}`);

export const riderPayable = (riderId: number): string =>
  ensureAccount(`rider_payable:${riderId}`, "liability", `Owed to rider #${riderId}`);

// ---------- Posting ----------

export class UnbalancedTransactionError extends Error {
  constructor(debits: number, credits: number) {
    super(`Debits (${debits}) must equal credits (${credits})`);
    this.name = "UnbalancedTransactionError";
  }
}

export type LedgerEntryInput = { account: string; debit: number; credit?: undefined } | { account: string; credit: number; debit?: undefined };

export interface PostParams {
  reference: string;
  description: string;
  entries: LedgerEntryInput[];
}

// Records one financial event. Returns true if posted, false if this reference was already posted
// (safe to call twice).
export function post({ reference, description, entries }: PostParams): boolean {
  let debits = 0;
  let credits = 0;
  for (const entry of entries) {
    const amount = entry.debit ?? entry.credit;
    if (!amount || !Number.isInteger(amount) || amount <= 0 || (entry.debit && entry.credit)) {
      throw new Error(`Bad entry on ${entry.account}: amounts are positive whole kobo, debit OR credit`);
    }
    if (entry.debit) debits += entry.debit;
    else credits += entry.credit!;
  }
  if (debits !== credits || debits === 0) throw new UnbalancedTransactionError(debits, credits);

  return atomically(() => {
    const tx = db
      .prepare("INSERT INTO ledger_transactions (reference, description) VALUES (?, ?) ON CONFLICT(reference) DO NOTHING")
      .run(reference, description);

    if (tx.changes === 0) return false;

    const insert = db.prepare(
      "INSERT INTO ledger_entries (transaction_id, account_code, direction, amount_kobo) VALUES (?, ?, ?, ?)"
    );
    for (const entry of entries) {
      insert.run(tx.lastInsertRowid, entry.account, entry.debit ? "debit" : "credit", entry.debit ?? entry.credit!);
    }

    return true;
  });
}

// ---------- Reading ----------

// Balance in the account's natural direction: what a customer is owed, what Nomba holds, etc.
export function balanceOf(accountCode: string): number {
  const result = row<{ normal_balance: Direction; debits: number; credits: number } | undefined>(
    db
      .prepare(
        `SELECT a.normal_balance,
                COALESCE(SUM(CASE WHEN e.direction = 'debit' THEN e.amount_kobo ELSE 0 END), 0) AS debits,
                COALESCE(SUM(CASE WHEN e.direction = 'credit' THEN e.amount_kobo ELSE 0 END), 0) AS credits
         FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_code = a.code
         WHERE a.code = ? GROUP BY a.code`
      )
      .get(accountCode)
  );
  if (!result) return 0;
  return result.normal_balance === "debit" ? result.debits - result.credits : result.credits - result.debits;
}

export function trialBalance(): TrialBalanceRow[] {
  return row<TrialBalanceRow[]>(
    db
      .prepare(
        `SELECT a.code, a.type, a.normal_balance,
                COALESCE(SUM(CASE WHEN e.direction = 'debit' THEN e.amount_kobo END), 0) AS debits,
                COALESCE(SUM(CASE WHEN e.direction = 'credit' THEN e.amount_kobo END), 0) AS credits
         FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_code = a.code
         GROUP BY a.code ORDER BY a.type, a.code`
      )
      .all()
  );
}

// Every debit should equal every credit, system-wide. One place to check it, instead of each
// caller summing trialBalance() itself.
export function ledgerBalanced(): boolean {
  const rows = trialBalance();
  return rows.reduce((s, r) => s + r.debits, 0) === rows.reduce((s, r) => s + r.credits, 0);
}
