import { setTimeout as sleep } from "node:timers/promises";
import { addBranch, balanceBranch, branchReport, getBranch, resolveSweeps } from "../src/branches.js";
import { checkCounterSale, startCounterSale } from "../src/counter.js";
import { nomba } from "../src/nomba.js";

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case "add": {
    const [code, name, subAccountId, floatNaira] = args;
    const account = await addBranch({ code: code!, name: name!, subAccountId: subAccountId!, floatNaira: Number(floatNaira) });
    console.log(`Branch "${name}" added, using sub-account ${account.accountName} (${account.accountId})`);
    break;
  }
  case "assign-terminal": {
    const [code, serialNumber, label] = args;
    const terminal = await nomba.terminals.assignToSubAccount(getBranch(code!).sub_account_id, {
      serialNumber: serialNumber!,
      terminalLabel: label,
    });
    console.log(`Terminal ${terminal.terminalId} ("${terminal.terminalLabel}") now pays into the ${code} branch`);
    break;
  }
  case "charge": {
    const [code, terminalId, amount] = args;
    const ref = await startCounterSale({ terminalId: terminalId!, amount: Number(amount), branch: code });
    for (let i = 0; i < 24; i++) {
      const status = await checkCounterSale(ref);
      if (status !== "WAITING_FOR_CARD") {
        console.log(`${code} sale ${ref}: ${status}`);
        break;
      }
      await sleep(5000);
    }
    break;
  }
  case "balance": {
    // End of day: sweep takings above the float to HQ, or top a branch up to its float.
    const [date, ...codes] = args;
    for (const code of codes) console.log(`${code}: ${(await balanceBranch(code, date!)) ?? "already at float"}`);
    break;
  }
  case "resolve": {
    await resolveSweeps();
    break;
  }
  default: {
    console.table(await branchReport());
  }
}
