import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  anno,
  array,
  assertReadConcurrency,
  at,
  attemptId,
  attemptId2,
  base,
  browser,
  check,
  checkId,
  checkId2,
  checkPath,
  depotCheck,
  depotCommand,
  depotJob,
  depotRunUrl,
  depotStatus,
  depotUrl,
  fixture,
  jobId,
  jobId2,
  jobs,
  metadata,
  org,
  parsePrLogsPayload,
  record,
  responseData,
  run,
  runExecutable,
  runId,
  secondCheck,
  sha,
  workflow,
  workflowId,
} from "./fixtures/pr-logs.mjs";

nodeTest("pr-logs reads attempt details for an ungrouped Depot job absent from run diagnosis", async () => {
  const responses = fixture();
  Object.assign(responseData(responses.depot, depotCommand("run", "show", runId)), {
    trigger: "push",
    head_sha: "",
    sha,
  });
  const diagnosis = responseData(responses.depot, depotCommand("diagnose", "--run", runId));
  diagnosis["representative_attempts"] = array(diagnosis["representative_attempts"]).slice(0, 1);
  const steps = array(responseData(responses.depot, depotCommand("steps", attemptId2))["steps"]);
  record(steps[0])["name"] = "Verify workspace";
  const attempts = array(
    responseData(responses.depot, depotCommand("diagnose", "--attempt", attemptId2))["representative_attempts"],
  );
  record(attempts[0])["relevant_lines"] = [{ content: "Verify failed after a dependency failed" }];

  const result = await run([depotRunUrl, "--json"], responses);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /"message": "Second page"/);
  const verify = at(parsePrLogsPayload(result.stdout).results).jobs.find(({ id }) => id === jobId2);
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
  async () => {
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
    const github = responses["gh-work"];
    const depot = responses.depot;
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
    responseData(responses["gh-work"], checkPath)["check_runs"] = [
      depotCheck,
      { ...secondCheck, conclusion: "cancelled" },
      ...shardChecks,
    ];
    responseData(responses["gh-work"], `${base}/actions/runs?head_sha=${sha}&per_page=100`)["workflow_runs"] = [];
    depot[depotCommand("workflow", "show", otherId)] = { data: { run: metadata, workflow: other } };
    responseData(responses.depot, depotCommand("status", runId))["workflows"] = [
      { ...workflow, jobs: [jobs[0], cancelled] },
      other,
    ];
    const diagnosis = responseData(responses.depot, depotCommand("diagnose", "--run", runId));
    diagnosis["representative_attempts"] = array(diagnosis["representative_attempts"]).slice(0, 1);
    record(array(diagnosis["failure_groups"])[0])["omitted_representative_count"] = shards.length;

    const grouped = await run(["221", "--repo", "acme/app", "--json"], responses);
    assert.equal(grouped.status, 0, grouped.stdout);
    const results = parsePrLogsPayload(grouped.stdout).results;
    assert.deepEqual(
      results.map((report) => report.name),
      [depotCheck.name, ...shardChecks.map((item) => item.name)],
    );
    assert.deepEqual(at(at(results).jobs).failedSteps, ["Run workspace tests"]);
    assert.deepEqual(at(at(results).jobs).logTail, ["start test", "assertion failed", "exit 1"]);
    assert.ok(
      results.slice(1).every((report) => {
        const job = at(report.jobs);
        return typeof job.omitted === "string" && job.omitted.length > 0 && job.logTail.length === 0;
      }),
    );
    assert.deepEqual(
      grouped.calls.filter(({ argv }) => ["diagnose", "steps"].includes(argv[1] ?? "")).map(({ key }) => key),
      [depotCommand("diagnose", "--run", runId), depotCommand("steps", attemptId)],
    );
  },
);

