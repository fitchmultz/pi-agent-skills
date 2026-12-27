import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { realDelay, runWithHarness } from "../test-support/watch-pr-harness.mjs";
const { createGhClient } = await import("../skills/watch-pr/scripts/gh-client.mjs");
const { runPrLogs } = await import("../skills/watch-pr/scripts/pr-logs.mjs");
const { runWatchRun } = await import("../skills/watch-pr/scripts/watch-run.mjs");

const scripts = new URL("../skills/watch-pr/scripts/", import.meta.url);
const fake = readFileSync(new URL("./fixtures/pr-logs-cli.mjs.tmpl", import.meta.url), "utf8");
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

const depotCommand = (...args) => ["ci", ...args, "--org", org, "--output", "json"].join(" ");
const anno = (id) => `${base}/check-runs/${id}/annotations?per_page=100`;
const checkPath = `${base}/commits/${sha}/check-runs?per_page=100`;
const ghLogs = `run view --repo github.com/acme/app --job ${actionsJobId} --log-failed`;
const metadata = {
  run_id: runId,
  repo: "acme/app",
  sha: "5aed318a8c17435f5979266a20f462d5afebcc321",
  head_sha: sha,
  status: "failed",
  trigger: "pull_request",
};
const workflow = { workflow_id: workflowId, workflow_path: "ci.yml", name: "Depot CI", status: "failed" };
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
const actionsJob = {
  id: actionsJobId,
  name: "test",
  run_id: actionsRun.id,
  status: "completed",
  conclusion: "failure",
  html_url: actionsJobUrl,
  check_run_url: `https://api.github.com/${base}/check-runs/${actionsJobId}`,
  steps: [
    { number: 1, name: "Check out", status: "completed", conclusion: "success" },
    { number: 2, name: "Run tests", status: "completed", conclusion: "failure" },
  ],
};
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

