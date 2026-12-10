import { isPending, NombaError, TokenError } from "@nomba/node-sdk";
import { deliveryEarned, payoutRefunded, payoutRejected, payoutSent, payoutSettled } from "./accounting.js";
import { atomically, db, row } from "./db.js";
import { formatNaira, toKobo, toNaira } from "./money.js";
import { nomba } from "./nomba.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS riders (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    account_number TEXT NOT NULL,
    bank_code TEXT NOT NULL,
    account_name TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS deliveries (
    id INTEGER PRIMARY KEY,
    rider_id INTEGER NOT NULL REFERENCES riders(id),
    fee_kobo INTEGER NOT NULL,
    delivered_on TEXT NOT NULL,
    payout_ref TEXT
  );

  CREATE TABLE IF NOT EXISTS payouts (
    merchant_tx_ref TEXT PRIMARY KEY,
    rider_id INTEGER NOT NULL REFERENCES riders(id),
    amount_kobo INTEGER NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

export interface RiderRow {
  id: number;
  name: string;
  account_number: string;
  bank_code: string;
  account_name: string;
}

export interface PayoutRow {
  merchant_tx_ref: string;
  rider_id: number;
  amount_kobo: number;
  status: string;
  attempts: number;
  last_error: string | null;
  updated_at: string;
}

const MAX_ATTEMPTS = 3;

// Sent to Nomba and still waiting to hear back - not yet settled, not yet known to have failed.
export const IN_FLIGHT_PAYOUT_STATUSES = ["SENDING", "PENDING", "UNKNOWN"];

export function isPayoutInFlight(ref: string): boolean {
  return Boolean(
    db
      .prepare(`SELECT 1 FROM payouts WHERE merchant_tx_ref = ? AND status IN (${IN_FLIGHT_PAYOUT_STATUSES.map(() => "?").join(",")})`)
      .get(ref, ...IN_FLIGHT_PAYOUT_STATUSES)
  );
}

function setStatus(ref: string, status: string, lastError: string | null = null): void {
  db.prepare(
    "UPDATE payouts SET status = ?, last_error = ?, updated_at = datetime('now') WHERE merchant_tx_ref = ?"
  ).run(status, lastError, ref);
}

function settle(ref: string, amountKobo: number, feeNaira?: number): void {
  atomically(() => {
    setStatus(ref, "SUCCESS");
    payoutSettled({ ref, amountKobo, feeKobo: toKobo(feeNaira ?? 0) });
  });
}

// Pay the name the bank has on file, not the name the rider typed.
export async function addRider({
  name,
  accountNumber,
  bankCode,
}: {
  name: string;
  accountNumber: string;
  bankCode: string;
}): Promise<{ id: number; accountName: string }> {
  const account = await nomba.transfers.lookupBankAccount({ accountNumber, bankCode });
  if (!account.accountName) {
    throw new Error(`Could not confirm an account name for ${accountNumber}/${bankCode}: refusing to add this rider`);
  }
  const { lastInsertRowid } = db
    .prepare("INSERT INTO riders (name, account_number, bank_code, account_name) VALUES (?, ?, ?, ?)")
    .run(name, accountNumber, bankCode, account.accountName);
  return { id: Number(lastInsertRowid), accountName: account.accountName };
}

export function recordDelivery({ riderId, feeNaira, date }: { riderId: number; feeNaira: number; date: string }): void {
  atomically(() => {
    const { lastInsertRowid: deliveryId } = db
      .prepare("INSERT INTO deliveries (rider_id, fee_kobo, delivered_on) VALUES (?, ?, ?)")
      .run(riderId, toKobo(feeNaira), date);
    deliveryEarned({ deliveryId: Number(deliveryId), riderId, feeKobo: toKobo(feeNaira) });
  });
}

// One payout per rider per day. The reference is derived from that intent, so running this
// twice for the same day can never create a second payout for the deliveries it already saw.
export function createDailyPayouts(date: string): string[] {
  return atomically(() => {
    // The SELECT and every write below are one transaction: a delivery written by another
    // process mid-run can no longer be tagged as paid without being counted, and deliveries are
    // tagged by id, not by a broad "this rider, this day, still unpaid" WHERE that could also
    // catch a delivery inserted after this SELECT ran.
    const owed = row<{ id: number; rider_id: number; fee_kobo: number }[]>(
      db.prepare("SELECT id, rider_id, fee_kobo FROM deliveries WHERE delivered_on = ? AND payout_ref IS NULL").all(date)
    );

    const byRider = new Map<number, { amountKobo: number; ids: number[] }>();
    for (const delivery of owed) {
      const entry = byRider.get(delivery.rider_id) ?? { amountKobo: 0, ids: [] };
      entry.amountKobo += delivery.fee_kobo;
      entry.ids.push(delivery.id);
      byRider.set(delivery.rider_id, entry);
    }

    const created: string[] = [];
    for (const [riderId, { amountKobo, ids }] of byRider) {
      const ref = `ezm-payout-r${riderId}-${date}`;
      const existing = row<Pick<PayoutRow, "status"> | undefined>(
        db.prepare("SELECT status FROM payouts WHERE merchant_tx_ref = ?").get(ref)
      );
      // Each ledger posting's reference is scoped to the delivery ids it covers, so folding more
      // deliveries into a payout - or rolling them into a late one - posts its own entry instead
      // of colliding with (and being silently dropped as a duplicate of) an earlier posting.
      const postingRef = `${ref}:sent:${ids.join("-")}`;

      if (!existing) {
        db.prepare("INSERT INTO payouts (merchant_tx_ref, rider_id, amount_kobo, status) VALUES (?, ?, ?, 'CREATED')").run(
          ref,
          riderId,
          amountKobo
        );
        payoutSent({ ref: postingRef, riderId, amountKobo });
        created.push(ref);
      } else if (existing.status === "CREATED") {
        // Not sent yet: safe to fold a late delivery straight into the same payout.
        db.prepare("UPDATE payouts SET amount_kobo = amount_kobo + ? WHERE merchant_tx_ref = ?").run(amountKobo, ref);
        payoutSent({ ref: postingRef, riderId, amountKobo });
      } else {
        // The day's payout already started moving. Roll the late delivery into a new payout
        // instead of leaving it with a NULL payout_ref forever.
        const lateCount = row<{ n: number }>(
          db.prepare("SELECT COUNT(*) AS n FROM payouts WHERE merchant_tx_ref LIKE ?").get(`${ref}-late%`)
        ).n;
        const lateRef = `${ref}-late${lateCount + 1}`;
        db.prepare("INSERT INTO payouts (merchant_tx_ref, rider_id, amount_kobo, status) VALUES (?, ?, ?, 'CREATED')").run(
          lateRef,
          riderId,
          amountKobo
        );
        payoutSent({ ref: lateRef, riderId, amountKobo });
        created.push(lateRef);
        db.prepare(`UPDATE deliveries SET payout_ref = ? WHERE id IN (${ids.map(() => "?").join(",")})`).run(lateRef, ...ids);
        continue;
      }

      db.prepare(`UPDATE deliveries SET payout_ref = ? WHERE id IN (${ids.map(() => "?").join(",")})`).run(ref, ...ids);
    }
    return created;
  }, { immediate: true });
}

export async function sendPayout(ref: string): Promise<string | null> {
  // Claim the payout. If another worker got here first, changes is 0 and we stop.
  const claimed = db
    .prepare(
      `UPDATE payouts SET status = 'SENDING', attempts = attempts + 1, updated_at = datetime('now')
       WHERE merchant_tx_ref = ? AND status = 'CREATED' AND attempts < ?`
    )
    .run(ref, MAX_ATTEMPTS);
  if (claimed.changes === 0) return null;

  const payout = row<PayoutRow>(db.prepare("SELECT * FROM payouts WHERE merchant_tx_ref = ?").get(ref));
  const rider = row<RiderRow>(db.prepare("SELECT * FROM riders WHERE id = ?").get(payout.rider_id));

  try {
    // Every closure below returns a string, so the result is always a string, never Nomba's raw
    // BankTransferResult; the SDK's return type stays a union because closures are optional.
    const result = await nomba.transfers.bankTransfer<string>(
      {
        amount: toNaira(payout.amount_kobo),
        accountNumber: rider.account_number,
        accountName: rider.account_name,
        bankCode: rider.bank_code,
        merchantTxRef: ref, // The idempotency key. Same intent, same key, every time.
        senderName: "Ezinne Mart Logistics",
        narration: `Deliveries ${ref.slice(-10)}`,
      },
      {
        onSuccess: (data) => {
          settle(ref, payout.amount_kobo, data.fee);
          return "SUCCESS";
        },
        onPending: ({ status, cause }) => {
          // Two very different "pendings": Nomba answered "processing", or we got no answer at all.
          if (cause) {
            setStatus(ref, "UNKNOWN", cause instanceof Error ? cause.message : String(cause));
            return "UNKNOWN";
          }
          setStatus(ref, "PENDING", status ?? null);
          return "PENDING";
        },
        onFailed: ({ error }) => {
          // A repeat of a reference Nomba has already seen comes back as a rejection.
          // That is not "it failed": the original may be processing. Treat it as unknown.
          // Nomba answers HTTP 400 "Unable to create a suspected duplicate transaction", so don't rely
          // on the wording alone.
          // The same goes for any rejection on a resend (attempts > 1, from a TokenError retry or
          // resolvePayouts resending after a 404): a 4xx here says nothing about whether the very
          // first attempt actually landed, so it's never safe to call this FAILED.
          if (/duplicate/i.test(error.description ?? "") || payout.attempts > 1) {
            setStatus(ref, "UNKNOWN", error.description);
            return "UNKNOWN";
          }
          // Never on its way after all: move the money back to what's owed to the rider.
          atomically(() => {
            setStatus(ref, "FAILED", error.description);
            payoutRejected({ ref, riderId: payout.rider_id, amountKobo: payout.amount_kobo });
          });
          return "FAILED";
        },
      }
    );
    return result as string;
  } catch (error) {
    if (error instanceof TokenError) {
      // Never left our server, so it's safe to try again with the same reference. But three
      // TokenErrors in a row previously left the payout stranded in CREATED with
      // attempts = MAX_ATTEMPTS: sendPayout refuses to claim it again (attempts < MAX_ATTEMPTS
      // fails), and resolvePayouts never looks at CREATED rows either. Escalate instead.
      const attempts = row<{ attempts: number }>(db.prepare("SELECT attempts FROM payouts WHERE merchant_tx_ref = ?").get(ref)).attempts;
      if (attempts >= MAX_ATTEMPTS) {
        setStatus(ref, "NEEDS_REVIEW", `Could not authenticate with Nomba after ${attempts} attempts: ${error.message}`);
        return "NEEDS_REVIEW";
      }
      setStatus(ref, "CREATED", error.message);
      return "CREATED";
    }
    // Timeout, dropped connection, 5xx, or anything unexpected: we don't know.
    const message = error instanceof Error ? error.message : String(error);
    setStatus(ref, "UNKNOWN", isPending(error) ? message : `Unexpected: ${message}`);
    return "UNKNOWN";
  }
}

export async function resolvePayouts(): Promise<void> {
  const unsure = row<PayoutRow[]>(
    db
      .prepare(
        `SELECT * FROM payouts
         WHERE status IN ('PENDING', 'UNKNOWN')
            OR (status = 'SENDING' AND updated_at < datetime('now', '-2 minutes'))`
      )
      .all()
  );

  for (const payout of unsure) {
    const ref = payout.merchant_tx_ref;
    try {
      await resolveOnePayout(payout);
    } catch (error) {
      // One bad payout (a network error, anything unexpected) must not stop every payout after
      // it from being resolved this run.
      console.error(`Failed to resolve ${ref}: ${error instanceof Error ? error.message : error}`);
    }
  }
}

async function resolveOnePayout(payout: PayoutRow): Promise<void> {
  const ref = payout.merchant_tx_ref;
  let transaction;
  try {
    transaction = await nomba.requery.fetchParentTransaction({ merchantTxRef: ref });
  } catch (error) {
    if (!(error instanceof NombaError) || error.status !== 404) throw error;

    // Nomba has no record of it. Only resend if we never got any answer, and only after
    // giving a slow request time to show up. Resend with the SAME reference.
    const quietFor5Min = row<{ quiet: number }>(
      db.prepare("SELECT updated_at < datetime('now', '-5 minutes') AS quiet FROM payouts WHERE merchant_tx_ref = ?").get(ref)
    ).quiet;
    if (payout.status === "PENDING" || !quietFor5Min) return;

    if (payout.attempts >= MAX_ATTEMPTS) {
      setStatus(ref, "NEEDS_REVIEW", "Not found at Nomba after max attempts");
      return;
    }
    setStatus(ref, "CREATED", "Not found at Nomba, resending with the same reference");
    console.log(`↻ ${ref}: ${await sendPayout(ref)}`);
    return;
  }

  const status = transaction.status?.toUpperCase();
  if (status === "SUCCESS") {
    settle(ref, payout.amount_kobo, transaction.fixedCharge);
  } else if (status === "REFUND") {
    // The money is back in our Nomba wallet. The rider is still owed, but paying again
    // is a NEW payment with a NEW reference, after someone checks the account details.
    atomically(() => {
      setStatus(ref, "REFUNDED");
      payoutRefunded({ ref, riderId: payout.rider_id, amountKobo: payout.amount_kobo });
    });
  } else if (status === "CANCELLED") {
    setStatus(ref, "NEEDS_REVIEW", "Cancelled by Nomba: contact support");
  } else if (status === "PENDING_BILLING" || status === "PAYMENT_FAILED" || status === "REVERSED_BY_VENDOR") {
    // Nomba may still retry these on its own. But without a limit, a payout stuck here is
    // requeried forever with no human ever finding out. Escalate once we've seen enough of them.
    if (payout.attempts >= MAX_ATTEMPTS) {
      setStatus(ref, "NEEDS_REVIEW", `Stuck at ${status} after ${payout.attempts} checks`);
    } else {
      db.prepare(
        "UPDATE payouts SET status = 'PENDING', attempts = attempts + 1, last_error = ?, updated_at = datetime('now') WHERE merchant_tx_ref = ?"
      ).run(status, ref);
    }
  } else {
    setStatus(ref, "PENDING", status ?? null); // Any other undocumented value: wait and see.
  }
  console.log(`${ref}: ${status}`);
}

export function describePayouts(): string[] {
  return row<(PayoutRow & { name: string })[]>(
    db.prepare("SELECT p.*, r.name FROM payouts p JOIN riders r ON r.id = p.rider_id ORDER BY p.merchant_tx_ref").all()
  ).map(
    (p) =>
      `${p.merchant_tx_ref}  ${p.name.padEnd(14)} ${formatNaira(p.amount_kobo).padStart(12)}  ${p.status}${p.last_error ? ` (${p.last_error})` : ""}`
  );
}
