// Deep dive 6's webhook security, exercised end to end through the fake: sign an event the way
// Nomba does, check it, save it, process it, exactly what POST /webhooks/nomba does.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.NOMBA_WEBHOOK_SECRETS = "test-webhook-secret";
const { processInbox, saveEvent } = await import("../src/inbox.js");
const { balanceOf } = await import("../src/wallet.js");
const { checkNombaWebhook } = await import("../src/webhook-security.js");
const { assertBooksBalance, customerWithVirtualAccount, startFakeNomba } = await import("./helpers.js");
const { FakeNomba } = await import("./fake-nomba.js");

let nomba: InstanceType<typeof FakeNomba>;
beforeEach(() => (nomba = startFakeNomba()));
afterEach(assertBooksBalance);

// What POST /webhooks/nomba does: check, save, then process.
async function deliver({ rawBody, headers }: { rawBody: string; headers: { signature: string; timestamp: string } }) {
  const check = checkNombaWebhook({ rawBody, headers });
  if (!check.ok) return check;
  saveEvent(JSON.parse(rawBody));
  await processInbox();
  return check;
}

test("a bank transfer into a customer's account funds their wallet", async () => {
  const customer = customerWithVirtualAccount();
  const event = nomba.receiveBankTransfer({ ...customer, amount: 5000 });

  assert.equal((await deliver(nomba.sign(event))).ok, true);
  assert.equal(balanceOf(customer.customerId), 5000_00);
});

test("the same webhook twice credits once", async () => {
  const customer = customerWithVirtualAccount();
  const signed = nomba.sign(nomba.receiveBankTransfer({ ...customer, amount: 3000 }));

  await deliver(signed);
  await deliver(signed); // Nomba retries when it doesn't get our 200 in time
  assert.equal(balanceOf(customer.customerId), 3000_00);
});

test("an edited amount is ignored: the wallet gets what Nomba confirms", async () => {
  const customer = customerWithVirtualAccount();
  const event = nomba.receiveBankTransfer({ ...customer, amount: 1000 });
  const signed = nomba.sign(event);

  // The amount isn't covered by the signature, so changing it doesn't break the signature.
  const edited = JSON.parse(signed.rawBody);
  edited.data.transaction.transactionAmount = 1_000_000;
  const result = await deliver({ ...signed, rawBody: JSON.stringify(edited) });

  assert.equal(result.ok, true, "the signature still checks out");
  assert.equal(balanceOf(customer.customerId), 1000_00, "but the wallet only gets ₦1,000");
});

test("a wrong signature is rejected", async () => {
  const customer = customerWithVirtualAccount();
  const signed = nomba.sign(nomba.receiveBankTransfer({ ...customer, amount: 2000 }), { secret: "someone-elses-key" });

  const result = await deliver(signed);
  assert.equal(result.ok, false);
  assert.equal(balanceOf(customer.customerId), 0);
});

test("an old delivery is rejected", async () => {
  const customer = customerWithVirtualAccount();
  const tenMinutesAgo = new Date(Date.now() - 10 * 60_000);
  const signed = nomba.sign(nomba.receiveBankTransfer({ ...customer, amount: 2000 }), { sentAt: tenMinutesAgo });

  const result = await deliver(signed);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "stale nomba-timestamp");
});

test("a payment Nomba doesn't know about yet waits in the inbox", async () => {
  const customer = customerWithVirtualAccount();
  const event = nomba.receiveBankTransfer({ ...customer, amount: 4000 });
  nomba.virtualAccounts.delete(customer.accountNumber); // not visible through the API yet

  await deliver(nomba.sign(event));
  assert.equal(balanceOf(customer.customerId), 0, "nothing credited on the webhook's word alone");

  nomba.virtualAccounts.set(customer.accountNumber, [
    {
      id: event.data.transaction.transactionId,
      status: "SUCCESS",
      amount: "4000.0",
      fixedCharge: "50",
      sessionId: event.data.transaction.sessionId,
      timeCreated: new Date().toISOString(),
    },
  ]);
  await processInbox(); // the server's 30-second retry
  assert.equal(balanceOf(customer.customerId), 4000_00);
});

test("a non-SUCCESS transaction is not credited", async () => {
  const customer = customerWithVirtualAccount();
  const event = nomba.receiveBankTransfer({ ...customer, amount: 1500 });
  nomba.virtualAccounts.get(customer.accountNumber)![0]!.status = "PENDING";

  await deliver(nomba.sign(event));
  assert.equal(balanceOf(customer.customerId), 0);
});

test("a Checkout order paid by bank transfer is marked paid, not credited to a wallet", async () => {
  const { db } = await import("../src/db.js");
  const customer = customerWithVirtualAccount();
  db.prepare(
    "INSERT INTO orders (reference, customer_id, amount_kobo, payment_method, status) VALUES ('ezm-order-by-transfer', ?, 250000, 'card', 'AWAITING_PAYMENT')"
  ).run(customer.customerId);
  nomba.script("/v1/checkout/transaction", {
    order: { orderReference: "ezm-order-by-transfer", amount: "2500.00" },
    transactionDetails: { status: "PAYMENT SUCCESSFUL", paymentVendorReference: "vendor-ref-1" },
  });

  // Paid by transfer, so the event carries a VIRTUAL alias account as well as the order.
  const event = nomba.receiveBankTransfer({ ...customer, amount: 2500 });
  const withOrder = { ...event, data: { ...event.data, order: { orderReference: "ezm-order-by-transfer" } } };
  await deliver(nomba.sign(withOrder));

  const order = db.prepare("SELECT status FROM orders WHERE reference = 'ezm-order-by-transfer'").get() as { status: string };
  assert.equal(order.status, "PAID");
  assert.equal(balanceOf(customer.customerId), 0, "the order's money didn't also land in the wallet");
});
