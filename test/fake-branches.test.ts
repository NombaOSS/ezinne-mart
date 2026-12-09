// Deep dive 7's branch sweeps, exercised through the real SDK against the fake Nomba, the way
// fake-payouts.test.ts exercises payouts.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
const { addBranch, balanceBranch, cashAccount, resolveSweeps } = await import("../src/branches.js");
const { db, row } = await import("../src/db.js");
const { balanceOf, post } = await import("../src/ledger.js");
const { assertBooksBalance, startFakeNomba } = await import("./helpers.js");
const { FakeNomba } = await import("./fake-nomba.js");

let nomba: InstanceType<typeof FakeNomba>;
beforeEach(() => (nomba = startFakeNomba()));
afterEach(assertBooksBalance);

const sweepStatus = (ref: string): string => row<{ status: string }>(db.prepare("SELECT status FROM sweeps WHERE merchant_tx_ref = ?").get(ref)).status;

let branches = 0;
// A fresh branch with `takingsNaira` already in its Nomba sub-account and ledger, float ₦20,000.
async function branchWithTakings(takingsNaira: number): Promise<{ code: string; subAccountId: string }> {
  branches += 1;
  const code = `br${branches}`;
  const subAccountId = `sub-${branches}`;
  nomba.registerSubAccount(subAccountId, { name: `Branch ${branches}`, balanceNaira: takingsNaira });
  await addBranch({ code, name: `Branch ${branches}`, subAccountId, floatNaira: 20_000 });
  post({
    reference: `seed-${code}`,
    description: "test",
    entries: [{ account: `nomba_balance:${code}`, debit: takingsNaira * 100 }, { account: `sales_revenue:${code}`, credit: takingsNaira * 100 }],
  });
  return { code, subAccountId };
}

test("a branch above its float sweeps the excess up to HQ", async () => {
  const { code, subAccountId } = await branchWithTakings(45_000);
  const ref = `ezm-sweep-${code}-2026-12-08-up`;

  assert.equal(await balanceBranch(code, "2026-12-08"), "SUCCESS");
  assert.equal(nomba.subAccounts.get(subAccountId)!.balanceNaira, 20_000, "left at its float");
  assert.equal(nomba.transfers.get(ref)!.amount, 25_000);
  assert.equal(balanceOf(cashAccount(code)), 20_000_00);
});

test("running balance again the same day does nothing: already at the float", async () => {
  const { code } = await branchWithTakings(20_000);
  assert.equal(await balanceBranch(code, "2026-12-08"), null);
});

test("a rejected sweep returns the money to the branch, not HQ", async () => {
  const { code, subAccountId } = await branchWithTakings(30_000);
  nomba.failNext(`/v2/transfers/wallet/${subAccountId}`, 400);

  assert.equal(await balanceBranch(code, "2026-12-09"), "FAILED");
  assert.equal(nomba.subAccounts.get(subAccountId)!.balanceNaira, 30_000, "never left the branch");
  assert.equal(balanceOf(cashAccount(code)), 30_000_00);
});

test("a sweep that times out stays UNKNOWN until resolved, then settles", async () => {
  const { code, subAccountId } = await branchWithTakings(40_000);
  const ref = `ezm-sweep-${code}-2026-12-10-up`;
  nomba.failNext(`/v2/transfers/wallet/${subAccountId}`, "timeout"); // Nomba moved it; the answer is lost

  await balanceBranch(code, "2026-12-10");
  assert.equal(sweepStatus(ref), "UNKNOWN");

  await resolveSweeps();
  assert.equal(sweepStatus(ref), "SUCCESS");
});

test("a branch below its float is topped up from HQ, not swept up", async () => {
  const { code, subAccountId } = await branchWithTakings(500);
  const ref = `ezm-sweep-${code}-2026-12-12-down`;

  assert.equal(await balanceBranch(code, "2026-12-12"), "SUCCESS");
  assert.equal(nomba.subAccounts.get(subAccountId)!.balanceNaira, 20_000, "topped back up to its float");
  const sweep = row<{ direction: string }>(db.prepare("SELECT direction FROM sweeps WHERE merchant_tx_ref = ?").get(ref));
  assert.equal(sweep.direction, "TO_BRANCH");
  assert.equal(balanceOf(cashAccount(code)), 20_000_00);
});

test('re-running a sweep that\'s already in flight reports its real status, not "already at float"', async () => {
  const { code, subAccountId } = await branchWithTakings(40_000);
  const ref = `ezm-sweep-${code}-2026-12-13-up`;
  nomba.failNext(`/v2/transfers/wallet/${subAccountId}`, "processing"); // Nomba is still working on it

  assert.equal(await balanceBranch(code, "2026-12-13"), "UNKNOWN");

  // New sales came in after the first (unresolved) sweep claimed its amount, so the branch is
  // above float again - same day, same ref, but the earlier attempt is still unresolved.
  post({
    reference: `seed-${code}-more`,
    description: "test",
    entries: [{ account: `nomba_balance:${code}`, debit: 1_000_000 }, { account: `sales_revenue:${code}`, credit: 1_000_000 }],
  });
  nomba.subAccounts.get(subAccountId)!.balanceNaira += 10_000;

  assert.equal(await balanceBranch(code, "2026-12-13"), "UNKNOWN", "not null: the earlier sweep for today is still unresolved");
  assert.equal(sweepStatus(ref), "UNKNOWN");
});

test("a 404 on resolve means not found yet, so the sweep is left alone", async () => {
  const { code, subAccountId } = await branchWithTakings(40_000);
  const ref = `ezm-sweep-${code}-2026-12-11-up`;
  nomba.failNext(`/v2/transfers/wallet/${subAccountId}`, "lost"); // never reached Nomba at all

  await balanceBranch(code, "2026-12-11");
  assert.equal(sweepStatus(ref), "UNKNOWN");

  await resolveSweeps(); // too soon to be sure, so it's left alone, not resent
  assert.equal(sweepStatus(ref), "UNKNOWN");
});
