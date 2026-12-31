// Offline GitHub CLI and REST responder for watch-run tests.
// Answers `gh api` REST calls from poll scenarios (`{ polls: [state, ...], fail? }`).
// Each call to the watched workflow run (or attempt) endpoint advances the poll index.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { isRecord, parseJson } from "../../test-support/source-files.mjs";

/**
 * @typedef {{
 *   id: number,
 *   run_id: number,
 *   name: string,
 *   status: string,
 *   conclusion: string | null,
 *   html_url: string,
 *   workflow_name?: string | undefined,
 *   workflow?: string | undefined,
 * }} FakeJob
 * @typedef {{
 *   id: number,
 *   name: string,
 *   path: string,
 *   status: string,
 *   conclusion: string | null,
 *   head_sha: string,
 *   html_url: string,
 *   repo?: string | undefined,
 *   run_attempt?: number | undefined,
 * }} FakeRun
 * @typedef {{
 *   endpoint?: string | undefined,
 *   stderr?: string | undefined,
 *   body?: unknown,
 *   status?: number | undefined,
 *   headers?: Record<string, string> | undefined,
 *   exitCode?: number | undefined,
 * }} FakeFailure
 * @typedef {{ total_count: number, jobs: FakeJob[] }} FakeJobPage
 * @typedef {{
 *   run?: unknown,
 *   jobs?: readonly unknown[] | undefined,
 *   jobPages?: readonly unknown[] | undefined,
 *   diagnostics?: Record<string, unknown> | undefined,
 *   fail?: FakeFailure | undefined,
 * }} FakePoll
 * @typedef {{
 *   program: string,
 *   argv: string[],
 *   at: number,
 *   env: { hasGhToken: boolean, hasGithubToken: boolean },
 * }} RecordedCall
 * @typedef {{ code: number, stdout: string, stderr: string }} WatchRunGhResult
 */

/**
 * @param {readonly string[]} argv
 * @param {unknown} value
 * @param {number} [status]
 * @param {Record<string, string>} [headers]
 * @returns {string}
 */
export function formatPageOutput(argv, value, status = 200, headers = {}) {
  let out = "";
  if (argv.includes("--include")) {
    out += `HTTP/2.0 ${status} ${status === 200 ? "OK" : "Error"}\n`;
    for (const [name, headerValue] of Object.entries(headers)) {
      out += `${name}: ${headerValue}\r\n`;
    }
    out += "\r\n";
  }
  if (value !== undefined) {
    out += `${JSON.stringify(value)}\n`;
  }
  return out;
}

/**
 * @param {readonly string[]} argv
 * @param {FakeFailure} failure
 * @returns {WatchRunGhResult}
 */
function formatFailureResult(argv, { stderr = "gh: HTTP error", body, status, headers, exitCode = 1 }) {
  const hasBody = (status !== undefined && status !== 0) || body !== undefined;
  const stdout = hasBody ? formatPageOutput(argv, body, status ?? 500, headers ?? {}) : "";
  return { code: exitCode, stdout, stderr: `${stderr}\n` };
}

/**
 * @param {unknown} raw
 * @returns {FakeFailure}
 */
function parseFailure(raw) {
  assert.ok(isRecord(raw), "failure must be an object");
  const { endpoint, stderr, body, status, headers: rawHeaders, exitCode } = raw;
  assert.ok(endpoint === undefined || typeof endpoint === "string", "failure.endpoint must be a string");
  assert.ok(stderr === undefined || typeof stderr === "string", "failure.stderr must be a string");
  assert.ok(status === undefined || typeof status === "number", "failure.status must be a number");
  assert.ok(exitCode === undefined || typeof exitCode === "number", "failure.exitCode must be a number");
  /** @type {Record<string, string> | undefined} */
  let headers;
  if (rawHeaders !== undefined) {
    assert.ok(isRecord(rawHeaders), "failure.headers must be an object");
    headers = {};
    for (const [name, value] of Object.entries(rawHeaders)) {
      assert.ok(typeof value === "string", `failure.headers.${name} must be a string`);
      headers[name] = value;
    }
  }
  return { endpoint, stderr, body, status, headers, exitCode };
}

/**
 * @param {unknown} raw
 * @returns {FakePoll}
 */
function parsePoll(raw) {
  assert.ok(isRecord(raw), "poll must be an object");
  const { run, jobs, jobPages, diagnostics, fail } = raw;
  assert.ok(jobs === undefined || Array.isArray(jobs), "poll.jobs must be an array");
  assert.ok(jobPages === undefined || Array.isArray(jobPages), "poll.jobPages must be an array");
  assert.ok(diagnostics === undefined || isRecord(diagnostics), "poll.diagnostics must be an object");
  return {
    run,
    jobs,
    jobPages,
    diagnostics,
    fail: fail === undefined ? undefined : parseFailure(fail),
  };
}

