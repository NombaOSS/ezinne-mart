import { setTimeout as sleep } from "node:timers/promises";
import { checkCounterSale, startCounterSale } from "../src/counter.js";

const [terminalId, amount] = process.argv.slice(2);
if (!amount) {
  console.error("Usage: npx tsx --env-file=.env scripts/charge-at-counter.ts <terminalId> <amount>");
  process.exit(1);
}

const merchantTxRef = await startCounterSale({ terminalId: terminalId!, amount: Number(amount) });
console.log(`₦${amount} sent to terminal ${terminalId}. Ask the customer to tap or insert their card.`);

// Check every 5 seconds for up to 2 minutes.
for (let attempt = 1; attempt <= 24; attempt++) {
  const status = await checkCounterSale(merchantTxRef);
  if (status === "PAID") {
    console.log("✔ Paid. Hand over the receipt.");
    process.exit(0);
  }
  if (status === "FAILED") {
    console.log("✘ Payment failed. Ask for another card or another payment method.");
    process.exit(1);
  }
  await sleep(5000);
}

console.log(`Still waiting on ${merchantTxRef}. Don't take a second payment: check again before retrying.`);
