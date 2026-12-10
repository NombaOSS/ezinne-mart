import { atomically, db, row } from "./db.js";
import { balanceOf as ledgerBalance, customerWallet, post } from "./ledger.js";

// Every movement in or out of a wallet has another side. This is where it goes.
export function contraAccount(reason: string): string {
  if (reason === "wallet_funding") return "nomba_balance"; // No fee recorded this way; see accounting.walletFunded.
  if (reason === "order") return "sales_revenue"; // Customer paid for groceries from the wallet.
  if (reason === "order_refund") return "sales_refunds"; // Ezinne Mart gave money back.
  if (reason.startsWith("bill:") || reason.startsWith("refund:")) return "bills_in_flight"; // Sent to Nomba, or returned.
  throw new Error(`No ledger account for wallet movement "${reason}"`);
}

export class InsufficientFundsError extends Error {
  constructor(balanceKobo: number, amountKobo: number) {
    super(`Wallet balance is ${balanceKobo} kobo, but ${amountKobo} kobo is needed`);
    this.name = "InsufficientFundsError";
  }
}

function assertPositiveKobo(amountKobo: number): void {
  if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) {
    throw new RangeError(`amountKobo must be a positive integer, got ${amountKobo}`);
  }
}

export function balanceOf(customerId: number): number {
  return ledgerBalance(`customer_wallet:${customerId}`);
}

// Returns true if the wallet was credited, false if this reference was already used.
export function credit(customerId: number, amountKobo: number, reason: string, reference: string): boolean {
  assertPositiveKobo(amountKobo);
  return post({
    reference,
    description: reason,
    entries: [
      { account: contraAccount(reason), debit: amountKobo },
      { account: customerWallet(customerId), credit: amountKobo },
    ],
  });
}

// Throws InsufficientFundsError if the customer cannot cover the amount. Returns false, without
// touching the balance, if this reference was already used - so a retry after a crash never
// throws for the wrong reason.
export function debit(customerId: number, amountKobo: number, reason: string, reference: string): boolean {
  assertPositiveKobo(amountKobo);
  return atomically(() => {
    const existing = row<{ id: number } | undefined>(
      db.prepare("SELECT id FROM ledger_transactions WHERE reference = ?").get(reference)
    );
    if (existing) return false;

    const balance = balanceOf(customerId);
    if (balance < amountKobo) {
      throw new InsufficientFundsError(balance, amountKobo);
    }
    return post({
      reference,
      description: reason,
      entries: [
        { account: customerWallet(customerId), debit: amountKobo },
        { account: contraAccount(reason), credit: amountKobo },
      ],
    });
  }, { immediate: true });
}
