// Posting rules: every business event that moves money, and how it is recorded.
// Every rule is balanced: total debits equal total credits.
import { customerWallet, post, riderPayable } from "./ledger.js";

// ---------- Money in ----------

// A customer transfers money to their virtual account. Nomba keeps its fee,
// Ezinne Mart absorbs it, and the customer's wallet gets the full amount.
export function walletFunded({
  customerId,
  transactionId,
  amountKobo,
  feeKobo = 0,
}: {
  customerId: number;
  transactionId: string;
  amountKobo: number;
  feeKobo?: number;
}): boolean {
  // Nomba's fee can equal or exceed what it actually passed through to our balance; every
  // entry must stay positive, so the direction of the nomba_balance entry flips accordingly.
  const net = amountKobo - feeKobo;
  return post({
    reference: transactionId,
    description: "Wallet funded by bank transfer",
    entries: [
      ...(net > 0 ? [{ account: "nomba_balance", debit: net }] : []),
      ...(net < 0 ? [{ account: "nomba_balance", credit: -net }] : []),
      ...(feeKobo > 0 ? [{ account: "nomba_fees", debit: feeKobo }] : []),
      { account: customerWallet(customerId), credit: amountKobo },
    ],
  });
}

// A card, terminal or subscription payment for groceries lands in Ezinne Mart's Nomba account.
export function cardSale({
  reference,
  amountKobo,
  description,
}: {
  reference: string;
  amountKobo: number;
  description: string;
}): boolean {
  return post({
    reference: `${reference}:paid`,
    description,
    entries: [
      { account: "nomba_balance", debit: amountKobo },
      { account: "sales_revenue", credit: amountKobo },
    ],
  });
}

// ---------- Money out ----------

// Nomba confirms a bill purchase. The money leaves Ezinne Mart's Nomba account.
export function billSettled({ merchantTxRef, amountKobo }: { merchantTxRef: string; amountKobo: number }): boolean {
  return post({
    reference: `${merchantTxRef}:settled`,
    description: "Bill payment confirmed",
    entries: [
      { account: "bills_in_flight", debit: amountKobo },
      { account: "nomba_balance", credit: amountKobo },
    ],
  });
}

// A card order is refunded through Nomba.
export function cardRefund({ reference, amountKobo }: { reference: string; amountKobo: number }): boolean {
  return post({
    reference,
    description: "Card order refunded",
    entries: [
      { account: "sales_refunds", debit: amountKobo },
      { account: "nomba_balance", credit: amountKobo },
    ],
  });
}

// ---------- Riders ----------

// A rider completes a delivery. Ezinne Mart owes them the fee from this moment.
export function deliveryEarned({
  deliveryId,
  riderId,
  feeKobo,
}: {
  deliveryId: number;
  riderId: number;
  feeKobo: number;
}): boolean {
  return post({
    reference: `delivery:${deliveryId}`,
    description: `Delivery #${deliveryId}`,
    entries: [
      { account: "delivery_costs", debit: feeKobo },
      { account: riderPayable(riderId), credit: feeKobo },
    ],
  });
}

// The daily payout is created and sent. Still owed, but now "on its way".
export function payoutSent({ ref, riderId, amountKobo }: { ref: string; riderId: number; amountKobo: number }): boolean {
  return post({
    reference: `${ref}:sent`,
    description: "Rider payout sent",
    entries: [
      { account: riderPayable(riderId), debit: amountKobo },
      { account: "payouts_in_flight", credit: amountKobo },
    ],
  });
}

// Nomba confirms the payout. The money, plus Nomba's transfer fee, leaves the Nomba account.
export function payoutSettled({
  ref,
  amountKobo,
  feeKobo = 0,
}: {
  ref: string;
  amountKobo: number;
  feeKobo?: number;
}): boolean {
  return post({
    reference: `${ref}:settled`,
    description: "Rider payout confirmed",
    entries: [
      { account: "payouts_in_flight", debit: amountKobo },
      ...(feeKobo > 0 ? [{ account: "nomba_fees", debit: feeKobo }] : []),
      { account: "nomba_balance", credit: amountKobo + feeKobo },
    ],
  });
}

// Nomba rejects the payout outright. It never went anywhere, and the rider is owed again.
export function payoutRejected({ ref, riderId, amountKobo }: { ref: string; riderId: number; amountKobo: number }): boolean {
  return post({
    reference: `${ref}:rejected`,
    description: "Rider payout rejected by Nomba",
    entries: [
      { account: "payouts_in_flight", debit: amountKobo },
      { account: riderPayable(riderId), credit: amountKobo },
    ],
  });
}

// ---------- Branches ----------

// A sale at a branch: the money lands in that branch's sub-account, and the revenue is the branch's.
export function branchSale({
  branch,
  reference,
  amountKobo,
  feeKobo = 0,
  description,
}: {
  branch: string;
  reference: string;
  amountKobo: number;
  feeKobo?: number;
  description: string;
}): boolean {
  return post({
    reference: `${reference}:paid`,
    description,
    entries: [
      { account: `nomba_balance:${branch}`, debit: amountKobo - feeKobo },
      ...(feeKobo > 0 ? [{ account: "nomba_fees", debit: feeKobo }] : []),
      { account: `sales_revenue:${branch}`, credit: amountKobo },
    ],
  });
}

// Moving money between two Nomba accounts Ezinne Mart owns. Not revenue, not an expense:
// the money is only ever in one of three places: where it was, in flight, or where it's going.
export function internalTransferSent({ ref, fromCash, amountKobo }: { ref: string; fromCash: string; amountKobo: number }): boolean {
  return post({
    reference: `${ref}:sent`,
    description: "Internal transfer sent",
    entries: [
      { account: "internal_transfers_in_flight", debit: amountKobo },
      { account: fromCash, credit: amountKobo },
    ],
  });
}

export function internalTransferSettled({ ref, toCash, amountKobo }: { ref: string; toCash: string; amountKobo: number }): boolean {
  return post({
    reference: `${ref}:settled`,
    description: "Internal transfer arrived",
    entries: [
      { account: toCash, debit: amountKobo },
      { account: "internal_transfers_in_flight", credit: amountKobo },
    ],
  });
}

export function internalTransferReturned({ ref, fromCash, amountKobo }: { ref: string; fromCash: string; amountKobo: number }): boolean {
  return post({
    reference: `${ref}:returned`,
    description: "Internal transfer returned",
    entries: [
      { account: fromCash, debit: amountKobo },
      { account: "internal_transfers_in_flight", credit: amountKobo },
    ],
  });
}

// Nomba refunds the payout. The money never left, and the rider is owed again.
export function payoutRefunded({
  ref,
  riderId,
  amountKobo,
}: {
  ref: string;
  riderId: number;
  amountKobo: number;
}): boolean {
  return post({
    reference: `${ref}:refunded`,
    description: "Rider payout refunded by Nomba",
    entries: [
      { account: "payouts_in_flight", debit: amountKobo },
      { account: riderPayable(riderId), credit: amountKobo },
    ],
  });
}
