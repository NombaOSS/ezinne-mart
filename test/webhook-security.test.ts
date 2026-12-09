import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

process.env.NOMBA_WEBHOOK_SECRETS = "current-key,old-key";
const { checkNombaWebhook } = await import("../src/webhook-security.js");

const event = {
  event_type: "payment_success",
  requestId: "req-1",
  data: {
    merchant: { userId: "u1", walletId: "w1" },
    transaction: { transactionId: "t1", type: "VIRTUAL", time: "2026-12-09T00:00:00Z", responseCode: "00" },
  },
};
const body = JSON.stringify(event);

// Real Nomba headers, per the docs: an ISO-8601 UTC string, not epoch millis.
const isoNow = () => new Date().toISOString();

function sign(secret: string, timestamp: string): string {
  const tx = event.data.transaction;
  const signed = [
    event.event_type,
    event.requestId,
    event.data.merchant.userId,
    event.data.merchant.walletId,
    tx.transactionId,
    tx.type,
    tx.time,
    tx.responseCode,
    timestamp,
  ].join(":");
  return createHmac("sha256", secret).update(signed).digest("base64");
}

test("a correctly signed, fresh webhook is accepted", () => {
  const timestamp = isoNow();
  const result = checkNombaWebhook({
    rawBody: body,
    headers: { signature: sign("current-key", timestamp), timestamp },
  });
  assert.equal(result.ok, true);
});

test("a webhook signed with the rotated-out (non-primary) key is still accepted", () => {
  const timestamp = isoNow();
  const result = checkNombaWebhook({
    rawBody: body,
    headers: { signature: sign("old-key", timestamp), timestamp },
  });
  assert.equal(result.ok, true);
});

test("a bad signature is rejected", () => {
  const timestamp = isoNow();
  const result = checkNombaWebhook({
    rawBody: body,
    headers: { signature: "not-a-real-signature", timestamp },
  });
  assert.equal(result.ok, false);
});

test("a signature compared case-insensitively would be wrong; a different-case signature is rejected", () => {
  const timestamp = isoNow();
  const result = checkNombaWebhook({
    rawBody: body,
    headers: { signature: sign("current-key", timestamp).toUpperCase(), timestamp },
  });
  assert.equal(result.ok, false);
});

test("a stale nomba-timestamp is rejected even with a correct signature", () => {
  const timestamp = new Date(Date.now() - 10 * 60 * 1000).toISOString(); // 10 minutes old
  const result = checkNombaWebhook({
    rawBody: body,
    headers: { signature: sign("current-key", timestamp), timestamp },
  });
  assert.equal(result.ok, false);
});

test("a timestamp that isn't a valid date at all is rejected, not treated as NaN-fresh", () => {
  const result = checkNombaWebhook({
    rawBody: body,
    headers: { signature: sign("current-key", "not-a-date"), timestamp: "not-a-date" },
  });
  assert.equal(result.ok, false);
});

test("missing headers are rejected", () => {
  assert.equal(checkNombaWebhook({ rawBody: body, headers: {} }).ok, false);
  assert.equal(checkNombaWebhook({ rawBody: body, headers: { signature: "x" } }).ok, false);
  assert.equal(checkNombaWebhook({ rawBody: body, headers: { timestamp: isoNow() } }).ok, false);
});

test("with no secret configured, the module refuses to load rather than accept everything unverified", () => {
  assert.throws(() =>
    execFileSync(process.execPath, ["--import", "tsx", "-e", "await import('../src/webhook-security.js')"], {
      cwd: import.meta.dirname,
      env: { ...process.env, NOMBA_WEBHOOK_SECRETS: "", NOMBA_WEBHOOK_SECRET: "" },
      stdio: "pipe",
    })
  );
});