nodeTest("pr-logs shows a cancelled Depot check without fetching diagnostic logs", async () => {
  const responses = fixture();
  const job = at(jobs, 1);
  responseData(responses["gh-work"], checkPath)["check_runs"] = [{ ...secondCheck, conclusion: "cancelled" }];
  responseData(responses["gh-work"], `${base}/actions/runs?head_sha=${sha}&per_page=100`)["workflow_runs"] = [];
  responseData(responses.depot, depotCommand("status", runId))["workflows"] = [
    {
      ...workflow,
      jobs: [{ ...job, status: "cancelled", attempts: [{ ...at(job.attempts), status: "cancelled" }] }],
    },
  ];
  const result = await run(["221", "--repo", "acme/app", "--json"], responses);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(at(at(parsePrLogsPayload(result.stdout).results).jobs).status, "cancelled");
  assert.ok(!result.calls.some(({ argv }) => argv[1] === "diagnose" || argv[1] === "steps"));
});

nodeTest("pr-logs diagnoses a Depot workflow URL with --workflow instead of --run", async () => {
  const responses = fixture();
  const depot = responses.depot;
  const otherWorkflowId = "0workflow2";
  const otherAttemptId = "0otherattempt";
  const otherJob = depotJob("0otherjob", otherAttemptId, "lint");
  const status = structuredClone(responseData(responses.depot, depotCommand("status", runId)));
  status["workflows"] = [
    { ...workflow, jobs: [jobs[0]] },
    { ...workflow, workflow_id: otherWorkflowId, name: "Other CI", jobs: [otherJob] },
  ];
  depot[depotCommand("status", runId)] = { data: status };
  const runDiagnosis = responseData(responses.depot, depotCommand("diagnose", "--run", runId));
  runDiagnosis["representative_attempts"] = [
    {
      attempt_id: otherAttemptId,
      run_id: runId,
      error_message: "other workflow failed",
      relevant_lines: [{ content: "other failure" }],
    },
  ];
  record(array(runDiagnosis["failure_groups"])[0])["omitted_representative_count"] = 1;
  const attemptDiagnosis = responseData(responses.depot, depotCommand("diagnose", "--attempt", attemptId));
  depot[depotCommand("diagnose", "--workflow", workflowId)] = {
    data: {
      state: "focused_failure",
      representative_attempts: array(attemptDiagnosis["representative_attempts"]),
    },
  };

  const result = await run([depotUrl, "--json"], responses);
  assert.equal(result.status, 0, result.stdout);
  const job = at(at(parsePrLogsPayload(result.stdout).results).jobs);
  assert.equal(job.omitted, undefined);
  assert.deepEqual(job.failedSteps, ["Run workspace tests"]);
  assert.deepEqual(job.logTail, ["start test", "assertion failed", "exit 1"]);
  assert.deepEqual(
    result.calls.filter(({ argv }) => argv[1] === "diagnose").map(({ key }) => key),
    [depotCommand("diagnose", "--workflow", workflowId)],
  );
});

