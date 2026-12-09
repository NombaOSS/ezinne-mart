// Shared across every "ask Nomba what happened" resolver (payouts, sweeps): Nomba has no record
// of a reference we sent. Deep dive 1's rule applies everywhere this comes up - wait in case the
// request is just slow, then resend with the same reference, then give up and ask a human.
export interface RequeryableRow {
  status: string;
  attempts: number;
  updated_at: string;
}

export function on404(
  row: RequeryableRow,
  { maxAttempts, quietMinutes, waitingStatus }: { maxAttempts: number; quietMinutes: number; waitingStatus?: string }
): "wait" | "resend" | "review" {
  const quiet = new Date(`${row.updated_at}Z`).getTime() < Date.now() - quietMinutes * 60_000;
  if (row.status === waitingStatus || !quiet) return "wait";
  if (row.attempts >= maxAttempts) return "review";
  return "resend";
}
