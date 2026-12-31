import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { importWatchPr, runWithHarness } from "../../test-support/watch-pr-harness.mjs";
import { assertSanitizedEnv, cliCall, formatOutcome, readCall, record } from "./pr-logs-cli.mjs";

export { record } from "./pr-logs-cli.mjs";

const { runPrLogs } = await importWatchPr(() => import("../../skills/watch-pr/scripts/pr-logs.mjs"));
const { runWatchRun } = await importWatchPr(() => import("../../skills/watch-pr/scripts/watch-run.mjs"));

const cliSource = readFileSync(new URL("./pr-logs-cli.mjs", import.meta.url), "utf8");
const scripts = new URL("../../skills/watch-pr/scripts/", import.meta.url);

export const sha = "78acb52e0c871e5593e7be549be5c616d1ebbb63";
export const org = "0m123work0";
export const runId = "0depotrun0";
export const workflowId = "0workflow0";
export const jobId = "0depotjob0";
export const jobId2 = "0depotjob2";
export const attemptId = "0attempt01";
export const attemptId2 = "0attempt02";
export const depotUrl = `https://depot.dev/orgs/${org}/workflows/${workflowId}`;
export const depotJobUrl = `${depotUrl}?job=${jobId}&repo=acme%2Fapp`;
export const depotRunUrl = `https://depot.dev/orgs/${org}/workflows/${runId}`;
export const base = "repos/acme/app";
export const browser = "https://github.com/acme/app";
export const actionsUrl = `${browser}/actions/runs/5101128009`;
export const actionsJobId = 15390650321;
export const actionsJobUrl = `${actionsUrl}/job/${actionsJobId}`;
export const checkId = 15390650325;
export const checkId2 = 15390650326;
export const annotation = {
  path: "tests/server.test.ts",
  start_line: 12,
  end_line: 12,
  annotation_level: "failure",
  title: "Test failed",
  message: "Expected 200, got 500",
};

/**
 * @typedef {import("./pr-logs-cli.mjs").Call} Call
 * @typedef {import("./pr-logs-cli.mjs").Response} Response
 * @typedef {Record<string, Response>} CliResponses
 * @typedef {{ "gh-work": CliResponses, "gh-personal": CliResponses, depot: CliResponses }} FixtureResponses
 */

/** @param {unknown} value @returns {unknown[]} */
export function array(value) {
  assert.ok(Array.isArray(value), "expected a JSON array");
  return value;
}

/** @param {unknown} value */
function strings(value) {
  const items = array(value);
  assert.ok(
    items.every((item) => typeof item === "string"),
    "expected strings",
  );
  return items;
}

/** @param {string} stdout */
export function parsePrLogsPayload(stdout) {
  const payload = record(JSON.parse(stdout));
  return {
    head: payload["head"],
    pr: payload["pr"],
    results: array(payload["results"]).map((value) => {
      const report = record(value);
      return {
        name: report["name"],
        runId: report["runId"],
        errors: strings(report["errors"]),
        rerunCommands: array(report["rerunCommands"]).map(strings),
        annotations: array(report["annotations"]).map(record),
        jobs: array(report["jobs"]).map((entry) => {
          const job = record(entry);
          return {
            id: job["id"],
            name: job["name"],
            status: job["status"],
            omitted: job["omitted"],
            errorMessage: job["errorMessage"],
            stepsUnavailable: job["stepsUnavailable"],
            stepsTruncated: job["stepsTruncated"],
            failedSteps: strings(job["failedSteps"]),
            logTail: strings(job["logTail"]),
          };
        }),
      };
    }),
  };
}

/** @template T @param {readonly T[]} items @param {number} [index] */
export function at(items, index = 0) {
  const item = items[index];
  assert.ok(item !== undefined, `missing item at index ${index}`);
  return item;
}

/** @param {CliResponses} responses @param {string} key */
export function responseData(responses, key) {
  return record(responses[key]?.data);
}

/**
 * @param {...string} args
 * @returns {string}
 */
