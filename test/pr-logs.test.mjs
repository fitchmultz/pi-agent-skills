import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import { realDelay, runWithHarness } from "../test-support/watch-pr-harness.mjs";
const { createGhClient } = await import("../skills/watch-pr/scripts/gh-client.mjs");
const { runPrLogs } = await import("../skills/watch-pr/scripts/pr-logs.mjs");
const { runWatchRun } = await import("../skills/watch-pr/scripts/watch-run.mjs");

const scripts = new URL("../skills/watch-pr/scripts/", import.meta.url);
const fake = readFileSync(new URL("./fixtures/pr-logs-cli.mjs", import.meta.url), "utf8");
const fakeClock = new URL("./fixtures/fast-clock.mjs", import.meta.url).href;
const sha = "78acb52e0c871e5593e7be549be5c616d1ebbb63";
const org = "0m123work0";
const runId = "0depotrun0";
const workflowId = "0workflow0";
const jobId = "0depotjob0";
const jobId2 = "0depotjob2";
const attemptId = "0attempt01";
const attemptId2 = "0attempt02";
const depotUrl = `https://depot.dev/orgs/${org}/workflows/${workflowId}`;
const depotJobUrl = `${depotUrl}?job=${jobId}&repo=acme%2Fapp`;
const depotRunUrl = `https://depot.dev/orgs/${org}/workflows/${runId}`;
const base = "repos/acme/app";
const browser = "https://github.com/acme/app";
const actionsUrl = `${browser}/actions/runs/5101128009`;
const actionsJobId = 15390650321;
const actionsJobUrl = `${actionsUrl}/job/${actionsJobId}`;
const checkId = 15390650325;
const checkId2 = 15390650326;
const annotation = {
  path: "tests/server.test.ts",
  start_line: 12,
  end_line: 12,
  annotation_level: "failure",
  title: "Test failed",
  message: "Expected 200, got 500",
};

/**
 * @typedef {{
 *   code?: number | undefined,
 *   stderr?: string | undefined,
 *   text?: string | undefined,
 *   data?: unknown,
 *   pages?: unknown[] | undefined,
 *   delayMs?: number | undefined,
 *   sequence?: MockResponse[] | undefined,
 * }} MockResponse
 * @typedef {Record<string, Record<string, MockResponse>>} FixtureResponses
 * @typedef {{ cli: string, key: string, argv: string[], finished?: boolean | undefined }} RecordedCall
 * @typedef {{ key: string, cert: string, certPath: string }} CertBundle
 * @typedef {{ method: string | undefined, url: string | undefined, headers: import("node:http").IncomingHttpHeaders }} RecordedRequest
 * @typedef {{
 *   id?: string | undefined,
 *   name?: string | undefined,
 *   status?: string | undefined,
 *   omitted?: string | undefined,
 *   errorMessage?: string | undefined,
 *   stepsUnavailable?: boolean | undefined,
 *   stepsTruncated?: boolean | undefined,
 *   failedSteps: string[],
 *   logTail: string[],
 * }} PrLogsJob
 * @typedef {{
 *   name: string,
 *   runId: string,
 *   annotations: Array<{ message: string }>,
 *   jobs: PrLogsJob[],
 *   rerunCommands: string[][],
 *   errors: string[],
 * }} PrLogsReport
 * @typedef {{ head: string, pr: string, results: PrLogsReport[] }} PrLogsPayload
 * @typedef {{
 *   number: number | null,
 *   name: string,
 *   status: string,
 *   conclusion: string,
 * }} ActionsStep
 * @typedef {{
 *   id: number,
 *   name: string,
 *   path: string,
 *   event: string,
 *   check_suite_id: number,
 *   status: string,
 *   conclusion: string,
 *   html_url: string,
 *   pull_requests?: Array<{ number: number }> | undefined,
 * }} ActionsRun
 * @typedef {{
 *   run_id: string,
 *   repo?: string | undefined,
 *   sha: string,
 *   head_sha: string,
 *   status: string,
 *   trigger: string,
 * }} DepotRunMetadata
 * @typedef {{
 *   argv: string[],
 *   hasGhToken: boolean,
 *   hasGithubToken: boolean,
 * }} FakeGhCall
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is unknown[]}
 */
