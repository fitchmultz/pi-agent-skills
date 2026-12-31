// Run the real watcher against replayed GitHub responses, in process by
// default or with a fake gh on PATH for CLI entrypoint tests.
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defined, ghExecutables, pollClient, readCalls, replayGh } from "../test/fixtures/watch-pr-verdict-gh.mjs";
import { isRecord } from "./source-files.mjs";
import { advanceWatchClock, importWatchPr, runWithHarness } from "./watch-pr-harness.mjs";

export { defined, object, objects, parseObject, stringValue } from "../test/fixtures/watch-pr-verdict-gh.mjs";

const { runWatchPr } = await importWatchPr(() => import("../skills/watch-pr/scripts/watch-pr.mjs"));
const { runPrThreads } = await importWatchPr(() => import("../skills/watch-pr/scripts/pr-threads.mjs"));

const script = fileURLToPath(new URL("../skills/watch-pr/scripts/watch-pr.mjs", import.meta.url));
const threadsScript = fileURLToPath(new URL("../skills/watch-pr/scripts/pr-threads.mjs", import.meta.url));
const fastClock = new URL("../test/fixtures/fast-clock.mjs", import.meta.url).href;
const fixture = new URL("../test/fixtures/watch-pr-verdict-gh.mjs", import.meta.url).href;

export const HEAD = "abe04d463cbda8f7f34b2237de00fcea57cb4c45";
export const OLD = "11a9aa048330dd5d4ea528e1884db45fcc7054b1";
export const BASE = "000000000000000000000000000000000000base";
/**
 * @typedef {Record<string, unknown>} JsonObject
 * @typedef {Record<string, number | string>} Headers
 * @typedef {{
 *   stderr: string, status?: number, headers?: Headers, body?: JsonObject,
 *   endpoint?: string, query?: string, firstPage?: JsonObject, firstHeaders?: Headers
 * }} Failure
 * @typedef {{
 *   id?: string, databaseId?: number | string, author?: unknown, user?: {login?: string} | null,
 *   body: string, html_url?: string, url?: string, createdAt?: string, updatedAt?: string,
 *   updated_at?: string, isMinimized?: boolean
 * }} IssueComment
 * @typedef {JsonObject & {
 *   id?: string, headRefOid?: string, baseRefOid?: string, baseRef?: ReturnType<typeof ref> | null,
 *   mergeQueueEntry?: JsonObject & {headCommit?: {oid: string} | null} | null
 * }} PullRequest
 * @typedef {Record<string, string | null>} Workflows
 * @typedef {{
 *   pullRequest?: PullRequest, fail?: Failure, defaultHead?: string, missingHeadRef?: boolean,
 *   latency?: { endpoint: string, milliseconds: number },
 *   issueComments?: unknown[], allIssueComments?: unknown[], issueCommentsHasPreviousPage?: boolean,
 *   comments?: IssueComment[], threads?: unknown[], dispositions?: Record<string, unknown[]>,
 *   summary?: { viewer?: string, preflight?: JsonObject, comments?: IssueComment[], confirmed?: boolean, lost?: boolean, atResolve?: Record<string,IssueComment | null> },
 *   dispositionErrors?: Record<string, JsonObject>,
 *   workflowHistory?: Record<string, unknown[]>, workflowTrees?: Record<string, string | null>,
 *   workflows?: Workflows, workflowsByRevision?: Record<string, Workflows>, commitObjects?: JsonObject,
 *   mergeRef?: unknown, confirmMergeState?: string, confirmMerge?: unknown, confirmHead?: string,
 *   confirmState?: string, confirmIsDraft?: boolean, confirmReviewDecision?: string | null,
 *   confirmBaseRef?: string, confirmBaseHead?: string, confirmDefaultHead?: string,
 *   confirmPullRequest?: PullRequest,
 *   replyComment?: unknown, resolveConfirmed?: boolean, comparison?: unknown,
 *   runs?: (JsonObject & {id: number})[], runDetails?: Record<number, unknown>, workflowPages?: unknown[][],
 *   commits?: string[], forcePushes?: unknown[], checkRuns?: unknown[], checkRunsBySha?: Record<string, unknown[]>,
 *   checkRunPagesBySha?: Record<string, unknown[][]>,
 *   statusesBySha?: Record<string, unknown[]>, runsBySha?: Record<string, unknown[]>, restEtags?: Record<string, string>,
 *   statuses?: unknown[], queueHead?: string, queueCheckRuns?: unknown[],
 *   queueStatuses?: unknown[], queueRuns?: unknown[], rules?: unknown[], branch?: unknown,
 *   reviews?: unknown[], prFiles?: unknown[]
 * }} Poll
 * @typedef {Poll[] | Record<string, Poll[]>} PollScenario
 * @typedef {{
 *   args?: string[], config?: JsonObject | string | null, env?: NodeJS.ProcessEnv,
 *   fail?: Failure, subprocess?: boolean
 * }} CliOptions
 * @typedef {{
 *   program: string, argv: readonly string[], at: number, input: JsonObject | null,
 *   env: {hasGhToken: boolean, hasGithubToken: boolean}
 * }} CliCall
 */

