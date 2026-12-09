import { NombaError } from "@nomba/node-sdk";
import { internalTransferReturned, internalTransferSent, internalTransferSettled } from "./accounting.js";
import { atomically, db, row } from "./db.js";
import { balanceOf, ensureAccount } from "./ledger.js";
import { formatNaira, toKobo, toNaira } from "./money.js";
import { nomba } from "./nomba.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS branches (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sub_account_id TEXT NOT NULL UNIQUE,
    float_kobo INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sweeps (
    merchant_tx_ref TEXT PRIMARY KEY,
    branch_code TEXT NOT NULL REFERENCES branches(code),
    direction TEXT NOT NULL CHECK (direction IN ('TO_HQ', 'TO_BRANCH')),
    amount_kobo INTEGER NOT NULL,
    status TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

export interface BranchRow {
  code: string;
  name: string;
  sub_account_id: string;
  float_kobo: number;
}

export interface SweepRow {
  merchant_tx_ref: string;
  branch_code: string;
  direction: "TO_HQ" | "TO_BRANCH";
  amount_kobo: number;
  status: string;
  updated_at: string;
}

export const cashAccount = (branch: string | null): string => (branch ? `nomba_balance:${branch}` : "nomba_balance");

export const getBranch = (code: string): BranchRow => {
  const branch = row<BranchRow | undefined>(db.prepare("SELECT * FROM branches WHERE code = ?").get(code));
  if (!branch) throw new Error(`No branch "${code}"`);
  return branch;
};

// ---------- 1. Register a branch ----------

// The sub-account is opened on the Nomba dashboard (Accounts → Open Account).
// Here we check it exists, then give the branch its own accounts in the ledger.
export async function addBranch({
  code,
  name,
  subAccountId,
  floatNaira,
}: {
  code: string;
  name: string;
  subAccountId: string;
  floatNaira: number;
}) {
  const account = await nomba.accounts.getSubAccount({ accountId: subAccountId });
  if (account.status !== "ACTIVE") throw new Error(`Sub-account ${subAccountId} is ${account.status}`);

  atomically(() => {
    db.prepare("INSERT INTO branches (code, name, sub_account_id, float_kobo) VALUES (?, ?, ?, ?)").run(
      code,
      name,
      subAccountId,
      toKobo(floatNaira)
    );
    ensureAccount(`nomba_balance:${code}`, "asset", `Money in the ${name} branch's Nomba sub-account`);
    ensureAccount(`sales_revenue:${code}`, "revenue", `Sales at the ${name} branch`);
  });
  return account;
}

// ---------- 2. Move money between HQ and a branch ----------

// End of day: everything above the branch's float goes to HQ.
// Start of day: a branch below its float gets topped up from HQ.
export async function balanceBranch(code: string, date: string): Promise<string | null> {
  const branch = getBranch(code);

  // As with payouts: trust the lower of what Nomba says and what the ledger says.
  const live = toKobo((await nomba.accounts.getSubAccountBalance(branch.sub_account_id)).amount);
  const held = Math.min(live, balanceOf(cashAccount(code)));
  const difference = held - branch.float_kobo;
  if (difference === 0) return null;

  const direction = difference > 0 ? "TO_HQ" : "TO_BRANCH";
  const ref = `ezm-sweep-${code}-${date}-${direction === "TO_HQ" ? "up" : "down"}`;
  db.prepare(
    "INSERT INTO sweeps (merchant_tx_ref, branch_code, direction, amount_kobo, status) VALUES (?, ?, ?, ?, 'CREATED') ON CONFLICT DO NOTHING"
  ).run(ref, code, direction, Math.abs(difference));

  return sendSweep(ref);
}

async function sendSweep(ref: string): Promise<string | null> {
  // Claim it, and record the money as in flight, in one step (deep dive 1, principle 2).
  const sweep = atomically(() => {
    const claimed = db
      .prepare("UPDATE sweeps SET status = 'SENDING', updated_at = datetime('now') WHERE merchant_tx_ref = ? AND status = 'CREATED'")
      .run(ref);
    if (claimed.changes === 0) return null;
    const sweepRow = row<SweepRow>(db.prepare("SELECT * FROM sweeps WHERE merchant_tx_ref = ?").get(ref));
    internalTransferSent({ ref, fromCash: from(sweepRow), amountKobo: sweepRow.amount_kobo });
    return sweepRow;
  });
  if (!sweep) return null;

  const branch = getBranch(sweep.branch_code);
  const params = {
    amount: toNaira(sweep.amount_kobo),
    merchantTxRef: ref,
    senderName: "Ezinne Mart",
    narration: sweep.direction === "TO_HQ" ? `${branch.name} takings` : `${branch.name} float`,
  };
  const outcomes = {
    onSuccess: () => settle(sweep),
    onPending: () => setStatus(ref, "UNKNOWN"),
    onFailed: () => giveBack(sweep),
  };

  try {
    // Every closure above returns a string, so the result is always a string, never Nomba's raw
    // WalletTransferResult; the SDK's return type stays a union because closures are optional.
    const result = sweep.direction === "TO_HQ"
      ? await nomba.transfers.walletTransferFromSubAccount<string>(
          branch.sub_account_id,
          { ...params, receiverAccountId: process.env.NOMBA_ACCOUNT_ID! },
          outcomes
        )
      : await nomba.transfers.walletTransfer<string>({ ...params, receiverAccountId: branch.sub_account_id }, outcomes);
    return result as string;
  } catch (error) {
    setStatus(ref, "UNKNOWN");
    throw error;
  }
}

const from = (sweep: SweepRow): string => (sweep.direction === "TO_HQ" ? cashAccount(sweep.branch_code) : cashAccount(null));
const to = (sweep: SweepRow): string => (sweep.direction === "TO_HQ" ? cashAccount(null) : cashAccount(sweep.branch_code));
const setStatus = (ref: string, status: string): string => {
  db.prepare("UPDATE sweeps SET status = ?, updated_at = datetime('now') WHERE merchant_tx_ref = ?").run(status, ref);
  return status;
};

function settle(sweep: SweepRow): string {
  return atomically(() => {
    internalTransferSettled({ ref: sweep.merchant_tx_ref, toCash: to(sweep), amountKobo: sweep.amount_kobo });
    return setStatus(sweep.merchant_tx_ref, "SUCCESS");
  });
}

function giveBack(sweep: SweepRow): string {
  return atomically(() => {
    internalTransferReturned({ ref: sweep.merchant_tx_ref, fromCash: from(sweep), amountKobo: sweep.amount_kobo });
    return setStatus(sweep.merchant_tx_ref, "FAILED");
  });
}

// ---------- 3. Resolve sweeps we're unsure about ----------

// A sweep is requeried on the account the money left from.
export async function resolveSweeps(): Promise<void> {
  const unsure = row<SweepRow[]>(db.prepare("SELECT * FROM sweeps WHERE status IN ('UNKNOWN', 'SENDING')").all());
  for (const sweep of unsure) {
    const branch = getBranch(sweep.branch_code);
    let transaction;
    try {
      transaction =
        sweep.direction === "TO_HQ"
          ? await nomba.requery.fetchSubAccountTransaction(branch.sub_account_id, { merchantTxRef: sweep.merchant_tx_ref })
          : await nomba.requery.fetchParentTransaction({ merchantTxRef: sweep.merchant_tx_ref });
    } catch (error) {
      if (error instanceof NombaError && error.status === 404) continue; // Deep dive 1's rules apply: wait, then resend.
      throw error;
    }
    const status = transaction.status?.toUpperCase();
    if (status === "SUCCESS") settle(sweep);
    else if (status === "REFUND") giveBack(sweep);
    console.log(`${sweep.merchant_tx_ref}: ${status}`);
  }
}

// ---------- 4. See every branch at once ----------

export async function branchReport(): Promise<Record<string, string>[]> {
  const rows: Record<string, string>[] = [];
  for (const branch of row<BranchRow[]>(db.prepare("SELECT * FROM branches ORDER BY code").all())) {
    const nombaKobo = toKobo((await nomba.accounts.getSubAccountBalance(branch.sub_account_id)).amount);
    const ledgerKobo = balanceOf(cashAccount(branch.code));
    rows.push({
      branch: branch.name,
      "Nomba balance": formatNaira(nombaKobo),
      "Ledger balance": formatNaira(ledgerKobo),
      agree: nombaKobo === ledgerKobo ? "✔" : `✘ ${formatNaira(nombaKobo - ledgerKobo)}`,
      "sales (all time)": formatNaira(balanceOf(`sales_revenue:${branch.code}`)),
    });
  }
  rows.push({
    branch: "HQ (main account)",
    "Nomba balance": formatNaira(toKobo((await nomba.accounts.getParentBalance()).amount)),
    "Ledger balance": formatNaira(balanceOf("nomba_balance")),
  });
  return rows;
}
