// End-to-end tests for skills/watch-pr/scripts/watch-run.mjs against an offline
// GitHub CLI fixture on PATH, exercising real CLI argument parsing, watch-pr.json
// routing, env sanitization, polling, --until-job, --stop-at-waiting, rate-limit
// backoff, error exits, and bounded verdict rendering.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import { realDelay, runWithHarness } from "../test-support/watch-pr-harness.mjs";
const { nextPollAt, waitUntilElapsed } = await import("../skills/watch-pr/scripts/gh-client.mjs");
const { runWatchRun } = await import("../skills/watch-pr/scripts/watch-run.mjs");

const script = fileURLToPath(new URL("../skills/watch-pr/scripts/watch-run.mjs", import.meta.url));
const fastClock = new URL("./fixtures/fast-clock.mjs", import.meta.url).href;
const fixture = readFileSync(new URL("./fixtures/watch-run-gh.mjs", import.meta.url), "utf8");

const HEAD = "abe04d463cbda8f7f34b2237de00fcea57cb4c45";
const RUN_ID = "42858443183";
const RUN_URL = `https://github.com/workos/tars/actions/runs/${RUN_ID}`;

const CONFIG = {
  "*": { gh: "gh-personal" },
  workos: { gh: "gh-work" },
};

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
 *   run?: FakeRun | undefined,
 *   jobs?: FakeJob[] | undefined,
 *   jobPages?: FakeJobPage[] | undefined,
 *   diagnostics?: Record<string, unknown> | undefined,
 *   fail?: FakeFailure | undefined,
 *   holder?: FakeRun | undefined,
 * }} FakePoll
 * @typedef {{
 *   program: string,
 *   argv: string[],
 *   at: number,
 *   env: { hasGhToken: boolean, hasGithubToken: boolean },
 * }} RecordedCall
 * @typedef {{
 *   args?: string[] | undefined,
 *   config?: Record<string, unknown> | string | null | undefined,
 *   env?: NodeJS.ProcessEnv | undefined,
 *   fail?: FakeFailure | undefined,
 *   cwd?: string | undefined,
 *   fastClock?: boolean | undefined,
 *   subprocess?: boolean | undefined,
 * }} WatchRunOptions
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} line
 * @returns {RecordedCall}
 */
