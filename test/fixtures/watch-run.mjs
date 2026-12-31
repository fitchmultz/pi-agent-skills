// Shared offline test harness and stateless factories for watch-run behavior suites.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord, parseJson } from "../../test-support/source-files.mjs";
import { importWatchPr, runWithHarness } from "../../test-support/watch-pr-harness.mjs";
import { createWatchRunResponder, formatPageOutput } from "./watch-run-gh.mjs";

const { runWatchRun } = await importWatchPr(() => import("../../skills/watch-pr/scripts/watch-run.mjs"));

const watchRunScript = fileURLToPath(new URL("../../skills/watch-pr/scripts/watch-run.mjs", import.meta.url));
const ghFixtureHref = new URL("./watch-run-gh.mjs", import.meta.url).href;
const fastClockHref = new URL("./fast-clock.mjs", import.meta.url).href;

export { formatPageOutput };

export const HEAD = "abe04d463cbda8f7f34b2237de00fcea57cb4c45";
export const RUN_ID = "42858443183";
export const RUN_URL = `https://github.com/workos/tars/actions/runs/${RUN_ID}`;
export const DEPLOYMENTS = `runs/${RUN_ID}/pending_deployments`;

/** @type {Record<string, Record<string, unknown>>} */
export const CONFIG = {
  "*": { gh: "gh-personal" },
  workos: { gh: "gh-work" },
};

export const PRODUCTION_GATE = {
  environment: { name: "production" },
  reviewers: [{ type: "Team", reviewer: { slug: "release-reviewers" } }],
  wait_timer: 0,
  wait_timer_started_at: null,
  current_user_can_approve: false,
};

/**
 * @import { MockCliHandler } from "../../test-support/watch-pr-harness.mjs"
 * @import { FakeFailure, FakeJob, FakePoll, FakeRun, RecordedCall } from "./watch-run-gh.mjs"
 * @typedef {{
 *   id?: number | undefined,
 *   repo?: string | undefined,
 *   runId?: number | undefined,
 *   workflowName?: string | undefined,
 *   workflow?: string | undefined,
 * }} MakeJobOptions
 * @typedef {{
 *   args?: string[] | undefined,
 *   config?: Record<string, unknown> | string | null | undefined,
 *   env?: NodeJS.ProcessEnv | undefined,
 *   fail?: FakeFailure | undefined,
 *   cwd?: string | undefined,
 *   fastClock?: boolean | undefined,
 *   subprocess?: boolean | undefined,
 * }} WatchRunOptions
 * @typedef {{
 *   code: number | null,
 *   out: string,
 *   err: string,
 *   lines: string[],
 *   verdict: string[],
 *   gh: string[],
 *   calls: RecordedCall[],
 *   sleeps: number[],
 * }} WatchRunResult
 * @typedef {{
 *   config?: Record<string, unknown> | string | null | undefined,
 *   env?: NodeJS.ProcessEnv | undefined,
 *   fastClock?: boolean | undefined,
 * }} WatchCliOptions
 * @typedef {{
 *   code: number,
 *   out: string,
 *   err: string,
 *   lines: string[],
 *   verdict: string[],
 *   sleeps: number[],
 * }} WatchCliResult
 */

/**
 * @param {string} line
 * @returns {RecordedCall}
 */
function parseRecordedCall(line) {
  const parsed = parseJson(line);
  if (
    !isRecord(parsed) ||
    typeof parsed["program"] !== "string" ||
    !Array.isArray(parsed["argv"]) ||
    typeof parsed["at"] !== "number" ||
    !isRecord(parsed["env"]) ||
    typeof parsed["env"]["hasGhToken"] !== "boolean" ||
    typeof parsed["env"]["hasGithubToken"] !== "boolean"
  ) {
    assert.fail(`unexpected recorded call entry: ${line}`);
  }
  /** @type {string[]} */
  const argv = [];
  for (const arg of parsed["argv"]) {
    if (typeof arg !== "string") {
      assert.fail(`expected string argv entry in ${line}`);
    }
    argv.push(arg);
  }
  return {
    program: parsed["program"],
    argv,
    at: parsed["at"],
    env: {
      hasGhToken: parsed["env"]["hasGhToken"],
      hasGithubToken: parsed["env"]["hasGithubToken"],
    },
  };
}

/**
 * @param {string} stdout
 * @returns {{ lines: string[], verdict: string[] }}
 */
function parseVerdictLines(stdout) {
  const lines = stdout.length > 0 ? stdout.trimEnd().split("\n") : [];
  return {
    lines,
    verdict: lines.filter((line) => !/^\d{4}-\d\d-\d\dT/.test(line)),
  };
}

/**
 * @param {readonly RecordedCall[]} calls
 * @returns {RecordedCall[]}
 */
export function runEndpointCalls(calls) {
  return calls.filter(({ argv }) => /\/actions\/runs\/\d+$/.test(argv[1] ?? ""));
}

