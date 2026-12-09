import { nomba } from "../src/nomba.js";

const network = process.argv[2];
if (!network) {
  console.error("Usage: npx tsx --env-file=.env scripts/data-plans.ts <MTN|GLO|AIRTEL|9MOBILE>");
  process.exit(1);
}

const plans = (await nomba.billData.getDataPlans(network)).data;

for (const plan of plans) {
  console.log(`${plan.productId.padEnd(16)} ₦${String(plan.amount).padStart(7)}  ${plan.plan}`);
}