/** @param {string[]} lines
 * @returns {[string, ...string[]]}
 */
function nonempty(lines) {
  const [first, ...rest] = lines;
  return [defined(first), ...rest];
}

/** @param {string} oid */
export const ref = (oid) => ({ target: { oid } });
/** @param {string} oid */
export const merge = (oid, base = BASE, head = HEAD) => ({ oid, parents: { nodes: [{ oid: base }, { oid: head }] } });
export const DURABLE = "Pi Durable Review";
export const CURSOR = "Cursor Automation: PR Bug Review - Maintained Repos";
const CONFIG = {
  "*": { gh: "gh-personal" },
  fitchmultz: {
    reviewers: [
      { name: DURABLE, check: DURABLE },
      { name: "Cursor automation", check: CURSOR },
    ],
  },
  acme: {
    gh: "gh-work",
    reviewers: [
      {
        name: "Greptile",
        author: "greptile-apps[bot]",
        verdict: "Confidence Score: (\\d+/\\d+)",
        pass: "5/5",
        commit: "/commit/([0-9a-f]{40})",
      },
    ],
  },
  "acme/app": { mergeWithoutApproval: true, reviewers: [{ name: "Review bot", check: "Review bot" }] },
};

// The `on:` sections of fitchmultz/pi's workflows on 2026-11-10 (paths shortened).
export const PI_WORKFLOWS = {
  "ci.yml":
    "name: CI\n\non:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n  workflow_dispatch:\n\njobs: {}\n",
  "nix.yml":
    "name: Nix\n\n# Release tags are built exactly as tagged.\non:\n  push:\n    tags:\n      - 'v*.*.*'\n  pull_request:\n    branches: [main]\n    paths:\n      - 'flake.nix'\n      - 'nix/**'\n  workflow_run:\n    workflows: [CI]\n\njobs: {}\n",
  "env.yml":
    'name: Environments\non:\n  push:\n    branches: [main, "durable-env-*"]\n    paths: ["packages/env/**"]\n  pull_request:\n    branches: [main]\n    paths: ["packages/env/**", ".github/workflows/env.yml"]\n  workflow_dispatch:\n\njobs: {}\n',
  "pr-gate.yml": "name: PR Gate\n\non:\n  pull_request_target:\n    types: [opened]\n\njobs: {}\n",
  "npm-audit.yml": "name: npm audit\n\non:\n  schedule:\n    - cron: '37 7 * * *'\n  workflow_dispatch:\n\njobs: {}\n",
};

/**
 * @param {string} name
 * @param {string | null} conclusion
 * @param {number} [suite]
 * @param {string} [status]
 * @param {number} [id]
 */
export const check = (name, conclusion, suite = 1, status, id = suite) => ({
  id,
  name,
  status: status ?? (conclusion === null ? "in_progress" : "completed"),
  conclusion,
  details_url: `https://example.test/${encodeURIComponent(name)}`,
  check_suite: { id: suite },
  app: { slug: "app" },
});
/** @param {PullRequest} [overrides] */
export const open = (overrides = {}) => ({
  url: "https://github.com/fitchmultz/pi/pull/418",
  state: "OPEN",
  isDraft: false,
  mergedAt: null,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: null,
  headRefOid: HEAD,
  baseRefName: "main",
  baseRefOid: BASE,
  baseRef: ref(overrides.baseRefOid ?? BASE),
  potentialMergeCommit: merge("merge", overrides.baseRefOid, overrides.headRefOid),
  mergeCommit: null,
  ...overrides,
});
/**
 * @param {string} path
 * @param {number | null} line
 * @param {string} body
 * @param {string | number} [id]
 */
