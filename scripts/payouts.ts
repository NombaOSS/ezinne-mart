import { db } from "../src/db.js";
import { toKobo } from "../src/money.js";
import { addRider, createDailyPayouts, describePayouts, resolvePayouts, sendPayout } from "../src/payouts.js";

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
    db.prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (?, ?, ?)").run(
      Number(riderId),
      toKobo(Number(fee)),
      date
    );
    console.log(`Delivery recorded for rider #${riderId}`);
    break;
  }
  case "run": {
    // Pay for a closed day, e.g. yesterday. Safe to run as many times as you like.
    const [date] = args;
    const created = createDailyPayouts(date!);
    console.log(`Created ${created.length} payout(s) for ${date}`);

    const ready = db.prepare("SELECT merchant_tx_ref FROM payouts WHERE status = 'CREATED'").all() as {
      merchant_tx_ref: string;
    }[];
    for (const { merchant_tx_ref } of ready) {
      console.log(`→ ${merchant_tx_ref}: ${await sendPayout(merchant_tx_ref)}`);
    }
    break;
  }
  case "resolve": {
    await resolvePayouts();
    break;
  }
  default: {
    console.log(describePayouts().join("\n") || "No payouts yet");
  }
}
