import express from "express";
import { verifyWebhook } from "@nomba/node-sdk";
import { db, row } from "./db.js";
import { processInbox, saveEvent } from "./inbox.js";
import type { NombaEvent } from "./events.js";
import { resendSubscriptionOtp, submitSubscriptionOtp, type SubscriptionRow } from "./subscriptions.js";

// An empty secret would make verifyWebhook accept anything signed with an empty HMAC key, so
// anyone could forge a webhook and credit their own wallet. Refuse to start instead.
const webhookSecret = process.env.NOMBA_WEBHOOK_SECRET;
if (!webhookSecret) {
  throw new Error("NOMBA_WEBHOOK_SECRET must be set");
}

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
  const genuine = verifyWebhook(
    req.body,
    req.header("nomba-signature"),
    req.header("nomba-timestamp") ?? "",
    webhookSecret
  );

  if (!genuine) {
    return res.sendStatus(401);
  }

  // 1. Save it. 2. Say thank you. 3. Do the work after Nomba has hung up.
  let isNew: boolean;
  try {
    isNew = saveEvent(JSON.parse(req.body.toString("utf8")) as NombaEvent);
  } catch (error) {
    console.error("Rejected webhook: could not save it", error);
    return res.sendStatus(400);
  }
  res.sendStatus(200);

  if (isNew) setImmediate(() => processInbox().catch((error) => console.error("processInbox failed:", error)));
});

// Retry anything that failed, every 30 seconds.
setInterval(() => processInbox().catch((error) => console.error("processInbox failed:", error)), 30_000);

const port = process.env.PORT ?? 3000;
app.listen(port, () => {
  console.log(`Ezinne Mart is listening on http://localhost:${port}`);
  processInbox().catch((error) => console.error("processInbox failed:", error)); // Catch up on anything saved before a restart.
});
