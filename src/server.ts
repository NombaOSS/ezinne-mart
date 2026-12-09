import express from "express";
import { verifyWebhook } from "@nomba/node-sdk";
import { handleNombaEvent, type NombaEvent } from "./events.js";

const app = express();

app.post("/webhooks/nomba", express.raw({ type: "application/json" }), (req, res) => {
  const genuine = verifyWebhook(
    req.body,
    req.header("nomba-signature"),
    req.header("nomba-timestamp") ?? "",
    process.env.NOMBA_WEBHOOK_SECRET ?? ""
  );

  if (!genuine) {
    return res.sendStatus(401);
  }

  handleNombaEvent(JSON.parse(req.body.toString("utf8")) as NombaEvent);
  res.sendStatus(200);
});

const port = process.env.PORT ?? 3000;
app.listen(port, () => console.log(`Ezinne Mart is listening on http://localhost:${port}`));
