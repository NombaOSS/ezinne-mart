import { db, row } from "./db.js";
import { handleNombaEvent, type NombaEvent } from "./events.js";
import { runExclusive } from "./locks.js";
import { log } from "./observability.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS webhook_inbox (
    request_id TEXT NOT NULL PRIMARY KEY,
    event_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    received_at TEXT NOT NULL DEFAULT (datetime('now')),
    processed_at TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  );
`);

export interface WebhookInboxRow {
  request_id: string;
  event_type: string;
  payload: string;
  received_at: string;
  processed_at: string | null;
  attempts: number;
  last_error: string | null;
}

// Saves the event. Returns false if we have already received this requestId.
export function saveEvent(event: NombaEvent): boolean {
  if (!event.requestId) {
    // request_id is NOT NULL and the primary key: without it there's nothing to dedupe or
    // retry on, so the caller should reject the delivery instead of storing it.
    throw new RangeError("Webhook event has no requestId");
  }
  const result = db
    .prepare(
      "INSERT INTO webhook_inbox (request_id, event_type, payload) VALUES (?, ?, ?) ON CONFLICT(request_id) DO NOTHING"
    )
    .run(event.requestId, event.event_type ?? null, JSON.stringify(event));
  return result.changes === 1;
}

const MAX_ATTEMPTS = 10;

// Handles every saved event that hasn't been handled yet, oldest first. Guarded against
// overlapping runs with a cross-process lock: in production more than one instance (and
// within one instance, the retry interval and a webhook's setImmediate) could otherwise
// process the same row at the same time, since the handlers do network I/O.
export async function processInbox(): Promise<void> {
  await runExclusive("inbox", async () => {
    const pending = row<WebhookInboxRow[]>(
      db
        .prepare(`SELECT * FROM webhook_inbox WHERE processed_at IS NULL AND attempts < ${MAX_ATTEMPTS} ORDER BY received_at`)
        .all()
    );

    for (const inboxRow of pending) {
      try {
        await handleNombaEvent(JSON.parse(inboxRow.payload) as NombaEvent);
        db.prepare("UPDATE webhook_inbox SET processed_at = datetime('now') WHERE request_id = ?").run(inboxRow.request_id);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const attempts = inboxRow.attempts + 1;
        log("inbox_event_failed", { requestId: inboxRow.request_id, attempts, maxAttempts: MAX_ATTEMPTS, message });
        if (attempts >= MAX_ATTEMPTS) {
          log("inbox_event_exhausted", { requestId: inboxRow.request_id, eventType: inboxRow.event_type });
        }
        db.prepare("UPDATE webhook_inbox SET attempts = attempts + 1, last_error = ? WHERE request_id = ?").run(
          message,
          inboxRow.request_id
        );
      }
    }
  });
}