export const thread = (path, line, body, id = 1) => ({
  id: `PRRT_${id}`,
  isResolved: false,
  path,
  line,
  originalLine: line,
  comments: { nodes: [{ id: `PRRC_${id}`, author: { login: "cursor" }, body }] },
});
export const reviewersPassed = () => [check(DURABLE, "success", 1), check(CURSOR, "success", 2)];
export const CI_SUITE = 116071010177;
/** @param {string | null} last */
export const ciJobs = (last) => [
  check("build-check", "success", CI_SUITE, undefined, 1),
  check("test (coding-agent)", "success", CI_SUITE, undefined, 2),
  check("macos-restart-background", last, CI_SUITE, undefined, 3),
];
export const CI_RUN = "https://github.com/fitchmultz/pi/actions/runs/42858443183";
export const watchedPr = { number: 418, base: { ref: "main" }, head: { sha: HEAD } };
/**
 * @param {string} event
 * @param {string | null} [conclusion]
 * @param {{number: number, base: {ref: string}, head?: {sha: string}}[]} [pullRequests]
 */
export const ciRun = (event, conclusion = "success", pullRequests) => ({
  id: 42858443183,
  path: ".github/workflows/ci.yml",
  event,
  check_suite_id: CI_SUITE,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  html_url: CI_RUN,
  ...(pullRequests !== undefined ? { pull_requests: pullRequests } : {}),
  ...(pullRequests === undefined && (event === "pull_request" || event === "pull_request_target")
    ? { pull_requests: [watchedPr] }
    : {}),
});

/** @import { ReplayProgress } from "../test/fixtures/watch-pr-verdict-gh.mjs" */

/**
 * @param {string} directory
 * @param {string[]} argv
 * @param {(env: NodeJS.ProcessEnv) => Promise<number>} run
 * @param {PollScenario} polls
 * @param {CliOptions & {fastClock?: boolean, cwd?: string, stdin?: string}} options
 */
async function runVerdictFixture(
  directory,
  argv,
  run,
  polls,
  { config, env, fail, subprocess, fastClock: clock, cwd, stdin },
) {
  const configFile = join(directory, "watch-pr.json");
  if (config !== null) {
    writeFileSync(configFile, typeof config === "string" ? config : JSON.stringify(config));
  }
  const scenario = fail === undefined ? { polls } : { polls, fail };
  const isSubprocess = subprocess === true;
  const useSubprocessClock = clock === true;
  if (isSubprocess) {
    const launcher = `#!${process.execPath}\nimport { runGhFixture } from ${JSON.stringify(fixture)};\nrunGhFixture();\n`;
    for (const name of ghExecutables) {
      writeFileSync(join(directory, name), launcher, { mode: 0o755 });
    }
    const scenarioFile = join(directory, "scenario.json");
    const log = join(directory, "calls.ndjson");
    const sleepLog = join(directory, "sleeps.txt");
    writeFileSync(scenarioFile, JSON.stringify(scenario));
    writeFileSync(log, "");
    if (useSubprocessClock) {
      writeFileSync(sleepLog, "");
    }
    const result = spawnSync(process.execPath, useSubprocessClock ? ["--import", fastClock, ...argv] : argv, {
      encoding: "utf8",
      cwd,
      input: stdin,
      env: {
        PATH: `${directory}${delimiter}${process.env["PATH"] ?? ""}`,
        WATCH_PR_CONFIG: configFile,
        WATCH_PR_SCENARIO: scenarioFile,
        WATCH_PR_FIXTURE_LOG: log,
        ...(useSubprocessClock ? { WATCH_PR_SLEEP_LOG: sleepLog } : {}),
        ...env,
      },
    });
    const sleeps = useSubprocessClock
      ? readFileSync(sleepLog, "utf8").trim().split("\n").filter(Boolean).map(Number)
      : [];
    return { code: result.status, stdout: result.stdout, stderr: result.stderr, calls: readCalls(log), sleeps };
  }

  /** @type {CliCall[]} */
  const calls = [];
  /** @type {Map<string, ReplayProgress>} */
  const progressByClient = new Map();
  /** @type {import("../test/fixtures/watch-pr-verdict-gh.mjs").ReplayHooks} */
  const hooks = {
    recordCall: (call) => calls.push(call),
    getCalls: () => calls,
    advanceClock: advanceWatchClock,
  };
  const runEnv = { ...process.env, WATCH_PR_CONFIG: configFile, ...env };
  const result = await runWithHarness(() => run(runEnv), {
    fastClock: clock ?? true,
    cliHandler: {
      accept: (command) => ghExecutables.includes(basename(command)),
      invoke(command, args, options, input) {
        const program = basename(command);
        const key = pollClient(polls, program);
        const progress = progressByClient.get(key) ?? { poll: -1 };
        progressByClient.set(key, progress);
        return replayGh(
          scenario,
          progress,
          hooks,
          program,
          args,
          isRecord(options?.["env"]) ? options["env"] : {},
          input,
        );
      },
    },
  });
  return { ...result, calls };
}