async function startHttpsServer(certBundle, handler) {
  const requests = [];
  const server = https.createServer({ key: certBundle.key, cert: certBundle.cert }, (req, res) => {
    requests.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    handler(req, res, requests);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `https://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function runNodeAsync(args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function fixture() {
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
      representative_attempts: [attemptId, attemptId2].flatMap(
        (id) => depot[depotCommand("diagnose", "--attempt", id)].data.representative_attempts,
      ),
    },
  };
  return { "gh-work": gh, "gh-personal": gh, depot };
}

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
        PATH: `${dir}:${process.env.PATH}`,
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
      calls: readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse),
      sleeps: readFileSync(sleepLog, "utf8").split("\n").filter(Boolean).map(Number),
    };
  }

  const calls = [];
  const allowedClis = new Set(Object.keys(responses));
  const cliHandler = {
    accept(command) {
      const cli = command.split("/").at(-1);
      return allowedClis.has(cli);
    },
    async invoke(command, argv, options) {
      const cli = command.split("/").at(-1);
      if (argv[0] === "auth") return { code: 1, stdout: "", stderr: "" };
      const childEnv = options?.env ?? {};
      if (cli !== "depot" && ("GH_TOKEN" in childEnv || "GITHUB_TOKEN" in childEnv)) {
        throw new Error("Unexpected ambient GitHub credentials");
      }
      const key =
        cli === "depot"
          ? argv.join(" ")
          : argv[0] === "api"
            ? argv[argv[1] === "--allow-escape-sequences" ? 2 : 1]
            : argv.join(" ");
      const call = { cli, key, argv };
      const prior = calls.filter((entry) => entry.cli === cli && entry.key === key && !entry.finished).length;
      calls.push(call);
      const response = responses[cli]?.[key];
      if (!response) {
        return { code: 1, stdout: "", stderr: `Unexpected ${cli} invocation: ${key}\n` };
      }
      const outcome = response.sequence?.[prior] ?? response;
      if (outcome.delayMs) {
        await realDelay(outcome.delayMs);
        calls.push({ ...call, finished: true });
      }
      const stderr = outcome.stderr ? `${outcome.stderr}\n` : "";
      if (outcome.code) return { code: outcome.code, stdout: "", stderr };
      let stdout = "";
      if (argv.includes("--include")) {
        for (const page of outcome.pages ?? [outcome.data]) {
          stdout += `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(page)}\n`;
        }
      } else {
        stdout = outcome.text ?? JSON.stringify(outcome.data);
      }
      return { code: 0, stdout, stderr };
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

test("pr-logs selects failed checks on the PR head and prints bounded evidence and exact rerun arguments", async (t) => {
  const { status, stdout, stderr, calls } = await run(
    t,
    "pr-logs.mjs",
    ["221", "--repo", "acme/app", "--max-lines", "2", "--json"],
    fixture(),
    { subprocess: true },
  );
  assert.equal(status, 0, `${stderr}\n${stdout}`);
  const payload = JSON.parse(stdout);
  assert.equal(payload.head, sha);
  const reads = calls.filter(({ key }) => key === "graphql");
  assert.equal(reads.length, 1);
  const query = reads[0].argv.find((arg) => arg.startsWith("query="));
  assert.match(query, /pullRequest\(number:\$number\)\{\s*headRefOid\b/);
  assert.match(query, /\bheadRefName\b/);
  assert.match(query, /\bheadRepository\{nameWithOwner\}/);
  assert.match(query, /\bbaseRefName\b/);
  assert.equal(payload.pr, `${browser}/pull/221`);
  const [depot, verify, actions] = payload.results;
  assert.equal(payload.results.length, 3);
  assert.equal(depot.name, "Depot CI / test (6)");
  assert.equal(depot.runId, runId);
  assert.deepEqual(
    depot.annotations.map(({ message }) => message),
    [annotation.message, "Second page"],
  );
  assert.deepEqual(depot.jobs[0].failedSteps, ["Run workspace tests"]);
  assert.deepEqual(depot.jobs[0].logTail, ["assertion failed", "exit 1"]);
  assert.deepEqual(depot.rerunCommands, [["depot", "ci", "retry", runId, "--org", org, "--job", jobId]]);
  assert.deepEqual(verify.rerunCommands, [["depot", "ci", "retry", runId, "--org", org, "--job", jobId2]]);
  assert.deepEqual(verify.jobs[0].failedSteps, ["Run workspace tests"]);
  assert.deepEqual(actions.jobs[0].failedSteps, ["Run tests"]);
  assert.deepEqual(actions.jobs[0].logTail, ["test\tRun tests\tfailure one", "test\tRun tests\tfailure two"]);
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
});

test("pr-logs reads a failing job only for its own PR when two PRs share a head commit", async (t) => {
  const responses = fixture();
  const github = responses["gh-work"];
  const passedUrl = `${browser}/actions/runs/${actionsRun.id - 1}`;
  const passedJobUrl = `${passedUrl}/job/${actionsJobId - 1}`;
  github[`${base}/actions/runs?head_sha=${sha}&per_page=100`].data.workflow_runs = [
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
  github[checkPath].data.check_runs = [
    failedActions,
    check(actionsJobId - 1, "test", "github-actions", 419, passedJobUrl, passedJobUrl, "success"),
  ];

  const failed = await run(t, "pr-logs.mjs", ["222", "--repo", "acme/app", "--json"], responses);
  assert.equal(failed.status, 0, failed.stdout);
  assert.deepEqual(
    JSON.parse(failed.stdout).results.map(({ runId }) => runId),
    [String(actionsRun.id)],
  );
  assert.ok(failed.calls.some(({ key }) => key === ghLogs));

  const passed = await run(t, "pr-logs.mjs", ["221", "--repo", "acme/app", "--json"], responses);
  assert.equal(passed.status, 0, passed.stdout);
  assert.deepEqual(JSON.parse(passed.stdout).results, []);
  assert.ok(
    !passed.calls.some(({ key }) => [ghLogs, anno(actionsJobId), `${base}/actions/jobs/${actionsJobId}`].includes(key)),
  );
});

test("pr-logs resolves check, workflow, and dispatch run URLs and keeps other reports when a log read fails", async (t) => {
  const responses = fixture();
  responses["gh-personal"][ghLogs] = { code: 1, stderr: "failed to get job log: expired" };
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
      .sort(),
    [depotCommand("diagnose", "--attempt", attemptId), depotCommand("diagnose", "--run", runId)].sort(),
  );
});

test("pr-logs reads attempt details for an ungrouped Depot job absent from run diagnosis", async (t) => {
  const responses = fixture();
  const depot = responses.depot;
  const diagnosis = depot[depotCommand("diagnose", "--run", runId)].data;
  diagnosis.representative_attempts = diagnosis.representative_attempts.slice(0, 1);
  depot[depotCommand("steps", attemptId2)].data.steps[0].name = "Verify workspace";
  depot[depotCommand("diagnose", "--attempt", attemptId2)].data.representative_attempts[0].relevant_lines = [
    { content: "Verify failed after a dependency failed" },
  ];

  const result = await run(t, "pr-logs.mjs", [depotRunUrl, "--json"], responses);
  assert.equal(result.status, 0, result.stdout);
  const verify = JSON.parse(result.stdout).results[0].jobs.find(({ id }) => id === jobId2);
  assert.equal(verify.name, "verify");
  assert.equal(verify.omitted, undefined);
  assert.deepEqual(verify.failedSteps, ["Verify workspace"]);
  assert.deepEqual(verify.logTail, ["Verify failed after a dependency failed"]);
  assert.deepEqual(
    result.calls.filter(({ argv }) => argv[1] === "diagnose").map(({ key }) => key),
    [depotCommand("diagnose", "--run", runId), depotCommand("diagnose", "--attempt", attemptId2)],
  );
});

test("pr-logs calls Depot once for grouped jobs across workflows and reads only the representative steps", async (t) => {
  const responses = fixture();
  const otherId = "0workflow2";
  const otherUrl = `https://depot.dev/orgs/${org}/workflows/${otherId}`;
  const shards = Array.from({ length: 12 }, (_, i) => depotJob(`shard${i}`, `attempt${i}`, `test (shard=${i})`));
  const cancelled = {
    ...jobs[1],
    status: "cancelled",
    attempts: [{ ...jobs[1].attempts[0], status: "cancelled" }],
  };
  const other = { ...workflow, workflow_id: otherId, jobs: shards };
  const github = responses["gh-work"];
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
  github[checkPath].data.check_runs = [depotCheck, { ...secondCheck, conclusion: "cancelled" }, ...shardChecks];
  github[`${base}/actions/runs?head_sha=${sha}&per_page=100`].data.workflow_runs = [];
  responses.depot[depotCommand("workflow", "show", otherId)] = { data: { run: metadata, workflow: other } };
  responses.depot[depotCommand("status", runId)].data.workflows = [{ ...workflow, jobs: [jobs[0], cancelled] }, other];
  const diagnosis = responses.depot[depotCommand("diagnose", "--run", runId)].data;
  diagnosis.representative_attempts = diagnosis.representative_attempts.slice(0, 1);
  diagnosis.failure_groups[0].omitted_representative_count = shards.length;

  const grouped = await run(t, "pr-logs.mjs", ["221", "--repo", "acme/app", "--json"], responses);
  assert.equal(grouped.status, 0, grouped.stdout);
  const results = JSON.parse(grouped.stdout).results;
  assert.deepEqual(
    results.map((report) => report.name),
    [depotCheck.name, ...shardChecks.map((item) => item.name)],
  );
  assert.deepEqual(results[0].jobs[0].failedSteps, ["Run workspace tests"]);
  assert.deepEqual(results[0].jobs[0].logTail, ["start test", "assertion failed", "exit 1"]);
  assert.ok(results.slice(1).every((report) => report.jobs[0].omitted && !report.jobs[0].logTail.length));
  assert.deepEqual(
    grouped.calls.filter(({ argv }) => ["diagnose", "steps"].includes(argv[1])).map(({ key }) => key),
    [depotCommand("diagnose", "--run", runId), depotCommand("steps", attemptId)],
  );

  github[checkPath].data.check_runs = [{ ...secondCheck, conclusion: "cancelled" }];
  const onlyCancelled = await run(t, "pr-logs.mjs", ["221", "--repo", "acme/app", "--json"], responses);
  assert.equal(onlyCancelled.status, 0, onlyCancelled.stdout);
  const [report] = JSON.parse(onlyCancelled.stdout).results;
  assert.equal(report.jobs[0].status, "cancelled");
  assert.ok(!onlyCancelled.calls.some(({ argv }) => ["diagnose", "steps"].includes(argv[1])));
});

