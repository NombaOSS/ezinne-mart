import { NombaError } from "@nomba/node-sdk";
import { type BillPurchaseRow, markBillFailed, markBillSucceeded } from "../src/bills.js";
import { checkCounterSale } from "../src/counter.js";
import { db, row } from "../src/db.js";
import { nomba } from "../src/nomba.js";

const FINAL_FAILURES = ["PAYMENT_FAILED", "CANCELLED", "REVERSED_BY_VENDOR", "REFUND"];

// 1. Bill purchases we never got a final answer for.
const unsettledBills = row<BillPurchaseRow[]>(
  db
    .prepare(
      `SELECT * FROM bill_purchases
       WHERE status IN ('PROCESSING', 'PENDING')
         AND created_at < datetime('now', '-2 minutes')`
    )
    .all()
);

for (const bill of unsettledBills) {
  try {
    const transaction = await nomba.requery.fetchParentTransaction({ merchantTxRef: bill.merchant_tx_ref });

    if (transaction.status === "SUCCESS") {
      markBillSucceeded(bill.merchant_tx_ref, transaction);
      console.log(`✔ ${bill.merchant_tx_ref} succeeded`);
    } else if (FINAL_FAILURES.includes(transaction.status)) {
      markBillFailed(bill.merchant_tx_ref, transaction.status);
      console.log(`✘ ${bill.merchant_tx_ref} failed (${transaction.status}), wallet refunded`);
    } else {
      console.log(`… ${bill.merchant_tx_ref} still ${transaction.status}`);
    }
  } catch (error) {
    if (!(error instanceof NombaError) || error.status !== 404) throw error;

    // Nomba has no record of it. Give it 30 minutes before asking a human to look.
    const isOld = row<{ old: number }>(
      db
        .prepare("SELECT created_at < datetime('now', '-30 minutes') AS old FROM bill_purchases WHERE merchant_tx_ref = ?")
        .get(bill.merchant_tx_ref)
    ).old;
    if (isOld) {
      db.prepare("UPDATE bill_purchases SET status = 'NEEDS_REVIEW' WHERE merchant_tx_ref = ?").run(bill.merchant_tx_ref);
      console.log(`? ${bill.merchant_tx_ref} not found at Nomba after 30 minutes, flagged for review`);
    }
  }
}

// 2. Counter sales still waiting for a card.
const waitingSales = row<{ merchant_tx_ref: string }[]>(
  db.prepare("SELECT merchant_tx_ref FROM counter_sales WHERE status = 'WAITING_FOR_CARD'").all()
);
for (const sale of waitingSales) {
  console.log(`${sale.merchant_tx_ref}: ${await checkCounterSale(sale.merchant_tx_ref)}`);
}

console.log(`Checked ${unsettledBills.length} bill purchase(s) and ${waitingSales.length} counter sale(s).`);
