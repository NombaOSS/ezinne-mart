import { isSweepInFlight } from "./branches.js";
import { isBillInFlight } from "./bills.js";
import { isCounterSaleInFlight } from "./counter.js";
import { atomically, db, row } from "./db.js";
import { balanceOf, ensureAccount, post } from "./ledger.js";
import { formatNaira, toKobo } from "./money.js";
import { nomba } from "./nomba.js";
import { isPayoutInFlight } from "./payouts.js";

db.exec(`
  -- Nomba's side: every line of the bank statement, imported as-is.
  CREATE TABLE IF NOT EXISTS nomba_statement (
    transaction_id TEXT PRIMARY KEY,
    match_key TEXT NOT NULL,
    transaction_type TEXT NOT NULL,
    status TEXT NOT NULL,
    amount_kobo INTEGER NOT NULL,
    fee_kobo INTEGER NOT NULL,
    wallet_balance_kobo INTEGER,
    time_updated TEXT NOT NULL,
    raw TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS nomba_statement_by_key ON nomba_statement(match_key);

  -- Links a person has confirmed between a statement key and a ledger key.
  CREATE TABLE IF NOT EXISTS recon_links (
    statement_key TEXT PRIMARY KEY,
    ledger_key TEXT NOT NULL UNIQUE,
    confirmed_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- The result of each run: one row per key that was looked at.
  CREATE TABLE IF NOT EXISTS recon_items (
    run_date TEXT NOT NULL,
    match_key TEXT NOT NULL,
    category TEXT NOT NULL,
    statement_kobo INTEGER,
    ledger_kobo INTEGER,
    detail TEXT,
    PRIMARY KEY (run_date, match_key)
  );
`);

ensureAccount("operating_expenses", "expense", "Other business costs paid from the Nomba account");
ensureAccount("bill_price_differences", "expense", "Bill payments that cost more than the customer paid");

export interface NombaStatementRow {
  transaction_id: string;
  match_key: string;
  transaction_type: "CREDIT" | "DEBIT";
  status: string;
  amount_kobo: number;
  fee_kobo: number;
  wallet_balance_kobo: number | null;
  time_updated: string;
  raw: string;
}

export type ReconCategory =
  | "MATCHED"
  | "ADJUSTED"
  | "TIMING"
  | "SUGGESTED"
  | "STATEMENT_ONLY"
  | "LEDGER_ONLY"
  | "AMOUNT_MISMATCH";

export interface ReconItem {
  key: string;
  category: ReconCategory;
  statement_kobo: number | null;
  ledger_kobo: number | null;
  detail?: string;
}

// ---------- Time ----------

// Ezinne Mart's day is a Lagos day (UTC+1). Nomba's dates are UTC with no suffix.
const nombaDate = (d: Date) => d.toISOString().slice(0, 19);
const sqliteDate = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");

function lagosDay(date: string): { start: Date; end: Date } {
  const start = new Date(`${date}T00:00:00+01:00`);
  const end = new Date(start.getTime() + 86_400_000 - 1000);
  return { start, end };
}

// ---------- 1. Import Nomba's statement ----------

// Only these statuses mean cash actually moved. PENDING_BILLING hasn't settled yet; CANCELLED,
// PAYMENT_FAILED and REVERSED_BY_VENDOR mean it was reversed or never went through - either way,
// no net effect on the Nomba balance.
const SETTLED_STATUSES = new Set(["SUCCESS", "REFUND"]);

// Money in is net of Nomba's fee, money out costs the amount plus the fee.
// (See the review notes: this is the one assumption about Nomba's format.)
export function cashEffect({
  transaction_type,
  status,
  amount_kobo,
  fee_kobo,
}: Pick<NombaStatementRow, "transaction_type" | "status" | "amount_kobo" | "fee_kobo">): number {
  if (!SETTLED_STATUSES.has(status)) return 0;
  return transaction_type === "CREDIT" ? amount_kobo - fee_kobo : -(amount_kobo + fee_kobo);
}

