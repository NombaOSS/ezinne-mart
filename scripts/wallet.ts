import { type CustomerRow, db, row, type WalletEntryRow } from "../src/db.js";
import { formatNaira } from "../src/money.js";
import { balanceOf } from "../src/wallet.js";

const customerId = Number(process.argv[2]);
const customer = row<CustomerRow | undefined>(db.prepare("SELECT * FROM customers WHERE id = ?").get(customerId));
if (!customer) {
  console.error("Usage: npx tsx --env-file=.env scripts/wallet.ts <customerId>");
  process.exit(1);
}

console.log(`${customer.name}'s wallet: ${formatNaira(balanceOf(customerId))}\n`);

const entries = row<WalletEntryRow[]>(
  db.prepare("SELECT * FROM wallet_entries WHERE customer_id = ? ORDER BY id").all(customerId)
);

for (const entry of entries) {
  console.log(`${entry.created_at}  ${formatNaira(entry.amount_kobo).padStart(14)}  ${entry.reason}`);
}
