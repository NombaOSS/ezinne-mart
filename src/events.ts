import { walletFunded } from "./accounting.js";
import { db, row } from "./db.js";
import type { CustomerRow } from "./db.js";
import { formatNaira, toKobo } from "./money.js";
import { nomba } from "./nomba.js";
import { confirmCardPayment } from "./orders.js";
import { resolvePayouts } from "./payouts.js";
import { saveCardFromWebhook } from "./subscriptions.js";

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
  sessionId?: string;
  [key: string]: unknown;
}

export interface NombaEvent {
  event_type?: string;
  requestId?: string;
  data?: {
    transaction?: NombaTransactionEvent;
    order?: { orderReference?: string };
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

export async function handleNombaEvent(event: NombaEvent): Promise<void> {
  const transaction = event.data?.transaction;
  const orderReference = event.data?.order?.orderReference;

  // Orders first: a Checkout order paid by bank transfer can also arrive with a VIRTUAL alias
  // account, and it must be marked paid, not credited to a wallet.
  if (event.event_type === "payment_success" && orderReference?.startsWith("ezm-order-")) {
    return confirmCardPayment(orderReference);
  }

  if (event.event_type === "payment_success" && orderReference?.startsWith("ezm-sub-") && orderReference.endsWith("-first")) {
    return saveCardFromWebhook(event);
  }

  if (event.event_type === "payment_success" && transaction?.aliasAccountType === "VIRTUAL") {
    return fundWallet(transaction);
  }

  // payout_success, payout_failed, payout_refund: a doorbell, not the truth. Ask Nomba.
  if (event.event_type?.startsWith("payout_")) {
    return resolvePayouts();
  }

  console.log(`Ignoring ${safeEventTypeForLog(event.event_type)} event`);
}

// Nomba's list wants UTC times without a zone suffix: 2026-12-08T10:00:00.
const nombaTime = (d: Date) => d.toISOString().slice(0, 19);

// Three hours either side of when the payment says it happened (wide enough to absorb a timezone
// mix-up), or the last six hours if that time is missing, unreadable, or in the future.
function searchWindow(time: unknown): { dateFrom: string; dateTo: string } {
  const now = Date.now();
  const margin = 3 * 60 * 60 * 1000;
  const parsed = typeof time === "string" ? Date.parse(time) : NaN;
  const at = Number.isFinite(parsed) && parsed <= now ? parsed : now - margin;
  return { dateFrom: nombaTime(new Date(at - margin)), dateTo: nombaTime(new Date(Math.min(at + margin, now))) };
}

async function fundWallet(transaction: NombaTransactionEvent): Promise<void> {
  const customer = row<Pick<CustomerRow, "id" | "name" | "account_number"> | undefined>(
    db
      .prepare("SELECT id, name, account_number FROM customers WHERE account_ref = ? OR account_number = ?")
      .get(transaction.aliasAccountReference ?? null, transaction.aliasAccountNumber ?? null)
  );

  if (!customer || !customer.account_number) {
    console.warn(`Payment into unknown account ${sanitizeForLog(transaction.aliasAccountNumber)}`);
    return;
  }

  // The webhook's signature covers event_type, requestId and the transaction ID - not the
  // amount or the receiving account. So before crediting anything, ask Nomba directly: did this
  // transaction really land in this customer's account, for how much, and did it succeed?
  // The SDK returns only the first page of an account's transactions, so search the hours
  // around this payment rather than a whole day. The time comes from the unsigned body, but it
  // only narrows the search: a wrong time can make us miss a payment, never credit a fake one.
  const { dateFrom, dateTo } = searchWindow(transaction.time);
  const page = await nomba.transactions.listVirtualAccountTransactions({
    accountNumber: customer.account_number,
    dateFrom,
    dateTo,
  });
  const confirmed = page.results?.find((t) => t.id === transaction.transactionId);

  if (!confirmed) {
    // Not a reason to give up: this is the same "Nomba hasn't caught up yet" case the resolvers
    // treat as pending elsewhere. Throwing (not just warning) leaves the event unprocessed, so
    // the inbox's own retries - not a separate resolver - are what eventually credit this one.
    throw new Error(`Transaction ${transaction.transactionId} not yet visible on ${customer.account_number}`);
  }

  if (confirmed.status !== "SUCCESS") {
    console.log(`Ignoring ${sanitizeForLog(confirmed.id)}: status is ${sanitizeForLog(confirmed.status)}`);
    return;
  }

  const amountKobo = toKobo(Number(confirmed.amount));
  if (typeof transaction.transactionAmount === "number" && toKobo(transaction.transactionAmount) !== amountKobo) {
    // We credit Nomba's amount either way, but someone should know a webhook disagreed with Nomba.
    console.warn(
      `SECURITY: webhook said ${sanitizeForLog(transaction.transactionAmount)}, Nomba says ${sanitizeForLog(confirmed.amount)} for ${sanitizeForLog(confirmed.id)}`
    );
  }
  const credited = walletFunded({
    customerId: customer.id,
    transactionId: confirmed.id,
    amountKobo,
    feeKobo: toKobo(Number(confirmed.fixedCharge ?? 0)),
  });

  console.log(
    credited
      ? `Credited ${customer.name}'s wallet with ${formatNaira(amountKobo)}`
      : `Already credited transaction ${sanitizeForLog(confirmed.id)}, skipping`
  );
}
