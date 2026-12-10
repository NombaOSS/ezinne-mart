// One-off: move every pre-ledger table's history into the double-entry ledger.
// Safe to run more than once: every posting keeps its source row's reference, so a re-run just
// finds everything already posted and migrates nothing new.
//
// Run this BEFORE deploying the ledger-based code (wallet.ts now reads balances from the ledger,
// not wallet_entries): deploying first would make every wallet read as 0 and every debit throw
// InsufficientFundsError until this has run.
import { billSettled, cardRefund, cardSale, deliveryEarned, payoutRefunded, payoutSent, payoutSettled } from "../src/accounting.js";
import "../src/bills.js";
import "../src/counter.js";
import "../src/orders.js";
import "../src/payouts.js";
import { atomically, db, row } from "../src/db.js";
import { balanceOf, customerWallet, post } from "../src/ledger.js";
import { nomba } from "../src/nomba.js";
import { contraAccount } from "../src/wallet.js";

const hasOldTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'wallet_entries'").get();
if (!hasOldTable) {
  console.log("No wallet_entries table: nothing to migrate.");
  process.exit(0);
}

interface OldWalletEntryRow {
  customer_id: number;
  amount_kobo: number;
  reason: string;
  reference: string;
}

let migrated = 0;
let settledBills = 0;
let settledCounterSales = 0;
let settledOrders = 0;
let refundedOrders = 0;
let earnedDeliveries = 0;
let sentPayouts = 0;

atomically(() => {
  const rows = row<OldWalletEntryRow[]>(db.prepare("SELECT * FROM wallet_entries ORDER BY id").all());
  for (const entry of rows) {
    const wallet = customerWallet(entry.customer_id);
    const amount = Math.abs(entry.amount_kobo);
    const toWallet = entry.amount_kobo > 0;
    const posted = post({
      reference: entry.reference,
      description: `${entry.reason} (migrated)`,
      entries: toWallet
        ? [{ account: contraAccount(entry.reason), debit: amount }, { account: wallet, credit: amount }]
        : [{ account: wallet, debit: amount }, { account: contraAccount(entry.reason), credit: amount }],
    });
    if (posted) migrated++;
  }

  // Bill purchases that already succeeded: the money left the Nomba account.
  for (const bill of row<{ merchant_tx_ref: string; amount_kobo: number }[]>(
    db.prepare("SELECT merchant_tx_ref, amount_kobo FROM bill_purchases WHERE status = 'SUCCESS'").all()
  )) {
    if (billSettled({ merchantTxRef: bill.merchant_tx_ref, amountKobo: bill.amount_kobo })) settledBills++;
  }

  // In-store card sales that already went through.
  for (const sale of row<{ merchant_tx_ref: string; amount_kobo: number }[]>(
    db.prepare("SELECT merchant_tx_ref, amount_kobo FROM counter_sales WHERE status = 'PAID'").all()
  )) {
    if (cardSale({ reference: sale.merchant_tx_ref, amountKobo: sale.amount_kobo, description: "In-store card sale (migrated)" }))
      settledCounterSales++;
  }

  // Card orders: the sale itself, plus a single combined refund if any of it was refunded.
  // Orders only keep the running refunded_kobo total, not each refund's own amount and date, so
  // a partially- or fully-refunded order backfills as one refund of the whole refunded_kobo.
  for (const order of row<{ reference: string; amount_kobo: number; refunded_kobo: number; status: string }[]>(
    db.prepare("SELECT reference, amount_kobo, refunded_kobo, status FROM orders WHERE status IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')").all()
  )) {
    if (cardSale({ reference: order.reference, amountKobo: order.amount_kobo, description: "Card order paid (migrated)" })) settledOrders++;
    if (order.refunded_kobo > 0) {
      if (cardRefund({ reference: `${order.reference}:refund:migrated`, amountKobo: order.refunded_kobo })) refundedOrders++;
    }
  }

  // Deliveries: what's owed to each rider, whether or not a payout has gone out for it yet.
  for (const delivery of row<{ id: number; rider_id: number; fee_kobo: number }[]>(
    db.prepare("SELECT id, rider_id, fee_kobo FROM deliveries").all()
  )) {
    if (deliveryEarned({ deliveryId: delivery.id, riderId: delivery.rider_id, feeKobo: delivery.fee_kobo })) earnedDeliveries++;
  }

  // Payouts: anything past CREATED has actually been sent to Nomba at least once.
  for (const payout of row<{ merchant_tx_ref: string; rider_id: number; amount_kobo: number; status: string }[]>(
    db.prepare("SELECT merchant_tx_ref, rider_id, amount_kobo, status FROM payouts WHERE status != 'CREATED'").all()
  )) {
    if (payoutSent({ ref: payout.merchant_tx_ref, riderId: payout.rider_id, amountKobo: payout.amount_kobo })) sentPayouts++;
    if (payout.status === "SUCCESS") payoutSettled({ ref: payout.merchant_tx_ref, amountKobo: payout.amount_kobo });
    if (payout.status === "REFUNDED") payoutRefunded({ ref: payout.merchant_tx_ref, riderId: payout.rider_id, amountKobo: payout.amount_kobo });
  }
});

console.log(`Migrated ${migrated} of their wallet entries, ${settledBills} settled bill(s), ${settledCounterSales} counter sale(s),`);
console.log(`${settledOrders} card order(s) (${refundedOrders} with a refund), ${earnedDeliveries} deliveries, ${sentPayouts} sent payout(s).`);

// Subscriptions don't keep a record of past charges once the cycle rolls over (only the current
// pending_reference is stored), so past subscription income can't be reconstructed here. New
// charges post correctly going forward; this is a known gap in the historical backfill.
console.log("Note: past subscription charges are not backfilled - no history of them is kept.");

// Every customer's wallet balance must be exactly what it was before the migration.
const oldBalances = row<{ customer_id: number; old_balance: number }[]>(
  db.prepare("SELECT customer_id, SUM(amount_kobo) AS old_balance FROM wallet_entries GROUP BY customer_id").all()
);
const mismatches = oldBalances.filter(
  ({ customer_id, old_balance }) => balanceOf(`customer_wallet:${customer_id}`) !== old_balance
);

if (mismatches.length > 0) {
  console.error(`Balance mismatch for customers: ${mismatches.map((m) => m.customer_id).join(", ")}`);
  process.exitCode = 1;
} else {
  console.log("All wallet balances match ✔");
}

// nomba_balance should now reflect every card sale and settled bill/payout too, but deliveries,
// in-flight payouts and un-backfilled subscription charges mean it still won't exactly match what
// Nomba reports - compare it by hand against nomba.accounts.getParentBalance() before trusting it.
const parentBalance = await nomba.accounts.getParentBalance();
console.log(`Ledger's nomba_balance: ${balanceOf("nomba_balance")} kobo. Nomba reports: ${parentBalance.amount} ${parentBalance.currency}.`);
