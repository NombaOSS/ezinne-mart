// The things Ezinne Mart's code assumes about Nomba, written down as tests.
// The same checks run against the fake (on every push) and against the real sandbox
// (on a schedule). If the sandbox fails one the fake passes, the fake is lying: fix the
// fake first, then see which of our own tests change.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Nomba, NombaError, verifyWebhook } from "@nomba/node-sdk";
import { config } from "../../src/config.js";
import { checkNombaWebhook } from "../../src/webhook-security.js";
import { FakeNomba } from "../fake-nomba.js";

// Not a sandbox call: Nomba never delivers a live webhook to CI, so this is the closest thing
// to a contract test for the payload and header format - it checks our verifier, and the fake's
// hand-rolled signing, against the signing algorithm the published SDK itself ships.
test("the webhook payload and header format match the SDK's own verifyWebhook", () => {
  const secret = config.webhookSecrets[0]!;
  const fake = new FakeNomba({ webhookSecret: secret });
  const event = fake.receiveBankTransfer({ accountNumber: "0123456789", amount: 500 });
  const { rawBody, headers } = fake.sign(event);

  assert.ok(verifyWebhook(rawBody, headers.signature, headers.timestamp, secret), "the SDK's own verifyWebhook rejected the fake's signature");
  assert.equal(checkNombaWebhook({ rawBody, headers }).ok, true);
});

type Outcome = { kind: "success" } | { kind: "pending"; status?: string } | { kind: "failed"; error: { status?: number; description?: string } };

const outcome = {
  onSuccess: (): Outcome => ({ kind: "success" }),
  onPending: ({ status }: { status?: string }): Outcome => ({ kind: "pending", status }),
  onFailed: ({ error }: { error: { status?: number; description?: string } }): Outcome => ({ kind: "failed", error }),
};

