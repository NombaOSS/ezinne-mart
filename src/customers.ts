import { randomUUID } from "node:crypto";
import { NombaError } from "@nomba/node-sdk";
import { type CustomerRow, db, row } from "./db.js";
import { nomba } from "./nomba.js";

// Gives a customer a dedicated virtual account, safe to call again: a crash after Nomba creates
// the account but before it's saved just fetches it back on the next run.
export async function ensureCustomerAccount(name: string, email: string): Promise<CustomerRow> {
  if (name.length < 8 || name.length > 64) {
    throw new RangeError(`accountName must be 8-64 characters, got "${name}" (${name.length})`);
  }

  db.prepare("INSERT INTO customers (name, email) VALUES (?, ?) ON CONFLICT(email) DO NOTHING").run(name, email);
  let customer = row<CustomerRow>(db.prepare("SELECT * FROM customers WHERE email = ?").get(email));

  if (customer.account_number) {
    return customer;
  }

  // One customer, one reference, forever: save it before calling Nomba, so a reset or copy of
  // the database can never hand out the same reference to a different customer.
  if (!customer.account_ref) {
    const accountRef = `ezinne-mart-cust-${randomUUID()}`;
    db.prepare("UPDATE customers SET account_ref = ? WHERE id = ?").run(accountRef, customer.id);
    customer = row<CustomerRow>(db.prepare("SELECT * FROM customers WHERE id = ?").get(customer.id));
  }

  const account = await findOrCreateAccount(customer.account_ref!, customer.name);

  if (account.accountName !== customer.name) {
    throw new Error(
      `Account ${customer.account_ref} belongs to "${account.accountName}", not "${customer.name}": refusing to link it`
    );
  }

  db.prepare("UPDATE customers SET account_number = ? WHERE id = ?").run(account.bankAccountNumber, customer.id);
  return row<CustomerRow>(db.prepare("SELECT * FROM customers WHERE id = ?").get(customer.id));
}

async function findOrCreateAccount(accountRef: string, accountName: string) {
  try {
    return await nomba.virtualAccounts.get(accountRef);
  } catch (error) {
    if (!(error instanceof NombaError) || error.status !== 404) throw error;
    return nomba.virtualAccounts.create({ accountRef, accountName, currency: "NGN" });
  }
}
