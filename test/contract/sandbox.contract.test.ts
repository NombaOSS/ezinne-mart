// The contract, run against Nomba's real sandbox. Needs sandbox credentials, so it runs on a
// schedule in CI (see .github/workflows/ci.yml), not on every push.
//   NOMBA_SANDBOX_CLIENT_ID, NOMBA_SANDBOX_CLIENT_SECRET, NOMBA_SANDBOX_ACCOUNT_ID   required
//   NOMBA_SANDBOX_TEST_ACCOUNT_NUMBER, NOMBA_SANDBOX_TEST_BANK_CODE                  optional:
//     an account the sandbox can look up and pay ₦100 into. Without it, those checks skip.
import { test } from "node:test";
import { Nomba } from "@nomba/node-sdk";
import { nombaContract } from "./nomba-contract.js";

const env = process.env;
const missing = ["NOMBA_SANDBOX_CLIENT_ID", "NOMBA_SANDBOX_CLIENT_SECRET", "NOMBA_SANDBOX_ACCOUNT_ID"].filter((k) => !env[k]);

if (missing.length > 0) {
  test("sandbox contract", { skip: `not configured: ${missing.join(", ")}` }, () => {});
} else {
  const nomba = new Nomba({
    clientId: env.NOMBA_SANDBOX_CLIENT_ID!,
    clientSecret: env.NOMBA_SANDBOX_CLIENT_SECRET!,
    accountId: env.NOMBA_SANDBOX_ACCOUNT_ID!,
    environment: "sandbox", // never production, whatever the credentials are
  });
  const account = env.NOMBA_SANDBOX_TEST_ACCOUNT_NUMBER
    ? { accountNumber: env.NOMBA_SANDBOX_TEST_ACCOUNT_NUMBER, bankCode: env.NOMBA_SANDBOX_TEST_BANK_CODE! }
    : undefined;

  nombaContract("sandbox", { nomba, account });
}