export async function importStatement(date: string): Promise<number> {
  const { start, end } = lagosDay(date);
  const hour = 3_600_000;

  // Fetch an hour either side, so a line that moves between pages or windows is still caught.
  const lines = nomba.transactions.iterateBankTransactions({
    dateFrom: nombaDate(new Date(start.getTime() - hour)),
    dateTo: nombaDate(new Date(end.getTime() + hour)),
    limit: 100,
  });

  const save = db.prepare(`
    INSERT INTO nomba_statement
      (transaction_id, match_key, transaction_type, status, amount_kobo, fee_kobo, wallet_balance_kobo, time_updated, raw)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(transaction_id) DO UPDATE SET
      status = excluded.status, amount_kobo = excluded.amount_kobo, fee_kobo = excluded.fee_kobo,
      wallet_balance_kobo = excluded.wallet_balance_kobo, time_updated = excluded.time_updated, raw = excluded.raw
  `);

  let seen = 0;
  for await (const line of lines) {
    const id = line.meta?.transactionId;
    if (!id) throw new Error(`Statement line without a transactionId: ${JSON.stringify(line)}`);
    save.run(
      id,
      line.meta.merchantTxRef ?? id, // Our own reference when Nomba has it, Nomba's ID otherwise.
      line.transactionType,
      line.status,
      toKobo(line.amount),
      toKobo(line.meta.fee ?? 0),
      line.walletBalance == null ? null : toKobo(line.walletBalance),
      line.timeUpdated,
      JSON.stringify(line)
    );
    seen++;
  }
  return seen;
}

// ---------- 2. Link each side to a shared key ----------

interface LedgerKeyEntry {
  cash: number;
  references: string[];
  firstAt: string;
}

interface StatementKeyEntry {
  cash: number;
  fees: number;
  lines: NombaStatementRow[];
  firstAt: string;
}

// Card orders: Nomba knows the payment by its transaction ID, which the webhook gave us. Fetched
// once per run, not once per ledger row - there can be thousands of those.
function orderTransactionIds(): Map<string, string> {
  return new Map(
    row<{ reference: string; nomba_transaction_id: string }[]>(
      db.prepare("SELECT reference, nomba_transaction_id FROM orders WHERE nomba_transaction_id IS NOT NULL").all()
    ).map((o) => [o.reference, o.nomba_transaction_id])
  );
}

// The key a ledger transaction is known by at Nomba.
function keyForLedgerReference(reference: string, orderTxIds: Map<string, string>): string {
  const base = reference.replace(/:(settled|paid|sent|returned)$/, "");
  const transactionId = orderTxIds.get(base);
  if (transactionId) return transactionId;
  return base.replace(/^recon-(fee|correction):/, "");
}

// Money in (+) or out (−) of nomba_balance, per ledger transaction.
const ledgerCash = () =>
  row<{ reference: string; created_at: string; cash_kobo: number }[]>(
    db
      .prepare(
        `SELECT t.reference, t.created_at,
                SUM(CASE e.direction WHEN 'debit' THEN e.amount_kobo ELSE -e.amount_kobo END) AS cash_kobo
         FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id
         WHERE e.account_code = 'nomba_balance'
         GROUP BY t.id`
      )
      .all()
  );

function ledgerByKey(): Map<string, LedgerKeyEntry> {
  const manual = new Map(
    row<{ ledger_key: string; statement_key: string }[]>(
      db.prepare("SELECT ledger_key, statement_key FROM recon_links").all()
    ).map((l) => [l.ledger_key, l.statement_key])
  );
  const byKey = new Map<string, LedgerKeyEntry>();
  const orderTxIds = orderTransactionIds();
  for (const line of ledgerCash()) {
    const ownKey = keyForLedgerReference(line.reference, orderTxIds);
    const key = manual.get(ownKey) ?? ownKey;
    const entry = byKey.get(key) ?? { cash: 0, references: [], firstAt: line.created_at };
    entry.cash += line.cash_kobo;
    entry.references.push(line.reference);
    if (line.created_at < entry.firstAt) entry.firstAt = line.created_at;
    byKey.set(key, entry);
  }
  return byKey;
}

function statementByKey(): Map<string, StatementKeyEntry> {
  const byKey = new Map<string, StatementKeyEntry>();
  for (const line of row<NombaStatementRow[]>(db.prepare("SELECT * FROM nomba_statement").all())) {
    const entry = byKey.get(line.match_key) ?? { cash: 0, fees: 0, lines: [], firstAt: line.time_updated };
    entry.cash += cashEffect(line);
    if (SETTLED_STATUSES.has(line.status)) entry.fees += line.fee_kobo;
    entry.lines.push(line);
    if (line.time_updated < entry.firstAt) entry.firstAt = line.time_updated;
    byKey.set(line.match_key, entry);
  }
  return byKey;
}

// Is this something Ezinne Mart knows it sent, and is still waiting to hear about?
function inFlight(key: string): boolean {
  return isPayoutInFlight(key) || isBillInFlight(key) || isCounterSaleInFlight(key) || isSweepInFlight(key);
}

