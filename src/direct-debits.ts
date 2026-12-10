import { NombaError, OutcomeUnknownError } from "@nomba/node-sdk";
import { db, row } from "./db.js";
import { nomba } from "./nomba.js";

// Nomba's debitMandate has no reference field, so Nomba can't tell a retry from a second
// debit. This table is the guard instead: one row per mandate per week, claimed before calling.
db.exec(`
  CREATE TABLE IF NOT EXISTS mandate_debits (
    mandate_id TEXT NOT NULL,
    week_start TEXT NOT NULL,
    amount TEXT NOT NULL,
    status TEXT NOT NULL,
    detail TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (mandate_id, week_start)
  );
`);

export interface MandateDebitRow {
  mandate_id: string;
  week_start: string;
  amount: string;
  status: string;
  detail: string | null;
  updated_at: string;
}

// The Monday that starts the current week, in Lagos time (UTC+1), as YYYY-MM-DD.
export function weekStart(now = new Date()): string {
  const lagos = new Date(now.getTime() + 60 * 60 * 1000);
  const daysSinceMonday = (lagos.getUTCDay() + 6) % 7;
  return new Date(lagos.getTime() - daysSinceMonday * 86_400_000).toISOString().slice(0, 10);
}

// Nomba's docs show both "ACTIVE" and "Active", "ADVICE_SENT" and "Advice Sent".
const normalize = (value?: string) => (value ?? "").trim().toUpperCase().replace(/\s+/g, "_");

export type MandateDebitOutcome = "DEBITED" | "NOT_READY" | "ALREADY_DONE" | "FAILED" | "UNKNOWN";

// Debits a mandate at most once per week, and only once Nomba says it can be debited.
export async function debitMandateThisWeek(
  mandateId: string,
  amountNaira: number
): Promise<{ outcome: MandateDebitOutcome; detail: string }> {
  // Only an ACTIVE mandate whose advice has been sent can be debited (activation can take up to
  // 72 hours). Check before claiming the week, so a mandate that isn't ready can be tried later.
  const { mandateStatus, mandateAdviceStatus } = await nomba.directDebits.getMandateStatus(mandateId);
  if (normalize(mandateStatus) !== "ACTIVE" || normalize(mandateAdviceStatus) !== "ADVICE_SENT") {
    return { outcome: "NOT_READY", detail: `${mandateStatus ?? "?"}, ${mandateAdviceStatus ?? "?"}` };
  }

  const week = weekStart();
  const amount = amountNaira.toFixed(2);
  // Claim the week. A row that already exists blocks the debit, unless Nomba definitely refused it.
  const claimed = db
    .prepare(
      `INSERT INTO mandate_debits (mandate_id, week_start, amount, status) VALUES (?, ?, ?, 'SENDING')
       ON CONFLICT (mandate_id, week_start) DO UPDATE SET status = 'SENDING', amount = excluded.amount,
         detail = NULL, updated_at = datetime('now')
       WHERE mandate_debits.status = 'FAILED'`
    )
    .run(mandateId, week, amount);
  if (claimed.changes === 0) {
    const existing = row<MandateDebitRow>(
      db.prepare("SELECT * FROM mandate_debits WHERE mandate_id = ? AND week_start = ?").get(mandateId, week)
    );
    return { outcome: "ALREADY_DONE", detail: `week of ${week} is already ${existing.status}` };
  }

  const save = (status: string, detail: string) =>
    db
      .prepare("UPDATE mandate_debits SET status = ?, detail = ?, updated_at = datetime('now') WHERE mandate_id = ? AND week_start = ?")
      .run(status, detail, mandateId, week);

  try {
    const result = await nomba.directDebits.debitMandate({ mandateId, amount });
    const detail = `${result.status ?? ""} ${result.message ?? ""}`.trim();
    save("DEBITED", detail);
    return { outcome: "DEBITED", detail };
  } catch (error) {
    if (error instanceof OutcomeUnknownError) {
      // Nomba may have debited the customer. Leave the week claimed so nothing retries blind;
      // a person checks the customer's statement or the mandate before clearing it.
      save("UNKNOWN", error.message);
      return { outcome: "UNKNOWN", detail: error.message };
    }
    if (error instanceof NombaError) {
      // A definite refusal: nothing was debited, so the week can be tried again.
      const detail = error.description ?? error.message;
      save("FAILED", detail);
      return { outcome: "FAILED", detail };
    }
    save("UNKNOWN", error instanceof Error ? error.message : String(error));
    throw error;
  }
}
