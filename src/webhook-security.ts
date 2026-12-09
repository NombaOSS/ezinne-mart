import { verifyWebhook } from "@nomba/node-sdk";
import { config } from "./config.js";

// Importing config.js above already fails fast if no webhook secret is configured.
const secrets = config.webhookSecrets;

const TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;

export interface WebhookCheck {
  ok: boolean;
  reason?: string;
}

// nomba-timestamp is itself part of the signed string, so a stale one means a genuinely old
// (or replayed-much-later) request, not just clock skew worth shrugging off. Nomba sends it as
// an ISO-8601 UTC string (e.g. "2026-12-09T10:00:00Z"), not epoch millis.
function withinTolerance(timestamp: string): boolean {
  const ts = Date.parse(timestamp);
  if (!Number.isFinite(ts)) return false;
  return Math.abs(Date.now() - ts) <= TIMESTAMP_TOLERANCE_MS;
}

export function checkNombaWebhook({
  rawBody,
  headers,
}: {
  rawBody: Buffer | string;
  headers: { signature?: string; timestamp?: string };
}): WebhookCheck {
  const { signature, timestamp } = headers;
  if (!signature || !timestamp) {
    return { ok: false, reason: "missing nomba-signature or nomba-timestamp header" };
  }

  if (!withinTolerance(timestamp)) {
    return { ok: false, reason: "stale nomba-timestamp" };
  }

  for (const [index, secret] of secrets.entries()) {
    if (verifyWebhook(rawBody, signature, timestamp, secret)) {
      if (index > 0) {
        console.warn("Webhook verified with a non-primary NOMBA_WEBHOOK_SECRETS key; finish rotating it out.");
      }
      return { ok: true };
    }
  }

  return { ok: false, reason: "signature did not match any configured secret" };
}