nodeTest("pr-logs appends Depot truncation suffixes and exposes unavailable or truncated steps", async () => {
  const responses = fixture();
  const firstDiagnosis = responseData(responses.depot, depotCommand("diagnose", "--attempt", attemptId));
  const firstAttempt = record(array(firstDiagnosis["representative_attempts"])[0]);
  firstAttempt["relevant_lines"] = [
    { content: "clipped line", content_truncated: true, content_original_length: 5000 },
  ];
  firstAttempt["error_message"] = "test failed";
  firstAttempt["error_message_truncated"] = true;
  firstAttempt["error_message_original_length"] = 4000;
  const firstSteps = responseData(responses.depot, depotCommand("steps", attemptId));
  firstSteps["truncated"] = true;
  const secondDiagnosis = responseData(responses.depot, depotCommand("diagnose", "--attempt", attemptId2));
  const secondAttempt = record(array(secondDiagnosis["representative_attempts"])[0]);
  secondAttempt["error_message"] = "long error";
  secondAttempt["error_message_truncated"] = true;
  secondAttempt["error_message_original_length"] = 2000;
  secondAttempt["relevant_lines"] = [];
  const secondSteps = responseData(responses.depot, depotCommand("steps", attemptId2));
  secondSteps["available"] = false;
  secondSteps["steps"] = [];
  const args = [`${depotUrl}?job=${jobId}`, `${depotUrl}?job=${jobId2}`];

  const json = await run([...args, "--json"], responses);
  assert.equal(json.status, 0, json.stdout);
  const results = parsePrLogsPayload(json.stdout).results;
  const truncated = at(at(results).jobs);
  const unavailable = at(at(results, 1).jobs);
  assert.deepEqual(truncated.logTail, ["clipped line (truncated from 5000 chars)"]);
  assert.equal(truncated.errorMessage, "test failed (truncated from 4000 chars)");
  assert.equal(truncated.stepsTruncated, true);
  assert.equal(truncated.stepsUnavailable, undefined);
  assert.deepEqual(unavailable.logTail, ["long error (truncated from 2000 chars)"]);
  assert.equal(unavailable.errorMessage, undefined);
  assert.equal(unavailable.stepsUnavailable, true);
  assert.equal(unavailable.stepsTruncated, undefined);

  const human = await run(args, responses);
  assert.equal(human.status, 0, human.stdout);
  assert.match(human.stdout, /^    clipped line \(truncated from 5000 chars\)$/m);
  assert.match(human.stdout, /^    Error: test failed \(truncated from 4000 chars\)$/m);
  assert.match(human.stdout, /^    long error \(truncated from 2000 chars\)$/m);
  assert.match(human.stdout, /^    Steps truncated: /m);
  assert.match(human.stdout, /^    Steps unavailable: /m);
});

for (const { repo, github } of [
  { repo: "et/acme/api", github: false },
  { repo: "gh/acme/app", github: true },
]) {
  nodeTest(`pr-logs reads Depot annotations only for GitHub repositories (${repo})`, async () => {
    const responses = fixture();
    responseData(responses.depot, depotCommand("run", "show", runId))["repo"] = repo;
    const result = await run([depotRunUrl, "--json"], responses);
    assert.equal(result.status, 0, result.stderr);
    const report = at(parsePrLogsPayload(result.stdout).results);
    assert.equal(report.jobs.length, 2);
    if (github) {
      assert.ok(result.calls.some(({ key }) => key === checkPath));
      assert.ok(result.calls.some(({ key }) => key === anno(checkId)));
    } else {
      assert.ok(result.calls.every(({ cli }) => cli === "depot"));
    }
  });
}

nodeTest("pr-logs records shared Depot diagnosis and check failures once across failed jobs", async () => {
  const responses = fixture();
  const depot = responses.depot;
  const github = responses["gh-work"];
  const thirdAttemptId = "0attempt03";
  const thirdJob = depotJob("0depotjob3", thirdAttemptId, "lint");
  const status = structuredClone(responseData(responses.depot, depotCommand("status", runId)));
  const workflowRecord = record(array(status["workflows"])[0]);
  workflowRecord["jobs"] = [...array(workflowRecord["jobs"]), thirdJob];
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

  const result = await run([depotRunUrl, "--json"], responses);
  assert.equal(result.status, 7, result.stdout);
  const report = at(parsePrLogsPayload(result.stdout).results);
  assert.equal(report.jobs.length, 3);
  assert.equal(report.errors.length, 2);
  assert.equal(report.errors.filter((error) => error.includes("service unavailable")).length, 1);
  assert.equal(report.errors.filter((error) => error.includes("check runs unavailable")).length, 1);
});

nodeTest("Depot reads large CLI responses without inheriting any ambient GitHub credentials", async () => {
  const responses = fixture();
  responseData(responses.depot, depotCommand("run", "show", runId))["repo"] = "et/acme/api";
  responseData(responses.depot, depotCommand("status", runId))["padding"] = "x".repeat(1_100_000);
  const result = await runExecutable([depotRunUrl, "--json"], responses);
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  assert.equal(at(parsePrLogsPayload(result.stdout).results).jobs.length, 2);
  assert.ok(result.calls.some(({ cli, key }) => cli === "depot" && key === depotCommand("status", runId)));
});