/**
 * @param {readonly string[]} argv
 * @param {FakePoll} state
 * @param {string} path
 * @param {string} endpoint
 * @param {boolean} isRun
 * @param {boolean} isJobs
 * @returns {WatchRunGhResult}
 */
function resolvePollResponse(argv, state, path, endpoint, isRun, isJobs) {
  if (
    state.fail !== undefined &&
    (state.fail.endpoint === undefined || state.fail.endpoint.length === 0 || path.includes(state.fail.endpoint))
  ) {
    return formatFailureResult(argv, state.fail);
  }
  if (isRun) {
    return { code: 0, stdout: formatPageOutput(argv, state.run), stderr: "" };
  }
  if (isJobs) {
    const jobs = state.jobs ?? [];
    const pages = state.jobPages ?? [{ total_count: jobs.length, jobs }];
    return {
      code: 0,
      stdout: pages.map((page) => formatPageOutput(argv, page)).join(""),
      stderr: "",
    };
  }
  if (state.diagnostics !== undefined && Object.hasOwn(state.diagnostics, endpoint)) {
    return { code: 0, stdout: formatPageOutput(argv, state.diagnostics[endpoint]), stderr: "" };
  }
  throw new Error(`Unexpected REST path: ${path}`);
}

/**
 * @param {readonly string[]} argv
 * @param {string} runId
 * @param {() => number} readPoll
 * @param {(poll: number) => void} writePoll
 * @param {readonly FakePoll[]} polls
 * @param {FakeFailure | undefined} fail
 * @returns {WatchRunGhResult}
 */
function respondToApiCall(argv, runId, readPoll, writePoll, polls, fail) {
  if (!argv.some((arg, index) => arg === "--jq" && argv[index + 1] === ".") || argv[0] !== "api") {
    throw new Error(`Unexpected fixture command: ${JSON.stringify(argv)}`);
  }
  if (fail !== undefined) {
    return formatFailureResult(argv, fail);
  }
  const path = argv[1] ?? "";
  const endpoint = path.split("/actions/")[1] ?? "";
  const runPath = `runs/${runId}`;
  const attemptMatch = /^runs\/\d+\/attempts\/([1-9]\d*)$/.exec(endpoint);
  const attempt = attemptMatch?.[1];
  const jobsEndpoint =
    attempt === undefined ? `${runPath}/jobs?per_page=100` : `runs/${runId}/attempts/${attempt}/jobs?per_page=100`;
  const isJobs = endpoint === jobsEndpoint || /^runs\/\d+\/attempts\/\d+\/jobs(?:\?|$)/.test(endpoint);
  const isRun = endpoint === runPath || attemptMatch !== null;
  if (argv.includes("--paginate") !== (isJobs || endpoint === `${runPath}/concurrency_groups?per_page=100`)) {
    throw new Error(`Unexpected pagination for ${path}`);
  }
  let poll = readPoll();
  if (isRun) {
    poll += 1;
    writePoll(poll);
  }
  const state = polls.length > 0 ? (polls[Math.max(0, Math.min(poll, polls.length - 1))] ?? {}) : {};
  return resolvePollResponse(argv, state, path, endpoint, isRun, isJobs);
}

/**
 * Creates a stateful per-invocation responder for in-process `watchRun` calls.
 * @param {{ runId: string, polls: readonly FakePoll[], fail?: FakeFailure | undefined }} options
 * @returns {(argv: readonly string[]) => WatchRunGhResult}
 */
export function createWatchRunResponder({ runId, polls, fail }) {
  let poll = -1;
  return (argv) =>
    respondToApiCall(
      argv,
      runId,
      () => poll,
      (next) => {
        poll = next;
      },
      polls,
      fail,
    );
}

/**
 * Entry point for subprocess `gh` shims created by `watchRun(..., { subprocess: true })`.
 * @returns {void}
 */
export function runWatchRunGhCli() {
  const argv = process.argv.slice(2);
  if (argv[0] === "auth" && argv[1] === "token") {
    // Force CLI fallback path deterministically without network access.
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
  const parsed = parseJson(readFileSync(scenario, "utf8"));
  assert.ok(isRecord(parsed), "scenario must be a JSON object");
  const rawPolls = parsed["polls"] ?? [];
  assert.ok(Array.isArray(rawPolls), "scenario.polls must be an array");
  const polls = rawPolls.map(parsePoll);
  const fail = parsed["fail"] === undefined ? undefined : parseFailure(parsed["fail"]);
  const counterFile = `${scenario}.poll`;
  const result = respondToApiCall(
    argv,
    id,
    () => (existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8")) : -1),
    (next) => writeFileSync(counterFile, String(next)),
    polls,
    fail,
  );
  if (result.stdout.length > 0) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr.length > 0) {
    process.stderr.write(result.stderr);
  }
  process.exit(result.code);
}

if (import.meta.main) {
  runWatchRunGhCli();
}