export const depotCommand = (...args) => ["ci", ...args, "--org", org, "--output", "json"].join(" ");
/**
 * @param {number} id
 * @returns {string}
 */
export const anno = (id) => `${base}/check-runs/${id}/annotations?per_page=100`;
export const checkPath = `${base}/commits/${sha}/check-runs?per_page=100`;
export const ghLogs = `run view --repo github.com/acme/app --job ${actionsJobId} --log-failed`;
export const metadata = {
  run_id: runId,
  repo: "acme/app",
  sha: "5aed318a8c17435f5979266a20f462d5afebcc321",
  head_sha: sha,
  status: "failed",
  trigger: "pull_request",
};
export const workflow = { workflow_id: workflowId, workflow_path: "ci.yml", name: "Depot CI", status: "failed" };
/**
 * @param {string} id
 * @param {string} attempt
 * @param {string} name
 */
export const depotJob = (id, attempt, name) => ({
  job_id: id,
  job_display_name: name,
  job_key: "ci.yml:tests:matrix-0",
  status: "failed",
  attempts: [
    { attempt_id: attempt, attempt: 1, status: "failed", view_url: `${depotUrl}?job=${id}&attempt=${attempt}` },
  ],
});
export const jobs = [depotJob(jobId, attemptId, "test (shard=6)"), depotJob(jobId2, attemptId2, "verify")];
export const depotStatus = { org_id: org, run_id: runId, status: "failed", workflows: [{ ...workflow, jobs }] };
export const actionsRun = {
  id: 5101128009,
  name: "CI",
  path: ".github/workflows/ci.yml",
  event: "pull_request",
  check_suite_id: 420,
  status: "completed",
  conclusion: "failure",
  html_url: actionsUrl,
};
export const checkoutStep = { number: 1, name: "Check out", status: "completed", conclusion: "success" };
export const runTestsStep = { number: 2, name: "Run tests", status: "completed", conclusion: "failure" };
export const actionsJob = {
  id: actionsJobId,
  name: "test",
  run_id: actionsRun.id,
  status: "completed",
  conclusion: "failure",
  html_url: actionsJobUrl,
  check_run_url: `https://api.github.com/${base}/check-runs/${actionsJobId}`,
  steps: [checkoutStep, runTestsStep],
};
/**
 * @param {number} id
 * @param {string} name
 * @param {string} provider
 * @param {number} suite
 * @param {string} details_url
 * @param {string} html_url
 * @param {string} [conclusion]
 */
export const check = (id, name, provider, suite, details_url, html_url, conclusion = "failure") => ({
  id,
  name,
  app: { slug: provider },
  check_suite: { id: suite },
  status: "completed",
  conclusion,
  external_id: provider.startsWith("depot-checks") ? `ci:sr:${"a".repeat(64)}` : "e3829746-0a26-553b-9b39-f2daeab6595c",
  details_url,
  html_url,
});
export const depotCheck = check(
  checkId,
  "Depot CI / test (6)",
  "depot-checks-2",
  421,
  depotJobUrl,
  `${browser}/runs/${checkId}`,
);
export const secondCheck = check(
  checkId2,
  "Depot CI / verify",
  "depot-checks",
  421,
  `${depotUrl}?job=${jobId2}`,
  `${browser}/runs/${checkId2}`,
);
export const failedActions = check(actionsJobId, "test", "github-actions", 420, actionsJobUrl, actionsJobUrl);
const passedActions = check(actionsJobId + 1, "lint", "github-actions", 420, actionsUrl, actionsUrl, "success");

/**
 * @returns {FixtureResponses}
 */
