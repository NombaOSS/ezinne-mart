import { type CustomerRow, db, row } from "../src/db.js";
import { formatNaira } from "../src/money.js";
import { balanceOf } from "../src/wallet.js";

const customerId = Number(process.argv[2]);
const customer = row<CustomerRow | undefined>(db.prepare("SELECT * FROM customers WHERE id = ?").get(customerId));
if (!customer) {
  console.error("Usage: npx tsx --env-file=.env scripts/wallet.ts <customerId>");
  process.exit(1);
}

console.log(`${customer.name}'s wallet: ${formatNaira(balanceOf(customerId))}\n`);

const entries = row<{ created_at: string; description: string; direction: "debit" | "credit"; amount_kobo: number }[]>(
  db
    .prepare(
      `SELECT t.created_at, t.description, e.direction, e.amount_kobo
       FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
       WHERE e.account_code = ? ORDER BY e.id`
    )
    .all(`customer_wallet:${customerId}`)
);

for (const entry of entries) {
  // A wallet is money Ezinne Mart owes the customer: credits add to it, debits take from it.
  const signed = entry.direction === "credit" ? entry.amount_kobo : -entry.amount_kobo;
  console.log(`${entry.created_at}  ${formatNaira(signed).padStart(14)}  ${entry.description}`);
}
