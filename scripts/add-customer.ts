import { NombaError } from "@nomba/node-sdk";
import { type CustomerRow, db, row } from "../src/db.js";
import { nomba } from "../src/nomba.js";

const [name, email] = process.argv.slice(2);
if (!name || !email) {
  console.error('Usage: npx tsx --env-file=.env scripts/add-customer.ts "Full Name" email@example.com');
  process.exit(1);
}

// 1. Save the customer first, so we have an ID to build the account reference from.
db.prepare("INSERT INTO customers (name, email) VALUES (?, ?) ON CONFLICT(email) DO NOTHING").run(name, email);
const customer = row<CustomerRow>(db.prepare("SELECT * FROM customers WHERE email = ?").get(email));

if (customer.account_number) {
  console.log(`${customer.name} already has account ${customer.account_number}`);
  process.exit(0);
}

// 2. One customer, one reference, forever. Re-running this script reuses it.
const accountRef = `ezinne-mart-cust-${String(customer.id).padStart(4, "0")}`;

// 3. If an earlier run created the account but crashed before saving it, fetch it instead.
async function findOrCreateAccount() {
  try {
    return await nomba.virtualAccounts.get(accountRef);
  } catch (error) {
    if (!(error instanceof NombaError)) throw error;
    return nomba.virtualAccounts.create({ accountRef, accountName: customer.name, currency: "NGN" });
  }
}

const account = await findOrCreateAccount();

db.prepare("UPDATE customers SET account_ref = ?, account_number = ? WHERE id = ?").run(
  account.accountRef,
  account.bankAccountNumber,
  customer.id
);

console.log(`Customer #${customer.id}: ${customer.name}`);
console.log(`Fund your Ezinne Mart wallet by transferring to:`);
console.log(`  ${account.bankAccountNumber} (${account.bankName})`);
