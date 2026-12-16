import { appendFileSync, readFileSync } from "node:fs";
import { CI_FLAGS, CI_LANES, testShardJob } from "./scopes.mjs";
import { recordQualification } from "./qualification.mjs";

/**
 * Scheduled main sweeps tolerate cancelled lanes only when GitHub never gave
 * any cancelled job in this attempt a runner. Failures, partial runs, and
 * timeouts after a runner started still block, and pull request or push
 * gating never consults this.
 */
function scheduledRunnerUnavailableLanes(failed) {
  const path = process.env.CI_RUN_JOBS_PATH;
  if (process.env.GITHUB_EVENT_NAME !== "schedule" || !path) return [];
  const cancelled = failed.filter((name) => jobs[name]?.result === "cancelled");
  if (!cancelled.length) return [];
  let pages;
  try {
    pages = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  const runJobs = Array.isArray(pages)
    ? pages.flatMap((page) => (Array.isArray(page?.jobs) ? page.jobs : []))
    : [];
  const cancelledJobs = runJobs.filter(
    (job) => job?.status === "completed" && job.conclusion === "cancelled",
  );
  const neverAcquired = (job) =>
    Array.isArray(job.steps) &&
    job.steps.length === 0 &&
    !job.runner_id &&
    !job.runner_name;
  return cancelledJobs.length && cancelledJobs.every(neverAcquired)
    ? cancelled
    : [];
}

const jobs = JSON.parse(process.env.CI_JOBS);
const outputs = jobs?.changes?.outputs;
if (!["fast", "full", "reused", "warm"].includes(outputs?.tier))
  throw new Error(
    "CI classification requires a valid tier: fast, full, reused, or warm",
  );
const invalidFlags = CI_FLAGS.filter(
  (flag) => outputs[flag] !== "true" && outputs[flag] !== "false",
);
if (invalidFlags.length)
  throw new Error(
    `CI classification requires explicit true/false scope outputs: ${invalidFlags.join(", ")}`,
  );
const selectedScopes = CI_FLAGS.filter((flag) => outputs[flag] === "true");
const reused = outputs.tier === "reused";
const warm = outputs.tier === "warm";
if (
  warm &&
  (process.env.GITHUB_EVENT_NAME !== "push" ||
    selectedScopes.length !== 1 ||
    selectedScopes[0] !== "code")
)
  throw new Error(
    "Warm main-push tier is only valid on push events with code-only cache warming",
  );
if (
  reused &&
  (process.env.GITHUB_EVENT_NAME !== "schedule" ||
    !/^[1-9]\d*$/.test(outputs.qualification_run_id ?? "") ||
    !Number.isSafeInteger(Number(outputs.qualification_run_id)) ||
    selectedScopes.length !== 0)
)
  throw new Error(
    "Reused qualification requires a scheduled admission receipt and no selected lanes",
  );
if (
  process.env.GITHUB_EVENT_NAME === "schedule" &&
  outputs.tier === "fast" &&
  outputs.code !== "true"
)
  throw new Error(
    "Scheduled fast sweep requires the complete portable test suite before issuing a receipt",
  );
if (outputs.tier === "full" && selectedScopes.length !== CI_FLAGS.length)
  throw new Error("Full qualification requires every canonical CI scope");
// Only a fast pull-request plan may run a selected test subset.
const testMode = outputs.test_mode;
if (
  !["full", "selected"].includes(testMode) ||
  (testMode === "selected" &&
    (outputs.tier !== "fast" ||
      process.env.GITHUB_EVENT_NAME !== "pull_request" ||
      outputs.code !== "true"))
)
  throw new Error(
    "CI classification requires a valid test mode: full, or selected on a fast pull request",
  );
const required = reused
  ? ["changes"]
  : warm
    ? ["changes", "static", "build"]
    : ["changes", "static"];
if (outputs.tier === "full") required.push("static-deep");
if (!warm)
  for (const scope of selectedScopes) {
    if (
      scope === "apple" &&
      testMode === "selected" &&
      outputs.confirm_apple_tests === "true" &&
      jobs.build?.result === "success" &&
      jobs.build.outputs?.apple_test_gate === "false"
    )
      continue;
    required.push(
      ...((testMode === "selected" && CI_LANES[scope].selectedTests) ||
        CI_LANES[scope].required[outputs.tier]),
    );
  }
const matrix = testShardJob(
  process.env.GITHUB_EVENT_NAME,
  outputs.tier,
  testMode,
);
const failed = [...new Set(required)]
  .map((name) => (name === "test-shard" ? matrix : name))
  .filter((name) => jobs[name]?.result !== "success");
for (const [name, job] of Object.entries(jobs)) {
  if (["failure", "cancelled"].includes(job.result) && !failed.includes(name))
    failed.push(name);
}
const unacquired = scheduledRunnerUnavailableLanes(failed);
const blocking = failed.filter((name) => !unacquired.includes(name));
if (blocking.length)
  throw new Error(`CI lanes did not pass: ${blocking.join(", ")}`);
if (unacquired.length) {
  const message = `GitHub never acquired a hosted runner for: ${unacquired.join(", ")}. These lanes did not run; no qualification receipt is issued for this scheduled run.`;
  console.log(`::warning title=Hosted runner unavailable::${message}`);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Hosted runner unavailable\n\n${message}\n`,
    );
} else console.log("Every selected CI lane passed");
if (reused)
  console.log(
    `Qualification reused from run ${outputs.qualification_run_id}; no fresh provider observation`,
  );
if (
  !unacquired.length &&
  (outputs.tier === "full" ||
    (process.env.GITHUB_EVENT_NAME === "schedule" &&
      outputs.tier === "fast")) &&
  process.env.CI_QUALIFICATION_DIRECTORY
)
  recordQualification(process.env.CI_QUALIFICATION_DIRECTORY, outputs.tier);
