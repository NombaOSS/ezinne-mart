import assert from "node:assert/strict";
import { db, row } from "../src/db.js";
import { balanceOf, riderPayable, trialBalance } from "../src/ledger.js";
import { useTransport } from "../src/nomba.js";
import { addRider, recordDelivery } from "../src/payouts.js";
import { FakeNomba } from "./fake-nomba.js";

// A fresh fake Nomba for one test, wired into the app's SDK client.
export function startFakeNomba(): FakeNomba {
  const fake = new FakeNomba({ webhookSecret: process.env.NOMBA_WEBHOOK_SECRETS });
  useTransport(fake.fetch as typeof fetch);
  return fake;
}

let riders = 0;
// A rider who made one ₦fee delivery on `date`. Each test gets its own rider and date,
// so tests in the same file never see each other's payouts.
export async function riderWithDelivery(fee = 1500): Promise<{ riderId: number; date: string; ref: string }> {
  riders += 1;
  const date = `2030-01-${String(riders).padStart(2, "0")}`;
  const rider = await addRider({ name: `Rider ${riders}`, accountNumber: `012345${String(riders).padStart(4, "0")}`, bankCode: "058" });
  recordDelivery({ riderId: rider.id, feeNaira: fee, date });
  return { riderId: rider.id, date, ref: `ezm-payout-r${rider.id}-${date}` };
}

export const payoutStatus = (ref: string): string =>
  row<{ status: string }>(db.prepare("SELECT status FROM payouts WHERE merchant_tx_ref = ?").get(ref)).status;

export const owedToRider = (riderId: number): number => balanceOf(riderPayable(riderId));
export const inFlight = (): number => balanceOf("payouts_in_flight"); // sent, not yet confirmed

// Pretend a payout has been quiet for a while, so the "wait before resending" rule allows a resend.
export function ageOutPayout(ref: string, minutes: number): void {
  db.prepare(`UPDATE payouts SET updated_at = datetime('now', ?) WHERE merchant_tx_ref = ?`).run(`-${minutes} minutes`, ref);
}

let customers = 0;
export function customerWithVirtualAccount(): { customerId: number; accountRef: string; accountNumber: string } {
  customers += 1;
  const accountRef = `ezinne-mart-cust-${String(customers).padStart(4, "0")}`;
  const accountNumber = `99000${String(customers).padStart(5, "0")}`;
  const { lastInsertRowid } = db
    .prepare("INSERT INTO customers (name, email, account_ref, account_number) VALUES (?, ?, ?, ?)")
    .run(`Customer ${customers}`, `c${customers}@example.com`, accountRef, accountNumber);
  return { customerId: Number(lastInsertRowid), accountRef, accountNumber };
}

// After every test: whatever happened, debits still equal credits.
export function assertBooksBalance(): void {
  const rows = trialBalance();
  const debits = rows.reduce((s, r) => s + r.debits, 0);
  const credits = rows.reduce((s, r) => s + r.credits, 0);
  assert.equal(debits, credits, "the ledger doesn't balance");
}
