// One JSON object per line, on stderr, so a script's own output on stdout stays readable.
// Log tools can search and count these without parsing prose.
export function log(event: string, fields: Record<string, unknown> = {}): void {
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), event, pid: process.pid, ...fields })}\n`);
}

// Account and wallet IDs in paths are fine to log; card numbers and tokens never appear in paths.
const redactPath = (path: string) => path.split("?")[0];

// One line per Nomba HTTP call: what, how long, and how it ended. No bodies, no tokens.
export function onNombaResponse({
  method,
  path,
  attempt,
  httpStatus,
  code,
  durationMs,
}: {
  method: string;
  path: string;
  attempt: number;
  httpStatus: number;
  code?: string;
  durationMs: number;
}): void {
  log("nomba_call", { method, path: redactPath(path), attempt, httpStatus, code, durationMs });
  if (httpStatus === 429) log("nomba_rate_limited", { method, path: redactPath(path) });
}

// One line per money-moving call, with the reference that ties it to our records.
export function onNombaOutcome({
  method,
  path,
  outcome,
  code,
  status,
  idempotencyKey,
}: {
  method: string;
  path: string;
  outcome: string;
  code?: string;
  status?: string;
  idempotencyKey?: string;
}): void {
  log("nomba_outcome", { method, path: redactPath(path), outcome, code, status, reference: idempotencyKey });
}

export function onTokenStoreError(error: unknown): void {
  log("nomba_token_store_error", { message: error instanceof Error ? error.message : String(error) });
}
