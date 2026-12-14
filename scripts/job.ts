// Runs a scheduled script so that only one instance runs it at a time, and logs how it went.
// Usage: npx tsx --env-file=.env scripts/job.ts <script> [args...]
//   e.g. scripts/job.ts payout-run execute 2026-12-07
import { runExclusive } from "../src/locks.js";
import { log } from "../src/observability.js";

const [script, ...args] = process.argv.slice(2);
const started = Date.now();

try {
  const outcome = await runExclusive(`job:${script}`, async () => {
    // Run the script as if it had been started directly.
    process.argv = [process.argv[0]!, new URL(`./${script}.js`, import.meta.url).pathname, ...args];
    await import(`./${script}.js`);
  });
  // A script can fail by setting process.exitCode instead of throwing: that's still a failure.
  const event = outcome.skipped ? "job_skipped" : process.exitCode ? "job_failed" : "job_finished";
  log(event, { job: script, args, durationMs: Date.now() - started });
} catch (error) {
  log("job_failed", { job: script, args, durationMs: Date.now() - started, message: (error as Error).message });
  process.exitCode = 1;
}
