import { formatNaira } from "../src/money.js";
import { trialBalance, type AccountType } from "../src/ledger.js";

const rows = trialBalance();
const totals: Record<AccountType, number> = { asset: 0, liability: 0, revenue: 0, expense: 0 };
let debits = 0;
let credits = 0;

console.log("Account                               Debits          Credits         Balance");
for (const row of rows) {
  const balance = row.normal_balance === "debit" ? row.debits - row.credits : row.credits - row.debits;
  totals[row.type] += row.type === "revenue" && row.normal_balance === "debit" ? -balance : balance;
  debits += row.debits;
  credits += row.credits;
  if (row.debits || row.credits) {
    console.log(
      `${row.code.padEnd(30)} ${formatNaira(row.debits).padStart(15)} ${formatNaira(row.credits).padStart(15)} ${formatNaira(balance).padStart(15)}`
    );
  }
}

console.log(`\nTotal debits ${formatNaira(debits)}, total credits ${formatNaira(credits)}: ${debits === credits ? "balanced ✔" : "UNBALANCED ✘"}`);

// The accounting equation: what Ezinne Mart has = what it owes + what it has earned.
const profit = totals.revenue - totals.expense;
console.log(`\nAssets                 ${formatNaira(totals.asset)}`);
console.log(`Liabilities            ${formatNaira(totals.liability)}  (customer wallets, riders, money in flight)`);
console.log(`Profit so far          ${formatNaira(profit)}  (revenue ${formatNaira(totals.revenue)} − expenses ${formatNaira(totals.expense)})`);
console.log(
  totals.asset === totals.liability + profit
    ? "Assets = Liabilities + Profit ✔"
    : `Assets ≠ Liabilities + Profit ✘ (off by ${formatNaira(totals.asset - totals.liability - profit)})`
);