// ---------- 3. Compare and classify ----------

// statementByKey() and ledgerByKey() each load their whole table before filtering by date; fine
// for the statement (one business's lifetime of lines), but it does mean every run re-scans the
// entire ledger. A real "at scale" version would push the date filter into the SQL for both
// sides; this one hasn't needed to yet.
export function reconcile(date: string): ReconItem[] {
  const { start, end } = lagosDay(date);
  const inWindow = (iso: string) => iso >= start.toISOString() && iso <= end.toISOString();
  const ledgerInWindow = (s: string) => s >= sqliteDate(start) && s <= sqliteDate(end);

  const statement = statementByKey();
  const ledger = ledgerByKey();
  const items: ReconItem[] = [];
  const add = (key: string, category: ReconCategory, s: number | null, l: number | null, detail?: string) =>
    items.push({ key, category, statement_kobo: s, ledger_kobo: l, detail });

  // Every key Nomba moved money for today.
  for (const [key, s] of statement) {
    if (!inWindow(s.firstAt)) continue;
    const l = ledger.get(key);

    if (!l) {
      if (s.cash === 0) add(key, "MATCHED", 0, 0, "Debited and returned by Nomba: no net movement");
      else if (inFlight(key)) add(key, "TIMING", s.cash, null, "Nomba has settled it; Ezinne Mart is still waiting to hear. Run the resolvers.");
      else add(key, "STATEMENT_ONLY", s.cash, null, "Money moved at Nomba that the ledger knows nothing about");
      continue;
    }

    const diff = s.cash - l.cash;
    if (diff === 0) {
      add(key, "MATCHED", s.cash, l.cash);
    } else if (diff < 0 && -diff === s.fees - feesAlreadyBooked(key)) {
      postFeeAdjustment(key, -diff);
      add(key, "ADJUSTED", s.cash, l.cash, `Booked ${formatNaira(-diff)} of Nomba fees the ledger had missed`);
    } else {
      add(key, "AMOUNT_MISMATCH", s.cash, l.cash, `Nomba and the ledger differ by ${formatNaira(diff)}`);
    }
  }

  // Every key the ledger moved money for today that Nomba has never shown.
  for (const [key, l] of ledger) {
    if (!ledgerInWindow(l.firstAt) || statement.has(key)) continue;
    add(key, "LEDGER_ONLY", null, l.cash, `The ledger says money moved (${l.references.join(", ")}) but Nomba's statement doesn't show it`);
  }

  suggestPairs(items, statement, ledger);
  saveRun(date, items);
  return items;
}

function feesAlreadyBooked(key: string): number {
  return row<{ fees: number }>(
    db
      .prepare(
        `SELECT COALESCE(SUM(e.amount_kobo), 0) AS fees FROM ledger_entries e
         JOIN ledger_transactions t ON t.id = e.transaction_id
         WHERE e.account_code = 'nomba_fees' AND (t.reference = ? OR t.reference = ? OR t.reference = ?)`
      )
      .get(key, `${key}:settled`, `recon-fee:${key}`)
  ).fees;
}

// The one automatic fix: a difference that is exactly Nomba's fee.
function postFeeAdjustment(key: string, feeKobo: number): void {
  post({
    reference: `recon-fee:${key}`,
    description: `Nomba fee found by reconciliation (${key})`,
    entries: [
      { account: "nomba_fees", debit: feeKobo },
      { account: "nomba_balance", credit: feeKobo },
    ],
  });
}

// Same amount, close in time: probably the same payment under two different IDs.
// Only ever a suggestion. A person confirms it.
function suggestPairs(items: ReconItem[], statement: Map<string, StatementKeyEntry>, ledger: Map<string, LedgerKeyEntry>): void {
  const statementOnly = items.filter((i) => i.category === "STATEMENT_ONLY");
  const ledgerOnly = items.filter((i) => i.category === "LEDGER_ONLY");
  const used = new Set<string>();

  for (const s of statementOnly) {
    // Nomba's timestamp has no zone suffix and is UTC, like the ledger's; without "Z", a local
    // machine not already on UTC parses it as local time and the window drifts by the offset.
    const sTime = new Date(`${statement.get(s.key)!.firstAt}Z`).getTime();
    const candidate = ledgerOnly.find((l) => {
      if (used.has(l.key) || l.ledger_kobo !== s.statement_kobo) return false;
      const lTime = new Date(`${ledger.get(l.key)!.firstAt.replace(" ", "T")}Z`).getTime();
      return Math.abs(sTime - lTime) <= 30 * 60_000;
    });
    if (candidate) {
      used.add(candidate.key);
      s.category = candidate.category = "SUGGESTED";
      s.detail = `Probably the same as ledger "${candidate.key}". Confirm: reconcile-books.ts link ${s.key} ${candidate.key}`;
      candidate.detail = `Probably the same as Nomba "${s.key}"`;
    }
  }
}

