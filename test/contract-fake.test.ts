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

nombaContract("fake", { nomba, account: { accountNumber: "0123456789", bankCode: "058" } });
