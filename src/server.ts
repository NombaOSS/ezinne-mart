import express from "express";
import { verifyWebhook } from "@nomba/node-sdk";
import { handleNombaEvent, type NombaEvent } from "./events.js";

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

  try {
    await handleNombaEvent(JSON.parse(req.body.toString("utf8")) as NombaEvent);
  } catch (error) {
    console.error("Failed to handle webhook event:", error);
  }
  res.sendStatus(200);
});

const port = process.env.PORT ?? 3000;
app.listen(port, () => console.log(`Ezinne Mart is listening on http://localhost:${port}`));
