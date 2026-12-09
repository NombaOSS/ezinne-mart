# Ezinne Mart

Ezinne Mart is a fictional online store used as the running example in Nomba's blog articles. The articles show how to integrate with [Nomba](https://nomba.com) using the official [Nomba Node.js SDK](https://github.com/NombaOSS/nomba-node-sdk) (`@nomba/node-sdk`), with Ezinne Mart's TypeScript code as the worked example.

This repository is the home for that code. Each article links here so readers can see the code it walks through and follow along step by step.

This repository holds **example code only**. The SDK itself lives at [NombaOSS/nomba-node-sdk](https://github.com/NombaOSS/nomba-node-sdk); report SDK bugs there.

## Status

**Deep dive 2: From a Wallet Table to a Double-Entry Ledger.** The beginner series' single `wallet_entries` table is replaced by `src/ledger.ts`, a real double-entry ledger (accounts, immutable transactions, enforced foreign keys, debits always equal credits) with a chart of accounts and one posting-rule function per business event in `src/accounting.ts`. `credit`/`debit`/`balanceOf` in `src/wallet.ts` keep their exact signatures, so every earlier caller is unchanged; `scripts/migrate-wallets-to-ledger.ts` moves existing balances across and checks every one still matches. `scripts/books.ts` prints the whole business's trial balance and proves `Assets = Liabilities + Profit`.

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
npx tsx --env-file=.env scripts/payouts.ts run <YYYY-MM-DD>   # pay a closed day, e.g. yesterday
npx tsx --env-file=.env scripts/payouts.ts resolve            # run every few minutes
npx tsx --env-file=.env scripts/payouts.ts
npx tsx --env-file=.env scripts/migrate-wallets-to-ledger.ts   # one-off, safe to run twice
npx tsx --env-file=.env scripts/books.ts                       # trial balance for the whole business
```

`npm run build` type-checks and compiles to `dist/`. `npm test` runs the test suite.

## Layout

The app lives at the repository root or in top-level folders, and each folder with a `package.json` also has:

- a committed `package-lock.json`;
- a `README.md` explaining what it demonstrates, which article it goes with, and how to run it;
- a `.env.example` listing the variables it needs, with no real values.

CI installs each app with `npm ci --ignore-scripts` on Node 22 and 24, then runs its `lint`, `test` and `build` scripts if it defines them.

## Credentials

The code reads Nomba credentials from environment variables. Use **sandbox** credentials from the Nomba dashboard, and never commit a `.env` file, real keys or account IDs. CI never has access to Nomba credentials.

## Contributing

See the [NombaOSS contributing guide](https://github.com/NombaOSS/.github/blob/main/CONTRIBUTING.md) and [security policy](https://github.com/NombaOSS/.github/blob/main/SECURITY.md). Pull requests need a passing CI run and a review from [@NombaOSS/maintainers](CODEOWNERS).

## License

[MIT](LICENSE)
