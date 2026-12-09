// The things Ezinne Mart's code assumes about Nomba, written down as tests.
// The same checks run against the fake (on every push) and against the real sandbox
// (on a schedule). If the sandbox fails one the fake passes, the fake is lying: fix the
// fake first, then see which of our own tests change.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Nomba, NombaError } from "@nomba/node-sdk";

type Outcome = { kind: "success" } | { kind: "pending"; status?: string } | { kind: "failed"; error: { description?: string } };

const outcome = {
  onSuccess: (): Outcome => ({ kind: "success" }),
  onPending: ({ status }: { status?: string }): Outcome => ({ kind: "pending", status }),
  onFailed: ({ error }: { error: { description?: string } }): Outcome => ({ kind: "failed", error }),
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
    assert.match((second as { kind: "failed"; error: { description?: string } }).error.description ?? "", /duplicate/i);
  });
}
