// GitHub deployment approval gates, concurrency blockers, --stop-at-waiting,
// and --wait-for-approval behaviors for watch-run.mjs.
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  DEPLOYMENTS,
  PRODUCTION_GATE,
  RUN_ID,
  RUN_URL,
  concurrencyPoll,
  finishedPoll,
  makeJob,
  makeRun,
  runEndpointCalls,
  waitingPoll,
  watchRun,
} from "./fixtures/watch-run.mjs";

nodeTest("reports the run's manual deployment approval before sleeping, including for a waiting target", async (t) => {
  const alongsideActive = waitingPoll();
  alongsideActive.run.status = "in_progress";
  alongsideActive.jobs.push(makeJob("Other Job", "in_progress", null, { id: 1003 }));

  /** @type {readonly (readonly [string, ReturnType<typeof waitingPoll>, string[]])[]} */
  const cases = [
    ["manual gate with empty reviewers list", waitingPoll({ ...PRODUCTION_GATE, reviewers: [] }), []],
    [
      "manual reviewer gate with active timer for waiting target",
      waitingPoll({ ...PRODUCTION_GATE, wait_timer: 30, wait_timer_started_at: new Date().toISOString() }),
      ["--until-job", "Deploy to Production"],
    ],
    [
      "waiting target alongside active job with --stop-at-waiting",
      alongsideActive,
      ["--until-job", "Deploy to Production", "--stop-at-waiting"],
    ],
  ];

  for (const [label, waiting, flags] of cases) {
    await t.test(label, async () => {
      const blocked = await watchRun([waiting, finishedPoll()], { args: [RUN_URL, ...flags] });
      assert.equal(blocked.code, 6, blocked.out + blocked.err);
      assert.deepEqual(blocked.sleeps, []);
      assert.equal(blocked.verdict[0], "BLOCKED: deployment approval required");
      assert.ok(blocked.verdict.includes("  environment: production (current_user_can_approve: false)"));
      const [, waitingJob] = waiting.jobs;
      assert.ok(waitingJob !== undefined);
      assert.ok(blocked.verdict.includes(`  waiting: Deploy to Production ${waitingJob.html_url}`));
    });
  }
});

nodeTest("keeps polling across timer-only gates, --wait-for-approval, and cleared pending deployments", async (t) => {
  const timer = waitingPoll({
    ...PRODUCTION_GATE,
    reviewers: [],
    wait_timer: 30,
    wait_timer_started_at: new Date().toISOString(),
  });
  const cleared = waitingPoll();
  cleared.diagnostics[DEPLOYMENTS] = [];

  /** @type {readonly (readonly [string, ReturnType<typeof waitingPoll>, string[]])[]} */
  const cases = [
    ["timer-only gate in default mode", timer, []],
    ["timer-only gate with --stop-at-waiting", timer, ["--stop-at-waiting"]],
    ["manual gate with --wait-for-approval", waitingPoll(), ["--wait-for-approval"]],
    ["lagging waiting status after pending_deployments clears", cleared, []],
    ["lagging waiting status clears under --stop-at-waiting", cleared, ["--stop-at-waiting"]],
  ];

  for (const [label, waiting, flags] of cases) {
    await t.test(label, async () => {
      const result = await watchRun([waiting, finishedPoll()], { args: [RUN_URL, ...flags] });
      assert.equal(result.code, 0, result.out + result.err);
      assert.equal(result.verdict[0], "PASSED");
      assert.equal(result.sleeps.length, 1);
    });
  }
});

nodeTest("reports the exact concurrency holder awaiting approval in default, settle, and target modes", async (t) => {
  /** @type {readonly (readonly [string, ReturnType<typeof concurrencyPoll>, string[]])[]} */
  const cases = [
    ["job-level holder in default mode", concurrencyPoll("waiting"), []],
    ["job-level holder does not settle under --stop-at-waiting", concurrencyPoll("waiting"), ["--stop-at-waiting"]],
    ["job-level holder for --until-job target", concurrencyPoll("waiting"), ["--until-job", "Deploy to Production"]],
    [
      "workflow-level holder for --until-job target",
      concurrencyPoll("waiting", { workflowLevel: true }),
      ["--until-job", "Deploy to Production"],
    ],
  ];

  for (const [label, pending, flags] of cases) {
    await t.test(label, async () => {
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
    });
  }
});

