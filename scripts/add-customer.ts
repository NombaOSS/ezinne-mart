import { ensureCustomerAccount } from "../src/customers.js";

const [name, email] = process.argv.slice(2);
if (!name || !email) {
  console.error('Usage: npx tsx --env-file=.env scripts/add-customer.ts "Full Name" email@example.com');
  process.exit(1);
}

const customer = await ensureCustomerAccount(name, email);
const account = customer.account_number ? customer : null;

console.log(`Customer #${customer.id}: ${customer.name}`);
if (account) {
  console.log(`Fund your Ezinne Mart wallet by transferring to:`);
  console.log(`  ${customer.account_number}`);
}
