import { atomically, db, row } from "./db.js";

const insertEntry = db.prepare(`
  INSERT INTO wallet_entries (customer_id, amount_kobo, reason, reference)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(reference) DO NOTHING
`);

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
  const result = row<{ balance: number }>(
    db.prepare("SELECT COALESCE(SUM(amount_kobo), 0) AS balance FROM wallet_entries WHERE customer_id = ?").get(customerId)
  );
  return result.balance;
}

// Returns true if the wallet was credited, false if this reference was already used.
export function credit(customerId: number, amountKobo: number, reason: string, reference: string): boolean {
  assertPositiveKobo(amountKobo);
  const result = insertEntry.run(customerId, amountKobo, reason, reference);
  return result.changes === 1;
}

// Throws InsufficientFundsError if the customer cannot cover the amount. Returns false, without
// touching the balance, if this reference was already used - so a retry after a crash never
// throws for the wrong reason.
export function debit(customerId: number, amountKobo: number, reason: string, reference: string): boolean {
  assertPositiveKobo(amountKobo);
  return atomically(() => {
    const existing = row<{ id: number } | undefined>(
      db.prepare("SELECT id FROM wallet_entries WHERE reference = ?").get(reference)
    );
    if (existing) return false;

    const balance = balanceOf(customerId);
    if (balance < amountKobo) {
      throw new InsufficientFundsError(balance, amountKobo);
    }
    const result = insertEntry.run(customerId, -amountKobo, reason, reference);
    return result.changes === 1;
  }, { immediate: true });
}
