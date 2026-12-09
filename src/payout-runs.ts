import { setTimeout as sleep } from "node:timers/promises";
import { NombaError, OutcomeUnknownError } from "@nomba/node-sdk";
import { payoutSent } from "./accounting.js";
import { addColumnIfMissing, atomically, db, row } from "./db.js";
import { balanceOf } from "./ledger.js";
import { formatNaira, toKobo } from "./money.js";
import { nomba } from "./nomba.js";
import { createDailyPayouts, sendPayout } from "./payouts.js";

// Runs above this need a second person's approval.
const AUTO_APPROVE_LIMIT_KOBO = toKobo(500_000);
// Always leave this much in the Nomba account for bill payments, refunds and fees.
const RESERVE_KOBO = toKobo(20_000);
// Nomba allows 15 POST requests a second on a regular account. Name checks and transfers are
// both POSTs, so they share this budget. Leave room for the rest of the app.
const POSTS_PER_SECOND = 8;
const CONCURRENCY = 4;
// After this many failures in a row for one bank, stop sending to that bank for this run.
const BANK_FAILURE_LIMIT = 3;

db.exec(`
  CREATE TABLE IF NOT EXISTS payout_runs (
    run_date TEXT PRIMARY KEY,
    total_kobo INTEGER NOT NULL,
    payout_count INTEGER NOT NULL,
    status TEXT NOT NULL,
    prepared_by TEXT NOT NULL,
    approved_by TEXT,
    summary TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
addColumnIfMissing("payouts", "hold_reason", "TEXT");
addColumnIfMissing("payouts", "run_date", "TEXT");

export interface PayoutRunRow {
  run_date: string;
  total_kobo: number;
  payout_count: number;
  status: string;
  prepared_by: string;
  approved_by: string | null;
  summary: string | null;
  created_at: string;
}

export interface RunPayoutRow {
  merchant_tx_ref: string;
  rider_id: number;
  amount_kobo: number;
  status: string;
  attempts: number;
  last_error: string | null;
  updated_at: string;
  hold_reason: string | null;
  run_date: string | null;
  name: string;
  account_number: string;
  bank_code: string;
  account_name: string;
}

const runPayouts = (date: string): RunPayoutRow[] =>
  row<RunPayoutRow[]>(
    db
      .prepare(
        `SELECT p.*, r.name, r.account_number, r.bank_code, r.account_name FROM payouts p
         JOIN riders r ON r.id = p.rider_id
         WHERE p.run_date = ? ORDER BY p.amount_kobo`
      )
      .all(date)
  );

function hold(ref: string, reason: string): void {
  db.prepare(
    "UPDATE payouts SET status = 'HELD', hold_reason = ?, updated_at = datetime('now') WHERE merchant_tx_ref = ? AND status = 'CREATED'"
  ).run(reason, ref);
}

// ---------- 1. Prepare ----------

export function prepareRun(date: string, preparedBy: string): PayoutRunRow {
  createDailyPayouts(date);
  // Tag the day's payouts with their run. Safe to repeat if we crash in between.
  db.prepare("UPDATE payouts SET run_date = ? WHERE run_date IS NULL AND merchant_tx_ref LIKE ?").run(date, `ezm-payout-r%-${date}`);
  const payouts = runPayouts(date).filter((p) => p.status === "CREATED");
  const total = payouts.reduce((sum, p) => sum + p.amount_kobo, 0);
  const needsApproval = total > AUTO_APPROVE_LIMIT_KOBO;

  db.prepare(
    `INSERT INTO payout_runs (run_date, total_kobo, payout_count, status, prepared_by, approved_by)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(run_date) DO NOTHING`
  ).run(date, total, payouts.length, needsApproval ? "AWAITING_APPROVAL" : "APPROVED", preparedBy, needsApproval ? null : "auto");

  return row<PayoutRunRow>(db.prepare("SELECT * FROM payout_runs WHERE run_date = ?").get(date));
}

// ---------- 2. Approve (four eyes) ----------

export function approveRun(date: string, approver: string): void {
  const run = row<PayoutRunRow | undefined>(db.prepare("SELECT * FROM payout_runs WHERE run_date = ?").get(date));
  if (!run) throw new Error(`No payout run for ${date}`);
  if (run.status !== "AWAITING_APPROVAL") throw new Error(`Run ${date} is ${run.status}`);
  if (approver === run.prepared_by) throw new Error("The person who prepared a run can't approve it");
  db.prepare("UPDATE payout_runs SET status = 'APPROVED', approved_by = ? WHERE run_date = ?").run(approver, date);
}

// ---------- 3. Execute ----------

// Spaces calls out so that, across all workers, no more than `perSecond` start each second.
function rateLimiter(perSecond: number): () => Promise<void> {
  let nextSlot = 0;
  return async () => {
    const now = Date.now();
    const wait = Math.max(0, nextSlot - now);
    nextSlot = Math.max(now, nextSlot) + 1000 / perSecond;
    if (wait > 0) await sleep(wait);
  };
}

// Runs fn over items with at most `concurrency` in progress at once.
async function inPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: concurrency }, async () => {
    while (queue.length > 0) await fn(queue.shift()!);
  });
  await Promise.all(workers);
}

// Bank names come back in different shapes: "OKAFOR, CHINEDU" vs "Chinedu Okafor".
const normalizeName = (name: string): string =>
  name
    .toUpperCase()
    .replace(/[^A-Z ]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .sort()
    .join(" ");

export async function executeRun(date: string): Promise<Record<string, { count: number; total: string }>> {
  // Compare-and-set: only one caller can move an APPROVED run into SENDING.
  const claimed = db.prepare("UPDATE payout_runs SET status = 'SENDING' WHERE run_date = ? AND status = 'APPROVED'").run(date);
  if (claimed.changes === 0) {
    const run = row<PayoutRunRow | undefined>(db.prepare("SELECT * FROM payout_runs WHERE run_date = ?").get(date));
    throw new Error(`Run ${date} is ${run?.status ?? "not prepared"}, not APPROVED`);
  }
  const run = row<PayoutRunRow>(db.prepare("SELECT * FROM payout_runs WHERE run_date = ?").get(date));

  try {
    const ready = runPayouts(date).filter((p) => p.status === "CREATED");
    // The run can only send what was actually approved. Without this, tagging a late delivery's
    // new payout onto an already-approved run_date (see prepareRun) would let it go out with no
    // approval of its own.
    const readyTotal = ready.reduce((sum, p) => sum + p.amount_kobo, 0);
    if (readyTotal > run.total_kobo) {
      throw new Error(
        `Run ${date} grew from ${formatNaira(run.total_kobo)} (approved) to ${formatNaira(readyTotal)}; re-prepare and re-approve before executing`
      );
    }

    // Pre-flight: never start a run the account can't pay for.
    // Use the lower of what Nomba says and what the ledger says, minus a reserve.
    const live = toKobo((await nomba.accounts.getParentBalance()).amount);
    let available = Math.min(live, balanceOf("nomba_balance")) - RESERVE_KOBO;

    const toSend: RunPayoutRow[] = [];
    for (const p of ready) {
      // Smallest first: if money is short, the most riders still get paid.
      if (p.amount_kobo <= available) {
        available -= p.amount_kobo;
        toSend.push(p);
      } else {
        hold(p.merchant_tx_ref, "INSUFFICIENT_FUNDS");
      }
    }

    const waitForSlot = rateLimiter(POSTS_PER_SECOND);
    const bankFailures = new Map<string, number>();
    const bankPaused = (code: string) => (bankFailures.get(code) ?? 0) >= BANK_FAILURE_LIMIT;
    const recordBank = (code: string, ok: boolean) => bankFailures.set(code, ok ? 0 : (bankFailures.get(code) ?? 0) + 1);

    await inPool(toSend, CONCURRENCY, async (p) => {
      if (bankPaused(p.bank_code)) return hold(p.merchant_tx_ref, `BANK_PAUSED:${p.bank_code}`);

      // Check the account still belongs to the rider before every payout.
      let account;
      try {
        await waitForSlot();
        account = await nomba.transfers.lookupBankAccount({ accountNumber: p.account_number, bankCode: p.bank_code });
      } catch (error) {
        // A lookup is a POST, so a 5xx or dropped connection comes back as OutcomeUnknownError
        // (the SDK won't guess whether it landed), not a NombaError. Either way, only a
        // server-side failure or an ambiguous one says anything about the bank itself. A 4xx
        // NombaError (a bad account, or Nomba rate-limiting us despite the limiter) is specific
        // to this one request and must not trip the breaker for every other rider at the same bank.
        if (!(error instanceof NombaError) && !(error instanceof OutcomeUnknownError)) throw error;
        if (error instanceof OutcomeUnknownError || error.status >= 500) recordBank(p.bank_code, false);
        return hold(p.merchant_tx_ref, `LOOKUP_FAILED: ${error instanceof NombaError ? (error.description ?? error.message) : error.message}`);
      }
      if (normalizeName(account.accountName ?? "") !== normalizeName(p.account_name)) {
        return hold(p.merchant_tx_ref, `NAME_MISMATCH: bank says "${account.accountName}"`);
      }

      await waitForSlot();
      const outcome = await sendPayout(p.merchant_tx_ref);
      // UNKNOWN (a timeout or 5xx) is the typical sign of a bank actually being down, as much as
      // an outright FAILED. PENDING, NEEDS_REVIEW and CREATED (a TokenError retry: our own auth,
      // not the bank) don't say anything bad about this bank.
      recordBank(p.bank_code, outcome !== "FAILED" && outcome !== "UNKNOWN");
    });

    const summary = summarize(date);
    db.prepare("UPDATE payout_runs SET status = 'SENT', summary = ? WHERE run_date = ?").run(JSON.stringify(summary), date);
    return summary;
  } catch (error) {
    // Whatever went wrong, the run isn't SENT - reopen it so the remaining CREATED payouts can
    // still go out through a retry, instead of being stuck in SENDING forever.
    db.prepare("UPDATE payout_runs SET status = 'APPROVED' WHERE run_date = ?").run(date);
    throw error;
  }
}

// ---------- 4. Release what was held ----------

// After a person has checked the rider's details. A HELD payout's reference was never sent to
// Nomba (a hold always happens before sendPayout is called), so it's safe to reuse - not because
// a HELD payout has no attempts yet; a TokenError retry or a resend after a 404 can have run up
// attempts before this one got held. Reset them, or a payout released at attempts = MAX_ATTEMPTS
// would go back to CREATED and then silently never be claimable again (sendPayout just returns
// null for it, with no error).
export function releasePayout(ref: string): void {
  atomically(() => {
    const released = db
      .prepare(
        "UPDATE payouts SET status = 'CREATED', attempts = 0, hold_reason = NULL, updated_at = datetime('now') WHERE merchant_tx_ref = ? AND status = 'HELD'"
      )
      .run(ref);
    if (released.changes === 0) throw new Error(`${ref} is not HELD`);
    reopenRun(ref);
  });
}

// A payout Nomba rejected or refunded. The rider is still owed, so pay them again:
// a NEW payment, so a NEW reference (deep dive 1, principle 5).
export async function reissuePayout(ref: string): Promise<string> {
  const old = row<RunPayoutRow | undefined>(db.prepare("SELECT * FROM payouts WHERE merchant_tx_ref = ?").get(ref));
  if (!old || !["FAILED", "REFUNDED"].includes(old.status)) {
    throw new Error(`${ref} is ${old?.status}, only FAILED or REFUNDED payouts can be reissued`);
  }

  // FAILED can be reached on a rejected *resend* of this same reference, which says nothing
  // about whether the very first attempt actually landed (see sendPayout). Ask Nomba directly
  // before paying again: only a confirmed REFUND, or Nomba genuinely never having seen it, means
  // the money never actually left.
  if (old.status === "FAILED") {
    try {
      const transaction = await nomba.requery.fetchParentTransaction({ merchantTxRef: ref });
      if (transaction.status?.toUpperCase() !== "REFUND") {
        throw new Error(`${ref} is FAILED locally but Nomba shows ${transaction.status}; resolve this manually before reissuing`);
      }
    } catch (error) {
      if (!(error instanceof NombaError) || error.status !== 404) throw error;
      // Genuinely never seen by Nomba: safe to reissue.
    }
  }

  return atomically(() => {
    const reissues = row<{ n: number }>(db.prepare("SELECT COUNT(*) AS n FROM payouts WHERE merchant_tx_ref LIKE ?").get(`${ref}-reissue-%`)).n;
    const newRef = `${ref}-reissue-${reissues + 1}`;
    db.prepare("INSERT INTO payouts (merchant_tx_ref, rider_id, amount_kobo, status, run_date) VALUES (?, ?, ?, 'CREATED', ?)").run(
      newRef,
      old.rider_id,
      old.amount_kobo,
      old.run_date
    );
    // Mirrors createDailyPayouts: a CREATED payout is already "committed to", so it's booked as
    // sent (rider_payable -> payouts_in_flight) right away, not when sendPayout actually fires.
    payoutSent({ ref: newRef, riderId: old.rider_id, amountKobo: old.amount_kobo });
    db.prepare("UPDATE deliveries SET payout_ref = ? WHERE payout_ref = ?").run(newRef, ref);
    db.prepare("UPDATE payouts SET status = 'REISSUED', hold_reason = ? WHERE merchant_tx_ref = ?").run(`Replaced by ${newRef}`, ref);
    reopenRun(ref);
    return newRef;
  });
}

// Re-open the run so released or reissued payouts go out on the next execute.
function reopenRun(ref: string): void {
  const { run_date } = row<{ run_date: string }>(db.prepare("SELECT run_date FROM payouts WHERE merchant_tx_ref = ?").get(ref));
  db.prepare("UPDATE payout_runs SET status = 'APPROVED' WHERE run_date = ? AND status = 'SENT'").run(run_date);
}

export function summarize(date: string): Record<string, { count: number; total: string }> {
  const totals: Record<string, { count: number; kobo: number }> = {};
  for (const p of runPayouts(date)) {
    const key = p.status === "HELD" ? `HELD (${p.hold_reason!.split(":")[0]})` : p.status;
    totals[key] ??= { count: 0, kobo: 0 };
    totals[key]!.count++;
    totals[key]!.kobo += p.amount_kobo;
  }
  return Object.fromEntries(Object.entries(totals).map(([k, t]) => [k, { count: t.count, total: formatNaira(t.kobo) }]));
}
