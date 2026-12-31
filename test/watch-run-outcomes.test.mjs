// Run lifecycle outcomes, paginated jobs, fail-fast, --until-job targeting,
// and bounded verdict output for watch-run.mjs.
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { HEAD, RUN_URL, makeJob, makeRun, runEndpointCalls, watchRun } from "./fixtures/watch-run.mjs";

nodeTest("watches queued to completed runs with paginated jobs and progress updates", async () => {
  const watched = await watchRun(
    [
      { run: makeRun({ status: "queued", conclusion: null }), jobs: [] },
      {
        run: makeRun({ status: "in_progress", conclusion: null }),
        jobs: [
          makeJob("Lint", "completed", "success", { id: 1001 }),
          makeJob("Test", "in_progress", null, { id: 1002 }),
        ],
      },
      {
        run: makeRun({ status: "completed", conclusion: "success" }),
        jobPages: [
          {
            total_count: 3,
            jobs: [
              makeJob("Lint", "completed", "success", { id: 1001 }),
              makeJob("Test", "completed", "success", { id: 1002 }),
            ],
          },
          { total_count: 3, jobs: [makeJob("Optional", "completed", "skipped", { id: 1003 })] },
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
});

nodeTest("classifies completed failure, cancellation, skipped runs, and fails fast on active failures", async (t) => {
  const failedJob = makeJob("Test Suite", "completed", "failure", { id: 1002 });
  const cancelledJob = makeJob("Deploy", "completed", "cancelled", { id: 1003 });

  /** @type {readonly { label: string, conclusion: string, jobs: ReturnType<typeof makeJob>[], expectedCode: number, expectedHeadline: string, expectedLines: string[] }[]} */
  const completedCases = [
    {
      label: "completed failure reports failed job and counts",
      conclusion: "failure",
      jobs: [makeJob("Lint", "completed", "success", { id: 1001 }), failedJob],
      expectedCode: 4,
      expectedHeadline: "FAILED: workflow run completed as failure",
      expectedLines: [
        "jobs: 1 passed, 1 failed, 0 waiting, 0 active, 0 pending, 0 skipped",
        `  failed: Test Suite (failure) ${failedJob.html_url}`,
      ],
    },
    {
      label: "completed cancellation reports CANCELLED headline",
      conclusion: "cancelled",
      jobs: [cancelledJob],
      expectedCode: 4,
      expectedHeadline: "CANCELLED: workflow run was cancelled",
      expectedLines: [`  failed: Deploy (cancelled) ${cancelledJob.html_url}`],
    },
    {
      label: "completed skipped run fails closed with UNKNOWN",
      conclusion: "skipped",
      jobs: [makeJob("Build", "completed", "skipped", { id: 1001 })],
      expectedCode: 7,
      expectedHeadline: "UNKNOWN: workflow run completed as skipped",
      expectedLines: [],
    },
  ];

  for (const { label, conclusion, jobs, expectedCode, expectedHeadline, expectedLines } of completedCases) {
    await t.test(label, async () => {
      const result = await watchRun([{ run: makeRun({ status: "completed", conclusion }), jobs }]);
      assert.equal(result.code, expectedCode, result.out);
      assert.equal(result.verdict[0], expectedHeadline);
      for (const line of expectedLines) {
        assert.ok(result.verdict.includes(line), result.out);
      }
    });
  }

  await t.test("in-progress run with a failed job fails fast on the first poll", async () => {
    const earlyFail = makeJob("Unit Tests", "completed", "failure", { id: 1004 });
    const failFast = await watchRun(
      [
        {
          run: makeRun({ status: "in_progress", conclusion: null }),
          jobs: [earlyFail, makeJob("Slow E2E", "in_progress", null, { id: 1005 })],
        },
        {
          run: makeRun({ status: "completed", conclusion: "failure" }),
          jobs: [earlyFail, makeJob("Slow E2E", "completed", "success", { id: 1005 })],
        },
      ],
      { args: [RUN_URL, "--interval", "0.02"] },
    );
    assert.equal(failFast.code, 4, failFast.out);
    assert.equal(failFast.verdict[0], "FAILED: 1 job failed");
    assert.equal(runEndpointCalls(failFast.calls).length, 1);
  });
});

nodeTest("--until-job settles when targets succeed and matches job workflow overrides", async (t) => {
  await t.test("settles across bare and Workflow / Job targets without checking pending_deployments", async () => {
    const prodWaiting = makeJob("Deploy to Production", "waiting", null, { id: 1003 });
    const settled = await watchRun(
      [
        {
          run: makeRun({ status: "in_progress", conclusion: null }),
          jobs: [
            makeJob("Build", "completed", "success", { id: 1001 }),
            makeJob("Deploy Staging", "in_progress", null, { id: 1002 }),
          ],
        },
        {
          run: makeRun({ status: "waiting", conclusion: null }),
          jobs: [
            makeJob("Build", "completed", "success", { id: 1001 }),
            makeJob("Deploy Staging", "completed", "success", { id: 1002 }),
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
  });

  /** @type {readonly (readonly [string, { workflowName?: string | undefined, workflow?: string | undefined }])[]} */
  const workflowFieldCases = [
    ["workflow_name overrides run workflow name", { workflowName: "Deploy" }],
    ["workflow fallback overrides run workflow name", { workflow: "Deploy" }],
  ];
  for (const [label, jobOptions] of workflowFieldCases) {
    await t.test(label, async () => {
      const result = await watchRun(
        [{ run: makeRun(), jobs: [makeJob("Build", "completed", "success", { id: 1001, ...jobOptions })] }],
        { args: [RUN_URL, "--until-job", "Deploy / Build"] },
      );
      assert.equal(result.code, 0, result.out);
      assert.equal(result.verdict[0], "PASSED");
    });
  }
});

nodeTest("--until-job fails closed when a target fails, cancels, is skipped, or is missing", async (t) => {
  const timedOutStaging = makeJob("Deploy Staging", "completed", "timed_out", { id: 1002 });
  const cancelledStaging = makeJob("Deploy Staging", "completed", "cancelled", { id: 1002 });
  const failedBuild = makeJob("Build", "completed", "failure", { id: 1001 });

  /** @type {readonly { label: string, target: string, run: ReturnType<typeof makeRun>, jobs: ReturnType<typeof makeJob>[], expectedCode: number, expectedHeadline: string, expectedDetail?: string | undefined }[]} */
  const cases = [
    {
      label: "failed target exits 4 while other jobs still run",
      target: "Deploy Staging",
      run: makeRun({ status: "in_progress", conclusion: null }),
      jobs: [
        makeJob("Build", "completed", "success", { id: 1001 }),
        timedOutStaging,
        makeJob("Other Job", "in_progress", null, { id: 1003 }),
      ],
      expectedCode: 4,
      expectedHeadline: "FAILED: 1 target job failed (Deploy Staging)",
      expectedDetail: `  failed: Deploy Staging (timed_out) ${timedOutStaging.html_url}`,
    },
    {
      label: "cancelled target exits 4 with CANCELLED",
      target: "Deploy Staging",
      run: makeRun({ status: "in_progress", conclusion: null }),
      jobs: [cancelledStaging],
      expectedCode: 4,
      expectedHeadline: "CANCELLED: 1 target job cancelled (Deploy Staging)",
    },
    {
      label: "skipped target fails closed with upstream failure detail",
      target: "Deploy Staging",
      run: makeRun({ status: "completed", conclusion: "failure" }),
      jobs: [failedBuild, makeJob("Deploy Staging", "completed", "skipped", { id: 1002 })],
      expectedCode: 4,
      expectedHeadline: "FAILED: 1 target job skipped (Deploy Staging)",
      expectedDetail: `  failed: Build (failure) ${failedBuild.html_url}`,
    },
    {
      label: "missing target on completed success run exits 7",
      target: "Nonexistent Job",
      run: makeRun({ status: "completed", conclusion: "success" }),
      jobs: [makeJob("Build", "completed", "success", { id: 1001 })],
      expectedCode: 7,
      expectedHeadline: "UNKNOWN: 1 target job not found in completed run (Nonexistent Job)",
    },
  ];

  for (const { label, target, run, jobs, expectedCode, expectedHeadline, expectedDetail } of cases) {
    await t.test(label, async () => {
      const result = await watchRun([{ run, jobs }], { args: [RUN_URL, "--interval", "0.02", "--until-job", target] });
      assert.equal(result.code, expectedCode, result.out);
      assert.equal(result.verdict[0], expectedHeadline);
      if (expectedDetail !== undefined) {
        assert.ok(result.verdict.includes(expectedDetail), result.out);
      }
    });
  }
});

nodeTest("bounds large failure and waiting job verdicts to 20 lines and 2048 bytes", async () => {
  const manyFailed = Array.from({ length: 30 }, (_, index) =>
    makeJob(`matrix-job-with-a-very-long-name-${index}-${"x".repeat(40)}`, "completed", "failure", {
      id: 3000 + index,
    }),
  );
  const manyWaiting = Array.from({ length: 12 }, (_, index) =>
    makeJob(`deploy-env-${index}`, "waiting", null, { id: 4000 + index }),
  );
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