export function fixture() {
  /** @type {CliResponses} */
  const gh = {
    graphql: { data: { data: { repository: { pullRequest: { headRefOid: sha } } } } },
    [checkPath]: { data: { check_runs: [depotCheck, secondCheck, failedActions, passedActions] } },
    [`${base}/commits/${sha}/status?per_page=100`]: { data: { statuses: [] } },
    [`${base}/actions/runs?head_sha=${sha}&per_page=100`]: { data: { workflow_runs: [actionsRun] } },
    [`${base}/actions/jobs/${actionsJobId}`]: { data: actionsJob },
    [`${base}/actions/runs/${actionsRun.id}`]: { data: actionsRun },
    [`${base}/actions/runs/${actionsRun.id}/jobs?per_page=100`]: { data: { jobs: [actionsJob] } },
    [`${base}/check-runs/${checkId}`]: { data: depotCheck },
    [anno(checkId)]: { pages: [[annotation], [{ ...annotation, message: "Second page" }]] },
    [anno(checkId2)]: { data: [] },
    [anno(actionsJobId)]: { data: [annotation] },
    [ghLogs]: { text: "test\tRun tests\tfirst log line\ntest\tRun tests\tfailure one\ntest\tRun tests\tfailure two\n" },
  };
  /** @type {CliResponses} */
  const depot = {
    [depotCommand("workflow", "show", workflowId)]: { data: { org_id: org, run: metadata, workflow, jobs } },
    [depotCommand("workflow", "show", runId)]: {
      code: 1,
      stderr: "failed to get workflow: not_found: Workflow not found",
    },
    [depotCommand("run", "show", runId)]: { data: { org_id: org, ...metadata } },
    [depotCommand("status", runId)]: { data: depotStatus },
  };
  for (const id of [attemptId, attemptId2]) {
    depot[depotCommand("steps", id)] = {
      data: {
        attempt_id: id,
        attempt_status: "failed",
        available: true,
        steps: [{ number: 20, name: "Run workspace tests", status: "completed", conclusion: "failure" }],
      },
    };
    depot[depotCommand("diagnose", "--attempt", id)] = {
      data: {
        state: "focused_failure",
        context: { run_id: runId },
        representative_attempts: [
          {
            attempt_id: id,
            run_id: runId,
            error_message: "test failed",
            relevant_lines: ["start test", "assertion failed", "exit 1"].map((content, line_number) => ({
              step_id: "7f8e9d10-3352-4fd6-ab01-044b226ea0de",
              content,
              line_number,
            })),
          },
        ],
      },
    };
  }
  depot[depotCommand("diagnose", "--run", runId)] = {
    data: {
      state: "grouped_failures",
      failure_groups: [{ omitted_representative_count: 0 }],
      representative_attempts: [attemptId, attemptId2].flatMap((id) => {
        const entry = record(depot[depotCommand("diagnose", "--attempt", id)]?.data);
        return array(entry["representative_attempts"]);
      }),
    },
  };
  const github = structuredClone(gh);
  return { "gh-work": github, "gh-personal": github, depot: structuredClone(depot) };
}

/**
 * @typedef {"pr-logs.mjs" | "watch-run.mjs"} Script
 * @typedef {{
 *   clock?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   settings?: Record<string, unknown>,
 *   concurrentReads?: ReadonlySet<string>,
 * }} RunOptions
 */

/**
 * @param {string} dir
 * @param {RunOptions} options
 */
function scenarioEnv(dir, { env, settings = { "*": { gh: "gh-personal" }, acme: { gh: "gh-work" } } }) {
  const config = join(dir, "watch-pr.json");
  writeFileSync(config, JSON.stringify(settings));
  return {
    PATH: dir,
    HOME: dir,
    WATCH_PR_CONFIG: config,
    GH_TOKEN: "ambient",
    GITHUB_TOKEN: "ambient",
    GH_ENTERPRISE_TOKEN: "ambient-enterprise",
    GITHUB_ENTERPRISE_TOKEN: "ambient-enterprise-2",
    ...env,
  };
}

/**
 * @param {readonly string[]} args
 * @param {FixtureResponses} [responses]
 * @param {RunOptions & { script?: Script }} [options]
 */
