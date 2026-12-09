import { nomba } from "../src/nomba.js";

const [command, ...args] = process.argv.slice(2);

if (command === "repush") {
  // Resend one event by its hookRequestId.
  await nomba.webhooks.repush(args[0]!);
  console.log(`Asked Nomba to resend ${args[0]}`);
} else if (command === "replay") {
  // Resend every event in a time window, e.g. while the server was down.
  const [startDate, endDate] = args;
  await nomba.webhooks.replay({ startDate: startDate!, endDate: endDate! });
  console.log(`Asked Nomba to replay events from ${startDate} to ${endDate}`);
} else {
  // Show recent deliveries that our server did not accept.
  const { list } = await nomba.webhooks.eventLogs({ limit: 50 });
  const failed = list.filter((log) => !(log.responseHttpStatus !== undefined && log.responseHttpStatus >= 200 && log.responseHttpStatus < 300));

  for (const log of failed) {
    console.log(`${log.hookRequestId}  ${log.eventType}  HTTP ${log.responseHttpStatus ?? "no response"}`);
  }
  console.log(`${failed.length} failed deliveries. Resend one with: scripts/missed-webhooks.ts repush <hookRequestId>`);
}
