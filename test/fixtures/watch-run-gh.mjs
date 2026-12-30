// Offline GitHub CLI for watch-run.test.mjs. Answers `gh api` REST calls from
// WATCH_RUN_SCENARIO JSON (`{ polls: [state, ...], fail? }`). Each call to the
// watched workflow run endpoint (without `/jobs`) advances the poll index.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

/** @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function record(value) {
  assert.ok(isRecord(value));
  return value;
}

/** @param {unknown} value
 * @returns {readonly unknown[]}
 */
function array(value) {
  assert.ok(Array.isArray(value));
  return value;
}

const argv = process.argv.slice(2);
if (argv[0] === "auth" && argv[1] === "token") {
  // Simulate a CLI wrapper without `auth token` support so these workflow-run
  // tests exercise the CLI fallback path deterministically without network access.
  process.exit(1);
}
const { WATCH_RUN_FIXTURE_LOG: log, WATCH_RUN_SCENARIO: scenario, WATCH_RUN_ID: id } = process.env;
assert.ok(log !== undefined && scenario !== undefined && id !== undefined);
appendFileSync(
  log,
  `${JSON.stringify({
    program: process.argv[1],
    argv,
    at: Date.now(),
    env: {
      hasGhToken: "GH_TOKEN" in process.env,
      hasGithubToken: "GITHUB_TOKEN" in process.env,
    },
  })}\n`,
);

if (!argv.some((arg, index) => arg === "--jq" && argv[index + 1] === ".")) {
  throw new Error("The fixture only supports gh api --jq . output.");
}
if (argv[0] !== "api") {
  throw new Error(`Unexpected fixture command: ${JSON.stringify(argv)}`);
}

const { polls: states = [], fail } = record(JSON.parse(readFileSync(scenario, "utf8")));
const polls = array(states);

/** @param {unknown} value
 * @param {number} [status]
 * @param {unknown} [headers]
 */
function printPage(value, status = 200, headers = {}) {
  if (argv.includes("--include")) {
    process.stdout.write(`HTTP/2.0 ${status} ${status === 200 ? "OK" : "Error"}\n`);
    for (const [name, headerValue] of Object.entries(record(headers))) {
      assert.ok(typeof headerValue === "string");
      process.stdout.write(`${name}: ${headerValue}\r\n`);
    }
    process.stdout.write("\r\n");
  }
  if (value !== undefined) {
    console.log(JSON.stringify(value));
  }
}

/** @param {unknown} value */
function failWith(value) {
  const { stderr = "gh: HTTP error", body, status, headers, exitCode = 1 } = record(value);
  assert.ok(status === undefined || typeof status === "number");
  assert.ok(typeof exitCode === "number");
  if ((status !== undefined && status !== 0) || Boolean(body)) {
    printPage(body, status ?? 500, headers ?? {});
  }
  console.error(stderr);
  process.exit(exitCode);
}

if (fail !== undefined) {
  failWith(fail);
}

const path = argv[1];
assert.ok(path !== undefined);
const endpoint = path.split("/actions/")[1];
assert.ok(endpoint !== undefined);
const runPath = `runs/${id}`;
const isJobs = endpoint === `${runPath}/jobs?per_page=100`;
const isRun = endpoint === runPath;
if (argv.includes("--paginate") !== (isJobs || endpoint === `${runPath}/concurrency_groups?per_page=100`)) {
  throw new Error(`Unexpected pagination for ${path}`);
}

const counterFile = `${scenario}.poll`;
let poll = existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8")) : -1;
if (isRun) {
  poll += 1;
  writeFileSync(counterFile, String(poll));
}
const state = record(polls[Math.max(0, Math.min(poll, polls.length - 1))] ?? {});
const { fail: pollFailure, run, jobs = [], jobPages, diagnostics = {} } = state;

if (pollFailure !== undefined) {
  const { endpoint: failureEndpoint } = record(pollFailure);
  assert.ok(failureEndpoint === undefined || typeof failureEndpoint === "string");
  if (failureEndpoint === undefined || path.includes(failureEndpoint)) {
    failWith(pollFailure);
  }
}

if (isRun) {
  printPage(run);
} else if (isJobs) {
  const pages = jobPages === undefined ? [{ total_count: array(jobs).length, jobs }] : array(jobPages);
  for (const page of pages) {
    printPage(page);
  }
} else {
  const responses = record(diagnostics);
  assert.ok(Object.hasOwn(responses, endpoint), `Unexpected REST path: ${path}`);
  printPage(responses[endpoint]);
}
