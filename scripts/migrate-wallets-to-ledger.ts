// One-off: copy the beginner series' wallet_entries into the ledger.
// Safe to run more than once: every row keeps its original reference.
import { billSettled } from "../src/accounting.js";
import "../src/bills.js";
import { db, row } from "../src/db.js";
import { customerWallet, post } from "../src/ledger.js";

const hasOldTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'wallet_entries'").get();
if (!hasOldTable) {
  console.log("No wallet_entries table: nothing to migrate.");
  process.exit(0);
}

function contraAccount(reason: string): string {
  if (reason === "wallet_funding") return "nomba_balance"; // Old rows have no fee recorded.
  if (reason === "order") return "sales_revenue";
  if (reason === "order_refund") return "sales_refunds";
  if (reason.startsWith("bill:") || reason.startsWith("refund:")) return "bills_in_flight";
  throw new Error(`Don't know where "${reason}" goes`);
}

interface OldWalletEntryRow {
  customer_id: number;
  amount_kobo: number;
  reason: string;
  reference: string;
}

const rows = row<OldWalletEntryRow[]>(db.prepare("SELECT * FROM wallet_entries ORDER BY id").all());
let migrated = 0;

for (const entry of rows) {
  const wallet = customerWallet(entry.customer_id);
  const amount = Math.abs(entry.amount_kobo);
  const toWallet = entry.amount_kobo > 0;

  const posted = post({
    reference: entry.reference,
    description: `${entry.reason} (migrated)`,
    entries: toWallet
      ? [{ account: contraAccount(entry.reason), debit: amount }, { account: wallet, credit: amount }]
      : [{ account: wallet, debit: amount }, { account: contraAccount(entry.reason), credit: amount }],
  });
  if (posted) migrated++;
}

console.log(`Migrated ${migrated} of ${rows.length} wallet entries.`);

// Bill purchases that already succeeded: the money left the Nomba account, so settle them.
const settledBills = row<{ merchant_tx_ref: string; amount_kobo: number }[]>(
  db.prepare("SELECT merchant_tx_ref, amount_kobo FROM bill_purchases WHERE status = 'SUCCESS'").all()
);
const settled = settledBills.filter((b) => billSettled({ merchantTxRef: b.merchant_tx_ref, amountKobo: b.amount_kobo })).length;
console.log(`Settled ${settled} earlier bill purchase(s).`);

// Every customer's balance must be exactly what it was.
const oldBalances = row<{ customer_id: number; old_balance: number }[]>(
  db.prepare("SELECT customer_id, SUM(amount_kobo) AS old_balance FROM wallet_entries GROUP BY customer_id").all()
);
const mismatches = oldBalances.filter(({ customer_id, old_balance }) => {
  const result = row<{ balance: number }>(
    db
      .prepare(
        `SELECT COALESCE(SUM(CASE direction WHEN 'credit' THEN amount_kobo ELSE -amount_kobo END), 0) AS balance
         FROM ledger_entries WHERE account_code = ?`
      )
      .get(`customer_wallet:${customer_id}`)
  );
  return result.balance !== old_balance;
});

console.log(
  mismatches.length === 0
    ? "All wallet balances match ✔"
    : `Balance mismatch for customers: ${mismatches.map((m) => m.customer_id).join(", ")}`
);
