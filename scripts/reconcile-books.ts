import { formatNaira } from "../src/money.js";
import { confirmLink, importStatement, postCorrection, proveBalance, reconcile, type ReconCategory } from "../src/reconciliation.js";

const [command, ...args] = process.argv.slice(2);
const naira = (kobo: number | null | undefined) => (kobo == null ? "—" : formatNaira(kobo));

async function printProof() {
  const proof = await proveBalance();
  console.log(`\nNomba says:          ${naira(proof.nombaKobo)}`);
  console.log(`Ledger says:         ${naira(proof.ledgerKobo)}`);
  console.log(`Difference:          ${naira(proof.differenceKobo)}`);
  console.log(`Explained by open items: ${naira(proof.explainedKobo)}`);
  console.log(
    proof.differenceKobo === proof.explainedKobo
      ? "Every naira of difference is accounted for ✔"
      : `✘ ${naira(proof.differenceKobo - proof.explainedKobo)} is unexplained. Stop and investigate.`
  );
}

if (command === "run") {
  const [date] = args;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    console.error("Usage: reconcile-books.ts run <YYYY-MM-DD>");
    process.exit(1);
  }
  const imported = await importStatement(date);
  const items = reconcile(date);

  console.log(`Imported ${imported} statement line(s) for ${date}\n`);
  const order: ReconCategory[] = ["AMOUNT_MISMATCH", "STATEMENT_ONLY", "LEDGER_ONLY", "SUGGESTED", "TIMING", "ADJUSTED", "MATCHED"];
  for (const category of order) {
    const group = items.filter((i) => i.category === category);
    if (group.length === 0) continue;
    console.log(`${category} (${group.length})`);
    for (const i of group) {
      console.log(`  ${i.key.padEnd(44)} Nomba ${naira(i.statement_kobo).padStart(12)}  Ledger ${naira(i.ledger_kobo).padStart(12)}`);
      if (i.detail && category !== "MATCHED") console.log(`    ${i.detail}`);
    }
  }
  await printProof();
} else if (command === "link") {
  const [statementKey, ledgerKey] = args;
  confirmLink(statementKey!, ledgerKey!);
  console.log(`Linked Nomba "${statementKey}" to ledger "${ledgerKey}". Re-run the day to update the results.`);
} else if (command === "correct") {
  const [key, account, ...reason] = args;
  if (!reason.length) throw new Error('Usage: correct <key> <account> "what happened"');
  const posted = postCorrection(key!, account!, reason.join(" "));
  console.log(
    posted
      ? `Posted a correction for ${key} against ${account}. Re-run the day to update the results.`
      : `${key} was already corrected; nothing new was posted.`
  );
} else if (command === "prove") {
  await printProof();
} else {
  console.error("Usage: reconcile-books.ts run <YYYY-MM-DD> | link <statementKey> <ledgerKey> | correct <key> <account> <reason> | prove");
}
