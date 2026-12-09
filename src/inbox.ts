import { db, row } from "./db.js";
import { handleNombaEvent, type NombaEvent } from "./events.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS webhook_inbox (
    request_id TEXT PRIMARY KEY,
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
  const result = db
    .prepare(
      "INSERT INTO webhook_inbox (request_id, event_type, payload) VALUES (?, ?, ?) ON CONFLICT(request_id) DO NOTHING"
    )
    .run(event.requestId ?? null, event.event_type ?? null, JSON.stringify(event));
  return result.changes === 1;
}

// Handles every saved event that hasn't been handled yet, oldest first.
export async function processInbox(): Promise<void> {
  const pending = row<WebhookInboxRow[]>(
    db
      .prepare("SELECT * FROM webhook_inbox WHERE processed_at IS NULL AND attempts < 10 ORDER BY received_at")
      .all()
  );

  for (const inboxRow of pending) {
    try {
      await handleNombaEvent(JSON.parse(inboxRow.payload) as NombaEvent);
      db.prepare("UPDATE webhook_inbox SET processed_at = datetime('now') WHERE request_id = ?").run(inboxRow.request_id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Event ${inboxRow.request_id} failed: ${message}`);
      db.prepare("UPDATE webhook_inbox SET attempts = attempts + 1, last_error = ? WHERE request_id = ?").run(
        message,
        inboxRow.request_id
      );
    }
  }
}
