import express from "express";
import { verifyWebhook } from "@nomba/node-sdk";
import { processInbox, saveEvent } from "./inbox.js";
import type { NombaEvent } from "./events.js";

// An empty secret would make verifyWebhook accept anything signed with an empty HMAC key, so
// anyone could forge a webhook and credit their own wallet. Refuse to start instead.
const webhookSecret = process.env.NOMBA_WEBHOOK_SECRET;
if (!webhookSecret) {
  throw new Error("NOMBA_WEBHOOK_SECRET must be set");
}

const app = express();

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