/** @param {{ code: number | null, stdout: string, stderr: string, calls: CliCall[] }} result */
function formatResult({ code, stdout, stderr, calls }) {
  return {
    code,
    out: stdout,
    err: stderr,
    lines: nonempty(stdout.trimEnd().split("\n")),
    gh: [...new Set(calls.map((call) => basename(call.program)))],
    calls,
  };
}

/** Runs the watcher against a scenario. `gh` records which executable ran each read.
 * @param {PollScenario} polls
 * @param {CliOptions & {repo?: string, fastClock?: boolean, cwd?: string}} [options]
 */
export async function watch(
  polls,
  { args = ["--once"], repo = "fitchmultz/pi", config = CONFIG, fastClock: clock = true, ...options } = {},
) {
  using temp = mkdtempDisposableSync(join(tmpdir(), "watch-pr-verdict-"));
  const argv = ["418", "--repo", repo, ...args];
  const result = await runVerdictFixture(temp.path, [script, ...argv], (env) => runWatchPr(argv, env), polls, {
    ...options,
    config,
    fastClock: clock,
  });
  return { ...formatResult(result), sleeps: result.sleeps };
}

/** Runs `pr-threads.mjs` against the offline GitHub CLI fixture.
 * @param {Poll[]} polls
 * @param {CliOptions & {bodyFileContent?: string, input?: unknown, inputFile?: unknown}} [options]
 */
export async function runThreads(
  polls,
  { args = [], config = CONFIG, bodyFileContent, input, inputFile, ...options } = {},
) {
  using temp = mkdtempDisposableSync(join(tmpdir(), "watch-pr-threads-"));
  const bodyFile = join(temp.path, "reply.md");
  const file = join(temp.path, "input.json");
  if (bodyFileContent !== undefined) {
    writeFileSync(bodyFile, bodyFileContent);
  }
  if (inputFile !== undefined) {
    writeFileSync(file, JSON.stringify(inputFile).replaceAll("$BODY_FILE", bodyFile));
  }
  const argv = args.map((arg) => {
    if (arg === "$BODY_FILE" && bodyFileContent !== undefined) {
      return bodyFile;
    }
    return arg === "$INPUT_FILE" && inputFile !== undefined ? file : arg;
  });
  /** @type {string | undefined} */
  let stdin;
  if (options.subprocess === true && input !== undefined) {
    stdin = typeof input === "string" ? input : JSON.stringify(input);
  }
  const result = await runVerdictFixture(temp.path, [threadsScript, ...argv], (env) => runPrThreads(argv, env), polls, {
    ...options,
    config,
    ...(stdin === undefined ? {} : { stdin }),
  });
  return formatResult(result);
}
/** The verdict block: everything after the timestamped progress lines.
 * @param {{lines: string[]}} result
 */
export const verdict = (result) => nonempty(result.lines.filter((line) => !/^\d{4}-\d\d-\d\dT/.test(line)));
