import { NombaError } from "@nomba/node-sdk";
import { branchSale, cardSale } from "./accounting.js";
import { getBranch } from "./branches.js";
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
    branch_code TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
const counterSaleColumns = row<{ name: string }[]>(db.prepare("PRAGMA table_info(counter_sales)").all()).map((c) => c.name);
if (!counterSaleColumns.includes("branch_code")) db.exec("ALTER TABLE counter_sales ADD COLUMN branch_code TEXT");

export interface CounterSaleRow {
  merchant_tx_ref: string;
  terminal_id: string;
  amount_kobo: number;
  status: string;
  branch_code: string | null;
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
    if (sale.branch_code) {
      branchSale({ branch: sale.branch_code, reference: merchantTxRef, amountKobo: sale.amount_kobo, description: "Branch card sale" });
    } else {
      cardSale({ reference: merchantTxRef, amountKobo: sale.amount_kobo, description: "In-store card sale" });
    }
  });
}

// Sends the amount to the terminal so the cashier doesn't have to type it.
export async function startCounterSale({
  terminalId,
  amount,
  branch,
}: {
  terminalId: string;
  amount: number;
  branch?: string;
}): Promise<string> {
  const merchantTxRef = `ezm-counter-${crypto.randomUUID()}`;
  db.prepare(
    "INSERT INTO counter_sales (merchant_tx_ref, terminal_id, amount_kobo, status, branch_code) VALUES (?, ?, ?, 'WAITING_FOR_CARD', ?)"
  ).run(merchantTxRef, terminalId, toKobo(amount), branch ?? null);

  await nomba.terminals.pushPaymentRequest(
    terminalId,
    { merchantTxRef, amount, currency: "NGN" },
    {
      // "completed" straight away is rare: usually the customer still has to tap or insert a card.
      onSuccess: () => {
        markPaid(merchantTxRef);
      },
      onPending: () => {}, // Still waiting for the card. We confirm below.
      onFailed: () => {
        setStatus.run("FAILED", merchantTxRef);
      },
    }
  );

  return merchantTxRef;
}

export type CounterSaleStatus = "PAID" | "FAILED" | "WAITING_FOR_CARD";

// Asks Nomba what happened to the sale. Returns PAID, FAILED or WAITING_FOR_CARD.
export async function checkCounterSale(merchantTxRef: string): Promise<CounterSaleStatus> {
  const sale = row<CounterSaleRow>(db.prepare("SELECT * FROM counter_sales WHERE merchant_tx_ref = ?").get(merchantTxRef));
  if (sale.status !== "WAITING_FOR_CARD") return sale.status as CounterSaleStatus;

  let transaction;
  try {
    // A branch terminal's sales land in the branch's sub-account, so that's where we look.
    transaction = sale.branch_code
      ? await nomba.requery.fetchSubAccountTransaction(getBranch(sale.branch_code).sub_account_id, { merchantTxRef })
      : await nomba.requery.fetchParentTransaction({ merchantTxRef });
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
