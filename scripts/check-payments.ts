import { nomba } from "../src/nomba.js";

const accountNumber = process.argv[2];
if (!accountNumber) {
  console.error("Usage: npx tsx --env-file=.env scripts/check-payments.ts <accountNumber>");
  process.exit(1);
}

const page = await nomba.transactions.listVirtualAccountTransactions({ accountNumber });
const payments = page.results ?? [];

if (payments.length === 0) {
  console.log("No payments yet. Give the transfer a moment, then try again.");
}

for (const payment of payments) {
  console.log(
    `${payment.timeCreated}  ₦${payment.amount}  from ${payment.senderName ?? "unknown sender"}  [${payment.status}]`
  );
}
