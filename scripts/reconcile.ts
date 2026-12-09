import { resolveBills } from "../src/bills.js";
import { checkCounterSale } from "../src/counter.js";
import { db, row } from "../src/db.js";
import { stuckRefunds } from "../src/orders.js";

// 1. Bill purchases we never got a final answer for.
const billsChecked = await resolveBills();

// Card refunds a transport failure left locked, with no way to tell if Nomba received them.
for (const order of stuckRefunds()) {
  console.log(`! ${order.reference} is REFUND_PENDING with no confirmed outcome, needs a human`);
}

// 2. Counter sales still waiting for a card. One bad row (a network error, an amount mismatch)
// is logged and skipped, not left to abort every sale after it.
const waitingSales = row<{ merchant_tx_ref: string }[]>(
  db.prepare("SELECT merchant_tx_ref FROM counter_sales WHERE status = 'WAITING_FOR_CARD'").all()
);
let salesChecked = 0;
for (const sale of waitingSales) {
  try {
    console.log(`${sale.merchant_tx_ref}: ${await checkCounterSale(sale.merchant_tx_ref)}`);
    salesChecked++;
  } catch (error) {
    console.error(`${sale.merchant_tx_ref}: ${error instanceof Error ? error.message : error}`);
  }
}

console.log(`Checked ${billsChecked} bill purchase(s) and ${salesChecked} counter sale(s).`);