nodeTest("keeps polling when the concurrency holder is running or concurrency endpoints are unavailable", async (t) => {
  await t.test("holder job in_progress keeps polling even when holder run has separate approval", async () => {
    const pending = concurrencyPoll("in_progress");
    const active = {
      run: makeRun({ status: "in_progress", conclusion: null }),
      jobs: [
        makeJob("Deploy to Production", "in_progress", null, { id: 2002 }),
        makeJob("Another deploy", "pending", null, { id: 2004 }),
      ],
    };
    const result = await watchRun([pending, active, finishedPoll()], { args: [RUN_URL] });
    assert.equal(result.code, 0, result.out + result.err);
    assert.equal(result.verdict[0], "PASSED");
    assert.equal(result.sleeps.length, 2);
    assert.equal(result.calls.filter(({ argv }) => (argv[1] ?? "").endsWith(DEPLOYMENTS)).length, 1);
  });

  for (const endpoint of [`runs/${RUN_ID}/concurrency_groups`, "/actions/jobs/"]) {
    for (const status of [403, 404]) {
      await t.test(`ignores HTTP ${status} from ${endpoint}`, async () => {
        const pending = concurrencyPoll("waiting");
        pending.fail = { endpoint, status, body: { message: "Resource not available" } };
        const result = await watchRun([pending, finishedPoll()], { args: [RUN_URL] });
        assert.equal(result.code, 0, result.out + result.err);
        assert.equal(result.verdict[0], "PASSED");
        assert.equal(result.sleeps.length, 1);
        assert.ok(result.calls.some(({ argv }) => (argv[1] ?? "").includes(endpoint)));
      });
    }
  }
});

nodeTest("checks the pending target's concurrency queue and ignores unrelated queues", async (t) => {
  const target = ["--until-job", "Deploy to Production"];

  await t.test("blocks when the pending target job itself is held by a waiting run", async () => {
    const pending = concurrencyPoll("waiting");
    pending.run.status = "in_progress";
    pending.jobs.push(makeJob("Other Job", "in_progress", null, { id: 2004 }));
    const blocked = await watchRun([pending, finishedPoll()], { args: [RUN_URL, ...target] });
    assert.equal(blocked.code, 6, blocked.out + blocked.err);
    assert.deepEqual(blocked.sleeps, []);
    assert.ok(blocked.verdict.some((line) => line.includes(`blocking run: ${pending.holder.html_url}`)));
  });

  for (const otherJobStatus of ["in_progress", "pending"]) {
    await t.test(`ignores unrelated blocked queue while another job is ${otherJobStatus}`, async () => {
      const unrelated = concurrencyPoll("waiting");
      unrelated.run.status = "in_progress";
      const [, unrelatedJob] = unrelated.jobs;
      assert.ok(unrelatedJob !== undefined);
      unrelatedJob.name = "Unrelated Deploy";
      unrelated.jobs.push(
        makeJob("Deploy to Production", "pending", null, { id: 2005 }),
        makeJob("Other Job", otherJobStatus, null, { id: 2006 }),
      );
      const result = await watchRun([unrelated, finishedPoll()], { args: [RUN_URL, ...target] });
      assert.equal(result.code, 0, result.out + result.err);
      assert.equal(result.verdict[0], "PASSED");
      assert.equal(result.sleeps.length, 1);
      assert.ok(!result.calls.some(({ argv }) => (argv[1] ?? "").includes("ahead_of_job=")));
    });
  }
});

