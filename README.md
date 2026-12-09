# Ezinne Mart

Ezinne Mart is a fictional online store used as the running example in Nomba's blog articles. The articles show how to integrate with [Nomba](https://nomba.com) using the official [Nomba Node.js SDK](https://github.com/NombaOSS/nomba-node-sdk) (`@nomba/node-sdk`), with Ezinne Mart's TypeScript code as the worked example.

This repository is the home for that code. Each article links here so readers can see the code it walks through and follow along step by step.

This repository holds **example code only**. The SDK itself lives at [NombaOSS/nomba-node-sdk](https://github.com/NombaOSS/nomba-node-sdk); report SDK bugs there.

## Status

**Deep dive 5: Branches With Sub-Accounts.** `src/branches.ts` gives each branch its own Nomba sub-account (opened on the dashboard, registered and checked by code), its own cash (`nomba_balance:<branch>`) and revenue (`sales_revenue:<branch>`) accounts in the one ledger, and its own terminals, requeried on the sub-account rather than the parent. A daily sweep moves a branch's takings above its float up to HQ, or tops a branch below its float back up, using the same intent-based references, claim-then-send and in-flight account pattern as rider payouts. `branchReport()` compares every branch's sub-account balance with the ledger at a glance.

**Deep dive 6: Webhook Security In Depth.** Nomba signs `event_type`, `requestId` and a handful of transaction fields — never the amount, the receiving account, or a tokenized card's key. `src/webhook-security.ts` verifies the sender (timing-safe, case-sensitive signature check, a 5-minute `nomba-timestamp` tolerance, and support for rotating `NOMBA_WEBHOOK_SECRETS` with a warning when the old key is still in use), and `src/server.ts` caps the webhook body at 64kb. Verifying the sender only proves a genuine event exists, not that its unsigned fields are true, so `fundWallet` in `src/events.ts` now confirms the real amount with `nomba.transactions.listVirtualAccountTransactions` before crediting, and `saveCardFromWebhook` in `src/subscriptions.ts` confirms the order with `nomba.checkout.fetchTransaction` and only ever saves a card token Nomba itself lists — never one read back from the webhook body.

**Deep dive 7: Running Nomba In Production.** Ezinne Mart now runs as more than one process. `src/token-store.ts`'s `SqliteTokenStore` and `src/locks.ts`'s `withLock` share one Nomba session across every process, instead of each logging the others out; `src/config.ts` checks every setting at startup and stops with a clear message, secrets masked, instead of failing on a customer's payment; `src/observability.ts` gives one structured JSON log line per Nomba call and per money-moving outcome. `scripts/job.ts` wraps a scheduled script in `runExclusive` so two servers' cron can't run the same job twice, and `scripts/health.ts` checks the things that mean money is stuck (a stalled inbox, unsure payouts or sweeps, an unbalanced ledger) in one place. `src/server.ts` adds a `/health` endpoint and shuts down gracefully on `SIGTERM`, finishing in-flight requests instead of cutting them off mid-deploy.

**Deep dive 8: Testing Payments Without The Sandbox.** `src/nomba.ts` takes every HTTP call through a `useTransport()` seam — a mutable module global rather than a constructor argument, since `nomba` is a singleton every module imports, and a `createNomba(deps)` factory would mean threading an instance through all of them for a seam only tests need — so tests can swap in `test/fake-nomba.ts`'s `FakeNomba` — a fake that remembers what happened (a requery finds what a transfer created, the same `merchantTxRef` twice is a duplicate) instead of just returning canned replies, and that can fail on demand (timeout, lost request, processing, a rejection, 429, 500), plus a `script()` escape hatch for the checkout/OTP flow, which has too many test-specific branches to model as real state. Every test in the suite now drives its real functions through the fake this way, rather than overwriting `nomba.*` SDK methods directly and never restoring them — the two styles coexisting was its own bug risk, since one test's leftover stub could leak into the next. `test/fake-payouts.test.ts`, `test/fake-webhooks.test.ts`, `test/fake-branches.test.ts`, `test/fake-payout-runs.test.ts` and `test/fake-subscriptions.test.ts` run deep dives 1, 4, 5, 6 and part 7's money-path guarantees through the real SDK against the fake, in milliseconds, with no network and no credentials; `test/reconciliation.test.ts` does the same for the one Nomba call deep dive 3's reconciliation proof makes. `test/contract/nomba-contract.ts` writes down what Ezinne Mart's code assumes about Nomba (the balance shape, a 404 on an unknown requery, a "duplicate" rejection's wording, …) as contract tests, run against the fake on every push (`test/contract-fake.test.ts`) and against the real sandbox nightly (`test/contract/sandbox.contract.test.ts`, via `npm run test:contract`) so the fake can't quietly drift away from Nomba.

## Running it

