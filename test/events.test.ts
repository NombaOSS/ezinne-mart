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

test("a transaction Nomba cannot confirm yet is not credited, and fails so the inbox retries", async () => {
  const customer = insertCustomer("1000000002");
  stubVirtualAccountTransactions([]);

  await assert.rejects(
    handleNombaEvent({
      event_type: "payment_success",
      data: {
        transaction: {
          transactionId: "tx-2",
          aliasAccountType: "VIRTUAL",
          aliasAccountNumber: "1000000002",
          transactionAmount: 500,
        },
      },
    }),
    /not found/
  );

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

test("Nomba is asked about the hours around the payment, not a whole day", async () => {
  insertCustomer("1000000005");
  let asked: { dateFrom?: string; dateTo?: string } = {};
  (nomba.transactions as { listVirtualAccountTransactions: unknown }).listVirtualAccountTransactions = async (params: {
    dateFrom?: string;
    dateTo?: string;
  }) => {
    asked = params;
    return { results: [], cursor: "" };
  };

  await handleNombaEvent({
    event_type: "payment_success",
    data: {
      transaction: {
        transactionId: "tx-5",
        aliasAccountType: "VIRTUAL",
        aliasAccountNumber: "1000000005",
        transactionAmount: 500,
        time: "2026-12-08T10:00:00Z",
      },
    },
  }).catch(() => {}); // Not found yet is fine here: this test is about the question asked.

  assert.equal(asked.dateFrom, "2026-12-08T07:00:00");
  assert.equal(asked.dateTo, "2026-12-08T13:00:00");
});

test("a webhook amount that disagrees with Nomba is logged as a security event", async () => {
  insertCustomer("1000000006");
  stubVirtualAccountTransactions([{ id: "tx-6", status: "SUCCESS", amount: "500.00" }]);
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (message: string) => warnings.push(message);
  try {
    await handleNombaEvent({
      event_type: "payment_success",
      data: { transaction: { transactionId: "tx-6", aliasAccountType: "VIRTUAL", aliasAccountNumber: "1000000006", transactionAmount: 500000 } },
    });
  } finally {
    console.warn = warn;
  }
  assert.ok(warnings.some((w) => w.startsWith("SECURITY: webhook said 500000, Nomba says 500.00 for tx-6")));
});