nodeTest("falls back to BLOCKED when pending_deployments returns 403", async (t) => {
  const deniedFail = {
    endpoint: DEPLOYMENTS,
    status: 403,
    body: { message: "Resource not accessible by integration" },
    stderr: "gh: Resource not accessible by integration (HTTP 403)",
  };

  /** @type {readonly (readonly [string, string, string[]])[]} */
  const cases = [
    ["default mode reports BLOCKED with waiting job details", "in_progress", []],
    [
      "--stop-at-waiting never reports SETTLED when approval details are unreadable",
      "waiting",
      ["--once", "--stop-at-waiting"],
    ],
  ];

  for (const [label, runStatus, flags] of cases) {
    await t.test(label, async () => {
      const waiting = waitingPoll();
      waiting.run.status = runStatus;
      waiting.fail = deniedFail;
      const result = await watchRun([waiting, finishedPoll()], { args: [RUN_URL, ...flags] });
      assert.equal(result.code, 6, result.out + result.err);
      assert.deepEqual(result.sleeps, []);
      assert.equal(result.verdict[0], "BLOCKED: waiting at deployment gate (approval details unavailable)");
      const [, waitingJob] = waiting.jobs;
      assert.ok(waitingJob !== undefined);
      assert.ok(result.verdict.includes(`  waiting: Deploy to Production ${waitingJob.html_url}`));
    });
  }
});

nodeTest("--stop-at-waiting settles only when all non-waiting jobs passed and fails closed on failures", async (t) => {
  const prodWaiting = makeJob("Deploy to Production", "waiting", null, { id: 1003 });
  const brokenSmoke = makeJob("Smoke Test", "completed", "failure", { id: 1004 });

  await t.test("waits for active jobs before settling at the deployment gate", async () => {
    const settled = await watchRun(
      [
        {
          run: makeRun({ status: "in_progress", conclusion: null }),
          jobs: [
            makeJob("Build", "completed", "success", { id: 1001 }),
            makeJob("Deploy Staging", "in_progress", null, { id: 1002 }),
            prodWaiting,
          ],
          diagnostics: { [DEPLOYMENTS]: [PRODUCTION_GATE] },
        },
        {
          run: makeRun({ status: "waiting", conclusion: null }),
          jobs: [
            makeJob("Build", "completed", "success", { id: 1001 }),
            makeJob("Deploy Staging", "completed", "success", { id: 1002 }),
            prodWaiting,
          ],
          diagnostics: { [DEPLOYMENTS]: [PRODUCTION_GATE] },
        },
      ],
      { args: [RUN_URL, "--interval", "0.02", "--stop-at-waiting"] },
    );
    assert.equal(settled.code, 0, settled.out + settled.err);
    assert.equal(settled.verdict[0], "SETTLED: waiting at deployment gate (1 waiting job)");
    assert.ok(settled.verdict.includes("jobs: 2 passed, 0 failed, 1 waiting, 0 active, 0 pending, 0 skipped"));
    assert.ok(settled.verdict.includes(`  waiting: Deploy to Production ${prodWaiting.html_url}`));
    assert.ok(settled.verdict.includes("  environment: production (current_user_can_approve: false)"));
    assert.equal(runEndpointCalls(settled.calls).length, 2);
  });

  /** @type {readonly { label: string, runStatus: string, jobs: ReturnType<typeof makeJob>[], flags: string[], expectWaitingLine: boolean }[]} */
  const failClosedCases = [
    {
      label: "fails closed when another job failed alongside a waiting gate",
      runStatus: "waiting",
      jobs: [makeJob("Build", "completed", "success", { id: 1001 }), brokenSmoke, prodWaiting],
      flags: ["--interval", "0.02", "--stop-at-waiting"],
      expectWaitingLine: true,
    },
    {
      label: "combined --until-job and --stop-at-waiting fails closed when a non-target job failed",
      runStatus: "in_progress",
      jobs: [makeJob("Deploy Staging", "completed", "success", { id: 1002 }), brokenSmoke, prodWaiting],
      flags: ["--once", "--until-job", "Deploy Staging", "--stop-at-waiting"],
      expectWaitingLine: false,
    },
  ];

  for (const { label, runStatus, jobs, flags, expectWaitingLine } of failClosedCases) {
    await t.test(label, async () => {
      const result = await watchRun([{ run: makeRun({ status: runStatus, conclusion: null }), jobs }], {
        args: [RUN_URL, ...flags],
      });
      assert.equal(result.code, 4, result.out);
      assert.equal(result.verdict[0], "FAILED: 1 job failed");
      assert.ok(result.verdict.includes(`  failed: Smoke Test (failure) ${brokenSmoke.html_url}`));
      if (expectWaitingLine) {
        assert.ok(result.verdict.includes(`  waiting: Deploy to Production ${prodWaiting.html_url}`));
      }
    });
  }
});