export async function run(args, responses = fixture(), { script = "pr-logs.mjs", ...options } = {}) {
  using dir = mkdtempDisposableSync(join(tmpdir(), "pr-logs-"));
  const env = scenarioEnv(dir.path, options);
  /** @type {Array<Call & { finished?: boolean }>} */
  const calls = [];
  /** @type {string[]} */
  const unexpected = [];
  const entry = script === "pr-logs.mjs" ? runPrLogs : runWatchRun;
  const { code, stdout, stderr, sleeps } = await runWithHarness(() => entry(args, env), {
    fastClock: options.clock ?? false,
    cliHandler: {
      accept: () => true,
      async invoke(command, argv, cliOptions) {
        const call = cliCall(basename(command), argv);
        assertSanitizedEnv(call, cliOptions?.["env"]);
        const { cli, key } = call;
        const fixtures = Object.entries(responses).find(([name]) => name === cli)?.[1];
        const response = fixtures?.[key];
        if (response === undefined && key === "auth token --hostname github.com") {
          return { code: 1 };
        }
        const prior =
          response?.sequence?.length === undefined
            ? 0
            : calls.filter((item) => item.cli === cli && item.key === key && item.finished !== true).length;
        calls.push(call);
        if (response === undefined) {
          const message = `Unexpected ${cli} invocation: ${key}`;
          unexpected.push(message);
          return { code: 1, stderr: message };
        }
        if (options.concurrentReads?.has(key) === true) {
          // Let other reads queued for this batch start without relying on wall-clock timing.
          await nextTurn();
          calls.push({ ...call, finished: true });
        }
        return formatOutcome(argv, response.sequence?.[prior] ?? response);
      },
    },
  });
  assert.deepEqual(unexpected, []);
  return { status: code, stdout, stderr, calls, sleeps };
}

/**
 * @param {readonly string[]} args
 * @param {FixtureResponses} [responses]
 * @param {{ env?: NodeJS.ProcessEnv, preload?: URL }} [options]
 * @returns {Promise<{ status: number | null, stdout: string, stderr: string, calls: Call[] }>}
 */
export async function runExecutable(args, responses = fixture(), options = {}) {
  using dir = mkdtempDisposableSync(join(tmpdir(), "pr-logs-executable-"));
  for (const cli of Object.keys(responses)) {
    writeFileSync(join(dir.path, cli), `#!${process.execPath}\n${cliSource}`, { mode: 0o755 });
  }
  const scenario = join(dir.path, "fixture.json");
  const log = join(dir.path, "calls.ndjson");
  writeFileSync(scenario, JSON.stringify(responses));
  writeFileSync(log, "");
  const env = {
    ...scenarioEnv(dir.path, options),
    PR_LOGS_FIXTURE: scenario,
    PR_LOGS_FIXTURE_LOG: log,
  };
  const flags = options.preload === undefined ? [] : ["--import", fileURLToPath(options.preload)];
  const nodeArgs = [...flags, fileURLToPath(new URL("pr-logs.mjs", scripts)), ...args];
  const child = spawn(process.execPath, nodeArgs, { env, stdio: ["ignore", "pipe", "pipe"] });
  /** @type {{ status: number | null, stdout: string, stderr: string }} */
  const result = await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
  const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(readCall);
  return { ...result, calls };
}

/**
 * @param {Array<Call & { finished?: boolean }>} calls
 * @param {ReadonlySet<string>} keys
 */
export function assertReadConcurrency(calls, keys) {
  const active = new Set();
  const completed = new Set();
  let peak = 0;
  for (const { key, finished } of calls) {
    if (!keys.has(key)) {
      continue;
    }
    if (finished === true) {
      assert.ok(active.delete(key), `read finished without starting: ${key}`);
      completed.add(key);
    } else {
      assert.ok(!active.has(key) && !completed.has(key), `duplicate read: ${key}`);
      active.add(key);
      peak = Math.max(peak, active.size);
    }
  }
  assert.deepEqual(completed, keys);
  assert.ok(peak > 1 && peak <= 6, `peak concurrent reads: ${peak}`);
}
