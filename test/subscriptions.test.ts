import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.APP_URL = "http://localhost:3000";
process.env.NOMBA_CLIENT_ID ??= "test-client";
process.env.NOMBA_CLIENT_SECRET ??= "test-secret";
process.env.NOMBA_ACCOUNT_ID ??= "test-account";

const { db, row } = await import("../src/db.js");
const { nomba } = await import("../src/nomba.js");
const { chargeDueSubscriptions, resendSubscriptionOtp, startSubscription, submitSubscriptionOtp } = await import(
  "../src/subscriptions.js"
);

db.prepare("INSERT INTO customers (name, email) VALUES ('Adaeze Obi', 'ada@example.com')").run();

// Reset the shared nomba singleton's stubs between tests, so one test's stub never leaks into
// the next and makes the result depend on run order.
test.beforeEach(() => {
  (nomba.checkout as unknown as Record<string, unknown>).chargeTokenizedCard = async () => {
    throw new Error("chargeTokenizedCard not stubbed for this test");
  };
  (nomba.checkout as unknown as Record<string, unknown>).fetchTransaction = async () => {
    throw new Error("fetchTransaction not stubbed for this test");
  };
});

function seedActiveSubscription(nextChargeOn: string) {
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO subscriptions (public_id, customer_id, basket, amount_kobo, status, card_email, token_key, next_charge_on)
       VALUES (?, 1, 'weekly veggies', 500000, 'ACTIVE', 'ada@example.com', 'tok_123', ?)`
    )
    .run(randomUUID(), nextChargeOn);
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
  // Counted from today, not from the stale next_charge_on (2020-01-01): a late confirmation or
  // an outage must never land the next charge in the past.
  const today = new Date().toISOString().slice(0, 10);
  const expected = new Date(new Date(today).getTime() + 7 * 86_400_000).toISOString().slice(0, 10);
  assert.equal(sub.next_charge_on, expected);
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

test("a subscription confirmed via a catch-up OTP check is not charged again in the same run", async () => {
  // This is the bug: a subscription AWAITING_OTP from a previous run gets confirmed by the
  // catch-up pass at the top of chargeDueSubscriptions, and its next_charge_on moves forward to
  // today, which can be <= today, making the "due" query below pick it straight back up.
  const id = seedActiveSubscription("2020-01-01");
  db.prepare(
    "UPDATE subscriptions SET status = 'AWAITING_OTP', pending_reference = 'ref-1', otp_requested_at = datetime('now') WHERE id = ?"
  ).run(id);

  let chargeCalls = 0;
  nomba.checkout.chargeTokenizedCard = (async () => {
    chargeCalls++;
    return { status: false, message: "should not be called again" };
  }) as typeof nomba.checkout.chargeTokenizedCard;
  nomba.checkout.fetchTransaction = (async () => ({
    order: { amount: 5000 },
    transactionDetails: { status: "PAYMENT SUCCESSFUL" },
  })) as typeof nomba.checkout.fetchTransaction;

  await chargeDueSubscriptions();

  assert.equal(chargeCalls, 0, "a subscription confirmed via the OTP catch-up pass is not charged again this run");
  const sub = db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(id) as { status: string };
  assert.equal(sub.status, "ACTIVE");
});

test("an OTP left unanswered for 15 minutes expires back onto the retry path", async () => {
  const id = seedActiveSubscription("2020-01-01");
  db.prepare(
    "UPDATE subscriptions SET status = 'AWAITING_OTP', pending_reference = 'ref-2', otp_requested_at = datetime('now', '-20 minutes') WHERE id = ?"
  ).run(id);

  await chargeDueSubscriptions();

  const sub = db.prepare("SELECT status, attempt FROM subscriptions WHERE id = ?").get(id) as {
    status: string;
    attempt: number;
  };
  assert.equal(sub.status, "ACTIVE");
  assert.equal(sub.attempt, 1);
});

test("submitSubscriptionOtp confirms the pending charge on success", async () => {
  const id = seedActiveSubscription("2020-01-01");
  const publicId = (db.prepare("SELECT public_id FROM subscriptions WHERE id = ?").get(id) as { public_id: string })
    .public_id;
  db.prepare(
    "UPDATE subscriptions SET status = 'AWAITING_OTP', pending_reference = 'ref-3', pending_transaction_id = 'txn-3', otp_requested_at = datetime('now') WHERE id = ?"
  ).run(id);

  (nomba.charge as unknown as Record<string, unknown>).submitCardOtp = async () => ({ status: true, message: "ok" });
  nomba.checkout.fetchTransaction = (async () => ({
    transactionDetails: { status: "PAYMENT SUCCESSFUL" },
  })) as typeof nomba.checkout.fetchTransaction;

  await submitSubscriptionOtp(publicId, "123456");

  const sub = db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(id) as { status: string };
  assert.equal(sub.status, "ACTIVE");
});

test("submitSubscriptionOtp rejects a wrong OTP without touching the subscription", async () => {
  const id = seedActiveSubscription("2020-01-01");
  const publicId = (db.prepare("SELECT public_id FROM subscriptions WHERE id = ?").get(id) as { public_id: string })
    .public_id;
  db.prepare(
    "UPDATE subscriptions SET status = 'AWAITING_OTP', pending_reference = 'ref-4', pending_transaction_id = 'txn-4', otp_requested_at = datetime('now') WHERE id = ?"
  ).run(id);

  (nomba.charge as unknown as Record<string, unknown>).submitCardOtp = async () => ({
    status: false,
    message: "Wrong OTP",
  });

  await assert.rejects(() => submitSubscriptionOtp(publicId, "000000"), /Wrong OTP/);
  const sub = db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(id) as { status: string };
  assert.equal(sub.status, "AWAITING_OTP");
});

test("resendSubscriptionOtp only works while a subscription is awaiting one", async () => {
  const id = seedActiveSubscription("2020-01-01");
  const publicId = (db.prepare("SELECT public_id FROM subscriptions WHERE id = ?").get(id) as { public_id: string })
    .public_id;
  await assert.rejects(() => resendSubscriptionOtp(publicId), /not awaiting an OTP/);
});

test("saveCardFromWebhook verifies with Nomba and matches the card that was actually used", async () => {
  const customer = row<{ id: number }>(db.prepare("SELECT id FROM customers WHERE email = 'ada@example.com'").get());
  (nomba.checkout as unknown as Record<string, unknown>).createOrder = async () => ({
    checkoutLink: "https://pay.example/sub",
    orderReference: "ignored",
  });
  const { id } = await startSubscription({ customerId: customer.id, basket: "weekly veggies", amount: 5000 });

  nomba.checkout.fetchTransaction = (async () => ({
    order: { amount: 5000 },
    transactionDetails: { status: "PAYMENT SUCCESSFUL" },
    cardDetails: { cardPan: "**** 4242" },
  })) as typeof nomba.checkout.fetchTransaction;
  (nomba.checkout as unknown as Record<string, unknown>).listTokenizedCards = async () => ({
    tokenizedCardDataList: [
      { tokenKey: "tok_old", cardPan: "**** 1111" },
      { tokenKey: "tok_new", cardPan: "**** 4242" },
    ],
  });

  const { saveCardFromWebhook } = await import("../src/subscriptions.js");
  await saveCardFromWebhook({
    event_type: "payment_success",
    data: { order: { orderReference: `ezm-sub-${id}-first` } },
  });

  const sub = db.prepare("SELECT status, token_key FROM subscriptions WHERE id = ?").get(id) as {
    status: string;
    token_key: string;
  };
  assert.equal(sub.status, "ACTIVE");
  assert.equal(sub.token_key, "tok_new", "matched the card Nomba confirmed was used, not just any saved card");
});

test("saveCardFromWebhook flags for review instead of retrying forever on an amount mismatch", async () => {
  const customer = row<{ id: number }>(db.prepare("SELECT id FROM customers WHERE email = 'ada@example.com'").get());
  (nomba.checkout as unknown as Record<string, unknown>).createOrder = async () => ({
    checkoutLink: "https://pay.example/sub",
    orderReference: "ignored",
  });
  const { id } = await startSubscription({ customerId: customer.id, basket: "weekly veggies", amount: 5000 });

  nomba.checkout.fetchTransaction = (async () => ({
    order: { amount: 1 }, // not the ₦5,000 the subscription was created for
    transactionDetails: { status: "PAYMENT SUCCESSFUL" },
  })) as typeof nomba.checkout.fetchTransaction;

  const { saveCardFromWebhook } = await import("../src/subscriptions.js");
  await saveCardFromWebhook({
    event_type: "payment_success",
    data: { order: { orderReference: `ezm-sub-${id}-first` } },
  });

  const sub = db.prepare("SELECT status FROM subscriptions WHERE id = ?").get(id) as { status: string };
  assert.equal(sub.status, "NEEDS_REVIEW", "a real mismatch won't fix itself on retry, so a human has to look");
});
