import express from "express";
import { describeConfig } from "./config.js";
import { db, row } from "./db.js";
import { processInbox, saveEvent } from "./inbox.js";
import { log } from "./observability.js";
import type { NombaEvent } from "./events.js";
import { resendSubscriptionOtp, submitSubscriptionOtp, type SubscriptionRow } from "./subscriptions.js";
import { checkNombaWebhook } from "./webhook-security.js";

const app = express();

// Where Nomba Checkout sends the customer after paying.
// The redirect proves nothing: show what our database says, which only the webhook updates.
app.get("/orders/:reference", (req, res) => {
  const order = row<{ status: string } | undefined>(
    db.prepare("SELECT status FROM orders WHERE reference = ?").get(req.params.reference)
  );
  if (!order) return res.status(404).send("Order not found");

  const messages: Record<string, string> = {
    PAID: "Payment received. Ezinne Mart is packing your order.",
    AWAITING_PAYMENT: "We're confirming your payment. Refresh in a few seconds.",
    CANCELLED: "This order was cancelled.",
  };
  res.send(messages[order.status] ?? `Order status: ${order.status}`);
});

// Where Nomba Checkout sends a customer after paying (or declining) the first subscription
// charge. Keyed by public_id, not the row id: a sequential id would let anyone enumerate
// subscriptions and read basket names, and there's no rate limit on this route.
app.get("/subscriptions/:publicId", (req, res) => {
  const sub = row<Pick<SubscriptionRow, "status" | "basket"> | undefined>(
    db.prepare("SELECT status, basket FROM subscriptions WHERE public_id = ?").get(req.params.publicId)
  );
  if (!sub) return res.status(404).send("Subscription not found");

  const messages: Record<string, string> = {
    AWAITING_FIRST_PAYMENT: "We're confirming your card. Refresh in a few seconds.",
    ACTIVE: `Your ${sub.basket} subscription is active.`,
    AWAITING_OTP: "Enter the OTP your bank sent to approve this charge.",
    PAUSED: "This subscription is paused after repeated declines.",
  };
  res.send(messages[sub.status] ?? `Subscription status: ${sub.status}`);
});

app.post("/subscriptions/:publicId/otp", express.json(), async (req, res) => {
  try {
    await submitSubscriptionOtp(req.params.publicId, String(req.body?.otp ?? ""));
    res.sendStatus(200);
  } catch (error) {
    res.status(400).send(error instanceof Error ? error.message : "Could not submit the OTP");
  }
});

app.post("/subscriptions/:publicId/otp/resend", async (req, res) => {
  try {
    await resendSubscriptionOtp(req.params.publicId);
    res.sendStatus(200);
  } catch (error) {
    res.status(400).send(error instanceof Error ? error.message : "Could not resend the OTP");
  }
});

app.post("/webhooks/nomba", express.raw({ type: "application/json", limit: "64kb" }), async (req, res) => {
  const check = checkNombaWebhook({
    rawBody: req.body,
    headers: {
      signature: req.header("nomba-signature"),
      timestamp: req.header("nomba-timestamp"),
    },
  });

  if (!check.ok) {
    log("webhook_rejected", { reason: check.reason });
    return res.sendStatus(401);
  }

  // 1. Save it. 2. Say thank you. 3. Do the work after Nomba has hung up.
  let isNew: boolean;
  try {
    isNew = saveEvent(JSON.parse(req.body.toString("utf8")) as NombaEvent);
  } catch (error) {
    log("webhook_save_failed", { message: error instanceof Error ? error.message : String(error) });
    return res.sendStatus(400);
  }
  res.sendStatus(200);

  if (isNew) setImmediate(runInbox);
});

// For the load balancer: is this instance able to take traffic?
// Keep it cheap. It checks the database answers; it doesn't call Nomba.
let shuttingDown = false;
app.get("/health", (_req, res) => {
  if (shuttingDown) return res.status(503).json({ status: "shutting_down" });
  db.prepare("SELECT 1").get();
  res.json({ status: "ok" });
});

function logInboxFailure(error: unknown): void {
  log("inbox_process_failed", { message: error instanceof Error ? error.message : String(error) });
}

// Every inbox run in progress, so shutdown can wait for money work to finish.
const inboxRuns = new Set<Promise<void>>();
function runInbox(): void {
  if (shuttingDown) return; // The next instance picks it up from the inbox.
  const run = processInbox()
    .catch(logInboxFailure)
    .finally(() => inboxRuns.delete(run));
  inboxRuns.add(run);
}

// Retry anything that failed, every 30 seconds.
const retries = setInterval(runInbox, 30_000);

const port = process.env.PORT ?? 3000;
const server = app.listen(port, () => {
  log("server_started", { port, ...describeConfig() });
  runInbox(); // Catch up on anything saved before a restart.
});

// How long /health answers 503 before we stop taking connections. Long enough for the load
// balancer's health checks to notice and stop sending this instance new requests.
const DRAIN_MS = 10_000;
// The platform kills the process 30 seconds after SIGTERM; give up a little before that.
const HARD_STOP_MS = 25_000;

// On deploy, the platform sends SIGTERM. Fail /health so the load balancer drains us, then stop
// taking connections, let the requests in progress finish, and wait for any inbox run that is
// moving money. Webhooks Nomba sent us are already saved in the inbox, so the next instance picks
// up anything we didn't get to.
// Don't call nomba.revokeToken() here: the token is shared, and revoking it would
// log out every other instance.
function shutDown(signal: NodeJS.Signals) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("server_stopping", { signal });
  clearInterval(retries);
  setTimeout(() => process.exit(1), HARD_STOP_MS).unref(); // Don't hang forever.

  setTimeout(() => {
    server.close(async () => {
      await Promise.allSettled([...inboxRuns]);
      log("server_stopped", { signal });
      process.exit(0);
    });
  }, DRAIN_MS);
}
process.on("SIGTERM", shutDown);
process.on("SIGINT", shutDown);
