// Every setting the app needs, checked once at startup. A missing or wrong value stops the
// process immediately with a clear message, instead of failing on the first customer's payment.

const problems: string[] = [];

function required(name: string, check?: (value: string) => boolean, hint?: string): string | undefined {
  const value = process.env[name]?.trim();
  if (!value) problems.push(`${name} is not set`);
  else if (check && !check(value)) problems.push(`${name} ${hint}`);
  return value;
}

const environment = process.env.NOMBA_ENVIRONMENT?.trim() || "sandbox";
if (!["sandbox", "production"].includes(environment)) {
  problems.push(`NOMBA_ENVIRONMENT must be "sandbox" or "production", not "${environment}"`);
}

// NOMBA_WEBHOOK_SECRETS="current,previous" accepts either while a rotation is in flight.
const webhookSecrets = (process.env.NOMBA_WEBHOOK_SECRETS ?? process.env.NOMBA_WEBHOOK_SECRET ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
if (webhookSecrets.length === 0) {
  problems.push("NOMBA_WEBHOOK_SECRETS (or NOMBA_WEBHOOK_SECRET) must be set to at least one signing key");
}

export const config = Object.freeze({
  environment: environment as "sandbox" | "production",
  clientId: required("NOMBA_CLIENT_ID"),
  clientSecret: required("NOMBA_CLIENT_SECRET"),
  accountId: required("NOMBA_ACCOUNT_ID", (v) => /^[0-9a-f-]{8,}$/i.test(v), "doesn't look like an account ID"),
  webhookSecrets,
  databasePath: process.env.DATABASE_PATH?.trim() || "ezinne-mart.db",
  port: Number(process.env.PORT?.trim() || 3000),
  // Only needed for Checkout return pages, and must be HTTPS when real customers use it.
  appUrl:
    environment === "production"
      ? required("APP_URL", (v) => v.startsWith("https://"), "must use https:// in production")
      : process.env.APP_URL?.trim(),
});

if (problems.length > 0) {
  throw new Error(`Configuration problems:\n  - ${problems.join("\n  - ")}`);
}

// Safe to print or log: secrets are masked.
export function describeConfig() {
  const mask = (v: string | undefined) => (v ? `••••${v.slice(-4)}` : "(not set)");
  return {
    environment: config.environment,
    clientId: mask(config.clientId),
    clientSecret: "••••••••",
    accountId: mask(config.accountId),
    appUrl: config.appUrl,
  };
}
