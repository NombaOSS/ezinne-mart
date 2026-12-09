// The contract, run against the fake on every push.
import { Nomba } from "@nomba/node-sdk";
import { nombaContract } from "./contract/nomba-contract.js";
import { FakeNomba } from "./fake-nomba.js";

const fake = new FakeNomba();
const nomba = new Nomba({
  clientId: "test-client",
  clientSecret: "test-secret",
  accountId: "00000000-0000-4000-8000-000000000000",
  environment: "sandbox",
  fetch: fake.fetch as typeof fetch,
});

// The fake's checkout endpoints are scripted, not stateful: they don't echo back request
// params, so the contract only checks the envelope's shape, not these exact values.
fake.script("/v1/checkout/order", { checkoutLink: "https://pay.example/contract-test", orderReference: "fake-order-ref" });
fake.script("/v1/checkout/transaction", { order: { orderReference: "fake-order-ref" }, transactionDetails: { status: "PENDING" } });
fake.script("/v1/checkout/tokenized-card-data", { tokenizedCardDataList: [], nextPage: "0" });

nombaContract("fake", { nomba, account: { accountNumber: "0123456789", bankCode: "058" } });
