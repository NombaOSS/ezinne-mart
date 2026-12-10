import { nomba } from "../src/nomba.js";

const [command, serialNumber, label] = process.argv.slice(2);

if (command === "assign") {
  const terminal = await nomba.terminals.assignToParent({ serialNumber: serialNumber!, terminalLabel: label });
  console.log(`Assigned ${terminal.serialNumber} as "${terminal.terminalLabel}" (terminal ID ${terminal.terminalId})`);
} else {
  const { results } = await nomba.accounts.listParentTerminals();
  for (const terminal of results ?? []) {
    console.log(`${terminal.terminalId}  ${terminal.serialNumber}  ${terminal.terminalLabel}`);
  }
}