/**
 * @param {string} name
 * @param {string} status
 * @param {string | null} [conclusion]
 * @param {MakeJobOptions} [options]
 * @returns {FakeJob}
 */
export function makeJob(name, status, conclusion = null, options = {}) {
  const id = options.id ?? 1000;
  const repo = options.repo ?? "workos/tars";
  const runId = options.runId ?? Number(RUN_ID);
  return {
    id,
    run_id: runId,
    name,
    status,
    conclusion,
    html_url: `https://github.com/${repo}/actions/runs/${runId}/job/${id}`,
    ...(options.workflowName !== undefined ? { workflow_name: options.workflowName } : {}),
    ...(options.workflow !== undefined ? { workflow: options.workflow } : {}),
  };
}

/**
 * @param {Partial<FakeRun>} [overrides]
 * @returns {FakeRun}
 */
export function makeRun(overrides = {}) {
  const repo = overrides.repo ?? "workos/tars";
  const id = overrides.id ?? Number(RUN_ID);
  return {
    id,
    name: "Build & Deploy",
    path: ".github/workflows/deploy.yml",
    status: "completed",
    conclusion: "success",
    head_sha: HEAD,
    html_url: `https://github.com/${repo}/actions/runs/${id}`,
    ...overrides,
  };
}

/**
 * @param {Record<string, unknown>} [deployment]
 * @returns {{ run: FakeRun, jobs: FakeJob[], diagnostics: Record<string, unknown>, fail?: FakeFailure | undefined }}
 */
export function waitingPoll(deployment = PRODUCTION_GATE) {
  return {
    run: makeRun({ status: "waiting", conclusion: null }),
    jobs: [
      makeJob("Build", "completed", "success", { id: 1001 }),
      makeJob("Deploy to Production", "waiting", null, { id: 1002 }),
    ],
    diagnostics: { [DEPLOYMENTS]: [deployment] },
  };
}

/**
 * @returns {{ run: FakeRun, jobs: FakeJob[] }}
 */
export function finishedPoll() {
  return {
    run: makeRun(),
    jobs: [
      makeJob("Build", "completed", "success", { id: 1001 }),
      makeJob("Deploy to Production", "completed", "success", { id: 1002 }),
    ],
  };
}

/**
 * @param {string} holderJobStatus
 * @param {{ workflowLevel?: boolean | undefined }} [options]
 * @returns {{ run: FakeRun, jobs: FakeJob[], diagnostics: Record<string, unknown>, holder: FakeRun, fail?: FakeFailure | undefined }}
 */
export function concurrencyPoll(holderJobStatus, { workflowLevel = false } = {}) {
  const holder = makeRun({
    id: Number(RUN_ID) - 1,
    status: holderJobStatus,
    conclusion: null,
    head_sha: "c".repeat(40),
  });
  const holderJob = makeJob("Deploy to Production", holderJobStatus, null, { id: 2003, runId: holder.id });
  const pending = makeJob("Deploy to Production", "pending", null, { id: 2002 });
  const member = { status: "pending", run_id: Number(RUN_ID), job_id: workflowLevel ? null : pending.id };
  const group = "release/production";
  const filter = workflowLevel ? `ahead_of_run=${RUN_ID}` : `ahead_of_job=${pending.id}`;
  return {
    run: makeRun({ status: "pending", conclusion: null }),
    jobs: workflowLevel ? [] : [makeJob("Build", "completed", "success", { id: 2001 }), pending],
    diagnostics: {
      [DEPLOYMENTS]: [],
      [`runs/${RUN_ID}/concurrency_groups?per_page=100`]: {
        concurrency_groups: [{ group_name: group, group_members: [{ ...member, position: 1 }] }],
      },
      [`concurrency_groups/release%2Fproduction?${filter}`]: {
        group_members: [
          { status: "in_progress", run_id: holder.id, job_id: workflowLevel ? null : holderJob.id },
          member,
        ],
      },
      [`jobs/${holderJob.id}`]: holderJob,
      [`runs/${holder.id}`]: holder,
      [`runs/${holder.id}/pending_deployments`]: [{ ...PRODUCTION_GATE, current_user_can_approve: true }],
    },
    holder,
  };
}

/**
 * @param {string} temp
 * @param {Record<string, unknown> | string | null} config
 * @returns {string}
 */
function writeTempConfig(temp, config) {
  const configFile = join(temp, "watch-pr.json");
  if (config !== null) {
    writeFileSync(configFile, typeof config === "string" ? config : JSON.stringify(config));
  }
  return configFile;
}

/**
 * Runs `watch-run.mjs` against an isolated temp config and custom in-process CLI handler.
 * @param {readonly string[]} args
 * @param {MockCliHandler} cliHandler
 * @param {WatchCliOptions} [options]
 * @returns {Promise<WatchCliResult>}
 */
