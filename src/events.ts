import { db, row } from "./db.js";
import type { CustomerRow } from "./db.js";
import { formatNaira, toKobo } from "./money.js";
import { credit } from "./wallet.js";

// The shape of the fields Ezinne Mart reads off a Nomba webhook event. Only event_type,
// requestId and a handful of transaction fields are covered by the signature (see Part 5 /
// deep dive 6); the rest is still useful, but should never be trusted blindly.
export interface NombaTransactionEvent {
  transactionId: string;
  aliasAccountType?: string;
  aliasAccountReference?: string;
  aliasAccountNumber?: string;
  transactionAmount: number;
  fee?: number;
  [key: string]: unknown;
}

export interface NombaEvent {
  event_type?: string;
  requestId?: string;
  data?: {
    transaction?: NombaTransactionEvent;
    [key: string]: unknown;
  };
}

function sanitizeForLog(value: unknown): string {
  return String(value ?? "").replace(/[\r\n]+/g, " ").replace(/[\x00-\x1F\x7F]+/g, "");
}

function safeEventTypeForLog(value: unknown): string {
  const normalized = String(value ?? "").trim().toLowerCase();
  switch (normalized) {
    case "payment_success":
    case "payment_failed":
    case "payment_pending":
      return normalized;
    default:
      return "unknown";
  }
}

export function handleNombaEvent(event: NombaEvent): void {
  const transaction = event.data?.transaction;

  if (event.event_type === "payment_success" && transaction?.aliasAccountType === "VIRTUAL") {
    return fundWallet(transaction);
  }

  console.log(`Ignoring ${safeEventTypeForLog(event.event_type)} event`);
}

function fundWallet(transaction: NombaTransactionEvent): void {
  const customer = row<Pick<CustomerRow, "id" | "name"> | undefined>(
    db
      .prepare("SELECT id, name FROM customers WHERE account_ref = ? OR account_number = ?")
      .get(transaction.aliasAccountReference ?? null, transaction.aliasAccountNumber ?? null)
  );

  if (!customer) {
    console.warn(
      `Payment into unknown account ${String(transaction.aliasAccountNumber ?? "")
        .replace(/[\r\n]+/g, " ")
        .replace(/[\x00-\x1F\x7F]+/g, "")}`
    );
    return;
  }

  const amountKobo = toKobo(transaction.transactionAmount);
  const credited = credit(customer.id, amountKobo, "wallet_funding", transaction.transactionId);

  console.log(
    credited
      ? `Credited ${customer.name}'s wallet with ${formatNaira(amountKobo)}`
      : `Already credited transaction ${sanitizeForLog(transaction.transactionId)}, skipping`
  );
}
