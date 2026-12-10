import { type CustomerRow, db, row } from "../src/db.js";
import { payElectricity } from "../src/bills.js";
import { nomba } from "../src/nomba.js";

const [customerId, disco, meterNumber, meterType, amount] = process.argv.slice(2);
if (!amount) {
  const discos = (await nomba.billElectricity.getElectricityProviders()).data;
  console.error(
    "Usage: npx tsx --env-file=.env scripts/pay-electricity.ts <customerId> <disco> <meterNumber> <PREPAID|POSTPAID> <amount>"
  );
  console.error(`Discos: ${discos.map((d) => d.id).join(", ")}`);
  process.exit(1);
}

// Show who the meter belongs to before paying. payElectricity() re-checks this itself, so the
// payment is still safe even if this script is skipped.
const meter = await nomba.electricity.lookupMeter({ disco: disco!, customerId: meterNumber! });
console.log(`Meter ${meterNumber}: ${meter.name}, ${meter.address}`);

// Pay from the wallet.
const customer = row<Pick<CustomerRow, "name">>(
  db.prepare("SELECT name FROM customers WHERE id = ?").get(Number(customerId))
);
const result = await payElectricity({
  customerId: Number(customerId),
  disco: disco!,
  meterNumber: meterNumber!,
  meterType: meterType!,
  amount: Number(amount),
  payerName: customer.name,
});

console.log(`Electricity payment ${result.merchantTxRef}: ${result.status}`);
if (result.status === "SUCCESS") {
  const phcnToken = (result.result.meta as { phcnToken?: string } | undefined)?.phcnToken;
  if (phcnToken) console.log(`Token: ${phcnToken}`);
}