export async function watchWithCli(args, cliHandler, { config = CONFIG, env = {}, fastClock = true } = {}) {
  using tempDir = mkdtempDisposableSync(join(tmpdir(), "watch-run-cli-"));
  const configFile = writeTempConfig(tempDir.path, config);
  const runEnv = { ...process.env, WATCH_PR_CONFIG: configFile, ...env };
  const { code, stdout, stderr, sleeps } = await runWithHarness(() => runWatchRun(args, runEnv), {
    fastClock,
    cliHandler,
  });
  return { code, out: stdout, err: stderr, ...parseVerdictLines(stdout), sleeps };
}

/**
 * @param {readonly FakePoll[]} polls
 * @param {string} temp
 * @param {string} configFile
 * @param {{ args: string[], env: NodeJS.ProcessEnv, fail: FakeFailure | undefined, cwd: string | undefined, useFastClock: boolean }} options
 * @returns {WatchRunResult}
 */
function watchRunSubprocess(polls, temp, configFile, { args, env, fail, cwd, useFastClock }) {
  const shim = [
    `#!${process.execPath}`,
    `import { runWatchRunGhCli } from ${JSON.stringify(ghFixtureHref)};`,
    "runWatchRunGhCli();",
    "",
  ].join("\n");
  for (const name of ["gh", "gh-personal", "gh-work", "gh-custom"]) {
    writeFileSync(join(temp, name), shim, { mode: 0o755 });
  }
  const scenario = join(temp, "scenario.json");
  const log = join(temp, "calls.ndjson");
  const sleepLog = join(temp, "sleeps.txt");
  writeFileSync(scenario, JSON.stringify({ polls, fail }));
  writeFileSync(log, "");
  writeFileSync(sleepLog, "");
  const nodeArgs = useFastClock ? ["--import", fastClockHref, watchRunScript, ...args] : [watchRunScript, ...args];
  const result = spawnSync(process.execPath, nodeArgs, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: `${temp}${delimiter}${process.env["PATH"] ?? ""}`,
      WATCH_PR_CONFIG: configFile,
      WATCH_RUN_ID: RUN_ID,
      WATCH_RUN_SCENARIO: scenario,
      WATCH_RUN_FIXTURE_LOG: log,
      ...(useFastClock ? { WATCH_PR_SLEEP_LOG: sleepLog } : {}),
      ...env,
    },
  });
  const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(parseRecordedCall);
  const sleeps = readFileSync(sleepLog, "utf8").trim().split("\n").filter(Boolean).map(Number);
  return {
    code: result.status,
    out: result.stdout,
    err: result.stderr,
    ...parseVerdictLines(result.stdout),
    gh: [...new Set(calls.map((call) => basename(call.program)))],
    calls,
    sleeps,
  };
}

/**
 * Runs `watch-run.mjs` against a sequence of offline GitHub REST poll snapshots.
 * Defaults to fast in-process execution; pass `subprocess: true` (or `cwd`) to exercise
 * the real CLI entry point and `test/fixtures/watch-run-gh.mjs` on PATH.
 * @param {readonly FakePoll[]} polls
 * @param {WatchRunOptions} [options]
 * @returns {Promise<WatchRunResult>}
 */
export async function watchRun(
  polls,
  {
    args = [RUN_URL, "--once"],
    config = CONFIG,
    env = {},
    fail,
    cwd,
    fastClock: useFastClock = true,
    subprocess = cwd !== undefined,
  } = {},
) {
  using tempDir = mkdtempDisposableSync(join(tmpdir(), "watch-run-test-"));
  const temp = tempDir.path;
  const configFile = writeTempConfig(temp, config);

  if (subprocess) {
    return watchRunSubprocess(polls, temp, configFile, { args, env, fail, cwd, useFastClock });
  }

  /** @type {RecordedCall[]} */
  const calls = [];
  const allowedClis = new Set(["gh", "gh-personal", "gh-work", "gh-custom"]);
  const respond = createWatchRunResponder({ runId: RUN_ID, polls, fail });
  /** @type {MockCliHandler} */
  const cliHandler = {
    accept(command) {
      return allowedClis.has(basename(command));
    },
    invoke(command, argv, options) {
      const program = basename(command);
      if (argv[0] === "auth" && argv[1] === "token") {
        return { code: 1, stdout: "", stderr: "" };
      }
      const childEnv = isRecord(options?.["env"]) ? options["env"] : {};
      calls.push({
        program,
        argv: [...argv],
        at: Date.now(),
        env: {
          hasGhToken: "GH_TOKEN" in childEnv,
          hasGithubToken: "GITHUB_TOKEN" in childEnv,
        },
      });
      return respond(argv);
    },
  };

  const runEnv = { ...process.env, WATCH_PR_CONFIG: configFile, ...env };
  const { code, stdout, stderr, sleeps } = await runWithHarness(() => runWatchRun(args, runEnv), {
    fastClock: useFastClock,
    cliHandler,
  });
  return {
    code,
    out: stdout,
    err: stderr,
    ...parseVerdictLines(stdout),
    gh: [...new Set(calls.map((call) => basename(call.program)))],
    calls,
    sleeps,
  };
}
