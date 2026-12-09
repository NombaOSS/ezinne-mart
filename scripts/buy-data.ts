import type { Network } from "@nomba/node-sdk";
import { buyData } from "../src/bills.js";

const [customerId, phoneNumber, network, productId] = process.argv.slice(2);
if (!productId) {
  console.error("Usage: npx tsx --env-file=.env scripts/buy-data.ts <customerId> <phone> <network> <productId>");
  process.exit(1);
}

const result = await buyData({
  customerId: Number(customerId),
  phoneNumber: phoneNumber!,
  network: network as Network,
  productId,
});
console.log(`Data purchase ${result.merchantTxRef}: ${result.status}`);