function isUnknownArray(value) {
  return Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function requireRecord(value) {
  if (!isRecord(value)) {
    assert.fail(`expected object, got ${typeof value}`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {unknown[]}
 */
function requireArray(value) {
  if (!isUnknownArray(value)) {
    assert.fail(`expected array, got ${typeof value}`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {string}
 */
function requireString(value, field) {
  if (typeof value !== "string") {
    assert.fail(`expected string for ${field}, got ${value === null ? "null" : typeof value}`);
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function requireStringArray(value) {
  const arr = requireArray(value);
  /** @type {string[]} */
  const out = [];
  for (const item of arr) {
    if (typeof item !== "string") {
      assert.fail(`expected string array item, got ${typeof item}`);
    }
    out.push(item);
  }
  return out;
}

/**
 * @param {string} line
 * @returns {string[]}
 */
function parseStringArrayLine(line) {
  /** @type {unknown} */
  const parsed = JSON.parse(line);
  return requireStringArray(parsed);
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
    typeof parsed["cli"] !== "string" ||
    typeof parsed["key"] !== "string" ||
    !isUnknownArray(parsed["argv"])
  ) {
    assert.fail(`unexpected recorded call line: ${line}`);
  }
  return {
    cli: parsed["cli"],
    key: parsed["key"],
    argv: requireStringArray(parsed["argv"]),
    finished: typeof parsed["finished"] === "boolean" ? parsed["finished"] : undefined,
  };
}

/**
 * @param {string} line
 * @returns {FakeGhCall}
 */
function parseFakeGhCall(line) {
  /** @type {unknown} */
  const parsed = JSON.parse(line);
  if (
    !isRecord(parsed) ||
    !isUnknownArray(parsed["argv"]) ||
    typeof parsed["hasGhToken"] !== "boolean" ||
    typeof parsed["hasGithubToken"] !== "boolean"
  ) {
    assert.fail(`unexpected fake gh call line: ${line}`);
  }
  return {
    argv: requireStringArray(parsed["argv"]),
    hasGhToken: parsed["hasGhToken"],
    hasGithubToken: parsed["hasGithubToken"],
  };
}

/**
 * @param {unknown} value
 * @returns {PrLogsJob}
 */
function parsePrLogsJob(value) {
  const obj = requireRecord(value);
  return {
    id: typeof obj["id"] === "string" ? obj["id"] : undefined,
    name: typeof obj["name"] === "string" ? obj["name"] : undefined,
    status: typeof obj["status"] === "string" ? obj["status"] : undefined,
    omitted: obj["omitted"] === undefined ? undefined : requireString(obj["omitted"], "omitted"),
    errorMessage: typeof obj["errorMessage"] === "string" ? obj["errorMessage"] : undefined,
    stepsUnavailable: typeof obj["stepsUnavailable"] === "boolean" ? obj["stepsUnavailable"] : undefined,
    stepsTruncated: typeof obj["stepsTruncated"] === "boolean" ? obj["stepsTruncated"] : undefined,
    failedSteps: requireStringArray(obj["failedSteps"]),
    logTail: requireStringArray(obj["logTail"]),
  };
}

/**
 * @param {unknown} value
 * @returns {PrLogsReport}
 */
function parsePrLogsReport(value) {
  const obj = requireRecord(value);
  const annotations = requireArray(obj["annotations"]).map((entry) => {
    const rec = requireRecord(entry);
    if (typeof rec["message"] !== "string") {
      assert.fail("expected annotation message string");
    }
    return { message: rec["message"] };
  });
  const rerunCommands = requireArray(obj["rerunCommands"]).map((cmd) => requireStringArray(cmd));
  return {
    name: typeof obj["name"] === "string" ? obj["name"] : "",
    runId: typeof obj["runId"] === "string" ? obj["runId"] : "",
    annotations,
    jobs: requireArray(obj["jobs"]).map(parsePrLogsJob),
    rerunCommands,
    errors: requireStringArray(obj["errors"]),
  };
}

/**
 * @param {string} stdout
 * @returns {PrLogsPayload}
 */
function parsePrLogsPayload(stdout) {
  /** @type {unknown} */
  const parsed = JSON.parse(stdout);
  const obj = requireRecord(parsed);
  return {
    head: typeof obj["head"] === "string" ? obj["head"] : "",
    pr: typeof obj["pr"] === "string" ? obj["pr"] : "",
    results: requireArray(obj["results"]).map(parsePrLogsReport),
  };
}

/**
 * @param {readonly PrLogsReport[]} results
 * @param {number} index
 * @returns {PrLogsReport}
 */
function reportAt(results, index) {
  const report = results[index];
  if (report === undefined) {
    assert.fail(`expected report at index ${index}`);
  }
  return report;
}

/**
 * @param {readonly PrLogsJob[]} list
 * @param {number} index
 * @returns {PrLogsJob}
 */
function prLogsJobAt(list, index) {
  const job = list[index];
  if (job === undefined) {
    assert.fail(`expected job at index ${index}`);
  }
  return job;
}

/**
 * Matches JS default lexicographical UTF-16 code-unit order.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareStrings(a, b) {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

/**
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 * @returns {number}
 */
function compareStringArrays(a, b) {
  return compareStrings(a.join(","), b.join(","));
}

/**
 * @param {FixtureResponses} responses
 * @param {string} cli
 * @param {string} key
 * @returns {Record<string, unknown>}
 */
function responseData(responses, cli, key) {
  return requireRecord(responses[cli]?.[key]?.data);
}

/**
 * @param {readonly string[]} argv
 * @param {MockResponse} outcome
 * @returns {{ code: number, stdout: string, stderr: string }}
 */
function formatMockOutcome(argv, outcome) {
  const stderr = outcome.stderr !== undefined && outcome.stderr.length > 0 ? `${outcome.stderr}\n` : "";
  if (outcome.code !== undefined && outcome.code !== 0) {
    return { code: outcome.code, stdout: "", stderr };
  }
  let stdout = "";
  if (argv.includes("--include")) {
    for (const page of outcome.pages ?? [outcome.data]) {
      stdout += `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(page)}\n`;
    }
  } else {
    stdout = outcome.text ?? JSON.stringify(outcome.data);
  }
  return { code: 0, stdout, stderr };
}

/**
 * @param {string} cli
 * @param {readonly string[]} argv
 * @returns {string}
 */
function cliCallKey(cli, argv) {
  if (cli === "depot") {
    return argv.join(" ");
  }
  if (argv[0] === "api") {
    const idx = argv[1] === "--allow-escape-sequences" ? 2 : 1;
    return argv[idx] ?? "";
  }
  return argv.join(" ");
}

/**
 * @param {...string} args
 * @returns {string}
 */
const depotCommand = (...args) => ["ci", ...args, "--org", org, "--output", "json"].join(" ");
/**
 * @param {number} id
 * @returns {string}
 */
const anno = (id) => `${base}/check-runs/${id}/annotations?per_page=100`;
const checkPath = `${base}/commits/${sha}/check-runs?per_page=100`;
const ghLogs = `run view --repo github.com/acme/app --job ${actionsJobId} --log-failed`;
/** @type {DepotRunMetadata} */
const metadata = {
  run_id: runId,
  repo: "acme/app",
  sha: "5aed318a8c17435f5979266a20f462d5afebcc321",
  head_sha: sha,
  status: "failed",
  trigger: "pull_request",
};
const workflow = { workflow_id: workflowId, workflow_path: "ci.yml", name: "Depot CI", status: "failed" };
/**
 * @param {string} id
 * @param {string} attempt
 * @param {string} name
 */
const depotJob = (id, attempt, name) => ({
  job_id: id,
  job_display_name: name,
  job_key: "ci.yml:tests:matrix-0",
  status: "failed",
  attempts: [
    { attempt_id: attempt, attempt: 1, status: "failed", view_url: `${depotUrl}?job=${id}&attempt=${attempt}` },
  ],
});
const jobs = [depotJob(jobId, attemptId, "test (shard=6)"), depotJob(jobId2, attemptId2, "verify")];
const depotStatus = { org_id: org, run_id: runId, status: "failed", workflows: [{ ...workflow, jobs }] };
/** @type {ActionsRun} */
const actionsRun = {
  id: 5101128009,
  name: "CI",
  path: ".github/workflows/ci.yml",
  event: "pull_request",
  check_suite_id: 420,
  status: "completed",
  conclusion: "failure",
  html_url: actionsUrl,
};
/** @type {ActionsStep} */
const checkoutStep = { number: 1, name: "Check out", status: "completed", conclusion: "success" };
/** @type {ActionsStep} */
const runTestsStep = { number: 2, name: "Run tests", status: "completed", conclusion: "failure" };
const actionsJob = {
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
const check = (id, name, provider, suite, details_url, html_url, conclusion = "failure") => ({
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
const depotCheck = check(
  checkId,
  "Depot CI / test (6)",
  "depot-checks-2",
  421,
  depotJobUrl,
  `${browser}/runs/${checkId}`,
);
const secondCheck = check(
  checkId2,
  "Depot CI / verify",
  "depot-checks",
  421,
  `${depotUrl}?job=${jobId2}`,
  `${browser}/runs/${checkId2}`,
);
const failedActions = check(actionsJobId, "test", "github-actions", 420, actionsJobUrl, actionsJobUrl);
const passedActions = check(actionsJobId + 1, "lint", "github-actions", 420, actionsUrl, actionsUrl, "success");

/**
 * @param {string} dir
 * @returns {CertBundle}
 */
function createTestCert(dir) {
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  return { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8"), certPath };
}

/**
 * @param {CertBundle} certBundle
 * @param {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, requests: RecordedRequest[]) => void} handler
 */
async function startHttpsServer(certBundle, handler) {
  /** @type {RecordedRequest[]} */
  const requests = [];
  const server = https.createServer({ key: certBundle.key, cert: certBundle.cert }, (req, res) => {
    requests.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    handler(req, res, requests);
  });
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(undefined));
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    assert.fail("expected TCP server address");
  }
  return {
    baseUrl: `https://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {import("node:http").OutgoingHttpHeaders} [headers]
 */
function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

/**
 * @param {readonly string[]} args
 * @param {import("node:child_process").SpawnOptionsWithoutStdio} options
 * @returns {Promise<{ status: number | null, stdout: string, stderr: string }>}
 */
function runNodeAsync(args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/**
 * @returns {FixtureResponses}
 */
function fixture() {
  /** @type {Record<string, MockResponse>} */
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
  /** @type {Record<string, MockResponse>} */
  const depot = {
    [depotCommand("workflow", "show", workflowId)]: { data: { org_id: org, run: metadata, workflow, jobs } },
    [depotCommand("workflow", "show", runId)]: {
      code: 1,
      stderr: "failed to get workflow: not_found: Workflow not found",
    },
    [depotCommand("run", "show", runId)]: { data: { org_id: org, ...metadata } },
    [depotCommand("status", runId)]: { data: structuredClone(depotStatus) },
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
        const entry = requireRecord(depot[depotCommand("diagnose", "--attempt", id)]?.data);
        return requireArray(entry["representative_attempts"]);
      }),
    },
  };
  return { "gh-work": gh, "gh-personal": gh, depot };
}

/**
 * @param {import("node:test").TestContext} t
 * @param {"pr-logs.mjs" | "watch-run.mjs"} script
 * @param {readonly string[]} args
 * @param {FixtureResponses} [responses]
 * @param {{
 *   clock?: boolean | undefined,
 *   subprocess?: boolean | undefined,
 *   env?: NodeJS.ProcessEnv | undefined,
 *   settings?: Record<string, unknown> | undefined,
 * }} [options]
 */
async function run(
  t,
  script,
  args,
  responses = fixture(),
  {
    clock = false,
    subprocess = false,
    env = {},
    settings = { "*": { gh: "gh-personal" }, acme: { gh: "gh-work" } },
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "pr-logs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "watch-pr.json");
  writeFileSync(config, JSON.stringify(settings));

  if (subprocess) {
    for (const cli of Object.keys(responses)) {
      writeFileSync(join(dir, cli), `#!${process.execPath}\n${fake}`, { mode: 0o755 });
    }
    const responsesPath = join(dir, "fixture.json");
    writeFileSync(responsesPath, JSON.stringify(responses));
    const log = join(dir, "calls.ndjson");
    const sleepLog = join(dir, "sleeps.txt");
    writeFileSync(log, "");
    writeFileSync(sleepLog, "");
    const flags = clock ? ["--import", fakeClock] : [];
    const result = spawnSync(process.execPath, [...flags, fileURLToPath(new URL(script, scripts)), ...args], {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${dir}:${process.env["PATH"] ?? ""}`,
        WATCH_PR_CONFIG: config,
        WATCH_PR_GH: "",
        PR_LOGS_FIXTURE: responsesPath,
        PR_LOGS_FIXTURE_LOG: log,
        GH_TOKEN: "ambient",
        GITHUB_TOKEN: "ambient",
        ...(clock ? { WATCH_PR_SLEEP_LOG: sleepLog } : {}),
        ...env,
      },
    });
    assert.ifError(result.error);
    return {
      ...result,
      calls: readFileSync(log, "utf8").split("\n").filter(Boolean).map(parseRecordedCall),
      sleeps: readFileSync(sleepLog, "utf8").split("\n").filter(Boolean).map(Number),
    };
  }

  /** @type {RecordedCall[]} */
  const calls = [];
  const allowedClis = new Set(Object.keys(responses));
  /** @type {import("../test-support/watch-pr-harness.mjs").MockCliHandler} */
  const cliHandler = {
    accept(command) {
      const cli = command.split("/").at(-1) ?? "";
      return allowedClis.has(cli);
    },
    async invoke(command, argv, options) {
      const cli = command.split("/").at(-1) ?? "";
      if (argv[0] === "auth") {
        return { code: 1, stdout: "", stderr: "" };
      }
      const childEnv = isRecord(options?.["env"]) ? options["env"] : {};
      const blockedEnvTokens = [
        "GH_TOKEN",
        "GITHUB_TOKEN",
        ...(cli === "depot" ? ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] : []),
      ];
      const leakedTokens = blockedEnvTokens.filter((name) => name in childEnv);
      if (leakedTokens.length > 0) {
        throw new Error(`Unexpected ambient GitHub credentials: ${leakedTokens.join(", ")}`);
      }
      const key = cliCallKey(cli, argv);
      const call = { cli, key, argv: [...argv] };
      const prior = calls.filter((entry) => entry.cli === cli && entry.key === key && entry.finished !== true).length;
      calls.push(call);
      const response = responses[cli]?.[key];
      if (response === undefined) {
        return { code: 1, stdout: "", stderr: `Unexpected ${cli} invocation: ${key}\n` };
      }
      const outcome = response.sequence?.[prior] ?? response;
      if (outcome.delayMs !== undefined && outcome.delayMs > 0) {
        await realDelay(outcome.delayMs);
        calls.push({ ...call, finished: true });
      }
      return formatMockOutcome(argv, outcome);
    },
  };

  const runEnv = {
    ...process.env,
    WATCH_PR_CONFIG: config,
    WATCH_PR_GH: "",
    GH_TOKEN: "ambient",
    GITHUB_TOKEN: "ambient",
    ...env,
  };
  const entry = script === "pr-logs.mjs" ? runPrLogs : runWatchRun;
  const { code, stdout, stderr, sleeps } = await runWithHarness(() => entry(args, runEnv), {
    fastClock: clock,
    cliHandler,
  });
  return { status: code, stdout, stderr, calls, sleeps };
}

/**
 * @param {FixtureResponses} responses
 * @param {string} cli
 * @returns {Record<string, MockResponse>}
 */
function cliMap(responses, cli) {
  const map = responses[cli];
  if (map === undefined) {
    assert.fail(`missing fixture CLI map: ${cli}`);
  }
  return map;
}

nodeTest(
  "pr-logs selects failed checks on the PR head and prints bounded evidence and exact rerun arguments",
  async (t) => {
    const { status, stdout, stderr, calls } = await run(
      t,
      "pr-logs.mjs",
      ["221", "--repo", "acme/app", "--max-lines", "2", "--json"],
      fixture(),
      { subprocess: true },
    );
    assert.equal(status, 0, `${stderr}\n${stdout}`);
    const payload = parsePrLogsPayload(stdout);
    assert.equal(payload.head, sha);
    const reads = calls.filter(({ key }) => key === "graphql");
    assert.equal(reads.length, 1);
    const query = reads[0]?.argv.find((arg) => arg.startsWith("query=")) ?? "";
    assert.match(query, /pullRequest\(number:\$number\)\{\s*headRefOid\b/);
    assert.match(query, /\bheadRefName\b/);
    assert.match(query, /\bheadRepository\{nameWithOwner\}/);
    assert.match(query, /\bbaseRefName\b/);
    assert.equal(payload.pr, `${browser}/pull/221`);
    const depot = reportAt(payload.results, 0);
    const verify = reportAt(payload.results, 1);
    const actions = reportAt(payload.results, 2);
    assert.equal(payload.results.length, 3);
    assert.equal(depot.name, "Depot CI / test (6)");
    assert.equal(depot.runId, runId);
    assert.deepEqual(
      depot.annotations.map(({ message }) => message),
      [annotation.message, "Second page"],
    );
    assert.deepEqual(prLogsJobAt(depot.jobs, 0).failedSteps, ["Run workspace tests"]);
    assert.deepEqual(prLogsJobAt(depot.jobs, 0).logTail, ["assertion failed", "exit 1"]);
    assert.deepEqual(depot.rerunCommands, [["depot", "ci", "retry", runId, "--org", org, "--job", jobId]]);
    assert.deepEqual(verify.rerunCommands, [["depot", "ci", "retry", runId, "--org", org, "--job", jobId2]]);
    assert.deepEqual(prLogsJobAt(verify.jobs, 0).failedSteps, ["Run workspace tests"]);
    assert.deepEqual(prLogsJobAt(actions.jobs, 0).failedSteps, ["Run tests"]);
    assert.deepEqual(prLogsJobAt(actions.jobs, 0).logTail, [
      "test\tRun tests\tfailure one",
      "test\tRun tests\tfailure two",
    ]);
    assert.deepEqual(actions.rerunCommands, [
      ["gh-work", "run", "rerun", String(actionsRun.id), "--failed", "--repo", "github.com/acme/app"],
    ]);
    assert.ok(calls.every(({ cli }) => cli === "gh-work" || cli === "depot"));
    assert.equal(calls.filter(({ key }) => key === depotCommand("workflow", "show", workflowId)).length, 1);
    assert.deepEqual(
      calls.filter(({ argv }) => argv[1] === "status").map(({ argv }) => argv[2]),
      [runId],
    );
    assert.deepEqual(
      calls.filter(({ argv }) => argv[1] === "diagnose").map(({ key }) => key),
      [depotCommand("diagnose", "--run", runId)],
    );
    assert.ok(!calls.some(({ argv }) => argv.includes("rerun") || argv.includes("retry")));
  },
);

nodeTest("pr-logs reads a failing job only for its own PR when two PRs share a head commit", async (t) => {
  const responses = fixture();
  const passedUrl = `${browser}/actions/runs/${actionsRun.id - 1}`;
  const passedJobUrl = `${passedUrl}/job/${actionsJobId - 1}`;
  responseData(responses, "gh-work", `${base}/actions/runs?head_sha=${sha}&per_page=100`)["workflow_runs"] = [
    { ...actionsRun, pull_requests: [{ number: 222 }] },
    {
      ...actionsRun,
      id: actionsRun.id - 1,
      check_suite_id: 419,
      html_url: passedUrl,
      conclusion: "success",
      pull_requests: [{ number: 221 }],
    },
  ];
  responseData(responses, "gh-work", checkPath)["check_runs"] = [
    failedActions,
    check(actionsJobId - 1, "test", "github-actions", 419, passedJobUrl, passedJobUrl, "success"),
  ];
  const failed = await run(t, "pr-logs.mjs", ["222", "--repo", "acme/app", "--json"], responses);
  assert.equal(failed.status, 0, failed.stdout);
  assert.deepEqual(
    parsePrLogsPayload(failed.stdout).results.map(({ runId: id }) => id),
    [String(actionsRun.id)],
  );
  assert.ok(failed.calls.some(({ key }) => key === ghLogs));

  const passed = await run(t, "pr-logs.mjs", ["221", "--repo", "acme/app", "--json"], responses);
  assert.equal(passed.status, 0, passed.stdout);
  assert.deepEqual(parsePrLogsPayload(passed.stdout).results, []);
  assert.ok(
    !passed.calls.some(({ key }) => [ghLogs, anno(actionsJobId), `${base}/actions/jobs/${actionsJobId}`].includes(key)),
  );
});

nodeTest(
  "pr-logs resolves check, workflow, and dispatch run URLs and keeps other reports when a log read fails",
  async (t) => {
    const responses = fixture();
    cliMap(responses, "gh-personal")[ghLogs] = { code: 1, stderr: "failed to get job log: expired" };
    const { status, stdout, calls } = await run(
      t,
      "pr-logs.mjs",
      [actionsUrl, `${browser}/runs/${checkId}`, depotRunUrl],
      responses,
      { env: { WATCH_PR_GH: "gh-personal" } },
    );
    assert.equal(status, 7);
    assert.match(stdout, /Failed step: Run tests/);
    assert.match(stdout, /Read failed: gh-personal run view --job \d+: failed to get job log: expired/);
    assert.match(stdout, /failure: tests\/server.test.ts:12 Expected 200, got 500/);
    assert.match(stdout, /Depot CI \/ test \(6\) \(failed\)/);
    assert.match(stdout, new RegExp(`depot ci retry ${runId} --org ${org} --failed --workflow ${workflowId}`));
    assert.ok(calls.some(({ key }) => key === `${base}/check-runs/${checkId}`));
    assert.ok(calls.some(({ key }) => key === depotCommand("run", "show", runId)));
    assert.ok(calls.some(({ key }) => key === checkPath)); // Direct Depot run looked up its GitHub annotations.
    assert.deepEqual(
      calls
        .filter(({ argv }) => argv[1] === "diagnose")
        .map(({ key }) => key)
        .sort(compareStrings),
      [depotCommand("diagnose", "--attempt", attemptId), depotCommand("diagnose", "--run", runId)].sort(compareStrings),
    );
  },
);

nodeTest("pr-logs reads attempt details for an ungrouped Depot job absent from run diagnosis", async (t) => {
  const responses = fixture();
  Object.assign(responseData(responses, "depot", depotCommand("run", "show", runId)), {
    trigger: "push",
    head_sha: "",
    sha,
  });
  const diagnosis = responseData(responses, "depot", depotCommand("diagnose", "--run", runId));
  diagnosis["representative_attempts"] = requireArray(diagnosis["representative_attempts"]).slice(0, 1);
  const steps = requireArray(responseData(responses, "depot", depotCommand("steps", attemptId2))["steps"]);
  requireRecord(steps[0])["name"] = "Verify workspace";
  const attempts = requireArray(
    responseData(responses, "depot", depotCommand("diagnose", "--attempt", attemptId2))["representative_attempts"],
  );
  requireRecord(attempts[0])["relevant_lines"] = [{ content: "Verify failed after a dependency failed" }];

  const result = await run(t, "pr-logs.mjs", [depotRunUrl, "--json"], responses);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /"message": "Second page"/);
  const verify = reportAt(parsePrLogsPayload(result.stdout).results, 0).jobs.find(({ id }) => id === jobId2);
  if (verify === undefined) {
    assert.fail("expected verify job in report");
  }
  assert.equal(verify.name, "verify");
  assert.equal(verify.omitted, undefined);
  assert.deepEqual(verify.failedSteps, ["Verify workspace"]);
  assert.deepEqual(verify.logTail, ["Verify failed after a dependency failed"]);
  assert.deepEqual(
    result.calls.filter(({ argv }) => argv[1] === "diagnose").map(({ key }) => key),
    [depotCommand("diagnose", "--run", runId), depotCommand("diagnose", "--attempt", attemptId2)],
  );
});

nodeTest(
  "pr-logs calls Depot once for grouped jobs across workflows and reads only the representative steps",
  async (t) => {
    const responses = fixture();
    const otherId = "0workflow2";
    const otherUrl = `https://depot.dev/orgs/${org}/workflows/${otherId}`;
    const shards = Array.from({ length: 12 }, (_, i) => depotJob(`shard${i}`, `attempt${i}`, `test (shard=${i})`));
    const cancelled = {
      ...jobs[1],
      status: "cancelled",
      attempts: [{ ...jobs[1]?.attempts[0], status: "cancelled" }],
    };
    const other = { ...workflow, workflow_id: otherId, jobs: shards };
    const github = cliMap(responses, "gh-work");
    const depot = cliMap(responses, "depot");
    const shardChecks = shards.map((job, i) => {
      const id = checkId2 + i + 1;
      github[anno(id)] = { data: [] };
      return check(
        id,
        job.job_display_name,
        "depot-checks",
        421,
        `${otherUrl}?job=${job.job_id}`,
        `${browser}/runs/${id}`,
      );
    });
    responseData(responses, "gh-work", checkPath)["check_runs"] = [
      depotCheck,
      { ...secondCheck, conclusion: "cancelled" },
      ...shardChecks,
    ];
    responseData(responses, "gh-work", `${base}/actions/runs?head_sha=${sha}&per_page=100`)["workflow_runs"] = [];
    depot[depotCommand("workflow", "show", otherId)] = { data: { run: metadata, workflow: other } };
    responseData(responses, "depot", depotCommand("status", runId))["workflows"] = [
      { ...workflow, jobs: [jobs[0], cancelled] },
      other,
    ];
    const diagnosis = responseData(responses, "depot", depotCommand("diagnose", "--run", runId));
    diagnosis["representative_attempts"] = requireArray(diagnosis["representative_attempts"]).slice(0, 1);
    requireRecord(requireArray(diagnosis["failure_groups"])[0])["omitted_representative_count"] = shards.length;

    const grouped = await run(t, "pr-logs.mjs", ["221", "--repo", "acme/app", "--json"], responses);
    assert.equal(grouped.status, 0, grouped.stdout);
    const results = parsePrLogsPayload(grouped.stdout).results;
    assert.deepEqual(
      results.map((report) => report.name),
      [depotCheck.name, ...shardChecks.map((item) => item.name)],
    );
    assert.deepEqual(prLogsJobAt(reportAt(results, 0).jobs, 0).failedSteps, ["Run workspace tests"]);
    assert.deepEqual(prLogsJobAt(reportAt(results, 0).jobs, 0).logTail, ["start test", "assertion failed", "exit 1"]);
    assert.ok(
      results.slice(1).every((report) => {
        const job = prLogsJobAt(report.jobs, 0);
        return job.omitted !== undefined && job.omitted.length > 0 && job.logTail.length === 0;
      }),
    );
    assert.deepEqual(
      grouped.calls.filter(({ argv }) => ["diagnose", "steps"].includes(argv[1] ?? "")).map(({ key }) => key),
      [depotCommand("diagnose", "--run", runId), depotCommand("steps", attemptId)],
    );

    responseData(responses, "gh-work", checkPath)["check_runs"] = [{ ...secondCheck, conclusion: "cancelled" }];
    const onlyCancelled = await run(t, "pr-logs.mjs", ["221", "--repo", "acme/app", "--json"], responses);
    assert.equal(onlyCancelled.status, 0, onlyCancelled.stdout);
    const report = reportAt(parsePrLogsPayload(onlyCancelled.stdout).results, 0);
    assert.equal(prLogsJobAt(report.jobs, 0).status, "cancelled");
    assert.ok(!onlyCancelled.calls.some(({ argv }) => ["diagnose", "steps"].includes(argv[1] ?? "")));
  },
);

nodeTest("pr-logs falls back to numbered step logs or the job log while a run is in progress", async (t) => {
  const responses = fixture();
  const github = cliMap(responses, "gh-work");
  const jobPath = `${base}/actions/jobs/${actionsJobId}`;
  github[ghLogs] = { code: 1, stderr: "log not yet available: workflow run is still in progress" };
  github[jobPath] = { data: { ...actionsJob, steps: [checkoutStep, runTestsStep, { ...runTestsStep, number: 3 }] } };
  github[`${jobPath}/steps/2/logs`] = { text: "first line\nsecond line\n" };
  github[`${jobPath}/steps/3/logs`] = { text: "third line\n" };
  const args = [actionsJobUrl, "--max-lines", "2", "--json"];
  const numbered = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(numbered.status, 0, numbered.stdout);
  assert.deepEqual(prLogsJobAt(reportAt(parsePrLogsPayload(numbered.stdout).results, 0).jobs, 0).logTail, [
    "second line",
    "third line",
  ]);
  assert.deepEqual(
    numbered.calls
      .filter(({ argv }) => argv[1] === "--allow-escape-sequences")
      .map(({ key }) => key)
      .sort(compareStrings),
    [`${jobPath}/steps/2/logs`, `${jobPath}/steps/3/logs`],
  );

  github[jobPath] = { data: { ...actionsJob, steps: [{ ...runTestsStep, number: null }] } };
  github[`${jobPath}/logs`] = { text: "setup\nfailure\nfinal line\n" };
  const unnumbered = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(unnumbered.status, 0, unnumbered.stdout);
  assert.deepEqual(prLogsJobAt(reportAt(parsePrLogsPayload(unnumbered.stdout).results, 0).jobs, 0).logTail, [
    "failure",
    "final line",
  ]);
  assert.deepEqual(
    unnumbered.calls.filter(({ argv }) => argv[1] === "--allow-escape-sequences").map(({ key }) => key),
    [`${jobPath}/logs`],
  );

  github[ghLogs] = { code: 1, stderr: "failed to get job log: not available" };
  github[jobPath] = { data: actionsJob };
  github[`${jobPath}/steps/2/logs`] = { text: "not available fallback\n" };
  const notAvailable = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(notAvailable.status, 0, notAvailable.stdout);
  assert.deepEqual(prLogsJobAt(reportAt(parsePrLogsPayload(notAvailable.stdout).results, 0).jobs, 0).logTail, [
    "not available fallback",
  ]);

  github[ghLogs] = { code: 1, stderr: "failed to get run log: log not found" };
  github[`${jobPath}/steps/2/logs`] = { text: "log not found fallback\n" };
  const logNotFound = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(logNotFound.status, 0, logNotFound.stdout);
  assert.deepEqual(prLogsJobAt(reportAt(parsePrLogsPayload(logNotFound.stdout).results, 0).jobs, 0).logTail, [
    "log not found fallback",
  ]);

  github[ghLogs] = { code: 1, stderr: "HTTP 403: log not found" };
  const forbiddenLogNotFound = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(forbiddenLogNotFound.status, 7, forbiddenLogNotFound.stdout);
  assert.equal(
    forbiddenLogNotFound.calls.some(({ argv }) => argv[1] === "--allow-escape-sequences"),
    false,
  );

  github[ghLogs] = { code: 1, stderr: "gh: Not Found (HTTP 404)" };
  github[`${jobPath}/steps/2/logs`] = { text: "404 fallback\n" };
  const notFound = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(notFound.status, 0, notFound.stdout);
  assert.deepEqual(prLogsJobAt(reportAt(parsePrLogsPayload(notFound.stdout).results, 0).jobs, 0).logTail, [
    "404 fallback",
  ]);

  github[ghLogs] = {
    code: 1,
    stderr: "HTTP 404: Not Found (https://api.github.com/repos/acme/forbidden/actions/runs/12340345/logs) expired",
  };
  github[`${jobPath}/steps/2/logs`] = { text: "404 expired auth-url fallback\n" };
  const notFoundExpired = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(notFoundExpired.status, 0, notFoundExpired.stdout);
  assert.deepEqual(prLogsJobAt(reportAt(parsePrLogsPayload(notFoundExpired.stdout).results, 0).jobs, 0).logTail, [
    "404 expired auth-url fallback",
  ]);

  github[ghLogs] = {
    code: 1,
    stderr:
      "failed to get job log: not available (https://api.github.com/repos/acme/unauthorized/actions/runs/1234/logs)",
  };
  github[`${jobPath}/steps/2/logs`] = { text: "url-scrubbed fallback\n" };
  const urlScrubbed = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(urlScrubbed.status, 0, urlScrubbed.stdout);
  assert.deepEqual(prLogsJobAt(reportAt(parsePrLogsPayload(urlScrubbed.stdout).results, 0).jobs, 0).logTail, [
    "url-scrubbed fallback",
  ]);

  github[jobPath] = { data: { ...actionsJob, steps: [{ ...runTestsStep, number: null }] } };
  const notFoundUnnumbered = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(notFoundUnnumbered.status, 7, notFoundUnnumbered.stdout);
  assert.equal(
    notFoundUnnumbered.calls.some(({ argv }) => argv[1] === "--allow-escape-sequences"),
    false,
  );

  github[jobPath] = { data: actionsJob };
  github[ghLogs] = { code: 1, stderr: "HTTP 403: log not available" };
  const forbidden = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(forbidden.status, 7, forbidden.stdout);
  assert.ok(
    reportAt(parsePrLogsPayload(forbidden.stdout).results, 0).errors.some((error) => error.includes("HTTP 403")),
  );
  assert.equal(
    forbidden.calls.some(({ argv }) => argv[1] === "--allow-escape-sequences"),
    false,
  );

  github[ghLogs] = { code: 1, stderr: "HTTP 403 rate limit exceeded" };
  const rateLimited = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(rateLimited.status, 7, rateLimited.stdout);
  assert.match(
    reportAt(parsePrLogsPayload(rateLimited.stdout).results, 0).errors[0] ?? "",
    /^GitHub primary rate limit; retry no earlier than \d{4}-\d{2}-\d{2}T/,
  );
  assert.equal(
    rateLimited.calls.some(({ argv }) => argv[1] === "--allow-escape-sequences"),
    false,
  );

  github[ghLogs] = {
    code: 1,
    stderr: "gh: API rate limit exceeded (https://api.github.com/repos/acme/saml/actions/runs/1/logs) (HTTP 403)",
  };
  const samlUrlRateLimited = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(samlUrlRateLimited.status, 7, samlUrlRateLimited.stdout);
  assert.match(
    reportAt(parsePrLogsPayload(samlUrlRateLimited.stdout).results, 0).errors[0] ?? "",
    /^GitHub primary rate limit; retry no earlier than \d{4}-\d{2}-\d{2}T/,
  );

  github[ghLogs] = { code: 1, stderr: "gh: You have exceeded a secondary rate limit (HTTP 403)" };
  const secondaryLimited = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(secondaryLimited.status, 7, secondaryLimited.stdout);
  assert.match(
    reportAt(parsePrLogsPayload(secondaryLimited.stdout).results, 0).errors[0] ?? "",
    /^GitHub secondary rate limit; retry no earlier than \d{4}-\d{2}-\d{2}T/,
  );
  assert.equal(
    secondaryLimited.calls.some(({ argv }) => argv[1] === "--allow-escape-sequences"),
    false,
  );
});

nodeTest(
  "pr-logs keeps log tails scoped to failed steps via run view --log-failed even with noisy trailing cleanup",
  async (t) => {
    const responses = fixture();
    const github = cliMap(responses, "gh-work");
    const cleanup = Array.from({ length: 25 }, (_, i) => `test\tPost Run tests\tcleanup line ${i + 1}`).join("\n");
    github[`${base}/actions/jobs/${actionsJobId}/logs`] = {
      text: `test\tRun tests\tfailure detail\n${cleanup}\n`,
    };
    github[ghLogs] = { text: "test\tRun tests\tfailure detail\n" };
    const result = await run(t, "pr-logs.mjs", [actionsJobUrl, "--json"], responses);
    assert.equal(result.status, 0, result.stdout);
    assert.deepEqual(prLogsJobAt(reportAt(parsePrLogsPayload(result.stdout).results, 0).jobs, 0).logTail, [
      "test\tRun tests\tfailure detail",
    ]);
    assert.equal(
      result.calls.some(({ key }) => key === `${base}/actions/jobs/${actionsJobId}/logs`),
      false,
    );
  },
);

nodeTest("pr-logs shares the job concurrency bound across two run URLs and preserves report order", async (t) => {
  const responses = fixture();
  const github = cliMap(responses, "gh-work");
  const runIds = [actionsRun.id, actionsRun.id + 1];
  const names = runIds.map((currentRunId, runIndex) => {
    const path = `${base}/actions/runs/${currentRunId}`;
    const runJobs = Array.from({ length: 6 }, (_, i) => ({
      ...actionsJob,
      run_id: currentRunId,
      id: actionsJobId + runIndex * 6 + i,
      name: `run ${runIndex} (shard=${i})`,
    }));
    github[path] = { data: { ...actionsRun, id: currentRunId } };
    github[`${path}/jobs?per_page=100`] = { data: { jobs: runJobs } };
    for (const [i, job] of runJobs.entries()) {
      github[anno(job.id)] = { data: [] };
      github[ghLogs.replace(String(actionsJobId), String(job.id))] = { text: job.name, delayMs: 60 - 3 * i };
    }
    return runJobs.map(({ name }) => [name, name]);
  });
  const result = await run(
    t,
    "pr-logs.mjs",
    [...runIds.map((id) => `${browser}/actions/runs/${id}`), "--json"],
    responses,
  );
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(
    parsePrLogsPayload(result.stdout).results.map(({ jobs: reportJobs }) =>
      reportJobs.map(({ name, logTail }) => [name, logTail[0]]),
    ),
    names,
  );
  let active = 0;
  let peak = 0;
  for (const call of result.calls.filter(({ key }) => key.startsWith("run view "))) {
    active += call.finished === true ? -1 : 1;
    peak = Math.max(active, peak);
  }
  assert.equal(active, 0);
  assert.ok(peak > 1 && peak <= 6, `peak log reads: ${peak}`);
});

nodeTest("pr-logs shares the job concurrency bound across multiple Depot run URLs", async (t) => {
  const responses = fixture();
  const depot = cliMap(responses, "depot");
  const runIds = ["0depotrunA", "0depotrunB"];
  const urls = runIds.map((id) => `https://depot.dev/orgs/${org}/workflows/${id}`);
  for (const [runIndex, id] of runIds.entries()) {
    const runJobs = Array.from({ length: 6 }, (_, i) =>
      depotJob(`job-${runIndex}-${i}`, `att-${runIndex}-${i}`, `depot ${runIndex}-${i}`),
    );
    const runMeta = { ...metadata, run_id: id, repo: "" };
    const wf = { ...workflow, workflow_id: `wf-${id}` };
    depot[depotCommand("workflow", "show", id)] = {
      code: 1,
      stderr: "failed to get workflow: not_found: Workflow not found",
    };
    depot[depotCommand("run", "show", id)] = { data: { org_id: org, ...runMeta } };
    depot[depotCommand("status", id)] = {
      data: { org_id: org, run_id: id, status: "failed", workflows: [{ ...wf, jobs: runJobs }] },
    };
    depot[depotCommand("diagnose", "--run", id)] = {
      data: {
        state: "grouped_failures",
        failure_groups: [{ omitted_representative_count: 0 }],
        representative_attempts: runJobs.map((job) => ({
          attempt_id: job.attempts[0]?.attempt_id,
          run_id: id,
          error_message: "failed",
          relevant_lines: [{ content: job.job_display_name, line_number: 1 }],
        })),
      },
    };
    for (const job of runJobs) {
      const attId = job.attempts[0]?.attempt_id;
      if (attId === undefined) {
        assert.fail("expected attempt id");
      }
      depot[depotCommand("steps", attId)] = {
        data: { attempt_id: attId, attempt_status: "failed", available: true, steps: [] },
        delayMs: 50,
      };
    }
  }
  const result = await run(t, "pr-logs.mjs", [...urls, "--json"], responses);
  assert.equal(result.status, 0, result.stdout);
  let active = 0;
  let peak = 0;
  for (const call of result.calls.filter(({ argv }) => argv[1] === "steps")) {
    active += call.finished === true ? -1 : 1;
    peak = Math.max(active, peak);
  }
  assert.equal(active, 0);
  assert.ok(peak > 1 && peak <= 6, `peak depot step reads: ${peak}`);
});

nodeTest("pr-logs keeps concurrency 6 when targets mix a job URL with a run URL", async (t) => {
  const responses = fixture();
  const github = cliMap(responses, "gh-work");
  const otherRunId = actionsRun.id + 77;
  const otherJob = { ...actionsJob, run_id: otherRunId, id: actionsJobId + 100, name: "other job" };
  const otherUrl = `${browser}/actions/runs/${otherRunId}`;
  github[`${base}/actions/runs/${otherRunId}`] = { data: { ...actionsRun, id: otherRunId } };
  github[`${base}/actions/runs/${otherRunId}/jobs?per_page=100`] = { data: { jobs: [otherJob] } };
  github[anno(otherJob.id)] = { data: [] };
  github[ghLogs.replace(String(actionsJobId), String(otherJob.id))] = { text: otherJob.name, delayMs: 80 };
  github[ghLogs] = { text: "test", delayMs: 80 };

  const result = await run(t, "pr-logs.mjs", [actionsJobUrl, otherUrl, "--json"], responses);
  assert.equal(result.status, 0, result.stdout);
  let active = 0;
  let peak = 0;
  for (const call of result.calls.filter(({ key }) => key.startsWith("run view "))) {
    active += call.finished === true ? -1 : 1;
    peak = Math.max(active, peak);
  }
  assert.equal(active, 0);
  assert.ok(peak > 1 && peak <= 6, `peak log reads: ${peak}`);
});

nodeTest("pr-logs deduplicates annotations by check ID and Action run metadata by repo and run ID", async (t) => {
  const responses = fixture();
  const github = cliMap(responses, "gh-work");
  github[`${base}/check-runs/${actionsJobId}`] = {
    data: {
      id: actionsJobId,
      name: "test",
      conclusion: "failure",
      status: "completed",
      html_url: actionsJobUrl,
      details_url: actionsJobUrl,
    },
  };
  const result = await run(
    t,
    "pr-logs.mjs",
    [actionsUrl, actionsUrl, `${browser}/runs/${actionsJobId}`, actionsJobUrl, "--json"],
    responses,
  );
  assert.equal(result.status, 0, result.stdout);
  const keys = result.calls.map(({ key }) => key);
  assert.equal(keys.filter((key) => key === anno(actionsJobId)).length, 1);
  assert.equal(keys.filter((key) => key === `${base}/actions/runs/${actionsRun.id}`).length, 1);
  assert.equal(keys.filter((key) => key === `${base}/actions/runs/${actionsRun.id}/jobs?per_page=100`).length, 1);
});

nodeTest("pr-logs fallback step logs use authenticated HTTPS and drop auth on cross-origin redirects", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pr-logs-https-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cert = createTestCert(dir);
  const logFile = join(dir, "calls.ndjson");
  writeFileSync(
    join(dir, "gh-work"),
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  hasGhToken: "GH_TOKEN" in process.env,
  hasGithubToken: "GITHUB_TOKEN" in process.env,
}) + "\\n");
if (process.argv[2] === "auth" && process.argv[3] === "token") {
  process.stdout.write("tok_prlogs\\n");
  process.exit(0);
}
if (process.argv[2] === "run" && process.argv[3] === "view") {
  process.stderr.write("log not yet available: workflow run is still in progress\\n");
  process.exit(1);
}
process.stderr.write("unexpected CLI invocation\\n");
process.exit(1);
`,
    { mode: 0o755 },
  );
  const logText = "step line 1\nfailure detail\n";
  const storage = await startHttpsServer(cert, (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(logText);
  });
  t.after(() => storage.close());
  const api = await startHttpsServer(cert, (req, res) => {
    const reqUrl = req.url ?? "";
    if (reqUrl === `/repos/acme/app/actions/jobs/${actionsJobId}`) {
      sendJson(res, 200, actionsJob);
    } else if (reqUrl === `/repos/acme/app/check-runs/${actionsJobId}/annotations?per_page=100`) {
      sendJson(res, 200, []);
    } else if (reqUrl === `/repos/acme/app/actions/jobs/${actionsJobId}/steps/2/logs`) {
      res.writeHead(302, { Location: `${storage.baseUrl}/signed/log.txt?sig=ok` });
      res.end();
    } else {
      sendJson(res, 404, { message: `Unhandled ${reqUrl}` });
    }
  });
  t.after(() => api.close());

  const result = await runNodeAsync(
    [
      "--import",
      fileURLToPath(new URL("./fixtures/https-api-redirect.mjs", import.meta.url)),
      fileURLToPath(new URL("../skills/watch-pr/scripts/pr-logs.mjs", import.meta.url)),
      actionsJobUrl,
      "--json",
    ],
    {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env["PATH"] ?? ""}`,
        WATCH_PR_CONFIG: join(dir, "absent.json"),
        WATCH_PR_GH: "gh-work",
        WATCH_PR_TEST_API_BASE: api.baseUrl,
        NODE_EXTRA_CA_CERTS: cert.certPath,
        GH_TOKEN: "ambient_ignored",
        GITHUB_TOKEN: "ambient_ignored_2",
      },
    },
  );
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(prLogsJobAt(reportAt(parsePrLogsPayload(result.stdout).results, 0).jobs, 0).logTail, [
    "step line 1",
    "failure detail",
  ]);
  assert.equal(
    api.requests.find((request) => (request.url ?? "").endsWith("/steps/2/logs"))?.headers.authorization,
    "Bearer tok_prlogs",
  );
  assert.equal(storage.requests.length, 1);
  const storageReq = storage.requests[0];
  if (storageReq === undefined) {
    assert.fail("expected storage request");
  }
  assert.equal(storageReq.url, "/signed/log.txt?sig=ok");
  assert.equal(storageReq.headers.authorization, undefined);
  const cliCalls = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(parseFakeGhCall);
  assert.deepEqual(
    cliCalls.map(({ argv }) => argv).sort(compareStringArrays),
    [
      ["auth", "token", "--hostname", "github.com"],
      ["run", "view", "--repo", "github.com/acme/app", "--job", String(actionsJobId), "--log-failed"],
    ].sort(compareStringArrays),
  );
  assert.ok(cliCalls.every(({ hasGhToken, hasGithubToken }) => !hasGhToken && !hasGithubToken));
});

nodeTest("pr-logs preserves structured rate-limit details on HTTPS fallback step logs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pr-logs-https-ratelimit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cert = createTestCert(dir);
  writeFileSync(
    join(dir, "gh-work"),
    `#!${process.execPath}
if (process.argv[2] === "auth" && process.argv[3] === "token") {
  process.stdout.write("tok_ratelimit\\n");
  process.exit(0);
}
if (process.argv[2] === "run" && process.argv[3] === "view") {
  process.stderr.write("log not yet available: workflow run is still in progress\\n");
  process.exit(1);
}
process.stderr.write("unexpected CLI invocation\\n");
process.exit(1);
`,
    { mode: 0o755 },
  );
  const resetEpoch = Math.floor(Date.now() / 1000) + 120;
  const api = await startHttpsServer(cert, (req, res) => {
    const reqUrl = req.url ?? "";
    if (reqUrl === `/repos/acme/app/actions/jobs/${actionsJobId}`) {
      sendJson(res, 200, actionsJob);
    } else if (reqUrl === `/repos/acme/app/check-runs/${actionsJobId}/annotations?per_page=100`) {
      sendJson(res, 200, []);
    } else if (reqUrl === `/repos/acme/app/actions/jobs/${actionsJobId}/steps/2/logs`) {
      sendJson(
        res,
        403,
        { message: "API rate limit exceeded" },
        { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetEpoch) },
      );
    } else {
      sendJson(res, 404, { message: `Unhandled ${reqUrl}` });
    }
  });
  t.after(() => api.close());

  const result = await runNodeAsync(
    [
      "--import",
      fileURLToPath(new URL("./fixtures/https-api-redirect.mjs", import.meta.url)),
      fileURLToPath(new URL("../skills/watch-pr/scripts/pr-logs.mjs", import.meta.url)),
      actionsJobUrl,
      "--json",
    ],
    {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env["PATH"] ?? ""}`,
        WATCH_PR_CONFIG: join(dir, "absent.json"),
        WATCH_PR_GH: "gh-work",
        WATCH_PR_TEST_API_BASE: api.baseUrl,
        NODE_EXTRA_CA_CERTS: cert.certPath,
      },
    },
  );
  assert.equal(result.status, 7, result.stderr + result.stdout);
  const report = reportAt(parsePrLogsPayload(result.stdout).results, 0);
  assert.deepEqual(report.errors, [
    `GitHub primary rate limit; retry no earlier than ${new Date(resetEpoch * 1000).toISOString()}`,
  ]);
  assert.equal(
    report.errors.some((error) => error.includes("run view --job")),
    false,
  );
});

nodeTest("pr-logs preserves the original job log error string and never falls back to raw job logs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pr-logs-https-expired-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cert = createTestCert(dir);
  const logFile = join(dir, "calls.ndjson");
  writeFileSync(logFile, "");
  writeFileSync(
    join(dir, "gh-work"),
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv[2] === "auth" && process.argv[3] === "token") {
  process.stdout.write("tok_expired\\n");
  process.exit(0);
}
if (process.argv[2] === "run" && process.argv[3] === "view") {
  process.stderr.write("failed to get job log: expired\\n");
  process.exit(1);
}
process.stderr.write("unexpected CLI invocation\\n");
process.exit(1);
`,
    { mode: 0o755 },
  );
  const api = await startHttpsServer(cert, (req, res) => {
    const reqUrl = req.url ?? "";
    if (reqUrl === `/repos/acme/app/actions/jobs/${actionsJobId}`) {
      sendJson(res, 200, actionsJob);
    } else if (reqUrl === `/repos/acme/app/check-runs/${actionsJobId}/annotations?per_page=100`) {
      sendJson(res, 200, []);
    } else {
      sendJson(res, 404, { message: `Unhandled ${reqUrl}` });
    }
  });
  t.after(() => api.close());

  const result = await runNodeAsync(
    [
      "--import",
      fileURLToPath(new URL("./fixtures/https-api-redirect.mjs", import.meta.url)),
      fileURLToPath(new URL("../skills/watch-pr/scripts/pr-logs.mjs", import.meta.url)),
      actionsJobUrl,
    ],
    {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env["PATH"] ?? ""}`,
        WATCH_PR_CONFIG: join(dir, "absent.json"),
        WATCH_PR_GH: "gh-work",
        WATCH_PR_TEST_API_BASE: api.baseUrl,
        NODE_EXTRA_CA_CERTS: cert.certPath,
      },
    },
  );
  assert.equal(result.status, 7);
  assert.match(result.stdout, /Read failed: gh-work run view --job 15390650321: failed to get job log: expired/);
  assert.equal(
    api.requests.some((request) => (request.url ?? "").includes("/logs")),
    false,
  );
  assert.deepEqual(
    readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(parseStringArrayLine)
      .sort(compareStringArrays),
    [
      ["auth", "token", "--hostname", "github.com"],
      ["run", "view", "--repo", "github.com/acme/app", "--job", String(actionsJobId), "--log-failed"],
    ].sort(compareStringArrays),
  );
});

nodeTest("pr-logs reports failed annotation and log reads without double-formatting", async (t) => {
  const responses = fixture();
  const github = cliMap(responses, "gh-work");
  github[anno(actionsJobId)] = { code: 1, stderr: "annotation backend failed" };
  github[ghLogs] = { code: 1, stderr: "failed to get job log: expired" };
  const result = await run(t, "pr-logs.mjs", [actionsJobUrl, "--json"], responses);
  assert.equal(result.status, 7);
  const report = reportAt(parsePrLogsPayload(result.stdout).results, 0);
  assert.equal(report.errors.length, 2);
  assert.ok(
    report.errors.every((error) => typeof error === "string" && error.length > 0),
    JSON.stringify(report.errors),
  );
  assert.ok(
    report.errors.some((error) => error.includes("annotation backend failed")),
    JSON.stringify(report.errors),
  );
  assert.ok(
    report.errors.some((error) => error.includes("failed to get job log: expired")),
    JSON.stringify(report.errors),
  );
  assert.equal(
    report.errors.some((error) => error.includes("undefined")),
    false,
  );
});

nodeTest("pr-logs diagnoses a Depot workflow URL with --workflow instead of --run", async (t) => {
  const responses = fixture();
  const depot = cliMap(responses, "depot");
  const otherWorkflowId = "0workflow2";
  const otherAttemptId = "0otherattempt";
  const otherJob = depotJob("0otherjob", otherAttemptId, "lint");
  const status = structuredClone(responseData(responses, "depot", depotCommand("status", runId)));
  status["workflows"] = [
    { ...workflow, jobs: [jobs[0]] },
    { ...workflow, workflow_id: otherWorkflowId, name: "Other CI", jobs: [otherJob] },
  ];
  depot[depotCommand("status", runId)] = { data: status };
  const runDiagnosis = responseData(responses, "depot", depotCommand("diagnose", "--run", runId));
  runDiagnosis["representative_attempts"] = [
    {
      attempt_id: otherAttemptId,
      run_id: runId,
      error_message: "other workflow failed",
      relevant_lines: [{ content: "other failure" }],
    },
  ];
  requireRecord(requireArray(runDiagnosis["failure_groups"])[0])["omitted_representative_count"] = 1;
  const attemptDiagnosis = responseData(responses, "depot", depotCommand("diagnose", "--attempt", attemptId));
  depot[depotCommand("diagnose", "--workflow", workflowId)] = {
    data: {
      state: "focused_failure",
      representative_attempts: requireArray(attemptDiagnosis["representative_attempts"]),
    },
  };

  const result = await run(t, "pr-logs.mjs", [depotUrl, "--json"], responses);
  assert.equal(result.status, 0, result.stdout);
  const job = prLogsJobAt(reportAt(parsePrLogsPayload(result.stdout).results, 0).jobs, 0);
  assert.equal(job.omitted, undefined);
  assert.deepEqual(job.failedSteps, ["Run workspace tests"]);
  assert.deepEqual(job.logTail, ["start test", "assertion failed", "exit 1"]);
  assert.deepEqual(
    result.calls.filter(({ argv }) => argv[1] === "diagnose").map(({ key }) => key),
    [depotCommand("diagnose", "--workflow", workflowId)],
  );
});

nodeTest("pr-logs appends Depot truncation suffixes and exposes unavailable or truncated steps", async (t) => {
  const responses = fixture();
  const firstDiagnosis = responseData(responses, "depot", depotCommand("diagnose", "--attempt", attemptId));
  const firstAttempt = requireRecord(requireArray(firstDiagnosis["representative_attempts"])[0]);
  firstAttempt["relevant_lines"] = [
    { content: "clipped line", content_truncated: true, content_original_length: 5000 },
  ];
  firstAttempt["error_message"] = "test failed";
  firstAttempt["error_message_truncated"] = true;
  firstAttempt["error_message_original_length"] = 4000;
  const firstSteps = responseData(responses, "depot", depotCommand("steps", attemptId));
  firstSteps["truncated"] = true;
  const secondDiagnosis = responseData(responses, "depot", depotCommand("diagnose", "--attempt", attemptId2));
  const secondAttempt = requireRecord(requireArray(secondDiagnosis["representative_attempts"])[0]);
  secondAttempt["error_message"] = "long error";
  secondAttempt["error_message_truncated"] = true;
  secondAttempt["error_message_original_length"] = 2000;
  secondAttempt["relevant_lines"] = [];
  const secondSteps = responseData(responses, "depot", depotCommand("steps", attemptId2));
  secondSteps["available"] = false;
  secondSteps["steps"] = [];
  const args = [`${depotUrl}?job=${jobId}`, `${depotUrl}?job=${jobId2}`];

  const json = await run(t, "pr-logs.mjs", [...args, "--json"], responses);
  assert.equal(json.status, 0, json.stdout);
  const results = parsePrLogsPayload(json.stdout).results;
  const truncated = prLogsJobAt(reportAt(results, 0).jobs, 0);
  const unavailable = prLogsJobAt(reportAt(results, 1).jobs, 0);
  assert.deepEqual(truncated.logTail, ["clipped line (truncated from 5000 chars)"]);
  assert.equal(truncated.errorMessage, "test failed (truncated from 4000 chars)");
  assert.equal(truncated.stepsTruncated, true);
  assert.equal(truncated.stepsUnavailable, undefined);
  assert.deepEqual(unavailable.logTail, ["long error (truncated from 2000 chars)"]);
  assert.equal(unavailable.errorMessage, undefined);
  assert.equal(unavailable.stepsUnavailable, true);
  assert.equal(unavailable.stepsTruncated, undefined);

  const human = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(human.status, 0, human.stdout);
  assert.match(human.stdout, /^    clipped line \(truncated from 5000 chars\)$/m);
  assert.match(human.stdout, /^    Error: test failed \(truncated from 4000 chars\)$/m);
  assert.match(human.stdout, /^    long error \(truncated from 2000 chars\)$/m);
  assert.match(human.stdout, /^    Steps truncated: /m);
  assert.match(human.stdout, /^    Steps unavailable: /m);
});

nodeTest("pr-logs maps Depot gh/ repositories to GitHub and skips non-GitHub forges", async (t) => {
  const responses = fixture();
  const runShow = responseData(responses, "depot", depotCommand("run", "show", runId));
  runShow["repo"] = "et/acme/api";
  const otherForge = await run(t, "pr-logs.mjs", [depotRunUrl, "--json"], responses);
  assert.equal(otherForge.status, 0, otherForge.stdout);
  assert.ok(otherForge.calls.every(({ cli }) => cli === "depot"));
  assert.equal(reportAt(parsePrLogsPayload(otherForge.stdout).results, 0).jobs.length, 2);

  runShow["repo"] = "gh/acme/app";
  const githubForge = await run(t, "pr-logs.mjs", [depotRunUrl, "--json"], responses);
  assert.equal(githubForge.status, 0, githubForge.stdout);
  assert.ok(githubForge.calls.some(({ key }) => key === checkPath));
  assert.ok(githubForge.calls.some(({ key }) => key === anno(checkId)));
});

nodeTest("pr-logs accepts GitHub PR tab URLs", async (t) => {
  for (const suffix of ["/files", "/commits", "/checks"]) {
    const result = await run(t, "pr-logs.mjs", [`${browser}/pull/221${suffix}`, "--json"], fixture());
    assert.equal(result.status, 0, `${suffix}: ${result.stdout}`);
    assert.equal(parsePrLogsPayload(result.stdout).pr, `${browser}/pull/221`);
  }
});

nodeTest("pr-logs gives an explicit named check target precedence over its pull checks URL", async (t) => {
  const result = await run(
    t,
    "pr-logs.mjs",
    [`${browser}/pull/221/checks?check_run_id=${checkId}`, "--json"],
    fixture(),
  );
  assert.equal(result.status, 0, result.stdout);
  const payload = parsePrLogsPayload(result.stdout);
  assert.equal(payload.pr, "");
  assert.equal(payload.results.length, 1);
  const report = reportAt(payload.results, 0);
  assert.equal(report.name, "Depot CI / test (6)");
  assert.deepEqual(
    report.annotations.map(({ message }) => message),
    [annotation.message, "Second page"],
  );
  assert.ok(result.calls.some(({ key }) => key === `${base}/check-runs/${checkId}`));
  assert.equal(
    result.calls.some(
      ({ key }) =>
        key === "graphql" || key === checkPath || key.includes(`/commits/${sha}/`) || key.includes("/pulls/"),
    ),
    false,
  );
});

nodeTest("pr-logs records shared Depot diagnosis and check failures once across failed jobs", async (t) => {
  const responses = fixture();
  const depot = cliMap(responses, "depot");
  const github = cliMap(responses, "gh-work");
  const thirdAttemptId = "0attempt03";
  const thirdJob = depotJob("0depotjob3", thirdAttemptId, "lint");
  const status = structuredClone(responseData(responses, "depot", depotCommand("status", runId)));
  const workflowRecord = requireRecord(requireArray(status["workflows"])[0]);
  workflowRecord["jobs"] = [...requireArray(workflowRecord["jobs"]), thirdJob];
  depot[depotCommand("status", runId)] = { data: status };
  depot[depotCommand("steps", thirdAttemptId)] = {
    data: { attempt_id: thirdAttemptId, attempt_status: "failed", available: true, steps: [] },
  };
  depot[depotCommand("diagnose", "--attempt", thirdAttemptId)] = {
    data: {
      state: "focused_failure",
      representative_attempts: [
        { attempt_id: thirdAttemptId, run_id: runId, error_message: "third failure", relevant_lines: [] },
      ],
    },
  };
  depot[depotCommand("diagnose", "--run", runId)] = {
    code: 1,
    stderr: "failed to diagnose CI target: service unavailable",
  };
  github[checkPath] = { code: 1, stderr: "check runs unavailable" };

  const result = await run(t, "pr-logs.mjs", [depotRunUrl, "--json"], responses);
  assert.equal(result.status, 7, result.stdout);
  const report = reportAt(parsePrLogsPayload(result.stdout).results, 0);
  assert.equal(report.jobs.length, 3);
  assert.equal(report.errors.length, 2);
  assert.equal(report.errors.filter((error) => error.includes("service unavailable")).length, 1);
  assert.equal(report.errors.filter((error) => error.includes("check runs unavailable")).length, 1);
});

nodeTest("pr-logs strips ambient GitHub tokens before invoking Depot", async (t) => {
  const responses = fixture();
  responseData(responses, "depot", depotCommand("run", "show", runId))["repo"] = "et/acme/api";
  const result = await run(t, "pr-logs.mjs", [depotRunUrl, "--json"], responses, {
    subprocess: true,
    env: {
      GH_ENTERPRISE_TOKEN: "ambient-enterprise",
      GITHUB_ENTERPRISE_TOKEN: "ambient-enterprise-2",
    },
  });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  assert.ok(result.calls.some(({ cli }) => cli === "depot"));
});

nodeTest("depot status accepts JSON larger than Node's default execFile maxBuffer", async (t) => {
  const responses = fixture();
  responseData(responses, "depot", depotCommand("run", "show", runId))["repo"] = "et/acme/api";
  responseData(responses, "depot", depotCommand("status", runId))["padding"] = "x".repeat(1_100_000);
  const result = await run(t, "pr-logs.mjs", [depotRunUrl, "--json"], responses, { subprocess: true });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
});

nodeTest("pr-logs renders job annotations indented under the job with its ID and URL", async (t) => {
  const result = await run(t, "pr-logs.mjs", [depotJobUrl], fixture());
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^  Job: test \(shard=6\) \(failed\)$/m);
  assert.match(result.stdout, new RegExp(`^    Job ID: ${jobId}$`, "m"));
  assert.ok(result.stdout.includes(`    Job URL: ${depotUrl}?job=${jobId}&attempt=${attemptId}`));
  assert.match(result.stdout, /^    failure: tests\/server\.test\.ts:12 Expected 200, got 500$/m);
});

nodeTest("GitHub CLI text reads classify a missing log as a terminal HTTP 404", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pr-logs-text-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, "gh");
  writeFileSync(
    executable,
    `#!${process.execPath}
if (process.argv[2] === "auth") process.exit(1);
console.error("gh: Not Found (HTTP 404)");
process.exitCode = 1;
`,
    { mode: 0o755 },
  );
  const client = createGhClient(executable);
  t.after(() => client.close());
  await assert.rejects(client.text(`${base}/actions/jobs/${actionsJobId}/logs`), { status: 404, retryable: false });
});

nodeTest("watch-run uses Depot's parent run ID and keeps the native watcher exit codes", async (t) => {
  const failed = await run(t, "watch-run.mjs", ["--once", `${depotUrl}?job=${jobId}&attempt=${attemptId}`]);
  assert.equal(failed.status, 4, failed.stdout);
  assert.match(failed.stdout, /test \(shard=6\)/);
  assert.doesNotMatch(failed.stdout, /failed: verify/);
  assert.deepEqual(
    failed.calls.map(({ key }) => key),
    [depotCommand("workflow", "show", workflowId), depotCommand("status", runId)],
  );

  const responses = fixture();
  const depot = cliMap(responses, "depot");
  const running = { ...depotStatus, status: "running", workflows: [] };
  const finished = { ...depotStatus, status: "finished", workflows: [] };
  depot[depotCommand("status", runId)] = { sequence: [{ data: running }, { data: finished }] };
  const pending = await run(t, "watch-run.mjs", ["--once", depotRunUrl], responses);
  assert.equal(pending.status, 8, pending.stdout);
  assert.match(pending.stdout, /^PENDING:/);
  const polled = await run(t, "watch-run.mjs", [depotRunUrl, "--interval", "1"], responses, { clock: true });
  assert.equal(polled.status, 0, polled.stdout);
  assert.match(polled.stdout, /^PASSED$/m);
  assert.deepEqual(polled.sleeps, [10_000]);
  assert.equal(polled.calls.filter(({ key }) => key === depotCommand("run", "show", runId)).length, 1);
});

nodeTest("watch-run matches Workflow / Job targets on a Depot run URL", async (t) => {
  const responses = fixture();
  const depot = cliMap(responses, "depot");
  const key = depotCommand("status", runId);
  const finished = { ...workflow, status: "finished", jobs: [{ ...jobs[0], status: "finished" }] };
  const args = ["--once", depotRunUrl, "--until-job", "Depot CI / test (shard=6)"];
  depot[key] = { data: { ...depotStatus, status: "finished", workflows: [finished] } };
  const passed = await run(t, "watch-run.mjs", args, responses);
  assert.equal(passed.status, 0, passed.stdout);
  assert.match(passed.stdout, /^PASSED\n/);
  assert.match(passed.stdout, /^workflow: Depot CI \(completed\/success\)$/m);

  const downstream = {
    workflow_id: "0deploy000",
    name: "Deploy",
    status: "running",
    jobs: [{ ...jobs[0], job_id: "0deployjob", status: "waiting" }],
  };
  depot[key] = { data: { ...depotStatus, status: "running", workflows: [finished, downstream] } };
  const settled = await run(t, "watch-run.mjs", args, responses);
  assert.equal(settled.status, 0, settled.stdout);
  assert.match(settled.stdout, /^SETTLED: 1 target job passed/);
});

nodeTest("watch-run uses the global Depot timeout until the run identifies a repository", async (t) => {
  const responses = fixture();
  const depot = cliMap(responses, "depot");
  depot[depotCommand("status", runId)] = { data: { ...depotStatus, status: "running", workflows: [] } };
  const settings = { "*": { timeoutSeconds: 110 }, "acme/app": { timeoutSeconds: 47 } };
  const scoped = await run(t, "watch-run.mjs", [depotRunUrl], responses, { clock: true, settings });
  assert.equal(scoped.status, 8, scoped.stdout);
  assert.match(scoped.stdout, /^TIMEOUT: timed out after 47 s/m);
  delete responseData(responses, "depot", depotCommand("run", "show", runId))["repo"];
  const global = await run(t, "watch-run.mjs", [depotRunUrl], responses, { clock: true, settings });
  assert.equal(global.status, 8, global.stdout);
  assert.match(global.stdout, /^TIMEOUT: timed out after 110 s/m);
});
