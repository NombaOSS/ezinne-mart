import { NombaError } from "@nomba/node-sdk";
import { cardSale } from "./accounting.js";
import { atomically, db, row } from "./db.js";
import { toKobo } from "./money.js";
import { nomba } from "./nomba.js";
import { isFinalFailure } from "./transaction-status.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS counter_sales (
    merchant_tx_ref TEXT PRIMARY KEY,
    terminal_id TEXT NOT NULL,
    amount_kobo INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

export interface CounterSaleRow {
  merchant_tx_ref: string;
  terminal_id: string;
  amount_kobo: number;
  status: string;
  created_at: string;
}

const setStatus = db.prepare("UPDATE counter_sales SET status = ? WHERE merchant_tx_ref = ?");

export function isCounterSaleInFlight(merchantTxRef: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM counter_sales WHERE merchant_tx_ref = ? AND status = 'WAITING_FOR_CARD'").get(merchantTxRef)
  );
}

function markPaid(merchantTxRef: string): void {
  const sale = row<CounterSaleRow>(db.prepare("SELECT * FROM counter_sales WHERE merchant_tx_ref = ?").get(merchantTxRef));
  atomically(() => {
    setStatus.run("PAID", merchantTxRef);
    cardSale({ reference: merchantTxRef, amountKobo: sale.amount_kobo, description: "In-store card sale" });
  });
}

// Sends the amount to the terminal so the cashier doesn't have to type it.
export async function startCounterSale({ terminalId, amount }: { terminalId: string; amount: number }): Promise<string> {
  const merchantTxRef = `ezm-counter-${crypto.randomUUID()}`;
  db.prepare(
    "INSERT INTO counter_sales (merchant_tx_ref, terminal_id, amount_kobo, status) VALUES (?, ?, ?, 'WAITING_FOR_CARD')"
  ).run(merchantTxRef, terminalId, toKobo(amount));

  let completed = false;
  await nomba.terminals.pushPaymentRequest(
    terminalId,
    { merchantTxRef, amount, currency: "NGN" },
    {
      // "completed" straight away is rare: usually the customer still has to tap or insert a card.
      // Don't mark it PAID here: go through checkCounterSale, which also checks the amount, so
      // there's only one way a sale can become PAID.
      onSuccess: () => {
        completed = true;
      },
      onPending: () => {}, // Still waiting for the card. checkCounterSale confirms it later.
      onFailed: () => {
        setStatus.run("FAILED", merchantTxRef);
      },
    }
  );

  if (completed) await checkCounterSale(merchantTxRef);
  return merchantTxRef;
}

export type CounterSaleStatus = "PAID" | "FAILED" | "WAITING_FOR_CARD";

// Asks Nomba what happened to the sale. Returns PAID, FAILED or WAITING_FOR_CARD.
export async function checkCounterSale(merchantTxRef: string): Promise<CounterSaleStatus> {
  const sale = row<CounterSaleRow | undefined>(db.prepare("SELECT * FROM counter_sales WHERE merchant_tx_ref = ?").get(merchantTxRef));
  if (!sale) throw new Error(`No counter sale with reference ${merchantTxRef}`);
  if (sale.status !== "WAITING_FOR_CARD") return sale.status as CounterSaleStatus;

  let transaction;
  try {
    transaction = await nomba.requery.fetchParentTransaction({ merchantTxRef });
  } catch (error) {
    // No transaction yet means the customer hasn't paid yet.
    if (error instanceof NombaError && error.status === 404) return "WAITING_FOR_CARD";
    throw error;
  }

  if (transaction.status === "SUCCESS") {
    if (toKobo(transaction.amount) !== sale.amount_kobo) {
      throw new Error(`Amount mismatch on ${merchantTxRef}: expected ${sale.amount_kobo} kobo`);
    }
    markPaid(merchantTxRef);
    return "PAID";
  }

  if (isFinalFailure(transaction.status)) {
    setStatus.run("FAILED", merchantTxRef);
    return "FAILED";
  }

  return "WAITING_FOR_CARD";
}