test("pr-logs falls back to numbered step logs or the job log while a run is in progress", async (t) => {
  const responses = fixture();
  const github = responses["gh-work"];
  const jobPath = `${base}/actions/jobs/${actionsJobId}`;
  const { steps } = actionsJob;
  github[ghLogs] = { code: 1, stderr: "log not yet available: workflow run is still in progress" };
  github[jobPath] = { data: { ...actionsJob, steps: [...steps, { ...steps[1], number: 3 }] } };
  github[`${jobPath}/steps/2/logs`] = { text: "first line\nsecond line\n" };
  github[`${jobPath}/steps/3/logs`] = { text: "third line\n" };
  const args = [actionsJobUrl, "--max-lines", "2", "--json"];
  const numbered = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(numbered.status, 0, numbered.stdout);
  assert.deepEqual(JSON.parse(numbered.stdout).results[0].jobs[0].logTail, ["second line", "third line"]);
  assert.deepEqual(
    numbered.calls
      .filter(({ argv }) => argv[1] === "--allow-escape-sequences")
      .map(({ key }) => key)
      .sort(),
    [`${jobPath}/steps/2/logs`, `${jobPath}/steps/3/logs`],
  );

  github[jobPath] = { data: { ...actionsJob, steps: [{ ...steps[1], number: null }] } };
  github[`${jobPath}/logs`] = { text: "setup\nfailure\nfinal line\n" };
  const unnumbered = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(unnumbered.status, 0, unnumbered.stdout);
  assert.deepEqual(JSON.parse(unnumbered.stdout).results[0].jobs[0].logTail, ["failure", "final line"]);
  assert.deepEqual(
    unnumbered.calls.filter(({ argv }) => argv[1] === "--allow-escape-sequences").map(({ key }) => key),
    [`${jobPath}/logs`],
  );

  github[ghLogs] = { code: 1, stderr: "failed to get job log: not available" };
  github[jobPath] = { data: actionsJob };
  github[`${jobPath}/steps/2/logs`] = { text: "not available fallback\n" };
  const notAvailable = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(notAvailable.status, 0, notAvailable.stdout);
  assert.deepEqual(JSON.parse(notAvailable.stdout).results[0].jobs[0].logTail, ["not available fallback"]);

  github[ghLogs] = { code: 1, stderr: "failed to get run log: log not found" };
  github[`${jobPath}/steps/2/logs`] = { text: "log not found fallback\n" };
  const logNotFound = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(logNotFound.status, 0, logNotFound.stdout);
  assert.deepEqual(JSON.parse(logNotFound.stdout).results[0].jobs[0].logTail, ["log not found fallback"]);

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
  assert.deepEqual(JSON.parse(notFound.stdout).results[0].jobs[0].logTail, ["404 fallback"]);

  github[ghLogs] = {
    code: 1,
    stderr: "HTTP 404: Not Found (https://api.github.com/repos/acme/forbidden/actions/runs/12340345/logs) expired",
  };
  github[`${jobPath}/steps/2/logs`] = { text: "404 expired auth-url fallback\n" };
  const notFoundExpired = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(notFoundExpired.status, 0, notFoundExpired.stdout);
  assert.deepEqual(JSON.parse(notFoundExpired.stdout).results[0].jobs[0].logTail, ["404 expired auth-url fallback"]);

  github[ghLogs] = {
    code: 1,
    stderr:
      "failed to get job log: not available (https://api.github.com/repos/acme/unauthorized/actions/runs/1234/logs)",
  };
  github[`${jobPath}/steps/2/logs`] = { text: "url-scrubbed fallback\n" };
  const urlScrubbed = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(urlScrubbed.status, 0, urlScrubbed.stdout);
  assert.deepEqual(JSON.parse(urlScrubbed.stdout).results[0].jobs[0].logTail, ["url-scrubbed fallback"]);

  github[jobPath] = { data: { ...actionsJob, steps: [{ ...steps[1], number: null }] } };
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
  assert.ok(JSON.parse(forbidden.stdout).results[0].errors.some((error) => error.includes("HTTP 403")));
  assert.equal(
    forbidden.calls.some(({ argv }) => argv[1] === "--allow-escape-sequences"),
    false,
  );

  github[ghLogs] = { code: 1, stderr: "HTTP 403 rate limit exceeded" };
  const rateLimited = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(rateLimited.status, 7, rateLimited.stdout);
  assert.match(
    JSON.parse(rateLimited.stdout).results[0].errors[0],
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
    JSON.parse(samlUrlRateLimited.stdout).results[0].errors[0],
    /^GitHub primary rate limit; retry no earlier than \d{4}-\d{2}-\d{2}T/,
  );

  github[ghLogs] = { code: 1, stderr: "gh: You have exceeded a secondary rate limit (HTTP 403)" };
  const secondaryLimited = await run(t, "pr-logs.mjs", args, responses);
  assert.equal(secondaryLimited.status, 7, secondaryLimited.stdout);
  assert.match(
    JSON.parse(secondaryLimited.stdout).results[0].errors[0],
    /^GitHub secondary rate limit; retry no earlier than \d{4}-\d{2}-\d{2}T/,
  );
  assert.equal(
    secondaryLimited.calls.some(({ argv }) => argv[1] === "--allow-escape-sequences"),
    false,
  );
});