nodeTest("pr-logs shares the job concurrency bound across multiple Depot run URLs", async () => {
  const responses = fixture();
  const depot = responses.depot;
  /** @type {Set<string>} */
  const concurrentReads = new Set();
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
      };
      concurrentReads.add(depotCommand("steps", attId));
    }
  }
  const result = await run([...urls, "--json"], responses, { concurrentReads });
  assert.equal(result.status, 0, result.stdout);
  assertReadConcurrency(result.calls, concurrentReads);
});

nodeTest("watch-run uses Depot's parent run ID and keeps the native watcher exit codes", async () => {
  const failed = await run(["--once", `${depotUrl}?job=${jobId}&attempt=${attemptId}`], fixture(), {
    script: "watch-run.mjs",
  });
  assert.equal(failed.status, 4, failed.stdout);
  assert.match(failed.stdout, /test \(shard=6\)/);
  assert.doesNotMatch(failed.stdout, /failed: verify/);
  assert.deepEqual(
    failed.calls.map(({ key }) => key),
    [depotCommand("workflow", "show", workflowId), depotCommand("status", runId)],
  );

  const responses = fixture();
  const depot = responses.depot;
  const running = { ...depotStatus, status: "running", workflows: [] };
  const finished = { ...depotStatus, status: "finished", workflows: [] };
  depot[depotCommand("status", runId)] = { sequence: [{ data: running }, { data: finished }] };
  const pending = await run(["--once", depotRunUrl], responses, { script: "watch-run.mjs" });
  assert.equal(pending.status, 8, pending.stdout);
  assert.match(pending.stdout, /^PENDING:/);
  const polled = await run([depotRunUrl, "--interval", "1"], responses, { script: "watch-run.mjs", clock: true });
  assert.equal(polled.status, 0, polled.stdout);
  assert.match(polled.stdout, /^PASSED$/m);
  assert.deepEqual(polled.sleeps, [10_000]);
  assert.equal(polled.calls.filter(({ key }) => key === depotCommand("run", "show", runId)).length, 1);
});

nodeTest("watch-run matches Workflow / Job targets on a Depot run URL", async () => {
  const responses = fixture();
  const depot = responses.depot;
  const key = depotCommand("status", runId);
  const finished = { ...workflow, status: "finished", jobs: [{ ...jobs[0], status: "finished" }] };
  const args = ["--once", depotRunUrl, "--until-job", "Depot CI / test (shard=6)"];
  depot[key] = { data: { ...depotStatus, status: "finished", workflows: [finished] } };
  const passed = await run(args, responses, { script: "watch-run.mjs" });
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
  const settled = await run(args, responses, { script: "watch-run.mjs" });
  assert.equal(settled.status, 0, settled.stdout);
  assert.match(settled.stdout, /^SETTLED: 1 target job passed/);
});

nodeTest("watch-run uses the global Depot timeout until the run identifies a repository", async () => {
  const responses = fixture();
  const depot = responses.depot;
  depot[depotCommand("status", runId)] = { data: { ...depotStatus, status: "running", workflows: [] } };
  const settings = { "*": { timeoutSeconds: 110 }, "acme/app": { timeoutSeconds: 47 } };
  const scoped = await run([depotRunUrl], responses, { script: "watch-run.mjs", clock: true, settings });
  assert.equal(scoped.status, 8, scoped.stdout);
  assert.match(scoped.stdout, /^TIMEOUT: timed out after 47 s/m);
  delete responseData(responses.depot, depotCommand("run", "show", runId))["repo"];
  const global = await run([depotRunUrl], responses, { script: "watch-run.mjs", clock: true, settings });
  assert.equal(global.status, 8, global.stdout);
  assert.match(global.stdout, /^TIMEOUT: timed out after 110 s/m);
});