function saveRun(date: string, items: ReconItem[]): void {
  atomically(() => {
    db.prepare("DELETE FROM recon_items WHERE run_date = ?").run(date);
    const insert = db.prepare(
      "INSERT INTO recon_items (run_date, match_key, category, statement_kobo, ledger_kobo, detail) VALUES (?, ?, ?, ?, ?, ?)"
    );
    for (const i of items) insert.run(date, i.key, i.category, i.statement_kobo, i.ledger_kobo, i.detail ?? null);
  });
}

// ---------- 4. People resolve what's left ----------

export function confirmLink(statementKey: string, ledgerKey: string): void {
  db.prepare("INSERT INTO recon_links (statement_key, ledger_key) VALUES (?, ?)").run(statementKey, ledgerKey);
}

// A person has found out what really happened, e.g. "that ₦3,000 was the generator repair".
// Book the difference against the right account, so the ledger matches Nomba from now on.
export function postCorrection(key: string, account: string, reason: string): boolean {
  // A key still in flight isn't actually wrong yet - it's just not settled. Correcting it now
  // books an expense that the eventual settlement (payoutSettled, etc.) will book again when it
  // lands, double-counting it. Wait for the item to actually become an open AMOUNT_MISMATCH.
  if (inFlight(key)) {
    throw new Error(`${key} is still in flight at Nomba; wait for it to settle before correcting it`);
  }

  const s = statementByKey().get(key);
  const l = ledgerByKey().get(key);
  const diff = (s?.cash ?? 0) - (l?.cash ?? 0);
  if (diff === 0) throw new Error(`Nothing to correct for ${key}`);

  return post({
    reference: `recon-correction:${key}`,
    description: `Reconciliation correction: ${reason}`,
    entries:
      diff > 0
        ? [{ account: "nomba_balance", debit: diff }, { account, credit: diff }]
        : [{ account, debit: -diff }, { account: "nomba_balance", credit: -diff }],
  });
}

// ---------- 5. Prove the balance ----------

export interface ReconItemRow {
  run_date: string;
  match_key: string;
  category: ReconCategory;
  statement_kobo: number | null;
  ledger_kobo: number | null;
  detail: string | null;
}

export interface ReconProof {
  nombaKobo: number;
  ledgerKobo: number;
  differenceKobo: number;
  explainedKobo: number;
  openItems: ReconItemRow[];
}

// Every naira of difference between Nomba and the ledger must be explained by an open item from
// a run that has already happened. The Nomba side is the statement's own running wallet_balance_kobo,
// end of the most recently imported day - not a live getParentBalance() call. Live moves every time a
// new transaction lands at Nomba, including ones nothing has imported or reconciled yet, so it drifts
// away from a ledger/open-items pair that's anchored to the last run and makes the proof fail for
// reasons that have nothing to do with the books being wrong.
export async function proveBalance(): Promise<ReconProof> {
  const latestBalance = row<{ wallet_balance_kobo: number | null } | undefined>(
    db
      .prepare(
        `SELECT wallet_balance_kobo FROM nomba_statement
         WHERE wallet_balance_kobo IS NOT NULL
         ORDER BY time_updated DESC LIMIT 1`
      )
      .get()
  );
  if (!latestBalance) throw new Error("No imported statement line carries a wallet balance yet; run importStatement first");
  const nombaKobo = latestBalance.wallet_balance_kobo!;
  const ledgerKobo = balanceOf("nomba_balance");

  const latest = row<ReconItemRow[]>(
    db
      .prepare(
        `SELECT * FROM recon_items r WHERE category NOT IN ('MATCHED', 'ADJUSTED')
         AND run_date = (SELECT MAX(run_date) FROM recon_items r2 WHERE r2.match_key = r.match_key)`
      )
      .all()
  );
  const explained = latest.reduce((sum, i) => sum + (i.statement_kobo ?? 0) - (i.ledger_kobo ?? 0), 0);

  return { nombaKobo, ledgerKobo, differenceKobo: nombaKobo - ledgerKobo, explainedKobo: explained, openItems: latest };
}
