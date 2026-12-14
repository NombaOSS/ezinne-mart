// Checks the things that mean money is stuck or the books are wrong.
// Exit code: 0 all fine, 1 something needs a look, 2 wake someone up.
// Run it every few minutes from your monitoring tool or cron.
import { IN_FLIGHT_BILL_STATUSES } from "../src/bills.js";
import { IN_FLIGHT_SWEEP_STATUSES } from "../src/branches.js";
import "../src/inbox.js";
import "../src/payout-runs.js";
import { db } from "../src/db.js";
import { ledgerBalanced, trialBalance } from "../src/ledger.js";
import { formatNaira } from "../src/money.js";
import { IN_FLIGHT_PAYOUT_STATUSES } from "../src/payouts.js";
import { proveBalance } from "../src/reconciliation.js";

const inList = (statuses: string[]) => statuses.map((s) => `'${s}'`).join(",");

const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
const results: { check: string; status: string; detail: string }[] = [];
const check = (name: string, level: string, problem: boolean, detail: string) =>
  results.push({ check: name, status: problem ? level : "OK", detail: problem ? detail : "" });

// Money that's stuck: Ezinne Mart doesn't know what happened to it.
const stuckEvents = count(
  "SELECT COUNT(*) AS n FROM webhook_inbox WHERE processed_at IS NULL AND received_at < datetime('now', '-10 minutes')"
);
check("Webhook inbox", "CRITICAL", stuckEvents > 0, `${stuckEvents} event(s) unprocessed for over 10 minutes`);

const unsurePayouts = count(
  `SELECT COUNT(*) AS n FROM payouts WHERE status IN (${inList(IN_FLIGHT_PAYOUT_STATUSES)}) AND updated_at < datetime('now', '-30 minutes')`
);
check("Payouts", "CRITICAL", unsurePayouts > 0, `${unsurePayouts} payout(s) unsure for over 30 minutes`);

const unsureBills = count(
  `SELECT COUNT(*) AS n FROM bill_purchases WHERE status IN (${inList(IN_FLIGHT_BILL_STATUSES)}) AND created_at < datetime('now', '-30 minutes')`
);
check("Bill purchases", "CRITICAL", unsureBills > 0, `${unsureBills} purchase(s) unsure for over 30 minutes`);

const unsureSweeps = count(
  `SELECT COUNT(*) AS n FROM sweeps WHERE status IN (${inList(IN_FLIGHT_SWEEP_STATUSES)}) AND updated_at < datetime('now', '-30 minutes')`
);
check("Branch sweeps", "CRITICAL", unsureSweeps > 0, `${unsureSweeps} sweep(s) unsure for over 30 minutes`);

// Work waiting for a person: not an emergency, but it shouldn't pile up.
const review =
  count("SELECT COUNT(*) AS n FROM bill_purchases WHERE status = 'NEEDS_REVIEW'") +
  count("SELECT COUNT(*) AS n FROM payouts WHERE status IN ('NEEDS_REVIEW','HELD')");
check("Waiting for a person", "WARN", review > 0, `${review} item(s) need review`);

// The books.
const rows = trialBalance();
const debits = rows.reduce((s, r) => s + r.debits, 0);
const credits = rows.reduce((s, r) => s + r.credits, 0);
check("Ledger balanced", "CRITICAL", !ledgerBalanced(), `debits ${formatNaira(debits)} ≠ credits ${formatNaira(credits)}`);

const lastRun = (db.prepare("SELECT MAX(run_date) AS d FROM recon_items").get() as { d: string | null }).d;
const daysSince = lastRun ? (Date.now() - Date.parse(`${lastRun}T00:00:00+01:00`)) / 86_400_000 : Infinity;
check("Reconciliation ran", "WARN", daysSince > 2, lastRun ? `last run was for ${lastRun}` : "never run");

if (lastRun) {
  const proof = await proveBalance();
  check(
    "Nomba vs ledger explained",
    "CRITICAL",
    proof.differenceKobo !== proof.explainedKobo,
    `${formatNaira(proof.differenceKobo - proof.explainedKobo)} of difference is unexplained`
  );
}

console.table(results);
const worst = results.some((r) => r.status === "CRITICAL") ? 2 : results.some((r) => r.status === "WARN") ? 1 : 0;
process.exitCode = worst;