test("pr-logs keeps log tails scoped to failed steps via run view --log-failed even with noisy trailing cleanup", async (t) => {
  const responses = fixture();
  const github = responses["gh-work"];
  const cleanup = Array.from({ length: 25 }, (_, i) => `test\tPost Run tests\tcleanup line ${i + 1}`).join("\n");
  github[`${base}/actions/jobs/${actionsJobId}/logs`] = {
    text: `test\tRun tests\tfailure detail\n${cleanup}\n`,
  };
  github[ghLogs] = { text: "test\tRun tests\tfailure detail\n" };
  const result = await run(t, "pr-logs.mjs", [actionsJobUrl, "--json"], responses);
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).results[0].jobs[0].logTail, ["test\tRun tests\tfailure detail"]);
  assert.equal(
    result.calls.some(({ key }) => key === `${base}/actions/jobs/${actionsJobId}/logs`),
    false,
  );
});

test("pr-logs shares the job concurrency bound across two run URLs and preserves report order", async (t) => {
  const responses = fixture();
  const github = responses["gh-work"];
  const runIds = [actionsRun.id, actionsRun.id + 1];
  const names = runIds.map((runId, runIndex) => {
    const path = `${base}/actions/runs/${runId}`;
    const jobs = Array.from({ length: 6 }, (_, i) => ({
      ...actionsJob,
      run_id: runId,
      id: actionsJobId + runIndex * 6 + i,
      name: `run ${runIndex} (shard=${i})`,
    }));
    github[path] = { data: { ...actionsRun, id: runId } };
    github[`${path}/jobs?per_page=100`] = { data: { jobs } };
    for (const [i, job] of jobs.entries()) {
      github[anno(job.id)] = { data: [] };
      github[ghLogs.replace(String(actionsJobId), String(job.id))] = { text: job.name, delayMs: 60 - 3 * i };
    }
    return jobs.map(({ name }) => [name, name]);
  });
  const result = await run(
    t,
    "pr-logs.mjs",
    [...runIds.map((id) => `${browser}/actions/runs/${id}`), "--json"],
    responses,
  );
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(
    JSON.parse(result.stdout).results.map(({ jobs }) => jobs.map(({ name, logTail }) => [name, logTail[0]])),
    names,
  );
  let active = 0;
  let peak = 0;
  for (const call of result.calls.filter(({ key }) => key.startsWith("run view "))) {
    active += call.finished ? -1 : 1;
    peak = Math.max(active, peak);
  }
  assert.equal(active, 0);
  assert.ok(peak > 1 && peak <= 6, `peak log reads: ${peak}`);
});

