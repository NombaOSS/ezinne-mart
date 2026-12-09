import { addRider, describePayouts, recordDelivery, resolvePayouts } from "../src/payouts.js";

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case "add-rider": {
    const [name, accountNumber, bankCode] = args;
    const { id, accountName } = await addRider({ name: name!, accountNumber: accountNumber!, bankCode: bankCode! });
    console.log(`Rider #${id} added. Bank name on account: ${accountName}`);
    break;
  }
  case "delivery": {
    const [riderId, fee, date] = args;
    if (!date) {
      console.error("Usage: npx tsx --env-file=.env scripts/payouts.ts delivery <riderId> <fee> <YYYY-MM-DD>");
      process.exit(1);
    }
    recordDelivery({ riderId: Number(riderId), feeNaira: Number(fee), date });
    console.log(`Delivery recorded for rider #${riderId}`);
    break;
  }
  case "resolve": {
    await resolvePayouts();
    break;
  }
  case "run": {
    console.error(
      "`run` was removed: it sent every CREATED payout directly, skipping approval, the funds " +
        "check, the bank name re-check, the rate limit and the circuit breaker. " +
        "Use scripts/payout-run.ts prepare/approve/execute instead."
    );
    process.exit(1);
    break;
  }
  default: {
    console.log(describePayouts().join("\n") || "No payouts yet");
  }
}
