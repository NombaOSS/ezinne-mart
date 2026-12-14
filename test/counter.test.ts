import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.NOMBA_CLIENT_ID ??= "test-client";
process.env.NOMBA_CLIENT_SECRET ??= "test-secret";
process.env.NOMBA_ACCOUNT_ID ??= "00000000-0000-0000-0000-000000000000";
const { db } = await import("../src/db.js");
const { balanceOf } = await import("../src/ledger.js");
const { nomba } = await import("../src/nomba.js");
const { addBranch } = await import("../src/branches.js");
const { checkCounterSale, startCounterSale } = await import("../src/counter.js");

test("a sale already settled returns its saved status without calling Nomba again", async () => {
  db.prepare(
    "INSERT INTO counter_sales (merchant_tx_ref, terminal_id, amount_kobo, status) VALUES ('ezm-counter-1', '2KUD0001', 1500000, 'PAID')"
  ).run();

  assert.equal(await checkCounterSale("ezm-counter-1"), "PAID");
});

test("starting a sale for an unknown branch is refused before the customer pays", async () => {
  await assert.rejects(startCounterSale({ terminalId: "2KUD0001", amount: 1500, branch: "no-such-branch" }), /No branch/);
});

test("a branch sale posts fee-aware to the branch's own accounts, not the main ones", async () => {
  nomba.accounts.getSubAccount = (async ({ accountId }: { accountId?: string }) => ({
    accountId: accountId!,
    accountName: "Ogui Branch",
    status: "ACTIVE",
  })) as typeof nomba.accounts.getSubAccount;
  await addBranch({ code: "ogui", name: "Ogui Road", subAccountId: "sub-ogui", floatNaira: 20_000 });

  db.prepare(
    "INSERT INTO counter_sales (merchant_tx_ref, terminal_id, amount_kobo, status, branch_code) VALUES ('ezm-counter-2', '2KUD0002', 150000, 'WAITING_FOR_CARD', 'ogui')"
  ).run();

  nomba.requery.fetchSubAccountTransaction = (async () =>
    ({ status: "SUCCESS", amount: "1500", fixedCharge: "15" }) as unknown as Awaited<
      ReturnType<typeof nomba.requery.fetchSubAccountTransaction>
    >) as typeof nomba.requery.fetchSubAccountTransaction;

  assert.equal(await checkCounterSale("ezm-counter-2"), "PAID");
  assert.equal(balanceOf("nomba_balance:ogui"), 148500, "amount minus the fee lands in the branch's cash account");
  assert.equal(balanceOf("sales_revenue:ogui"), 150000, "the full sale still counts as branch revenue");
  assert.equal(balanceOf("nomba_balance"), 0, "nothing posted to the main account for a branch sale");
});

test("checking an unknown reference fails with a clear error, not a crash", async () => {
  await assert.rejects(() => checkCounterSale("ezm-counter-does-not-exist"), /No counter sale with reference/);
});
