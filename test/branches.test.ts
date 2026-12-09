import assert from "node:assert/strict";
import { test } from "node:test";
import { NombaError } from "@nomba/node-sdk";

process.env.DATABASE_PATH = ":memory:";
process.env.NOMBA_ACCOUNT_ID = "00000000-0000-0000-0000-000000000000";
const { db } = await import("../src/db.js");
const { balanceOf, post } = await import("../src/ledger.js");
const { nomba } = await import("../src/nomba.js");
const { addBranch, balanceBranch, branchReport, resolveSweeps } = await import("../src/branches.js");

nomba.accounts.getSubAccount = (async ({ accountId }: { accountId?: string }) => ({
  accountId: accountId!,
  accountName: "Ogui Branch",
  status: "ACTIVE",
})) as typeof nomba.accounts.getSubAccount;
nomba.accounts.getParentBalance = (async () => ({ amount: "100000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getParentBalance;

await addBranch({ code: "ogui", name: "Ogui Road", subAccountId: "sub-ogui", floatNaira: 20_000 });

// Give the branch some takings above its float, and HQ some cash to sweep from.
post({ reference: "seed-branch", description: "test", entries: [{ account: "nomba_balance:ogui", debit: 4_500_000 }, { account: "sales_revenue:ogui", credit: 4_500_000 }] });
post({ reference: "seed-hq", description: "test", entries: [{ account: "nomba_balance", debit: 10_000_000 }, { account: "sales_revenue", credit: 10_000_000 }] });

test("a branch above its float sweeps the excess up to HQ", async () => {
  nomba.accounts.getSubAccountBalance = (async () => ({ amount: "45000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getSubAccountBalance;
  nomba.transfers.walletTransferFromSubAccount = (async (_sub: string, _params: unknown, options: { onSuccess?: () => unknown }) =>
    options.onSuccess?.()) as typeof nomba.transfers.walletTransferFromSubAccount;

  const status = await balanceBranch("ogui", "2026-12-08");
  assert.equal(status, "SUCCESS");

  const [branchReportRow] = await branchReport();
  assert.equal(branchReportRow!["Ledger balance"], "₦20,000.00", "the branch is left at its float");
});

test("running balance again the same day does nothing: already at the float", async () => {
  const status = await balanceBranch("ogui", "2026-12-08");
  assert.equal(status, null);
});

test("a rejected sweep returns the money to the branch, not HQ", async () => {
  post({ reference: "seed-branch-2", description: "test", entries: [{ account: "nomba_balance:ogui", debit: 1_000_000 }, { account: "sales_revenue:ogui", credit: 1_000_000 }] });
  nomba.accounts.getSubAccountBalance = (async () => ({ amount: "30000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getSubAccountBalance;
  nomba.transfers.walletTransferFromSubAccount = (async (_sub: string, _params: unknown, options: { onFailed?: () => unknown }) =>
    options.onFailed?.()) as typeof nomba.transfers.walletTransferFromSubAccount;

  const status = await balanceBranch("ogui", "2026-12-09");
  assert.equal(status, "FAILED");

  const [branchReportRow] = await branchReport();
  assert.equal(branchReportRow!["Ledger balance"], "₦30,000.00", "the sweep came back to the branch");
});

test("a sweep that times out stays UNKNOWN until resolved, then settles", async () => {
  post({ reference: "seed-branch-3", description: "test", entries: [{ account: "nomba_balance:ogui", debit: 1_000_000 }, { account: "sales_revenue:ogui", credit: 1_000_000 }] });
  nomba.accounts.getSubAccountBalance = (async () => ({ amount: "40000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getSubAccountBalance;
  nomba.transfers.walletTransferFromSubAccount = (async (_sub: string, _params: unknown, options: { onPending?: () => unknown }) =>
    options.onPending?.()) as typeof nomba.transfers.walletTransferFromSubAccount;

  await balanceBranch("ogui", "2026-12-10");
  const sweep = db.prepare("SELECT status FROM sweeps WHERE merchant_tx_ref = ?").get("ezm-sweep-ogui-2026-12-10-up") as { status: string };
  assert.equal(sweep.status, "UNKNOWN");

  nomba.requery.fetchSubAccountTransaction = (async () =>
    ({ status: "SUCCESS" }) as Awaited<ReturnType<typeof nomba.requery.fetchSubAccountTransaction>>) as typeof nomba.requery.fetchSubAccountTransaction;
  await resolveSweeps();

  const resolved = db.prepare("SELECT status FROM sweeps WHERE merchant_tx_ref = ?").get("ezm-sweep-ogui-2026-12-10-up") as { status: string };
  assert.equal(resolved.status, "SUCCESS");
});

test("a branch below its float is topped up from HQ, not swept up", async () => {
  // Drain the branch down to ₦500, well below its ₦20,000 float, whatever it currently holds.
  const drain = balanceOf("nomba_balance:ogui") - 50_000;
  post({ reference: "drain-branch", description: "test", entries: [{ account: "sales_revenue:ogui", debit: drain }, { account: "nomba_balance:ogui", credit: drain }] });
  nomba.accounts.getSubAccountBalance = (async () => ({ amount: "500", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getSubAccountBalance;
  nomba.transfers.walletTransfer = (async (_params: unknown, options: { onSuccess?: () => unknown }) =>
    options.onSuccess?.()) as typeof nomba.transfers.walletTransfer;

  const status = await balanceBranch("ogui", "2026-12-12");
  assert.equal(status, "SUCCESS");

  const sweep = db.prepare("SELECT direction FROM sweeps WHERE merchant_tx_ref = ?").get("ezm-sweep-ogui-2026-12-12-down") as {
    direction: string;
  };
  assert.equal(sweep.direction, "TO_BRANCH");

  const [branchReportRow] = await branchReport();
  assert.equal(branchReportRow!["Ledger balance"], "₦20,000.00", "the branch is topped back up to its float");
});

test("re-running a sweep that's already in flight reports its real status, not \"already at float\"", async () => {
  post({ reference: "seed-branch-5", description: "test", entries: [{ account: "nomba_balance:ogui", debit: 1_000_000 }, { account: "sales_revenue:ogui", credit: 1_000_000 }] });
  nomba.accounts.getSubAccountBalance = (async () => ({ amount: "40000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getSubAccountBalance;
  nomba.transfers.walletTransferFromSubAccount = (async (_sub: string, _params: unknown, options: { onPending?: () => unknown }) =>
    options.onPending?.()) as typeof nomba.transfers.walletTransferFromSubAccount;

  const first = await balanceBranch("ogui", "2026-12-13");
  assert.equal(first, "UNKNOWN");

  // New sales came in after the first (unresolved) sweep claimed its amount, so the branch is
  // above float again - same day, same ref, but the earlier attempt is still unresolved.
  post({ reference: "seed-branch-6", description: "test", entries: [{ account: "nomba_balance:ogui", debit: 1_000_000 }, { account: "sales_revenue:ogui", credit: 1_000_000 }] });

  const again = await balanceBranch("ogui", "2026-12-13");
  assert.equal(again, "UNKNOWN", "not null: the earlier sweep for today is still unresolved");
});

test("a 404 on resolve means not found yet, so the sweep is left alone", async () => {
  post({ reference: "seed-branch-4", description: "test", entries: [{ account: "nomba_balance:ogui", debit: 1_000_000 }, { account: "sales_revenue:ogui", credit: 1_000_000 }] });
  nomba.accounts.getSubAccountBalance = (async () => ({ amount: "40000", currency: "NGN", timeCreated: "" })) as typeof nomba.accounts.getSubAccountBalance;
  nomba.transfers.walletTransferFromSubAccount = (async (_sub: string, _params: unknown, options: { onPending?: () => unknown }) =>
    options.onPending?.()) as typeof nomba.transfers.walletTransferFromSubAccount;
  await balanceBranch("ogui", "2026-12-11");

  nomba.requery.fetchSubAccountTransaction = (async () => {
    throw new NombaError(404, "NOT_FOUND", "not found");
  }) as typeof nomba.requery.fetchSubAccountTransaction;
  await resolveSweeps();

  const sweep = db.prepare("SELECT status FROM sweeps WHERE merchant_tx_ref = ?").get("ezm-sweep-ogui-2026-12-11-up") as { status: string };
  assert.equal(sweep.status, "UNKNOWN");
});
