// Terminal failure states for a Nomba transaction (requery or webhook), shared by every module
// that has to recognize "this payment is done and it did not succeed" instead of re-checking a
// transaction forever. Keep this list in one place: a status missing from it elsewhere silently
// stops counting as a final failure.
export const FINAL_TRANSACTION_FAILURES = ["PAYMENT_FAILED", "CANCELLED", "REVERSED_BY_VENDOR", "REFUND"] as const;

export function isFinalFailure(status: string): boolean {
  return (FINAL_TRANSACTION_FAILURES as readonly string[]).includes(status);
}
