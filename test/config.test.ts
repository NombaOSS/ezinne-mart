import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

process.env.NOMBA_CLIENT_ID = "test-client";
process.env.NOMBA_CLIENT_SECRET = "test-secret";
process.env.NOMBA_ACCOUNT_ID = "00000000-0000-0000-0000-000000000000";
const { config, describeConfig } = await import("../src/config.js");

test("a well-formed config loads, and describeConfig masks the secrets", () => {
  assert.equal(config.environment, "sandbox");
  assert.equal(describeConfig().clientSecret, "••••••••");
  assert.match(describeConfig().accountId!, /^••••/);
});

function runWithEnv(env: Record<string, string>): { status: number; stderr: string } {
  try {
    execFileSync(process.execPath, ["--import", "tsx", "-e", "await import('../src/config.js')"], {
      cwd: import.meta.dirname,
      env: { ...process.env, ...env },
      stdio: "pipe",
    });
    return { status: 0, stderr: "" };
  } catch (error) {
    const e = error as { status: number; stderr: Buffer };
    return { status: e.status, stderr: e.stderr.toString() };
  }
}

test("a missing credential stops the process at startup, not on the first customer's payment", () => {
  const { status, stderr } = runWithEnv({
    NOMBA_CLIENT_ID: "",
    NOMBA_CLIENT_SECRET: "test-secret",
    NOMBA_ACCOUNT_ID: "00000000-0000-0000-0000-000000000000",
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /NOMBA_CLIENT_ID is not set/);
});

test("production requires an https:// APP_URL", () => {
  const { status, stderr } = runWithEnv({
    NOMBA_CLIENT_ID: "test-client",
    NOMBA_CLIENT_SECRET: "test-secret",
    NOMBA_ACCOUNT_ID: "00000000-0000-0000-0000-000000000000",
    NOMBA_ENVIRONMENT: "production",
    APP_URL: "http://example.com",
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /APP_URL must use https/);
});