function parseRecordedCall(line) {
  /** @type {unknown} */
  const parsed = JSON.parse(line);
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
 * @param {readonly string[]} lines
 * @returns {string}
 */
function firstLine(lines) {
  const line = lines[0];
  if (line === undefined) {
    assert.fail("expected at least one verdict line");
  }
  return line;
}

/**
 * @param {readonly FakeJob[]} jobs
 * @param {number} index
 * @returns {FakeJob}
 */
function jobAt(jobs, index) {
  const job = jobs[index];
  if (job === undefined) {
    assert.fail(`expected job at index ${index}`);
  }
  return job;
}

/**
 * @param {readonly RecordedCall[]} calls
 * @returns {RecordedCall[]}
 */
function runEndpointCalls(calls) {
  return calls.filter(({ argv }) => /\/actions\/runs\/\d+$/.test(argv[1] ?? ""));
}

/**
 * @param {string} stdout
 * @returns {string[]}
 */
function splitLines(stdout) {
  return stdout.length > 0 ? stdout.trimEnd().split("\n") : [];
}

let nextJobId = 1000;
/**
 * @param {string} name
 * @param {string} status
 * @param {string | null} [conclusion]
 * @param {string} [repo]
 * @returns {FakeJob}
 */
function makeJob(name, status, conclusion = null, repo = "workos/tars") {
  const id = nextJobId++;
  return {
    id,
    run_id: Number(RUN_ID),
    name,
    status,
    conclusion,
    html_url: `https://github.com/${repo}/actions/runs/${RUN_ID}/job/${id}`,
  };
}

/**
 * @param {Partial<FakeRun>} [overrides]
 * @returns {FakeRun}
 */
function makeRun(overrides = {}) {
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
 * @param {readonly string[]} argv
 * @param {unknown} value
 * @param {number} [status]
 * @param {Record<string, string>} [headers]
 * @returns {string}
 */
function formatPageOutput(argv, value, status = 200, headers = {}) {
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
 * @returns {{ code: number, stdout: string, stderr: string }}
 */
function formatFailureResult(argv, { stderr = "gh: HTTP error", body, status, headers, exitCode = 1 }) {
  const stdout =
    status !== undefined || body !== undefined ? formatPageOutput(argv, body, status ?? 500, headers ?? {}) : "";
  return { code: exitCode, stdout, stderr: `${stderr}\n` };
}

/**
 * @param {readonly string[]} argv
 * @param {FakePoll} state
 * @param {string} path
 * @param {string} endpoint
 * @param {boolean} isRun
 * @param {boolean} isJobs
 * @returns {{ code: number, stdout: string, stderr: string }}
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
  if (state.diagnostics !== undefined && endpoint in state.diagnostics) {
    return { code: 0, stdout: formatPageOutput(argv, state.diagnostics[endpoint]), stderr: "" };
  }
  throw new Error(`Unexpected REST path: ${path}`);
}

/**
 * @param {readonly FakePoll[]} polls
 * @param {WatchRunOptions} [options]
 */
async function watchRun(
  polls,
  {
    args = [RUN_URL, "--once"],
    config = CONFIG,
    env = {},
    fail,
    cwd,
    fastClock: useFastClock = true,
    subprocess = Boolean(cwd),
  } = {},
) {
  const temp = mkdtempSync(join(tmpdir(), "watch-run-test-"));
  try {
    const configFile = join(temp, "watch-pr.json");
    if (config !== null) {
      writeFileSync(configFile, typeof config === "string" ? config : JSON.stringify(config));
    }

    if (subprocess) {
      for (const name of ["gh", "gh-personal", "gh-work", "gh-custom"]) {
        writeFileSync(join(temp, name), `#!${process.execPath}\n${fixture}`, { mode: 0o755 });
      }
      const scenario = join(temp, "scenario.json");
      const log = join(temp, "calls.ndjson");
      const sleepLog = join(temp, "sleeps.txt");
      writeFileSync(scenario, JSON.stringify({ polls, fail }));
      writeFileSync(log, "");
      writeFileSync(sleepLog, "");
      const nodeArgs = useFastClock ? ["--import", fastClock, script, ...args] : [script, ...args];
      const result = spawnSync(process.execPath, nodeArgs, {
        cwd,
        encoding: "utf8",
        env: {
          PATH: `${temp}:${process.env["PATH"] ?? ""}`,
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
      const lines = splitLines(result.stdout);
      return {
        code: result.status,
        out: result.stdout,
        err: result.stderr,
        lines,
        verdict: lines.filter((line) => !/^\d{4}-\d\d-\d\dT/.test(line)),
        gh: [...new Set(calls.map((call) => basename(call.program)))],
        calls,
        sleeps,
      };
    }

    /** @type {RecordedCall[]} */
    const calls = [];
    const allowedClis = new Set(["gh", "gh-personal", "gh-work", "gh-custom"]);
    let poll = -1;
    /** @type {import("../test-support/watch-pr-harness.mjs").MockCliHandler} */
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
        if (!argv.some((arg, index) => arg === "--jq" && argv[index + 1] === ".") || argv[0] !== "api") {
          throw new Error(`Unexpected fixture command: ${JSON.stringify(argv)}`);
        }
        if (fail !== undefined) {
          return formatFailureResult(argv, fail);
        }
        const path = argv[1] ?? "";
        const endpoint = path.split("/actions/")[1] ?? "";
        const runPath = `runs/${RUN_ID}`;
        const attemptMatch = /^runs\/\d+\/attempts\/([1-9]\d*)$/.exec(endpoint);
        const attempt = attemptMatch?.[1];
        let jobsEndpoint = `${runPath}/jobs?per_page=100`;
        if (attempt !== undefined) {
          jobsEndpoint = `runs/${RUN_ID}/attempts/${attempt}/jobs?per_page=100`;
        }
        const isJobs = endpoint === jobsEndpoint || /^runs\/\d+\/attempts\/\d+\/jobs(?:\?|$)/.test(endpoint);
        const isRun = endpoint === runPath || attemptMatch !== null;
        if (argv.includes("--paginate") !== (isJobs || endpoint === `${runPath}/concurrency_groups?per_page=100`)) {
          throw new Error(`Unexpected pagination for ${path}`);
        }
        if (isRun) {
          poll += 1;
        }
        const state = polls.length > 0 ? (polls[Math.max(0, Math.min(poll, polls.length - 1))] ?? {}) : {};
        return resolvePollResponse(argv, state, path, endpoint, isRun, isJobs);
      },
    };

    const runEnv = {
      ...process.env,
      WATCH_PR_CONFIG: configFile,
      ...env,
    };
    const { code, stdout, stderr, sleeps } = await runWithHarness(() => runWatchRun(args, runEnv), {
      fastClock: useFastClock,
      cliHandler,
    });
    const lines = splitLines(stdout);
    return {
      code,
      out: stdout,
      err: stderr,
      lines,
      verdict: lines.filter((line) => !/^\d{4}-\d\d-\d\dT/.test(line)),
      gh: [...new Set(calls.map((call) => basename(call.program)))],
      calls,
      sleeps,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

nodeTest(
  "parses run URLs, --repo + ID, and git origin remote, routing gh-work/gh-personal and stripping tokens",
  async () => {
    const okPoll = {
      run: makeRun(),
      jobs: [makeJob("Build", "completed", "success")],
    };

    // Run URL (including /job/<id> suffix) routes workos/tars through gh-work and strips ambient tokens.
    const viaUrl = await watchRun([okPoll], {
      args: [`${RUN_URL}/job/9999`, "--once"],
      env: { GH_TOKEN: "ambient-1", GITHUB_TOKEN: "ambient-2" },
    });
    assert.equal(viaUrl.code, 0, viaUrl.err + viaUrl.out);
    assert.deepEqual(viaUrl.gh, ["gh-work"]);
    assert.ok(viaUrl.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
    assert.equal(viaUrl.calls[0]?.argv[1], `repos/workos/tars/actions/runs/${RUN_ID}`);
    assert.equal(viaUrl.calls[1]?.argv[1], `repos/workos/tars/actions/runs/${RUN_ID}/jobs?per_page=100`);

    // A specific workflow attempt reads both metadata and jobs from the attempt endpoint.
    const viaAttempt = await watchRun([okPoll], {
      args: [`${RUN_URL}/attempts/2`, "--once"],
    });
    assert.equal(viaAttempt.code, 0, viaAttempt.err + viaAttempt.out);
    assert.equal(viaAttempt.calls[0]?.argv[1], `repos/workos/tars/actions/runs/${RUN_ID}/attempts/2`);
    assert.equal(viaAttempt.calls[1]?.argv[1], `repos/workos/tars/actions/runs/${RUN_ID}/attempts/2/jobs?per_page=100`);
    assert.match(viaAttempt.verdict[1] ?? "", new RegExp(`/actions/runs/${RUN_ID}/attempts/2$`));
    for (const suffix of ["/workflow", "/usage", "/job/9999", "/attempts/2/workflow"]) {
      const subview = await watchRun([okPoll], { args: [`${RUN_URL}${suffix}`, "--once"] });
      assert.equal(subview.code, 0, suffix + subview.err + subview.out);
      const attemptPath = suffix.startsWith("/attempts/2") ? "/attempts/2" : "";
      assert.equal(subview.calls[0]?.argv[1], `repos/workos/tars/actions/runs/${RUN_ID}${attemptPath}`);
    }

    // Numeric ID + --repo routes fitchmultz/pi through gh-personal via "*" scope.
    const viaRepo = await watchRun(
      [
        {
          run: makeRun({ repo: "fitchmultz/pi" }),
          jobs: [makeJob("Test", "completed", "success", "fitchmultz/pi")],
        },
      ],
      {
        args: [RUN_ID, "--repo", "fitchmultz/pi", "--once"],
      },
    );
    assert.equal(viaRepo.code, 0, viaRepo.err + viaRepo.out);
    assert.deepEqual(viaRepo.gh, ["gh-personal"]);
    assert.equal(viaRepo.calls[0]?.argv[1], `repos/fitchmultz/pi/actions/runs/${RUN_ID}`);

    // WATCH_PR_GH overrides watch-pr.json.
    const viaEnv = await watchRun([okPoll], {
      args: [RUN_URL, "--once"],
      env: { WATCH_PR_GH: "gh-custom" },
    });
    assert.equal(viaEnv.code, 0, viaEnv.err + viaEnv.out);
    assert.deepEqual(viaEnv.gh, ["gh-custom"]);

    // Numeric ID without --repo infers owner/repo from the git origin remote.
    const repoDir = mkdtempSync(join(tmpdir(), "watch-run-origin-"));
    try {
      execFileSync("git", ["init", "--quiet", repoDir]);
      execFileSync("git", ["-C", repoDir, "remote", "add", "origin", "git@github.com:workos/tars.git"]);
      const viaOrigin = await watchRun([okPoll], {
        args: [RUN_ID, "--once"],
        cwd: repoDir,
      });
      assert.equal(viaOrigin.code, 0, viaOrigin.err + viaOrigin.out);
      assert.deepEqual(viaOrigin.gh, ["gh-work"]);
      assert.ok(viaOrigin.calls.some(({ argv }) => argv[1] === `repos/workos/tars/actions/runs/${RUN_ID}`));
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }

    // Usage and configuration errors exit 64.
    const badUrl = await watchRun([], { args: ["https://github.com/workos/tars/pull/123"] });
    assert.equal(badUrl.code, 64);
    assert.match(badUrl.err, /not a workflow run ID or URL/);

    for (const badDepot of [
      "https://depot.dev/orgs/acme",
      "https://depot.dev/orgs/acme/workflows/wf_1?attempt=2",
      "http://depot.dev/orgs/acme/workflows/wf_1",
    ]) {
      const result = await watchRun([], { args: [badDepot, "--once"] });
      assert.equal(result.code, 64);
      assert.match(result.err, /invalid Depot CI URL/);
    }

    const badInterval = await watchRun([], { args: [RUN_URL, "--interval", "0"] });
    assert.equal(badInterval.code, 64);
    assert.match(badInterval.err, /--interval must be a number greater than 0/);

    const badTimeout = await watchRun([], { args: [RUN_URL, "--timeout", ""] });
    assert.equal(badTimeout.code, 64);
    assert.match(badTimeout.err, /--timeout must be a number/);

    const badConfig = await watchRun([], { args: [RUN_URL, "--once"], config: { workos: { unknownKey: true } } });
    assert.equal(badConfig.code, 64);
    assert.match(badConfig.err, /unknown key "unknownKey"/);
  },
);

nodeTest("an invalid GitHub attempt URL does not fall back to the latest attempt", async () => {
  const latest = { run: makeRun(), jobs: [makeJob("Build", "completed", "success")] };
  for (const suffix of ["/attempts/0", "/attempts/nope", "/attempts/"]) {
    const result = await watchRun([latest], { args: [`${RUN_URL}${suffix}`, "--once"], subprocess: true });
    assert.equal(result.code, 64, result.err + result.out);
    assert.match(result.err, /invalid workflow run attempt/);
    assert.deepEqual(result.calls, []);
  }
});

nodeTest("watch-run fetches run metadata and jobs concurrently", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-run-parallel-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const configFile = join(temp, "watch-pr.json");
  writeFileSync(configFile, JSON.stringify(CONFIG));
  let active = 0;
  let peak = 0;
  /** @param {unknown} value */
  const page = (value) => `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(value)}\n`;
  /** @type {import("../test-support/watch-pr-harness.mjs").MockCliHandler} */
  const cliHandler = {
    accept(command) {
      return basename(command) === "gh-work";
    },
    async invoke(_command, argv) {
      if (argv[0] === "auth") {
        return { code: 1, stdout: "", stderr: "" };
      }
      if (argv[0] !== "api") {
        throw new Error(`Unexpected fixture command: ${JSON.stringify(argv)}`);
      }
      active++;
      peak = Math.max(peak, active);
      await realDelay(40);
      active--;
      if (argv[1] === `repos/workos/tars/actions/runs/${RUN_ID}`) {
        return { code: 0, stdout: page(makeRun()), stderr: "" };
      }
      if (argv[1] === `repos/workos/tars/actions/runs/${RUN_ID}/jobs?per_page=100`) {
        return {
          code: 0,
          stdout: page({ total_count: 1, jobs: [makeJob("Test", "completed", "success")] }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected REST path: ${argv[1] ?? ""}`);
    },
  };
  const { code, stdout, stderr } = await runWithHarness(
    () => runWatchRun([RUN_URL, "--once"], { ...process.env, WATCH_PR_CONFIG: configFile }),
    { cliHandler },
  );
  assert.equal(code, 0, stdout + stderr);
  assert.equal(peak, 2);
});

nodeTest("explicit attempt watches verify the latest attempt and reread superseded waiting attempts", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-run-attempt-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const configFile = join(temp, "watch-pr.json");
  writeFileSync(configFile, JSON.stringify(CONFIG));
  /**
   * @param {unknown} value
   * @returns {string}
   */
  const page = (value) => `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(value)}\n`;
  /**
   * @param {{ latestAttempt?: number, latestSequence?: number[], settledOnReread: boolean, gate?: boolean }} scenario
   */
  async function runAttempt(scenario) {
    /** @type {string[]} */
    const calls = [];
    let attemptReads = 0;
    let latestReads = 0;
    /** @type {import("../test-support/watch-pr-harness.mjs").MockCliHandler} */
    const cliHandler = {
      accept(command) {
        return basename(command) === "gh-work";
      },
      invoke(_command, argv) {
        if (argv[0] === "auth") {
          return { code: 1, stdout: "", stderr: "" };
        }
        if (argv[0] !== "api") {
          throw new Error(`Unexpected fixture command: ${JSON.stringify(argv)}`);
        }
        const path = argv[1] ?? "";
        calls.push(path);
        if (path === `repos/workos/tars/actions/runs/${RUN_ID}`) {
          const latest = scenario.latestSequence?.[latestReads] ?? scenario.latestAttempt ?? 1;
          latestReads += 1;
          return {
            code: 0,
            stdout: page(makeRun({ status: "in_progress", conclusion: null, run_attempt: latest })),
            stderr: "",
          };
        }
        if (path === `repos/workos/tars/actions/runs/${RUN_ID}/attempts/1`) {
          attemptReads += 1;
          const settled = scenario.settledOnReread && attemptReads > 1;
          return {
            code: 0,
            stdout: page(
              makeRun({
                status: settled ? "completed" : "waiting",
                conclusion: settled ? "success" : null,
                run_attempt: 1,
              }),
            ),
            stderr: "",
          };
        }
        if (path === `repos/workos/tars/actions/runs/${RUN_ID}/attempts/1/jobs?per_page=100`) {
          const settled = scenario.settledOnReread && attemptReads > 1;
          const jobs = [settled ? makeJob("Deploy", "completed", "success") : makeJob("Deploy", "waiting")];
          return { code: 0, stdout: page({ total_count: jobs.length, jobs }), stderr: "" };
        }
        if (path === `repos/workos/tars/actions/runs/${RUN_ID}/pending_deployments`) {
          const gate = [
            {
              environment: { name: "production" },
              reviewers: [{ type: "Team", reviewer: { slug: "release-reviewers" } }],
              wait_timer: 0,
              current_user_can_approve: false,
            },
          ];
          return { code: 0, stdout: page(scenario.gate === true ? gate : []), stderr: "" };
        }
        throw new Error(`Unexpected REST path: ${path}`);
      },
    };
    const result = await runWithHarness(
      () => runWatchRun([`${RUN_URL}/attempts/1`, "--once"], { ...process.env, WATCH_PR_CONFIG: configFile }),
      { fastClock: true, cliHandler },
    );
    return { ...result, calls };
  }

  const superseded = await runAttempt({ latestAttempt: 2, settledOnReread: true });
  assert.equal(superseded.code, 0, superseded.stdout + superseded.stderr);
  assert.match(superseded.stdout, /PASSED/);
  assert.match(superseded.stdout, new RegExp(`/actions/runs/${RUN_ID}/attempts/1$`, "m"));
  assert.equal(superseded.calls.filter((path) => path.endsWith(`/runs/${RUN_ID}`)).length, 1);
  assert.equal(superseded.calls.filter((path) => path.endsWith("/attempts/1")).length, 2);

  const latest = await runAttempt({ latestAttempt: 1, settledOnReread: false });
  assert.equal(latest.code, 8, latest.stdout + latest.stderr);
  assert.ok(latest.calls.some((path) => path.endsWith("/pending_deployments")));
  assert.match(latest.stdout, new RegExp(`/actions/runs/${RUN_ID}/attempts/1$`, "m"));

  const raced = await runAttempt({
    latestSequence: [2],
    settledOnReread: true,
    gate: true,
  });
  assert.equal(raced.code, 0, raced.stdout + raced.stderr);
  assert.match(raced.stdout, /PASSED/);
  assert.equal(raced.calls.filter((path) => path.endsWith("/pending_deployments")).length, 1);
  assert.equal(raced.calls.filter((path) => path.endsWith("/attempts/1")).length, 2);
});

nodeTest(
  "handles normal run completion, paginated jobs, failure, cancellation, fail-fast, and skipped runs",
  async () => {
    // Multi-poll run transitioning queued -> in_progress -> completed/success with paginated jobs.
    const watched = await watchRun(
      [
        {
          run: makeRun({ status: "queued", conclusion: null }),
          jobs: [],
        },
        {
          run: makeRun({ status: "in_progress", conclusion: null }),
          jobs: [makeJob("Lint", "completed", "success"), makeJob("Test", "in_progress", null)],
        },
        {
          run: makeRun({ status: "completed", conclusion: "success" }),
          jobPages: [
            {
              total_count: 3,
              jobs: [makeJob("Lint", "completed", "success"), makeJob("Test", "completed", "success")],
            },
            { total_count: 3, jobs: [makeJob("Optional", "completed", "skipped")] },
          ],
        },
      ],
      { args: [RUN_URL, "--interval", "0.02"] },
    );

    assert.equal(watched.code, 0, watched.out + watched.err);
    assert.deepEqual(watched.verdict, [
      "PASSED",
      `run: ${RUN_URL}`,
      "workflow: Build & Deploy (completed/success)",
      `commit: ${HEAD}`,
      "jobs: 2 passed, 0 failed, 0 waiting, 0 active, 0 pending, 1 skipped",
    ]);
    assert.ok(watched.lines.some((line) => line.includes(`waiting on ${HEAD.slice(0, 7)}: workflow run is queued`)));
    assert.ok(watched.lines.some((line) => line.includes("1 job active (Test)")));

    // Completed failure exits 4 and includes failed job name and URL.
    const failedJob = makeJob("Test Suite", "completed", "failure");
    const failed = await watchRun([
      {
        run: makeRun({ status: "completed", conclusion: "failure" }),
        jobs: [makeJob("Lint", "completed", "success"), failedJob],
      },
    ]);
    assert.equal(failed.code, 4, failed.out);
    assert.equal(failed.verdict[0], "FAILED: workflow run completed as failure");
    assert.ok(failed.verdict.includes("jobs: 1 passed, 1 failed, 0 waiting, 0 active, 0 pending, 0 skipped"));
    assert.ok(failed.verdict.includes(`  failed: Test Suite (failure) ${failedJob.html_url}`));

    // Completed cancelled run exits 4 with CANCELLED headline.
    const cancelledJob = makeJob("Deploy", "completed", "cancelled");
    const cancelled = await watchRun([
      {
        run: makeRun({ status: "completed", conclusion: "cancelled" }),
        jobs: [cancelledJob],
      },
    ]);
    assert.equal(cancelled.code, 4, cancelled.out);
    assert.equal(cancelled.verdict[0], "CANCELLED: workflow run was cancelled");
    assert.ok(cancelled.verdict.includes(`  failed: Deploy (cancelled) ${cancelledJob.html_url}`));

    // In-progress run with a failed job fails fast on the first poll without waiting for slower jobs.
    const earlyFail = makeJob("Unit Tests", "completed", "failure");
    const failFast = await watchRun(
      [
        {
          run: makeRun({ status: "in_progress", conclusion: null }),
          jobs: [earlyFail, makeJob("Slow E2E", "in_progress", null)],
        },
        {
          run: makeRun({ status: "completed", conclusion: "failure" }),
          jobs: [earlyFail, makeJob("Slow E2E", "completed", "success")],
        },
      ],
      { args: [RUN_URL, "--interval", "0.02"] },
    );
    assert.equal(failFast.code, 4, failFast.out);
    assert.equal(failFast.verdict[0], "FAILED: 1 job failed");
    assert.equal(runEndpointCalls(failFast.calls).length, 1);

    // Completed skipped run fails closed with UNKNOWN (exit 7).
    const skippedRun = await watchRun([
      {
        run: makeRun({ status: "completed", conclusion: "skipped" }),
        jobs: [makeJob("Build", "completed", "skipped")],
      },
    ]);
    assert.equal(skippedRun.code, 7, skippedRun.out);
    assert.equal(skippedRun.verdict[0], "UNKNOWN: workflow run completed as skipped");
  },
);

nodeTest(
  "--until-job settles when target jobs succeed while downstream deploy waits, and fails if a target fails/skips/missing",
  async () => {
    const prodWaiting = makeJob("Deploy to Production", "waiting", null);

    // Settles cleanly once both repeatable target jobs (bare name + "Workflow / Job") succeed.
    const settled = await watchRun(
      [
        {
          run: makeRun({ status: "in_progress", conclusion: null }),
          jobs: [makeJob("Build", "completed", "success"), makeJob("Deploy Staging", "in_progress", null)],
        },
        {
          run: makeRun({ status: "waiting", conclusion: null }),
          jobs: [
            makeJob("Build", "completed", "success"),
            makeJob("Deploy Staging", "completed", "success"),
            prodWaiting,
          ],
        },
      ],
      {
        args: [RUN_URL, "--interval", "0.02", "--until-job", "Build", "--until-job", "Build & Deploy / Deploy Staging"],
      },
    );
    assert.equal(settled.code, 0, settled.out + settled.err);
    assert.equal(settled.verdict[0], "SETTLED: 2 target jobs passed (Build, Build & Deploy / Deploy Staging)");
    assert.ok(settled.verdict.includes("jobs: 2 passed, 0 failed, 1 waiting, 0 active, 0 pending, 0 skipped"));
    assert.ok(settled.verdict.includes(`  waiting: Deploy to Production ${prodWaiting.html_url}`));
    assert.ok(!settled.calls.some(({ argv }) => (argv[1] ?? "").includes("pending_deployments")));

    // Target job failure exits 4 immediately even while other jobs are still running.
    const failedStaging = makeJob("Deploy Staging", "completed", "timed_out");
    const targetFailed = await watchRun(
      [
        {
          run: makeRun({ status: "in_progress", conclusion: null }),
          jobs: [makeJob("Build", "completed", "success"), failedStaging, makeJob("Other Job", "in_progress", null)],
        },
      ],
      { args: [RUN_URL, "--interval", "0.02", "--until-job", "Deploy Staging"] },
    );
    assert.equal(targetFailed.code, 4, targetFailed.out);
    assert.equal(targetFailed.verdict[0], "FAILED: 1 target job failed (Deploy Staging)");
    assert.ok(targetFailed.verdict.includes(`  failed: Deploy Staging (timed_out) ${failedStaging.html_url}`));

    // Target job cancelled exits 4 with CANCELLED.
    const cancelledStaging = makeJob("Deploy Staging", "completed", "cancelled");
    const targetCancelled = await watchRun(
      [
        {
          run: makeRun({ status: "in_progress", conclusion: null }),
          jobs: [cancelledStaging],
        },
      ],
      { args: [RUN_URL, "--interval", "0.02", "--until-job", "Deploy Staging"] },
    );
    assert.equal(targetCancelled.code, 4, targetCancelled.out);
    assert.equal(targetCancelled.verdict[0], "CANCELLED: 1 target job cancelled (Deploy Staging)");

    // Target job skipped (e.g. upstream build failed) fails closed immediately with exit 4.
    const buildFailed = makeJob("Build", "completed", "failure");
    const targetSkipped = await watchRun(
      [
        {
          run: makeRun({ status: "completed", conclusion: "failure" }),
          jobs: [buildFailed, makeJob("Deploy Staging", "completed", "skipped")],
        },
      ],
      { args: [RUN_URL, "--until-job", "Deploy Staging"] },
    );
    assert.equal(targetSkipped.code, 4, targetSkipped.out);
    assert.equal(targetSkipped.verdict[0], "FAILED: 1 target job skipped (Deploy Staging)");
    assert.ok(targetSkipped.verdict.includes(`  failed: Build (failure) ${buildFailed.html_url}`));

    // Missing target job on a completed success run returns UNKNOWN (exit 7).
    const missingTarget = await watchRun(
      [
        {
          run: makeRun({ status: "completed", conclusion: "success" }),
          jobs: [makeJob("Build", "completed", "success")],
        },
      ],
      { args: [RUN_URL, "--until-job", "Nonexistent Job"] },
    );
    assert.equal(missingTarget.code, 7, missingTarget.out);
    assert.equal(missingTarget.verdict[0], "UNKNOWN: 1 target job not found in completed run (Nonexistent Job)");

    // The job's workflow_name takes precedence over the run's workflow name for "Workflow / Job" targets.
    const byWorkflowName = await watchRun(
      [
        {
          run: makeRun(),
          jobs: [{ ...makeJob("Build", "completed", "success"), workflow_name: "Deploy" }],
        },
      ],
      { args: [RUN_URL, "--until-job", "Deploy / Build"] },
    );
    assert.equal(byWorkflowName.code, 0, byWorkflowName.out);
    assert.equal(byWorkflowName.verdict[0], "PASSED");
    const byWorkflowFallback = await watchRun(
      [
        {
          run: makeRun(),
          jobs: [{ ...makeJob("Build", "completed", "success"), workflow: "Deploy" }],
        },
      ],
      { args: [RUN_URL, "--until-job", "Deploy / Build"] },
    );
    assert.equal(byWorkflowFallback.code, 0, byWorkflowFallback.out);
    assert.equal(byWorkflowFallback.verdict[0], "PASSED");
  },
);

const DEPLOYMENTS = `runs/${RUN_ID}/pending_deployments`;
const PRODUCTION_GATE = {
  environment: { name: "production" },
  reviewers: [{ type: "Team", reviewer: { slug: "release-reviewers" } }],
  wait_timer: 0,
  wait_timer_started_at: null,
  current_user_can_approve: false,
};

/**
 * @param {Record<string, unknown>} [deployment]
 * @returns {{ run: FakeRun, jobs: FakeJob[], diagnostics: Record<string, unknown>, fail?: FakeFailure | undefined }}
 */
function waitingPoll(deployment = PRODUCTION_GATE) {
  return {
    run: makeRun({ status: "waiting", conclusion: null }),
    jobs: [makeJob("Build", "completed", "success"), makeJob("Deploy to Production", "waiting")],
    diagnostics: { [DEPLOYMENTS]: [deployment] },
  };
}

/**
 * @returns {{ run: FakeRun, jobs: FakeJob[] }}
 */
function finishedPoll() {
  return {
    run: makeRun(),
    jobs: [makeJob("Build", "completed", "success"), makeJob("Deploy to Production", "completed", "success")],
  };
}

nodeTest("reports the run's manual deployment approval before sleeping, including for a waiting target", async () => {
  const alongsideActive = waitingPoll();
  alongsideActive.run.status = "in_progress";
  alongsideActive.jobs.push(makeJob("Other Job", "in_progress"));
  /** @type {Array<[ReturnType<typeof waitingPoll>, string[]]>} */
  const cases = [
    [waitingPoll({ ...PRODUCTION_GATE, reviewers: [] }), []],
    [
      waitingPoll({ ...PRODUCTION_GATE, wait_timer: 30, wait_timer_started_at: new Date().toISOString() }),
      ["--until-job", "Deploy to Production"],
    ],
    [alongsideActive, ["--until-job", "Deploy to Production", "--stop-at-waiting"]],
  ];
  for (const [waiting, flags] of cases) {
    const blocked = await watchRun([waiting, finishedPoll()], { args: [RUN_URL, ...flags] });
    assert.equal(blocked.code, 6, blocked.out + blocked.err);
    assert.deepEqual(blocked.sleeps, []);
    assert.equal(blocked.verdict[0], "BLOCKED: deployment approval required");
    assert.ok(blocked.verdict.includes("  environment: production (current_user_can_approve: false)"));
    assert.ok(blocked.verdict.includes(`  waiting: Deploy to Production ${jobAt(waiting.jobs, 1).html_url}`));
  }
});

nodeTest("keeps polling across a timer-only gate or an explicitly opted-in manual gate", async () => {
  const timer = waitingPoll({
    ...PRODUCTION_GATE,
    reviewers: [],
    wait_timer: 30,
    wait_timer_started_at: new Date().toISOString(),
  });
  /** @type {Array<[ReturnType<typeof waitingPoll>, string[]]>} */
  const cases = [
    [timer, []],
    [timer, ["--stop-at-waiting"]],
    [waitingPoll(), ["--wait-for-approval"]],
  ];
  for (const [waiting, flags] of cases) {
    const result = await watchRun([waiting, finishedPoll()], { args: [RUN_URL, ...flags] });
    assert.equal(result.code, 0, result.out + result.err);
    assert.equal(result.verdict[0], "PASSED");
    assert.equal(result.sleeps.length, 1);
  }
});

/**
 * @param {string} holderJobStatus
 * @param {{ workflowLevel?: boolean | undefined }} [options]
 * @returns {{ run: FakeRun, jobs: FakeJob[], diagnostics: Record<string, unknown>, holder: FakeRun, fail?: FakeFailure | undefined }}
 */
function concurrencyPoll(holderJobStatus, { workflowLevel = false } = {}) {
  const holder = makeRun({
    id: Number(RUN_ID) - 1,
    status: holderJobStatus,
    conclusion: null,
    head_sha: "c".repeat(40),
  });
  const holderJob = { ...makeJob("Deploy to Production", holderJobStatus), run_id: holder.id };
  const pending = makeJob("Deploy to Production", "pending");
  const member = { status: "pending", run_id: Number(RUN_ID), job_id: workflowLevel ? null : pending.id };
  const group = "release/production";
  const filter = workflowLevel ? `ahead_of_run=${RUN_ID}` : `ahead_of_job=${pending.id}`;
  return {
    run: makeRun({ status: "pending", conclusion: null }),
    jobs: workflowLevel ? [] : [makeJob("Build", "completed", "success"), pending],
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

nodeTest("reports the exact concurrency holder awaiting approval in default, settle, and target modes", async () => {
  /** @type {Array<[ReturnType<typeof concurrencyPoll>, string[]]>} */
  const cases = [
    [concurrencyPoll("waiting"), []],
    [concurrencyPoll("waiting"), ["--stop-at-waiting"]],
    [concurrencyPoll("waiting"), ["--until-job", "Deploy to Production"]],
    [concurrencyPoll("waiting", { workflowLevel: true }), ["--until-job", "Deploy to Production"]],
  ];
  for (const [pending, flags] of cases) {
    const blocked = await watchRun([pending, finishedPoll()], { args: [RUN_URL, ...flags] });
    assert.equal(blocked.code, 6, blocked.out + blocked.err);
    assert.deepEqual(blocked.sleeps, []);
    assert.equal(blocked.verdict[0], "BLOCKED: concurrency is held by a run awaiting deployment approval");
    assert.ok(
      blocked.verdict.includes(
        `  blocking run: ${pending.holder.html_url} (commit ${pending.holder.head_sha}); environment: production (current_user_can_approve: true)`,
      ),
    );
    assert.ok(blocked.verdict.length <= 20);
    assert.ok(Buffer.byteLength(blocked.out) <= 2048);
  }
});

nodeTest(
  "keeps polling while the exact concurrency holder's job runs, even if its run has a separate approval",
  async () => {
    const pending = concurrencyPoll("in_progress");
    const active = {
      run: makeRun({ status: "in_progress", conclusion: null }),
      jobs: [makeJob("Deploy to Production", "in_progress"), makeJob("Another deploy", "pending")],
    };
    const result = await watchRun([pending, active, finishedPoll()], { args: [RUN_URL] });
    assert.equal(result.code, 0, result.out + result.err);
    assert.equal(result.verdict[0], "PASSED");
    assert.equal(result.sleeps.length, 2);
    assert.equal(result.calls.filter(({ argv }) => (argv[1] ?? "").endsWith(DEPLOYMENTS)).length, 1);
  },
);

nodeTest("keeps polling when concurrency groups or holder job details cannot be read", async () => {
  for (const endpoint of [`runs/${RUN_ID}/concurrency_groups`, "/actions/jobs/"]) {
    for (const status of [403, 404]) {
      const pending = concurrencyPoll("waiting");
      pending.fail = { endpoint, status, body: { message: "Resource not available" } };
      const result = await watchRun([pending, finishedPoll()], { args: [RUN_URL] });
      assert.equal(result.code, 0, result.out + result.err);
      assert.equal(result.verdict[0], "PASSED");
      assert.equal(result.sleeps.length, 1);
      assert.ok(result.calls.some(({ argv }) => (argv[1] ?? "").includes(endpoint)));
    }
  }
});

nodeTest("uses waiting job status when the pending deployments endpoint denies access", async () => {
  const waiting = waitingPoll();
  waiting.run.status = "in_progress";
  waiting.fail = {
    endpoint: DEPLOYMENTS,
    status: 403,
    body: { message: "Resource not accessible by integration" },
    stderr: "gh: Resource not accessible by integration (HTTP 403)",
  };
  const result = await watchRun([waiting, finishedPoll()], { args: [RUN_URL] });
  assert.equal(result.code, 6, result.out + result.err);
  assert.deepEqual(result.sleeps, []);
  assert.equal(result.verdict[0], "BLOCKED: waiting at deployment gate (approval details unavailable)");
  assert.ok(result.verdict.includes(`  waiting: Deploy to Production ${jobAt(waiting.jobs, 1).html_url}`));
});

nodeTest("keeps polling when waiting status lags after GitHub clears the pending deployment", async () => {
  const waiting = waitingPoll();
  waiting.diagnostics[DEPLOYMENTS] = [];
  for (const flags of [[], ["--stop-at-waiting"]]) {
    const result = await watchRun([waiting, finishedPoll()], { args: [RUN_URL, ...flags] });
    assert.equal(result.code, 0, result.out + result.err);
    assert.equal(result.verdict[0], "PASSED");
    assert.equal(result.sleeps.length, 1);
  }
});

nodeTest("checks the pending target's concurrency queue and ignores unrelated queues", async () => {
  const pending = concurrencyPoll("waiting");
  pending.run.status = "in_progress";
  pending.jobs.push(makeJob("Other Job", "in_progress"));
  const target = ["--until-job", "Deploy to Production"];
  const blocked = await watchRun([pending, finishedPoll()], { args: [RUN_URL, ...target] });
  assert.equal(blocked.code, 6, blocked.out + blocked.err);
  assert.deepEqual(blocked.sleeps, []);
  assert.ok(blocked.verdict.some((line) => line.includes(`blocking run: ${pending.holder.html_url}`)));

  for (const otherJobStatus of ["in_progress", "pending"]) {
    const unrelated = concurrencyPoll("waiting");
    unrelated.run.status = "in_progress";
    jobAt(unrelated.jobs, 1).name = "Unrelated Deploy";
    unrelated.jobs.push(makeJob("Deploy to Production", "pending"), makeJob("Other Job", otherJobStatus));
    const result = await watchRun([unrelated, finishedPoll()], { args: [RUN_URL, ...target] });
    assert.equal(result.code, 0, result.out + result.err);
    assert.equal(result.verdict[0], "PASSED");
    assert.equal(result.sleeps.length, 1);
    assert.ok(!result.calls.some(({ argv }) => (argv[1] ?? "").includes("ahead_of_job=")));
  }
});

nodeTest(
  "--stop-at-waiting settles only when all non-waiting jobs passed and fails closed on any failure",
  async () => {
    const prodWaiting = makeJob("Deploy to Production", "waiting", null);

    // Does not settle while another non-waiting job is still pending; settles once only waiting remains.
    const settled = await watchRun(
      [
        {
          run: makeRun({ status: "in_progress", conclusion: null }),
          jobs: [makeJob("Build", "completed", "success"), makeJob("Deploy Staging", "in_progress", null), prodWaiting],
          diagnostics: { [DEPLOYMENTS]: [PRODUCTION_GATE] },
        },
        {
          run: makeRun({ status: "waiting", conclusion: null }),
          jobs: [
            makeJob("Build", "completed", "success"),
            makeJob("Deploy Staging", "completed", "success"),
            prodWaiting,
          ],
          diagnostics: { [DEPLOYMENTS]: [PRODUCTION_GATE] },
        },
      ],
      {
        args: [RUN_URL, "--interval", "0.02", "--stop-at-waiting"],
      },
    );
    assert.equal(settled.code, 0, settled.out + settled.err);
    assert.equal(settled.verdict[0], "SETTLED: waiting at deployment gate (1 waiting job)");
    assert.ok(settled.verdict.includes("jobs: 2 passed, 0 failed, 1 waiting, 0 active, 0 pending, 0 skipped"));
    assert.ok(settled.verdict.includes(`  waiting: Deploy to Production ${prodWaiting.html_url}`));
    assert.ok(settled.verdict.includes("  environment: production (current_user_can_approve: false)"));
    assert.equal(settled.calls.filter(({ argv }) => /\/actions\/runs\/\d+$/.test(argv[1] ?? "")).length, 2);

    // Fails closed immediately if any job failed before/alongside the waiting gate.
    const brokenSmoke = makeJob("Smoke Test", "completed", "failure");
    const failedBeforeGate = await watchRun(
      [
        {
          run: makeRun({ status: "waiting", conclusion: null }),
          jobs: [makeJob("Build", "completed", "success"), brokenSmoke, prodWaiting],
        },
      ],
      { args: [RUN_URL, "--interval", "0.02", "--stop-at-waiting"] },
    );
    assert.equal(failedBeforeGate.code, 4, failedBeforeGate.out);
    assert.equal(failedBeforeGate.verdict[0], "FAILED: 1 job failed");
    assert.ok(failedBeforeGate.verdict.includes(`  failed: Smoke Test (failure) ${brokenSmoke.html_url}`));
    assert.ok(failedBeforeGate.verdict.includes(`  waiting: Deploy to Production ${prodWaiting.html_url}`));

    // Combining --until-job with --stop-at-waiting still fails closed when another job failed even if the target passed.
    const combinedFailed = await watchRun(
      [
        {
          run: makeRun({ status: "in_progress", conclusion: null }),
          jobs: [makeJob("Deploy Staging", "completed", "success"), brokenSmoke, prodWaiting],
        },
      ],
      { args: [RUN_URL, "--once", "--until-job", "Deploy Staging", "--stop-at-waiting"] },
    );
    assert.equal(combinedFailed.code, 4, combinedFailed.out);
    assert.equal(combinedFailed.verdict[0], "FAILED: 1 job failed");
    assert.ok(combinedFailed.verdict.includes(`  failed: Smoke Test (failure) ${brokenSmoke.html_url}`));

    // --stop-at-waiting never reports SETTLED when pending_deployments is unreadable (403/404):
    // a waiting job could be on an automatic timer rather than awaiting manual approval.
    const deniedStopAtWaiting = await watchRun(
      [
        {
          run: makeRun({ status: "waiting", conclusion: null }),
          jobs: [makeJob("Build", "completed", "success"), prodWaiting],
          fail: {
            endpoint: DEPLOYMENTS,
            status: 403,
            body: { message: "Resource not accessible by integration" },
            stderr: "gh: Resource not accessible by integration (HTTP 403)",
          },
        },
      ],
      { args: [RUN_URL, "--once", "--stop-at-waiting"] },
    );
    assert.equal(deniedStopAtWaiting.code, 6, deniedStopAtWaiting.out);
    assert.equal(deniedStopAtWaiting.verdict[0], "BLOCKED: waiting at deployment gate (approval details unavailable)");
  },
);

nodeTest("reuses GitHub rate-limit backoff for primary and secondary limits", async () => {
  const futureReset = Math.floor(Date.now() / 1000) + 90;
  const primaryLimited = {
    fail: {
      status: 403,
      headers: { "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": String(futureReset) },
      stderr: "gh: API rate limit exceeded (HTTP 403)",
      body: { message: "API rate limit exceeded" },
    },
  };

  // Primary rate limit past timeout waits for timeout without polling again, exiting 8.
  const timedOut = await watchRun([primaryLimited], {
    args: [RUN_URL, "--timeout", "0.3", "--interval", "0.02"],
  });
  assert.equal(timedOut.code, 8, timedOut.out + timedOut.err);
  assert.match(firstLine(timedOut.verdict), /^TIMEOUT: timed out after 0.3 s; GitHub primary rate limit/);
  assert.ok(timedOut.out.includes(new Date(futureReset * 1000).toISOString()));
  assert.equal(runEndpointCalls(timedOut.calls).length, 1);

  // With --once, a rate limit aborts immediately with exit 7.
  const onceLimited = await watchRun([primaryLimited], { args: [RUN_URL, "--once"] });
  assert.equal(onceLimited.code, 7, onceLimited.out);
  assert.match(firstLine(onceLimited.verdict), /^UNKNOWN: GitHub query failed: GitHub primary rate limit/);

  // Secondary rate limit with Retry-After waits >= 1s and recovers cleanly on next poll.
  const secondaryLimited = {
    fail: {
      status: 403,
      headers: { "Retry-After": "1" },
      stderr: "gh: You have exceeded a secondary rate limit. (HTTP 403)",
      body: { message: "You have exceeded a secondary rate limit." },
    },
  };
  const recovered = await watchRun(
    [secondaryLimited, { run: makeRun(), jobs: [makeJob("Build", "completed", "success")] }],
    { args: [RUN_URL, "--timeout", "5", "--interval", "30"] },
  );
  assert.equal(recovered.code, 0, recovered.out + recovered.err);
  assert.equal(recovered.verdict[0], "PASSED");
  const runCalls = runEndpointCalls(recovered.calls);
  assert.equal(runCalls.length, 2);
  const [firstRunCall, secondRunCall] = runCalls;
  if (firstRunCall === undefined || secondRunCall === undefined) {
    assert.fail("expected two run endpoint calls");
  }
  assert.ok(
    secondRunCall.at - firstRunCall.at >= 950,
    `expected Retry-After wait, got ${secondRunCall.at - firstRunCall.at}ms`,
  );
});

nodeTest(
  "watch-run applies Depot repository timeouts, surfaces workflow errors, and retries only transient CLI failures",
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), "watch-run-depot-"));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const previousEnv = {
      PATH: process.env["PATH"],
      WATCH_RUN_DEPOT_MODE: process.env["WATCH_RUN_DEPOT_MODE"],
      WATCH_RUN_DEPOT_FLAG: process.env["WATCH_RUN_DEPOT_FLAG"],
      WATCH_RUN_DEPOT_COUNT: process.env["WATCH_RUN_DEPOT_COUNT"],
    };
    t.after(() => {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    });
    process.env["PATH"] = `${temp}:${previousEnv.PATH ?? ""}`;
    process.env["WATCH_RUN_DEPOT_FLAG"] = join(temp, "transient-once");
    process.env["WATCH_RUN_DEPOT_COUNT"] = join(temp, "count");
    const configFile = join(temp, "watch-pr.json");
    writeFileSync(configFile, "{}");
    const countFile = process.env["WATCH_RUN_DEPOT_COUNT"];
    const depot = join(temp, "depot");
    writeFileSync(
      depot,
      `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const mode = process.env.WATCH_RUN_DEPOT_MODE;
const flag = process.env.WATCH_RUN_DEPOT_FLAG;
const failing = mode === "failed" || mode === "multiline";
const status = failing ? "failed" : mode === "running" ? "running" : "finished";
const errorMessage = mode === "multiline"
  ? "Runner failed:\\n  pool offline\\n\\n" + "x".repeat(3000)
  : "No matching runners";
if (mode === "http401" || mode === "http403" || mode === "http404") {
  appendFileSync(process.env.WATCH_RUN_DEPOT_COUNT, "call\\n");
  process.stderr.write(
    mode === "http401" ? "HTTP 401: Unauthorized\\n" : mode === "http403" ? "HTTP 403: Forbidden\\n" : "HTTP 404: Not Found\\n",
  );
  process.exit(1);
}
if (mode === "transient" && flag && !existsSync(flag)) {
  writeFileSync(flag, "");
  process.stderr.write("dial tcp: i/o timeout\\n");
  process.exit(1);
}
if (args[1] === "workflow" && args[2] === "show") {
  const id = args[3];
  console.log(JSON.stringify({
    run: { run_id: id, repo: "gh/workos/tars", head_sha: "${HEAD}" },
    workflow: {
      workflow_id: id,
      name: "CI",
      status,
      ...(failing ? { error_message: errorMessage } : {}),
      jobs: []
    }
  }));
  process.exit(0);
}
if (args[1] === "status") {
  const id = args[2];
  console.log(JSON.stringify({
    run_id: id,
    status,
    workflows: [{
      workflow_id: id,
      name: "CI",
      status,
      ...(failing ? { error_message: errorMessage } : {}),
      jobs: []
    }]
  }));
  process.exit(0);
}
process.stderr.write("unexpected depot args: " + args.join(" ") + "\\n");
process.exit(1);
`,
      { mode: 0o755 },
    );
    const url = "https://depot.dev/orgs/acme/workflows/wf1";
    const env = { ...process.env, WATCH_PR_CONFIG: configFile };
    process.env["WATCH_RUN_DEPOT_MODE"] = "failed";
    const failed = await runWithHarness(() => runWatchRun([url, "--once"], env), { fastClock: true });
    assert.equal(failed.code, 4, failed.stdout + failed.stderr);
    const failedLine = failed.stdout
      .trimEnd()
      .split("\n")
      .find((line) => !/^\d{4}-/.test(line));
    assert.equal(failedLine, "FAILED: workflow run completed as failure: No matching runners");

    process.env["WATCH_RUN_DEPOT_MODE"] = "multiline";
    const multiline = await runWithHarness(() => runWatchRun([url, "--once"], env), { fastClock: true });
    assert.equal(multiline.code, 4, multiline.stdout + multiline.stderr);
    const multilineLines = multiline.stdout
      .trimEnd()
      .split("\n")
      .filter((line) => !/^\d{4}-/.test(line));
    assert.ok(multilineLines.length <= 20, multiline.stdout);
    assert.ok(
      Buffer.byteLength(multiline.stdout) <= 2048,
      `expected <= 2048 bytes, got ${Buffer.byteLength(multiline.stdout)}`,
    );
    assert.match(
      firstLine(multilineLines),
      /^FAILED: workflow run completed as failure: Runner failed: pool offline x+…$/,
    );

    process.env["WATCH_RUN_DEPOT_MODE"] = "transient";
    const transient = await runWithHarness(() => runWatchRun([url, "--interval", "0.02", "--timeout", "30"], env), {
      fastClock: true,
    });
    assert.equal(transient.code, 0, transient.stdout + transient.stderr);
    assert.match(transient.stdout, /retry 1\/5: .*i\/o timeout/);
    const transientVerdict = transient.stdout
      .trimEnd()
      .split("\n")
      .find((line) => !/^\d{4}-/.test(line));
    assert.equal(transientVerdict, "PASSED");

    for (const mode of ["http401", "http403", "http404"]) {
      writeFileSync(countFile, "");
      process.env["WATCH_RUN_DEPOT_MODE"] = mode;
      const permanent = await runWithHarness(() => runWatchRun([url, "--interval", "0.02"], env), { fastClock: true });
      assert.equal(permanent.code, 7, permanent.stdout + permanent.stderr);
      assert.equal(readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length, 1);
    }

    process.env["WATCH_RUN_DEPOT_MODE"] = "running";
    writeFileSync(configFile, JSON.stringify({ "*": { timeoutSeconds: 10 }, "workos/tars": { timeoutSeconds: 5 } }));
    const timed = await runWithHarness(() => runWatchRun([url], env), { fastClock: true });
    assert.equal(timed.code, 8, timed.stdout + timed.stderr);
    assert.match(timed.stdout, /^TIMEOUT: timed out after 5 s/m);
  },
);

nodeTest("watch-run uses the repository timeout and repeats an unchanged wait after 300 seconds", async () => {
  const active = { run: makeRun({ status: "in_progress", conclusion: null }), jobs: [makeJob("build", "in_progress")] };
  const config = { ...CONFIG, "workos/tars": { timeoutSeconds: 370 } };
  const timer = await watchRun([active], { config, args: [RUN_URL] });
  assert.equal(timer.code, 8, timer.out);
  assert.match(firstLine(timer.verdict), /^TIMEOUT: timed out after 370 s/);
  const progress = timer.lines.filter((line) => line.includes("waiting on"));
  assert.equal(progress.length, 2, timer.out);
  assert.match(firstLine(progress), /1 job active \(build\)$/);
  const seconds = Number(/1 job active \(build\) \((\d+) s elapsed\)$/.exec(progress[1] ?? "")?.[1]);
  assert.ok(seconds >= 300 && seconds < 360, progress[1]);
  const complete = { run: makeRun(), jobs: [makeJob("build", "completed", "success")] };
  const unlimited = await watchRun([...Array.from({ length: 7 }, () => active), complete], {
    config,
    args: [RUN_URL, "--timeout", "0"],
  });
  assert.equal(unlimited.code, 0, unlimited.out);
  assert.equal(unlimited.sleeps.length, 7);
});

nodeTest("handles non-200 query errors, transient recovery, timeouts, --once, and bounded output", async () => {
  // 5 consecutive HTTP 502 responses exhaust retries and exit 7.
  const fail502 = {
    fail: {
      status: 502,
      stderr: "gh: HTTP 502: Bad Gateway",
      body: { message: "Bad Gateway" },
    },
  };
  const queryFailed = await watchRun([fail502], { args: [RUN_URL, "--interval", "0.02"] });
  assert.equal(queryFailed.code, 7, queryFailed.out);
  assert.match(firstLine(queryFailed.verdict), /^UNKNOWN: GitHub query failed 5 times in a row:/);
  assert.ok(queryFailed.verdict.includes(`run: ${RUN_URL}`));
  assert.ok(queryFailed.verdict.some((line) => line.startsWith("github cli: gh-work (")));
  assert.equal(runEndpointCalls(queryFailed.calls).length, 5);

  // PPS-207: first HTTP 401 (or CLI exit 4) recovers on the next poll; persistent 401 aborts
  // after a single bounded retry in polling mode (2 attempts) and immediately under --once (1 attempt).
  const fail401 = {
    fail: {
      status: 401,
      stderr: "gh: Bad credentials (HTTP 401)",
      body: { message: "Bad credentials" },
    },
  };
  const recoveredAuth = await watchRun(
    [fail401, { run: makeRun(), jobs: [makeJob("Build", "completed", "success")] }],
    { args: [RUN_URL, "--interval", "0.02"] },
  );
  assert.equal(recoveredAuth.code, 0, recoveredAuth.out);
  assert.equal(recoveredAuth.verdict[0], "PASSED");
  assert.equal(runEndpointCalls(recoveredAuth.calls).length, 2);

  const unauth = await watchRun([fail401], { args: [RUN_URL, "--interval", "0.02"] });
  assert.equal(unauth.code, 7, unauth.out);
  assert.match(firstLine(unauth.verdict), /^UNKNOWN: GitHub query failed:/);
  assert.equal(runEndpointCalls(unauth.calls).length, 2);

  const unauthOnce = await watchRun([fail401], { args: [RUN_URL, "--once"] });
  assert.equal(unauthOnce.code, 7, unauthOnce.out);
  assert.match(firstLine(unauthOnce.verdict), /^UNKNOWN: GitHub query failed:/);
  assert.equal(runEndpointCalls(unauthOnce.calls).length, 1);

  // Transient error followed by success recovers cleanly.
  const transient = await watchRun([fail502, { run: makeRun(), jobs: [makeJob("Build", "completed", "success")] }], {
    args: [RUN_URL, "--interval", "0.02"],
  });
  assert.equal(transient.code, 0, transient.out);
  assert.equal(transient.verdict[0], "PASSED");

  // --timeout while run stays in progress exits 8.
  const timed = await watchRun(
    [
      {
        run: makeRun({ status: "in_progress", conclusion: null }),
        jobs: [makeJob("Long Job", "in_progress", null)],
      },
    ],
    { args: [RUN_URL, "--timeout", "0.15", "--interval", "0.03"] },
  );
  assert.equal(timed.code, 8, timed.out);
  assert.match(firstLine(timed.verdict), /^TIMEOUT: timed out after 0\.15 s; waiting for: 1 job active \(Long Job\)/);
  assert.ok(timed.verdict.includes("  active: Long Job"));

  // The timeout deadline is checked before starting a poll that would have finished.
  const deadline = await watchRun(
    [
      {
        run: makeRun({ status: "in_progress", conclusion: null }),
        jobs: [makeJob("Long Job", "in_progress", null)],
      },
      {
        run: makeRun(),
        jobs: [makeJob("Long Job", "completed", "success")],
      },
    ],
    { args: [RUN_URL, "--timeout", "5"] },
  );
  assert.equal(deadline.code, 8, deadline.out);
  assert.match(firstLine(deadline.verdict), /^TIMEOUT: timed out after 5 s; waiting for: 1 job active \(Long Job\)/);
  assert.equal(runEndpointCalls(deadline.calls).length, 1);

  // GitHub 403 abuse detection is a secondary rate limit and still waits instead of failing.
  const abuse = {
    fail: {
      status: 403,
      headers: { "Retry-After": "1" },
      stderr: "gh: You have triggered an abuse detection mechanism (HTTP 403)",
      body: { message: "You have triggered an abuse detection mechanism and have been temporarily blocked." },
    },
  };
  const abuseTimed = await watchRun([abuse], { args: [RUN_URL, "--timeout", "0.3", "--interval", "0.02"] });
  assert.equal(abuseTimed.code, 8, abuseTimed.out);
  assert.match(firstLine(abuseTimed.verdict), /^TIMEOUT: timed out after 0\.3 s; GitHub secondary rate limit/);
  assert.equal(runEndpointCalls(abuseTimed.calls).length, 1);

  // Query error target URLs follow GH_HOST.
  const hostFailed = await watchRun([], {
    args: [RUN_ID, "--repo", "workos/tars", "--once"],
    env: { GH_HOST: "github.example.com" },
    fail: fail502.fail,
  });
  assert.equal(hostFailed.code, 7, hostFailed.out);
  assert.ok(
    hostFailed.verdict.includes(`run: https://github.example.com/workos/tars/actions/runs/${RUN_ID}`),
    hostFailed.out,
  );

  // --once while run is in progress exits 8 without polling again.
  const glance = await watchRun(
    [
      {
        run: makeRun({ status: "in_progress", conclusion: null }),
        jobs: [makeJob("Long Job", "in_progress", null)],
      },
    ],
    { args: [RUN_URL, "--once"] },
  );
  assert.equal(glance.code, 8, glance.out);
  assert.match(firstLine(glance.verdict), /^PENDING: not finished; waiting for: 1 job active \(Long Job\)/);

  // Large failure + waiting set still fits <= 20 lines and <= 2048 bytes.
  const manyFailed = Array.from({ length: 30 }, (_, i) =>
    makeJob(`matrix-job-with-a-very-long-name-${i}-${"x".repeat(40)}`, "completed", "failure"),
  );
  const manyWaiting = Array.from({ length: 12 }, (_, i) => makeJob(`deploy-env-${i}`, "waiting", null));
  const bounded = await watchRun([
    {
      run: makeRun({ status: "completed", conclusion: "failure" }),
      jobs: [...manyFailed, ...manyWaiting],
    },
  ]);
  assert.equal(bounded.code, 4, bounded.out);
  assert.ok(bounded.verdict.length <= 20, `expected <= 20 lines, got ${bounded.verdict.length}`);
  assert.ok(Buffer.byteLength(bounded.out) <= 2048, `expected <= 2048 bytes, got ${Buffer.byteLength(bounded.out)}`);
  assert.ok(
    bounded.verdict.some((line) => /^\s+\.\.\. \d+ more failed jobs$/.test(line)),
    bounded.out,
  );
  assert.ok(
    bounded.verdict.some((line) => /^\s+\.\.\. \d+ more waiting jobs$/.test(line)),
    bounded.out,
  );
});

nodeTest("watch-run adapts ordinary polls and respects explicit intervals down to 10s", async () => {
  const inProgress = {
    run: makeRun({ status: "in_progress", conclusion: null }),
    jobs: [makeJob("Build", "in_progress", null)],
  };
  const finished = { run: makeRun(), jobs: [makeJob("Build", "completed", "success")] };
  const clamped = await watchRun([inProgress, finished], { args: [RUN_URL, "--interval", "5"] });
  assert.equal(clamped.code, 0, clamped.out + clamped.err);
  assert.equal(clamped.err, "");
  assert.deepEqual(clamped.sleeps, [10_000]);

  const fixed = await watchRun([inProgress, finished], { args: [RUN_URL, "--interval", "60"] });
  assert.equal(fixed.code, 0, fixed.out + fixed.err);
  assert.deepEqual(fixed.sleeps, [60_000]);

  const defaultWait = await watchRun([...Array.from({ length: 27 }, () => inProgress), finished], { args: [RUN_URL] });
  assert.equal(defaultWait.code, 0, defaultWait.out + defaultWait.err);
  assert.deepEqual(defaultWait.sleeps, [
    ...Array.from({ length: 12 }, () => 15_000),
    ...Array.from({ length: 14 }, () => 30_000),
    60_000,
  ]);
});

nodeTest("virtual clocks stay frozen across real wall-clock pauses and only advance on virtual sleeps", async (t) => {
  const ghClientHref = new URL("../skills/watch-pr/scripts/gh-client.mjs", import.meta.url).href;

  // In-process harness: a real pause between nextPollAt(elapsed()) and waitUntilElapsed must not shrink sleeps.
  const inProcess = await runWithHarness(
    async () => {
      const started = performance.now();
      const dateBefore = Date.now();
      const elapsed = () => (performance.now() - started) / 1000;
      const deadline = nextPollAt(elapsed(), 10);
      await realDelay(10);
      assert.equal(performance.now(), started);
      assert.equal(Date.now(), dateBefore);
      await waitUntilElapsed(deadline, { elapsed, remaining: () => Infinity });
      assert.equal(performance.now() - started, 10_000);
      assert.equal(Date.now() - dateBefore, 10_000);
      return 0;
    },
    { fastClock: true },
  );
  assert.deepEqual(inProcess.sleeps, [10_000]);

  // fastClock: false keeps the live wall clock.
  const liveClock = await runWithHarness(
    async () => {
      const before = performance.now();
      await realDelay(10);
      return performance.now() - before;
    },
    { fastClock: false },
  );
  assert.ok(liveClock.code > 0, `expected live performance.now() to advance, got ${liveClock.code}`);

  // Subprocess preload (test/fixtures/fast-clock.mjs): a 5ms pause must not leak into virtual time or sleeps.
  const temp = mkdtempSync(join(tmpdir(), "fast-clock-frozen-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const sleepLog = join(temp, "sleeps.txt");
  writeFileSync(sleepLog, "");
  const probe = spawnSync(
    process.execPath,
    [
      "--import",
      fastClock,
      "--input-type=module",
      "-e",
      `
        import assert from "node:assert/strict";
        import { nextPollAt, waitUntilElapsed } from ${JSON.stringify(ghClientHref)};
        const started = performance.now();
        const dateBefore = Date.now();
        const elapsed = () => (performance.now() - started) / 1000;
        const deadline = nextPollAt(elapsed(), 10);
        await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(performance.now(), started);
        assert.equal(Date.now(), dateBefore);
        await waitUntilElapsed(deadline, { elapsed, remaining: () => Infinity });
        assert.equal(performance.now() - started, 10_000);
        assert.equal(Date.now() - dateBefore, 10_000);
      `,
    ],
    { encoding: "utf8", env: { ...process.env, WATCH_PR_SLEEP_LOG: sleepLog } },
  );
  assert.equal(probe.status, 0, probe.stdout + probe.stderr);
  const sleeps = readFileSync(sleepLog, "utf8").trim().split("\n").filter(Boolean).map(Number);
  assert.deepEqual(sleeps, [10_000]);
});
