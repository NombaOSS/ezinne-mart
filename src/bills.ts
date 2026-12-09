import { TokenError } from "@nomba/node-sdk";
import type {
  AirtimePurchaseV2Result,
  DataPurchaseV2Result,
  ElectricityPaymentV2Result,
  Network,
  OutcomeHandlers,
} from "@nomba/node-sdk";
import { db, row } from "./db.js";
import { toKobo } from "./money.js";
import { nomba } from "./nomba.js";
import { credit, debit } from "./wallet.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS bill_purchases (
    merchant_tx_ref TEXT PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    product TEXT NOT NULL,
    amount_kobo INTEGER NOT NULL,
    status TEXT NOT NULL,
    details TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

export interface BillPurchaseRow {
  merchant_tx_ref: string;
  customer_id: number;
  product: string;
  amount_kobo: number;
  status: string;
  details: string | null;
  created_at: string;
}

const setStatus = db.prepare("UPDATE bill_purchases SET status = ?, details = ? WHERE merchant_tx_ref = ?");

export function markBillSucceeded(merchantTxRef: string, details?: unknown): void {
  setStatus.run("SUCCESS", JSON.stringify(details ?? null), merchantTxRef);
}

export function markBillFailed(merchantTxRef: string, reason: string): void {
  const purchase = row<BillPurchaseRow>(
    db.prepare("SELECT * FROM bill_purchases WHERE merchant_tx_ref = ?").get(merchantTxRef)
  );
  setStatus.run("FAILED", JSON.stringify({ reason }), merchantTxRef);
  // Give the customer their money back. The reference makes this safe to run twice.
  credit(purchase.customer_id, purchase.amount_kobo, `refund:${purchase.product}`, `${merchantTxRef}:refund`);
}

export type BillOutcome<T> =
  | { status: "SUCCESS"; merchantTxRef: string; result: T }
  | { status: "PENDING"; merchantTxRef: string }
  | { status: "FAILED"; merchantTxRef: string; reason: string };

interface PayFromWalletParams<T> {
  customerId: number;
  product: string;
  amountNaira: number;
  purchase: (merchantTxRef: string, outcomes: OutcomeHandlers<T, BillOutcome<T>>) => Promise<T | BillOutcome<T>>;
}

// Takes money from the wallet, then asks Nomba to deliver the bill.
// `purchase` makes the actual SDK call, using the reference and outcome closures we give it.
async function payFromWallet<T>({ customerId, product, amountNaira, purchase }: PayFromWalletParams<T>): Promise<BillOutcome<T>> {
  const merchantTxRef = `ezm-${product}-${crypto.randomUUID()}`;
  const amountKobo = toKobo(amountNaira);

  // 1. Debit first. If the customer can't afford it, this throws and nothing else happens.
  debit(customerId, amountKobo, `bill:${product}`, merchantTxRef);
  db.prepare(
    "INSERT INTO bill_purchases (merchant_tx_ref, customer_id, product, amount_kobo, status) VALUES (?, ?, ?, ?, 'PROCESSING')"
  ).run(merchantTxRef, customerId, product, amountKobo);

  // 2. Ask Nomba. Every possible outcome is handled explicitly.
  try {
    const result = await purchase(merchantTxRef, {
      onSuccess: (result) => {
        markBillSucceeded(merchantTxRef, result);
        return { status: "SUCCESS", merchantTxRef, result };
      },
      onPending: () => {
        setStatus.run("PENDING", null, merchantTxRef);
        return { status: "PENDING", merchantTxRef };
      },
      onFailed: ({ error }) => {
        markBillFailed(merchantTxRef, `${error.code}: ${error.description}`);
        return { status: "FAILED", merchantTxRef, reason: error.description };
      },
    });
    return result as BillOutcome<T>;
  } catch (error) {
    // The request never left our server, so it is safe to refund.
    if (error instanceof TokenError) {
      markBillFailed(merchantTxRef, "Could not authenticate with Nomba");
      return { status: "FAILED", merchantTxRef, reason: error.message };
    }
    // Anything else: we don't know whether Nomba delivered it. Leave it as PROCESSING
    // and let reconciliation (Part 5) find out. Never refund on a guess.
    throw error;
  }
}

export function buyAirtime({
  customerId,
  phoneNumber,
  network,
  amount,
}: {
  customerId: number;
  phoneNumber: string;
  network: Network;
  amount: number;
}) {
  return payFromWallet<AirtimePurchaseV2Result>({
    customerId,
    product: "airtime",
    amountNaira: amount,
    purchase: (merchantTxRef, outcomes) =>
      nomba.airtime.buyAirtime({ amount, phoneNumber, network, merchantTxRef }, outcomes),
  });
}

export async function buyData({
  customerId,
  phoneNumber,
  network,
  productId,
}: {
  customerId: number;
  phoneNumber: string;
  network: Network;
  productId: string;
}) {
  // Look the price up from Nomba, never from the customer's request.
  const plans = (await nomba.billData.getDataPlans(network)).data;
  const plan = plans.find((p) => p.productId === productId);
  if (!plan) throw new Error(`Unknown ${network} data plan: ${productId}`);

  return payFromWallet<DataPurchaseV2Result>({
    customerId,
    product: "data",
    amountNaira: plan.amount,
    purchase: (merchantTxRef, outcomes) =>
      nomba.data.buyData({ productId, phoneNumber, network, merchantTxRef }, outcomes),
  });
}

export function payElectricity({
  customerId,
  disco,
  meterNumber,
  meterType,
  amount,
  payerName,
}: {
  customerId: number;
  disco: string;
  meterNumber: string;
  meterType: string;
  amount: number;
  payerName: string;
}) {
  return payFromWallet<ElectricityPaymentV2Result>({
    customerId,
    product: "electricity",
    amountNaira: amount,
    purchase: (merchantTxRef, outcomes) =>
      nomba.electricity.payElectricity(
        { disco, customerId: meterNumber, meterType, amount, payerName, merchantTxRef },
        outcomes
      ),
  });
}
