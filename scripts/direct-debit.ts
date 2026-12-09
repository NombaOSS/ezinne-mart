import { nomba } from "../src/nomba.js";

const [command, ...args] = process.argv.slice(2);
const today = () => new Date().toISOString().slice(0, 10);
const nextYear = () => new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);

switch (command) {
  case "create": {
    const [customerEmail, customerName, accountNumber, bankCode, amount, merchantReference] = args;
    const mandate = await nomba.directDebits.createMandate({
      customerEmail: customerEmail!,
      customerName: customerName!,
      customerAccountName: customerName!,
      customerAccountNumber: accountNumber!,
      bankCode: bankCode!,
      amount: Number(amount),
      frequency: "WEEKLY", // Matches Ezinne Mart's weekly basket.
      merchantReference: merchantReference!,
      startDate: today(),
      endDate: nextYear(),
      startImmediately: true,
    });
    console.log(`Mandate ${mandate.mandateId}: ${mandate.description}\nAuthenticate from ${mandate.phoneNumber}`);
    break;
  }
  case "status": {
    const status = await nomba.directDebits.getMandateStatus(args[0]!);
    console.log(`${status.mandateId}  ${status.mandateStatus}  ${status.customerAccountName}`);
    break;
  }
  case "debit": {
    // debitMandate has no reference field to make a retry idempotent: the SDK generates a
    // random tracking id internally. If the outcome comes back unknown (OutcomeUnknownError),
    // check the mandate's status before calling this again, never retry blind.
    const [mandateId, amount] = args;
    const result = await nomba.directDebits.debitMandate({ mandateId: mandateId!, amount: amount! });
    console.log(`${result.mandateId}  ${result.status}  ${result.message ?? ""}`);
    break;
  }
  default: {
    const page = await nomba.directDebits.listMandates({ page: 1, pageSize: 20 });
    for (const mandate of page.items ?? []) {
      console.log(`${mandate.mandateId}  ${mandate.status}  ${mandate.customerAccountNumber}`);
    }
  }
}
