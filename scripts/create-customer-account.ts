import { nomba } from "../src/nomba.js";

const account = await nomba.virtualAccounts.create({
  accountRef: "ezinne-mart-cust-0001",
  accountName: "Adaeze Obi",
  currency: "NGN",
});

console.log("Account created for", account.accountName);
console.log("Bank:          ", account.bankName);
console.log("Account number:", account.bankAccountNumber);
console.log("Our reference: ", account.accountRef);
