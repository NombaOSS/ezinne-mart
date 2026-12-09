import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NOMBA_CLIENT_ID ??= "test-client";
process.env.NOMBA_CLIENT_SECRET ??= "test-secret";
process.env.NOMBA_ACCOUNT_ID ??= "test-account";

const { nomba } = await import("../src/nomba.js");

test("the Nomba client is always built against the sandbox", () => {
  assert.equal(nomba.environment, "sandbox");
});
