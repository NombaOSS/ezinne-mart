import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.APP_URL = "http://localhost:3000";
const { db } = await import("../src/db.js");
const { nomba } = await import("../src/nomba.js");
const { chargeDueSubscriptions } = await import("../src/subscriptions.js");

db.prepare("INSERT INTO customers (name, email) VALUES ('Adaeze Obi', 'ada@example.com')").run();

function seedActiveSubscription(nextChargeOn: string) {
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO subscriptions (customer_id, basket, amount_kobo, status, card_email, token_key, next_charge_on)
       VALUES (1, 'weekly veggies', 500000, 'ACTIVE', 'ada@example.com', 'tok_123', ?)`
    )
    .run(nextChargeOn);
  return Number(lastInsertRowid);
}

test("a due subscription that needs an OTP waits instead of confirming", async () => {
  const id = seedActiveSubscription("2020-01-01");
  nomba.checkout.chargeTokenizedCard = (async () => ({ status: false, otpRequired: true })) as typeof nomba.checkout.chargeTokenizedCard;

  await chargeDueSubscriptions();

  const sub = db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(id) as { status: string };
  assert.equal(sub.status, "AWAITING_OTP");
});

test("a confirmed charge moves the subscription's next charge a week forward", async () => {
  const id = seedActiveSubscription("2020-01-01");
  nomba.checkout.chargeTokenizedCard = (async () => ({ status: true })) as typeof nomba.checkout.chargeTokenizedCard;
  nomba.checkout.fetchTransaction = (async () => ({
    transactionDetails: { status: "PAYMENT SUCCESSFUL" },
  })) as typeof nomba.checkout.fetchTransaction;

  await chargeDueSubscriptions();

  const sub = db.prepare("SELECT status, next_charge_on FROM subscriptions WHERE id = ?").get(id) as {
    status: string;
    next_charge_on: string;
  };
  assert.equal(sub.status, "ACTIVE");
  assert.equal(sub.next_charge_on, "2020-01-08");
});

test("a declined charge is retried tomorrow, then paused after three attempts", async () => {
  const id = seedActiveSubscription("2020-01-01");
  nomba.checkout.chargeTokenizedCard = (async () => ({ status: false, message: "Insufficient funds" })) as typeof nomba.checkout.chargeTokenizedCard;

  await chargeDueSubscriptions();
  assert.equal((db.prepare("SELECT status, attempt FROM subscriptions WHERE id = ?").get(id) as { status: string; attempt: number }).status, "ACTIVE");

  db.prepare("UPDATE subscriptions SET next_charge_on = '2020-01-01', attempt = 2 WHERE id = ?").run(id);
  await chargeDueSubscriptions();
  assert.equal((db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(id) as { status: string }).status, "PAUSED");
});