// `nomba` is an SDK client. `account` is a bank account it may look up and pay small
// amounts into; without one, the checks that need it are skipped.
export function nombaContract(
  name: string,
  { nomba, account }: { nomba: Nomba; account?: { accountNumber: string; bankCode: string } }
): void {
  const needsAccount = account ? false : "no test bank account configured";

  test(`${name}: the parent balance is a naira amount as a string`, async () => {
    // Used by: payout-runs.ts (funds check), health.ts and reconciliation.ts
    const balance = await nomba.accounts.getParentBalance();
    assert.equal(typeof balance.amount, "string");
    assert.ok(Number.isFinite(Number(balance.amount)), `"${balance.amount}" isn't a number`);
    assert.equal(balance.currency, "NGN");
  });

  test(`${name}: requerying a reference Nomba has never seen is a 404`, async () => {
    // Used by: resolvePayouts. A 404 is what allows a resend. Anything else must not.
    await assert.rejects(
      nomba.requery.fetchParentTransaction({ merchantTxRef: `ezm-contract-never-sent-${Date.now()}` }),
      (error) => error instanceof NombaError && error.status === 404
    );
  });

  test(`${name}: a bank lookup returns the account name`, { skip: needsAccount }, async () => {
    // Used by: addRider, and the name check before every payout
    const found = await nomba.transfers.lookupBankAccount(account!);
    assert.equal(found.accountNumber, account!.accountNumber);
    assert.ok((found.accountName?.trim().length ?? 0) > 0);
  });

  test(`${name}: a transfer can be requeried by its merchantTxRef`, { skip: needsAccount }, async () => {
    // Used by: resolvePayouts, which trusts the requery over any webhook
    const merchantTxRef = `ezm-contract-${Date.now()}`;
    const { accountName } = await nomba.transfers.lookupBankAccount(account!);
    // Every closure above returns an Outcome, so the result is always an Outcome, never Nomba's
    // raw BankTransferResult; the SDK's return type stays a union because closures are optional.
    const result = await nomba.transfers.bankTransfer<Outcome>(
      { ...account!, accountName: accountName ?? "", amount: 100, merchantTxRef, senderName: "Ezinne Mart", narration: "contract test" },
      outcome
    );
    const sent = result as Outcome;
    assert.ok(["success", "pending"].includes(sent.kind), `transfer ${sent.kind}: ${"error" in sent ? sent.error.description : ""}`);

    const found = await nomba.requery.fetchParentTransaction({ merchantTxRef });
    assert.equal(typeof found.status, "string");
    assert.equal(Number(found.amount), 100);
  });

  test(`${name}: the same merchantTxRef twice is rejected as a duplicate`, { skip: needsAccount }, async () => {
    // Used by: sendPayout, which treats a "duplicate" rejection as UNKNOWN, never as FAILED.
    // If Nomba ever words this differently, sendPayout would mark a paid rider as failed.
    const merchantTxRef = `ezm-contract-dup-${Date.now()}`;
    const { accountName } = await nomba.transfers.lookupBankAccount(account!);
    const request = { ...account!, accountName: accountName ?? "", amount: 100, merchantTxRef, senderName: "Ezinne Mart", narration: "contract test" };

    await nomba.transfers.bankTransfer<Outcome>(request, outcome);
    const second = (await nomba.transfers.bankTransfer<Outcome>(request, outcome)) as Outcome;
    assert.equal(second.kind, "failed");
    // Sandbox: HTTP 400 "Unable to create a suspected duplicate transaction". Check both, so the fake
    // can't drift from either, and so sendPayout's 400 fallback stays grounded in what Nomba sends.
    const { error } = second as { kind: "failed"; error: { status?: number; description?: string } };
    assert.equal(error.status, 400);
    assert.match(error.description ?? "", /duplicate/i);
  });

  test(`${name}: a virtual account's transactions come back as a well-shaped page`, async () => {
    // Used by: fundWallet, which trusts this to confirm a webhook's claim before crediting.
    // No sandbox virtual account number is configured, so this only checks the envelope Nomba
    // replies with for an account it's never seen - a result page, or a NombaError - not real
    // transaction data.
    const now = new Date();
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    try {
      const page = await nomba.transactions.listVirtualAccountTransactions({
        accountNumber: account?.accountNumber ?? "0000000000",
        dateFrom: dayAgo.toISOString().slice(0, 19),
        dateTo: now.toISOString().slice(0, 19),
      });
      assert.ok(Array.isArray(page.results));
      for (const txn of page.results) {
        assert.equal(typeof txn.id, "string");
        assert.equal(typeof txn.status, "string");
        assert.equal(typeof txn.amount, "string");
      }
    } catch (error) {
      assert.ok(error instanceof NombaError, `expected a NombaError, got ${error}`);
    }
  });

  test(`${name}: a checkout order's status can be fetched back by its orderReference`, async () => {
    // Used by: confirmCardPayment and saveCardFromWebhook, both via idType "ORDER_REFERENCE".
    // transactionDetails.status is what callers trust, not statusCode.
    const orderReference = `ezm-contract-${Date.now()}`;
    const created = await nomba.checkout.createOrder({
      order: {
        orderReference,
        callbackUrl: "https://example.com/callback",
        customerEmail: "contract-test@example.com",
        amount: 100,
        currency: "NGN",
      },
    });
    assert.equal(typeof created.checkoutLink, "string");

    const found = await nomba.checkout.fetchTransaction({ idType: "ORDER_REFERENCE", id: orderReference });
    assert.equal(typeof found.order?.orderReference, "string");
    assert.equal(typeof found.transactionDetails?.status, "string");
  });

  test(`${name}: a customer's tokenized cards come back as a well-shaped page`, async () => {
    // Used by: saveCardFromWebhook and chargeDueSubscriptions, which trust tokenizedCardDataList.
    const page = await nomba.checkout.listTokenizedCards({ customerEmail: "contract-test@example.com" });
    assert.ok(Array.isArray(page.tokenizedCardDataList ?? []));
    assert.equal(typeof (page.nextPage ?? "0"), "string");
  });
}
