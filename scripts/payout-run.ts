import { approveRun, executeRun, prepareRun, releasePayout, reissuePayout, summarize } from "../src/payout-runs.js";
import { formatNaira } from "../src/money.js";

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case "prepare": {
    const [date, preparedBy] = args;
    const run = prepareRun(date!, preparedBy!);
    console.log(`Run ${date}: ${run.payout_count} payout(s), ${formatNaira(run.total_kobo)}. Status: ${run.status}`);
    break;
  }
  case "approve": {
    const [date, approver] = args;
    approveRun(date!, approver!);
    console.log(`Run ${date} approved by ${approver}`);
    break;
  }
  case "execute": {
    console.table(await executeRun(args[0]!));
    break;
  }
  case "release": {
    releasePayout(args[0]!);
    console.log(`Released ${args[0]}. Run "execute" again to send it.`);
    break;
  }
  case "reissue": {
    console.log(`Reissued ${args[0]} as ${await reissuePayout(args[0]!)}. Run "execute" again to send it.`);
    break;
  }
  default: {
    console.table(summarize(args[0]!));
  }
}