test("pr-logs shares the job concurrency bound across multiple Depot run URLs", async (t) => {
  const responses = fixture();
  const { depot } = responses;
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
          attempt_id: job.attempts[0].attempt_id,
          run_id: id,
          error_message: "failed",
          relevant_lines: [{ content: job.job_display_name, line_number: 1 }],
        })),
      },
    };
    for (const job of runJobs) {
      const attId = job.attempts[0].attempt_id;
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
    active += call.finished ? -1 : 1;
    peak = Math.max(active, peak);
  }
  assert.equal(active, 0);
  assert.ok(peak > 1 && peak <= 6, `peak depot step reads: ${peak}`);
});

test("pr-logs keeps concurrency 6 when targets mix a job URL with a run URL", async (t) => {
  const responses = fixture();
  const github = responses["gh-work"];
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
    active += call.finished ? -1 : 1;
    peak = Math.max(active, peak);
  }
  assert.equal(active, 0);
  assert.ok(peak > 1 && peak <= 6, `peak log reads: ${peak}`);
});

test("pr-logs deduplicates annotations by check ID and Action run metadata by repo and run ID", async (t) => {
  const responses = fixture();
  const github = responses["gh-work"];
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

test("pr-logs fallback step logs use authenticated HTTPS and drop auth on cross-origin redirects", async (t) => {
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
    if (req.url === `/repos/acme/app/actions/jobs/${actionsJobId}`) {
      sendJson(res, 200, actionsJob);
    } else if (req.url === `/repos/acme/app/check-runs/${actionsJobId}/annotations?per_page=100`) {
      sendJson(res, 200, []);
    } else if (req.url === `/repos/acme/app/actions/jobs/${actionsJobId}/steps/2/logs`) {
      res.writeHead(302, { Location: `${storage.baseUrl}/signed/log.txt?sig=ok` });
      res.end();
    } else {
      sendJson(res, 404, { message: `Unhandled ${req.url}` });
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
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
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
  assert.deepEqual(JSON.parse(result.stdout).results[0].jobs[0].logTail, ["step line 1", "failure detail"]);
  assert.equal(
    api.requests.find((request) => request.url.endsWith("/steps/2/logs")).headers.authorization,
    "Bearer tok_prlogs",
  );
  assert.equal(storage.requests.length, 1);
  assert.equal(storage.requests[0].url, "/signed/log.txt?sig=ok");
  assert.equal(storage.requests[0].headers.authorization, undefined);
  const cliCalls = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  assert.deepEqual(
    cliCalls.map(({ argv }) => argv).sort(),
    [
      ["auth", "token", "--hostname", "github.com"],
      ["run", "view", "--repo", "github.com/acme/app", "--job", String(actionsJobId), "--log-failed"],
    ].sort(),
  );
  assert.ok(cliCalls.every(({ hasGhToken, hasGithubToken }) => !hasGhToken && !hasGithubToken));
});

test("pr-logs preserves structured rate-limit details on HTTPS fallback step logs", async (t) => {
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
    if (req.url === `/repos/acme/app/actions/jobs/${actionsJobId}`) {
      sendJson(res, 200, actionsJob);
    } else if (req.url === `/repos/acme/app/check-runs/${actionsJobId}/annotations?per_page=100`) {
      sendJson(res, 200, []);
    } else if (req.url === `/repos/acme/app/actions/jobs/${actionsJobId}/steps/2/logs`) {
      sendJson(
        res,
        403,
        { message: "API rate limit exceeded" },
        { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetEpoch) },
      );
    } else {
      sendJson(res, 404, { message: `Unhandled ${req.url}` });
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
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        WATCH_PR_CONFIG: join(dir, "absent.json"),
        WATCH_PR_GH: "gh-work",
        WATCH_PR_TEST_API_BASE: api.baseUrl,
        NODE_EXTRA_CA_CERTS: cert.certPath,
      },
    },
  );
  assert.equal(result.status, 7, result.stderr + result.stdout);
  const [report] = JSON.parse(result.stdout).results;
  assert.deepEqual(report.errors, [
    `GitHub primary rate limit; retry no earlier than ${new Date(resetEpoch * 1000).toISOString()}`,
  ]);
  assert.equal(
    report.errors.some((error) => error.includes("run view --job")),
    false,
  );
});

