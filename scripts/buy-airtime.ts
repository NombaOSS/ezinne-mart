import type { Network } from "@nomba/node-sdk";
import { buyAirtime } from "../src/bills.js";
import { formatNaira } from "../src/money.js";
import { balanceOf } from "../src/wallet.js";

const [customerId, phoneNumber, network, amount] = process.argv.slice(2);
if (!amount) {
  console.error(
    "Usage: npx tsx --env-file=.env scripts/buy-airtime.ts <customerId> <phone> <MTN|GLO|AIRTEL|9MOBILE> <amount>"
  );
  process.exit(1);
}

const result = await buyAirtime({
  customerId: Number(customerId),
  phoneNumber: phoneNumber!,
  network: network as Network,
  amount: Number(amount),
});

console.log(`Airtime purchase ${result.merchantTxRef}: ${result.status}`);
if (result.status === "FAILED") console.log(`Reason: ${result.reason}`);
console.log(`Wallet balance: ${formatNaira(balanceOf(Number(customerId)))}`);
