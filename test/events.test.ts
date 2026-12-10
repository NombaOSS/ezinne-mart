import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.NOMBA_CLIENT_ID ??= "test-client";
process.env.NOMBA_CLIENT_SECRET ??= "test-secret";
process.env.NOMBA_ACCOUNT_ID ??= "test-account";

const { db } = await import("../src/db.js");
const { nomba } = await import("../src/nomba.js");
const { balanceOf } = await import("../src/wallet.js");
const { handleNombaEvent } = await import("../src/events.js");

function insertCustomer(accountNumber: string) {
  db.prepare("INSERT INTO customers (name, email, account_ref, account_number) VALUES (?, ?, ?, ?)").run(
    "Ada Obi",
    `ada-${accountNumber}@example.com`,
    `ref-${accountNumber}`,
    accountNumber
  );
  return db.prepare("SELECT id FROM customers WHERE account_number = ?").get(accountNumber) as { id: number };
}

function stubVirtualAccountTransactions(results: Array<Record<string, unknown>>) {
  (nomba.transactions as { listVirtualAccountTransactions: unknown }).listVirtualAccountTransactions = async () => ({
    results,
    cursor: "",
  });
}

test("fundWallet credits what Nomba confirms, not the unsigned webhook amount", async () => {
  const customer = insertCustomer("1000000001");
  stubVirtualAccountTransactions([{ id: "tx-1", status: "SUCCESS", amount: "500.00" }]);

  await handleNombaEvent({
    event_type: "payment_success",
    data: {
      transaction: {
        transactionId: "tx-1",
        aliasAccountType: "VIRTUAL",
        aliasAccountNumber: "1000000001",
        transactionAmount: 999999, // a forged amount in the unsigned webhook body
      },
    },
  });

  assert.equal(balanceOf(customer.id), 50000, "credited Nomba's confirmed ₦500, not the forged amount");
});

test("a transaction Nomba cannot confirm is not credited", async () => {
  const customer = insertCustomer("1000000002");
  stubVirtualAccountTransactions([]);

  await handleNombaEvent({
    event_type: "payment_success",
    data: {
      transaction: {
        transactionId: "tx-2",
        aliasAccountType: "VIRTUAL",
        aliasAccountNumber: "1000000002",
        transactionAmount: 500,
      },
    },
  });

  assert.equal(balanceOf(customer.id), 0);
});

test("a non-SUCCESS transaction is not credited", async () => {
  const customer = insertCustomer("1000000003");
  stubVirtualAccountTransactions([{ id: "tx-3", status: "PENDING", amount: "500.00" }]);

  await handleNombaEvent({
    event_type: "payment_success",
    data: {
      transaction: {
        transactionId: "tx-3",
        aliasAccountType: "VIRTUAL",
        aliasAccountNumber: "1000000003",
        transactionAmount: 500,
      },
    },
  });

  assert.equal(balanceOf(customer.id), 0);
});

test("an order paid by transfer is marked paid, not credited to a wallet", async () => {
  const customer = insertCustomer("1000000004");
  db.prepare(
    "INSERT INTO orders (reference, customer_id, amount_kobo, payment_method, status) VALUES ('ezm-order-transfer-1', ?, 250000, 'card', 'AWAITING_PAYMENT')"
  ).run(customer.id);
  (nomba.checkout as { fetchTransaction: unknown }).fetchTransaction = async () => ({
    order: { orderReference: "ezm-order-transfer-1", amount: "2500.00" },
    transactionDetails: { status: "PAYMENT SUCCESSFUL", paymentVendorReference: "vendor-ref-1" },
  });
  let walletLookups = 0;
  (nomba.transactions as { listVirtualAccountTransactions: unknown }).listVirtualAccountTransactions = async () => {
    walletLookups++;
    return { results: [{ id: "tx-4", status: "SUCCESS", amount: "2500.00" }], cursor: "" };
  };

  await handleNombaEvent({
    event_type: "payment_success",
    data: {
      order: { orderReference: "ezm-order-transfer-1" },
      transaction: {
        transactionId: "tx-4",
        aliasAccountType: "VIRTUAL",
        aliasAccountNumber: "1000000004",
        transactionAmount: 2500,
      },
    },
  });

  const order = db.prepare("SELECT status FROM orders WHERE reference = 'ezm-order-transfer-1'").get() as { status: string };
  assert.equal(order.status, "PAID");
  assert.equal(balanceOf(customer.id), 0, "the order's money didn't also land in the wallet");
  assert.equal(walletLookups, 0);
});