test("pr-logs preserves the original job log error string and never falls back to raw job logs", async (t) => {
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
    if (req.url === `/repos/acme/app/actions/jobs/${actionsJobId}`) {
      sendJson(res, 200, actionsJob);
    } else if (req.url === `/repos/acme/app/check-runs/${actionsJobId}/annotations?per_page=100`) {
      sendJson(res, 200, []);
    } else {
      sendJson(res, 404, { message: `Unhandled ${req.url}` });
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
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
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
    api.requests.some((request) => request.url.includes("/logs")),
    false,
  );
  assert.deepEqual(
    readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse).sort(),
    [
      ["auth", "token", "--hostname", "github.com"],
      ["run", "view", "--repo", "github.com/acme/app", "--job", String(actionsJobId), "--log-failed"],
    ].sort(),
  );
});

test("pr-logs reports failed annotation and log reads without double-formatting", async (t) => {
  const responses = fixture();
  const github = responses["gh-work"];
  github[anno(actionsJobId)] = { code: 1, stderr: "annotation backend failed" };
  github[ghLogs] = { code: 1, stderr: "failed to get job log: expired" };
  const result = await run(t, "pr-logs.mjs", [actionsJobUrl, "--json"], responses);
  assert.equal(result.status, 7);
  const [report] = JSON.parse(result.stdout).results;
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

test("GitHub CLI text reads classify a missing log as a terminal HTTP 404", async (t) => {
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

test("watch-run uses Depot's parent run ID and keeps the native watcher exit codes", async (t) => {
  const failed = await run(t, "watch-run.mjs", ["--once", `${depotUrl}?job=${jobId}&attempt=${attemptId}`]);
  assert.equal(failed.status, 4, failed.stdout);
  assert.match(failed.stdout, /test \(shard=6\)/);
  assert.doesNotMatch(failed.stdout, /failed: verify/);
  assert.deepEqual(
    failed.calls.map(({ key }) => key),
    [depotCommand("workflow", "show", workflowId), depotCommand("status", runId)],
  );

  const responses = fixture();
  const running = { ...depotStatus, status: "running", workflows: [] };
  const finished = { ...depotStatus, status: "finished", workflows: [] };
  responses.depot[depotCommand("status", runId)] = { sequence: [{ data: running }, { data: finished }] };
  const pending = await run(t, "watch-run.mjs", ["--once", depotRunUrl], responses);
  assert.equal(pending.status, 8, pending.stdout);
  assert.match(pending.stdout, /^PENDING:/);
  const polled = await run(t, "watch-run.mjs", [depotRunUrl, "--interval", "1"], responses, { clock: true });
  assert.equal(polled.status, 0, polled.stdout);
  assert.match(polled.stdout, /^PASSED$/m);
  assert.deepEqual(polled.sleeps, [10_000]);
  assert.equal(polled.calls.filter(({ key }) => key === depotCommand("run", "show", runId)).length, 1);
});

test("watch-run matches Workflow / Job targets on a Depot run URL", async (t) => {
  const responses = fixture();
  const key = depotCommand("status", runId);
  const finished = { ...workflow, status: "finished", jobs: [{ ...jobs[0], status: "finished" }] };
  const args = ["--once", depotRunUrl, "--until-job", "Depot CI / test (shard=6)"];
  responses.depot[key] = { data: { ...depotStatus, status: "finished", workflows: [finished] } };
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
  responses.depot[key] = { data: { ...depotStatus, status: "running", workflows: [finished, downstream] } };
  const settled = await run(t, "watch-run.mjs", args, responses);
  assert.equal(settled.status, 0, settled.stdout);
  assert.match(settled.stdout, /^SETTLED: 1 target job passed/);
});

test("watch-run uses the global Depot timeout until the run identifies a repository", async (t) => {
  const responses = fixture();
  responses.depot[depotCommand("status", runId)] = { data: { ...depotStatus, status: "running", workflows: [] } };
  const settings = { "*": { timeoutSeconds: 110 }, "acme/app": { timeoutSeconds: 47 } };
  const scoped = await run(t, "watch-run.mjs", [depotRunUrl], responses, { clock: true, settings });
  assert.equal(scoped.status, 8, scoped.stdout);
  assert.match(scoped.stdout, /^TIMEOUT: timed out after 47 s/m);
  delete responses.depot[depotCommand("run", "show", runId)].data.repo;
  const global = await run(t, "watch-run.mjs", [depotRunUrl], responses, { clock: true, settings });
  assert.equal(global.status, 8, global.stdout);
  assert.match(global.stdout, /^TIMEOUT: timed out after 110 s/m);
});