```bash
npm ci
cp .env.example .env   # fill in your sandbox credentials
npx tsx --env-file=.env scripts/check-balance.ts
npx tsx --env-file=.env scripts/create-customer-account.ts
npx tsx --env-file=.env scripts/check-payments.ts <accountNumber>
npx tsx --env-file=.env scripts/add-customer.ts "Full Name" email@example.com
npx tsx --env-file=.env src/server.ts   # needs a tunnel (ngrok) to receive real webhooks
npx tsx --env-file=.env scripts/wallet.ts <customerId>
npx tsx --env-file=.env scripts/buy-airtime.ts <customerId> <phone> <MTN|GLO|AIRTEL|9MOBILE> <amount>
npx tsx --env-file=.env scripts/data-plans.ts <network>
npx tsx --env-file=.env scripts/buy-data.ts <customerId> <phone> <network> <productId>
npx tsx --env-file=.env scripts/pay-electricity.ts <customerId> <disco> <meterNumber> <PREPAID|POSTPAID> <amount>
npx tsx --env-file=.env scripts/terminals.ts assign <serialNumber> "<label>"
npx tsx --env-file=.env scripts/charge-at-counter.ts <terminalId> <amount>
npx tsx --env-file=.env scripts/reconcile.ts
npx tsx --env-file=.env scripts/missed-webhooks.ts
npx tsx --env-file=.env scripts/missed-webhooks.ts repush <hookRequestId>
npx tsx --env-file=.env scripts/missed-webhooks.ts replay <startDate> <endDate>   # e.g. while the server was down
npx tsx --env-file=.env scripts/order.ts wallet <customerId> <amount>
npx tsx --env-file=.env scripts/order.ts card <customerId> <amount>
npx tsx --env-file=.env scripts/order.ts cancel <reference>
npx tsx --env-file=.env scripts/order.ts refund <reference> [amount] [accountNumber] [bankCode]
npx tsx --env-file=.env scripts/subscribe.ts <customerId> "<basket>" <amount>
npx tsx --env-file=.env scripts/charge-subscriptions.ts   # run daily, e.g. from cron
npx tsx --env-file=.env scripts/direct-debit.ts create <customerEmail> "<customerName>" <accountNumber> <bankCode> <amount> <merchantReference>   # merchantReference must be numeric (0-9)
npx tsx --env-file=.env scripts/direct-debit.ts status <mandateId>
npx tsx --env-file=.env scripts/direct-debit.ts debit <mandateId> <amount>
npx tsx --env-file=.env scripts/direct-debit.ts
npx tsx --env-file=.env scripts/payouts.ts add-rider "Rider Name" <accountNumber> <bankCode>
npx tsx --env-file=.env scripts/payouts.ts delivery <riderId> <fee> <YYYY-MM-DD>
npx tsx --env-file=.env scripts/payouts.ts resolve            # run every few minutes
npx tsx --env-file=.env scripts/payouts.ts
npx tsx --env-file=.env scripts/migrate-wallets-to-ledger.ts   # one-off, safe to run twice
npx tsx --env-file=.env scripts/books.ts                       # trial balance for the whole business
npx tsx --env-file=.env scripts/reconcile-books.ts run <YYYY-MM-DD>
npx tsx --env-file=.env scripts/reconcile-books.ts link <statementKey> <ledgerKey>
npx tsx --env-file=.env scripts/reconcile-books.ts correct <key> <account> "what happened"
npx tsx --env-file=.env scripts/reconcile-books.ts prove
npx tsx --env-file=.env scripts/payout-run.ts prepare <YYYY-MM-DD> <preparedBy>
npx tsx --env-file=.env scripts/payout-run.ts approve <YYYY-MM-DD> <approver>
npx tsx --env-file=.env scripts/payout-run.ts execute <YYYY-MM-DD>
npx tsx --env-file=.env scripts/payout-run.ts release <merchantTxRef>
npx tsx --env-file=.env scripts/payout-run.ts reissue <merchantTxRef>
npx tsx --env-file=.env scripts/payout-run.ts release <merchantTxRef>
npx tsx --env-file=.env scripts/payout-run.ts reissue <merchantTxRef>
npx tsx --env-file=.env scripts/payout-run.ts <YYYY-MM-DD>   # summary
npx tsx --env-file=.env scripts/branches.ts add <code> "<name>" <subAccountId> <floatNaira>
npx tsx --env-file=.env scripts/branches.ts assign-terminal <code> <serialNumber> "<label>"
npx tsx --env-file=.env scripts/branches.ts charge <code> <terminalId> <amount>
npx tsx --env-file=.env scripts/branches.ts balance <YYYY-MM-DD> <code> [code...]
npx tsx --env-file=.env scripts/branches.ts resolve
npx tsx --env-file=.env scripts/branches.ts   # report
npx tsx --env-file=.env scripts/job.ts reconcile-books run <YYYY-MM-DD>   # runs a script behind a cross-process lock; point cron at this
npx tsx --env-file=.env scripts/health.ts      # exit 0 all fine, 1 needs a look, 2 wake someone up
```

`npm run build` type-checks and compiles to `dist/`. `npm test` runs the test suite against the fake Nomba, with no network and no credentials. `npm run test:contract` runs the contract tests against the real sandbox (needs `NOMBA_SANDBOX_*` credentials; CI runs it nightly and on demand, not on every push).

## Layout

The app lives at the repository root or in top-level folders, and each folder with a `package.json` also has:

- a committed `package-lock.json`;
- a `README.md` explaining what it demonstrates, which article it goes with, and how to run it;
- a `.env.example` listing the variables it needs, with no real values.

CI installs each app with `npm ci --ignore-scripts` on Node 22 and 24, then runs its `lint`, `test` and `build` scripts if it defines them.

## Credentials

The code reads Nomba credentials from environment variables. Use **sandbox** credentials from the Nomba dashboard, and never commit a `.env` file, real keys or account IDs. The `ci` job (every push and PR) never has access to Nomba credentials; the `contract` job (nightly and on-demand only) injects `NOMBA_SANDBOX_*` secrets to run the real-sandbox contract tests.

## Contributing

See the [NombaOSS contributing guide](https://github.com/NombaOSS/.github/blob/main/CONTRIBUTING.md) and [security policy](https://github.com/NombaOSS/.github/blob/main/SECURITY.md). Pull requests need a passing CI run and a review from [@NombaOSS/maintainers](CODEOWNERS).

## License

[MIT](LICENSE)
