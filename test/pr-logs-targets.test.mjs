import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  actionsJob,
  actionsJobId,
  actionsJobUrl,
  actionsRun,
  actionsUrl,
  anno,
  annotation,
  assertReadConcurrency,
  at,
  attemptId,
  base,
  browser,
  check,
  checkId,
  checkPath,
  depotCommand,
  depotJobUrl,
  depotRunUrl,
  depotUrl,
  failedActions,
  fixture,
  ghLogs,
  jobId,
  jobId2,
  org,
  parsePrLogsPayload,
  responseData,
  run,
  runExecutable,
  runId,
  sha,
  workflowId,
} from "./fixtures/pr-logs.mjs";

nodeTest(
  "pr-logs selects failed checks on the PR head and prints bounded evidence and exact rerun arguments",
  async () => {
    const { status, stdout, stderr, calls } = await runExecutable([
      "221",
      "--repo",
      "acme/app",
      "--max-lines",
      "2",
      "--json",
    ]);
    assert.equal(status, 0, `${stderr}\n${stdout}`);
    const payload = parsePrLogsPayload(stdout);
    assert.equal(payload.head, sha);
    assert.equal(payload.pr, `${browser}/pull/221`);
    const depot = at(payload.results);
    const verify = at(payload.results, 1);
    const actions = at(payload.results, 2);
    assert.equal(payload.results.length, 3);
    assert.equal(depot.name, "Depot CI / test (6)");
    assert.equal(depot.runId, runId);
    assert.deepEqual(
      depot.annotations.map((item) => item["message"]),
      [annotation.message, "Second page"],
    );
    assert.deepEqual(at(depot.jobs).failedSteps, ["Run workspace tests"]);
    assert.deepEqual(at(depot.jobs).logTail, ["assertion failed", "exit 1"]);
    assert.deepEqual(depot.rerunCommands, [["depot", "ci", "retry", runId, "--org", org, "--job", jobId]]);
    assert.deepEqual(verify.rerunCommands, [["depot", "ci", "retry", runId, "--org", org, "--job", jobId2]]);
    assert.deepEqual(at(verify.jobs).failedSteps, ["Run workspace tests"]);
    assert.deepEqual(at(actions.jobs).failedSteps, ["Run tests"]);
    assert.deepEqual(at(actions.jobs).logTail, ["test\tRun tests\tfailure one", "test\tRun tests\tfailure two"]);
    assert.deepEqual(actions.rerunCommands, [
      ["gh-work", "run", "rerun", String(actionsRun.id), "--failed", "--repo", "github.com/acme/app"],
    ]);
    assert.ok(calls.every(({ cli }) => cli === "gh-work" || cli === "depot"));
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

nodeTest("pr-logs reads a failing job only for its own PR when two PRs share a head commit", async () => {
  const responses = fixture();
  const passedUrl = `${browser}/actions/runs/${actionsRun.id - 1}`;
  const passedJobUrl = `${passedUrl}/job/${actionsJobId - 1}`;
  responseData(responses["gh-work"], `${base}/actions/runs?head_sha=${sha}&per_page=100`)["workflow_runs"] = [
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
  responseData(responses["gh-work"], checkPath)["check_runs"] = [
    failedActions,
    check(actionsJobId - 1, "test", "github-actions", 419, passedJobUrl, passedJobUrl, "success"),
  ];
  const failed = await run(["222", "--repo", "acme/app", "--json"], responses);
  assert.equal(failed.status, 0, failed.stdout);
  assert.deepEqual(
    parsePrLogsPayload(failed.stdout).results.map(({ runId: id }) => id),
    [String(actionsRun.id)],
  );
  assert.ok(failed.calls.some(({ key }) => key === ghLogs));

  const passed = await run(["221", "--repo", "acme/app", "--json"], responses);
  assert.equal(passed.status, 0, passed.stdout);
  assert.deepEqual(parsePrLogsPayload(passed.stdout).results, []);
  assert.ok(
    !passed.calls.some(({ key }) => [ghLogs, anno(actionsJobId), `${base}/actions/jobs/${actionsJobId}`].includes(key)),
  );
});

nodeTest(
  "pr-logs resolves check, workflow, and dispatch run URLs and keeps other reports when a log read fails",
  async () => {
    const responses = fixture();
    responses["gh-personal"][ghLogs] = { code: 1, stderr: "failed to get job log: expired" };
    const { status, stdout, calls } = await run([actionsUrl, `${browser}/runs/${checkId}`, depotRunUrl], responses, {
      env: { WATCH_PR_GH: "gh-personal" },
    });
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
        .toSorted(),
      [depotCommand("diagnose", "--attempt", attemptId), depotCommand("diagnose", "--run", runId)].toSorted(),
    );
  },
);

for (const tab of ["files", "commits", "checks"]) {
  nodeTest(`pr-logs accepts the GitHub PR ${tab} tab URL`, async () => {
    const result = await run([`${browser}/pull/221/${tab}`, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(parsePrLogsPayload(result.stdout).pr, `${browser}/pull/221`);
  });
}

nodeTest("pr-logs gives an explicit named check target precedence over its pull checks URL", async () => {
  const result = await run([`${browser}/pull/221/checks?check_run_id=${checkId}`, "--json"], fixture());
  assert.equal(result.status, 0, result.stdout);
  const payload = parsePrLogsPayload(result.stdout);
  assert.equal(payload.pr, undefined);
  assert.equal(payload.results.length, 1);
  const report = at(payload.results);
  assert.equal(report.name, "Depot CI / test (6)");
  assert.deepEqual(
    report.annotations.map((item) => item["message"]),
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

nodeTest("pr-logs deduplicates annotations by check ID and Action run metadata by repo and run ID", async () => {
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
    [actionsUrl, actionsUrl, `${browser}/runs/${actionsJobId}`, actionsJobUrl, "--json"],
    responses,
  );
  assert.equal(result.status, 0, result.stdout);
  const keys = result.calls.map(({ key }) => key);
  assert.equal(keys.filter((key) => key === anno(actionsJobId)).length, 1);
  assert.equal(keys.filter((key) => key === `${base}/actions/runs/${actionsRun.id}`).length, 1);
  assert.equal(keys.filter((key) => key === `${base}/actions/runs/${actionsRun.id}/jobs?per_page=100`).length, 1);
});

nodeTest("pr-logs renders job annotations indented under the job with its ID and URL", async () => {
  const result = await run([depotJobUrl]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^  Job: test \(shard=6\) \(failed\)$/m);
  assert.match(result.stdout, new RegExp(`^    Job ID: ${jobId}$`, "m"));
  assert.ok(result.stdout.includes(`    Job URL: ${depotUrl}?job=${jobId}&attempt=${attemptId}`));
  assert.match(result.stdout, /^    failure: tests\/server\.test\.ts:12 Expected 200, got 500$/m);
});

for (const firstTarget of ["job", "run"]) {
  nodeTest(
    `pr-logs bounds concurrent reads across a GitHub ${firstTarget} URL and a run URL in report order`,
    async () => {
      const responses = fixture();
      const github = responses["gh-work"];
      /** @type {Set<string>} */
      const concurrentReads = new Set();
      const runIds = [actionsRun.id, actionsRun.id + 1];
      const jobs = runIds.map((id, runIndex) => {
        const path = `${base}/actions/runs/${id}`;
        const singleJob = runIndex === 0 && firstTarget === "job";
        const runJobs = Array.from({ length: singleJob ? 1 : 6 }, (_, i) => ({
          ...actionsJob,
          run_id: id,
          id: actionsJobId + runIndex * 6 + i,
          name: `run ${runIndex} (shard=${i})`,
        }));
        github[path] = { data: { ...actionsRun, id } };
        github[`${path}/jobs?per_page=100`] = { data: { jobs: runJobs } };
        github[`${base}/actions/jobs/${at(runJobs).id}`] = { data: at(runJobs) };
        for (const job of runJobs) {
          github[anno(job.id)] = { data: [] };
          const log = ghLogs.replace(String(actionsJobId), String(job.id));
          github[log] = { text: job.name };
          concurrentReads.add(log);
        }
        return runJobs.map(({ name }) => [name, name]);
      });
      const targets = runIds.map((id, index) =>
        index === 0 && firstTarget === "job" ? actionsJobUrl : `${browser}/actions/runs/${id}`,
      );
      const result = await run([...targets, "--json"], responses, { concurrentReads });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(
        parsePrLogsPayload(result.stdout).results.map((report) =>
          report.jobs.map(({ name, logTail }) => [name, logTail[0]]),
        ),
        jobs,
      );
      assertReadConcurrency(result.calls, concurrentReads);
    },
  );
}
