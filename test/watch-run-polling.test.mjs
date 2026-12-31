// Polling cadence, repository timeouts, progress heartbeats, GitHub rate-limit backoff,
// query error retries, and Depot CI watch error/retry/timeout handling for watch-run.mjs.
import assert from "node:assert/strict";
import { basename } from "node:path";
import { test as nodeTest } from "node:test";
import {
  CONFIG,
  HEAD,
  RUN_ID,
  RUN_URL,
  makeJob,
  makeRun,
  runEndpointCalls,
  watchRun,
  watchWithCli,
} from "./fixtures/watch-run.mjs";

nodeTest("adapts default polling cadence and clamps explicit --interval down to 10s", async (t) => {
  const inProgress = {
    run: makeRun({ status: "in_progress", conclusion: null }),
    jobs: [makeJob("Build", "in_progress", null, { id: 1001 })],
  };
  const finished = { run: makeRun(), jobs: [makeJob("Build", "completed", "success", { id: 1001 })] };

  /** @type {readonly { label: string, polls: (typeof inProgress)[], args: string[], expectedSleeps: number[] }[]} */
  const cases = [
    {
      label: "explicit 5s interval clamps silently to 10s",
      polls: [inProgress, finished],
      args: [RUN_URL, "--interval", "5"],
      expectedSleeps: [10_000],
    },
    {
      label: "explicit 60s interval stays fixed",
      polls: [inProgress, finished],
      args: [RUN_URL, "--interval", "60"],
      expectedSleeps: [60_000],
    },
    {
      label: "default adaptive cadence steps 15s -> 30s -> 60s",
      polls: [...Array.from({ length: 27 }, () => inProgress), finished],
      args: [RUN_URL],
      expectedSleeps: [
        ...Array.from({ length: 12 }, () => 15_000),
        ...Array.from({ length: 14 }, () => 30_000),
        60_000,
      ],
    },
  ];

  for (const { label, polls, args, expectedSleeps } of cases) {
    await t.test(label, async () => {
      const result = await watchRun(polls, { args });
      assert.equal(result.code, 0, result.out + result.err);
      assert.equal(result.err, "");
      assert.deepEqual(result.sleeps, expectedSleeps);
    });
  }
});

nodeTest("enforces repository timeouts, --timeout 0, 300s wait heartbeats, deadlines, and --once", async (t) => {
  const active = {
    run: makeRun({ status: "in_progress", conclusion: null }),
    jobs: [makeJob("build", "in_progress", null, { id: 1001 })],
  };
  const complete = { run: makeRun(), jobs: [makeJob("build", "completed", "success", { id: 1001 })] };
  const repoConfig = { ...CONFIG, "workos/tars": { timeoutSeconds: 370 } };

  await t.test("uses repository timeoutSeconds and repeats unchanged waits after 300s", async () => {
    const timer = await watchRun([active], { config: repoConfig, args: [RUN_URL] });
    assert.equal(timer.code, 8, timer.out);
    assert.match(timer.verdict[0] ?? "", /^TIMEOUT: timed out after 370 s/);
    const progress = timer.lines.filter((line) => line.includes("waiting on"));
    assert.equal(progress.length, 2, timer.out);
    assert.match(progress[0] ?? "", /1 job active \(build\)$/);
    const seconds = Number(/1 job active \(build\) \((\d+) s elapsed\)$/.exec(progress[1] ?? "")?.[1]);
    assert.ok(seconds >= 300 && seconds < 360, progress[1]);
  });

  await t.test("--timeout 0 overrides repository timeout until completion", async () => {
    const unlimited = await watchRun([...Array.from({ length: 7 }, () => active), complete], {
      config: repoConfig,
      args: [RUN_URL, "--timeout", "0"],
    });
    assert.equal(unlimited.code, 0, unlimited.out);
    assert.equal(unlimited.sleeps.length, 7);
  });

  await t.test("checks fractional timeout deadline before starting another poll", async () => {
    const longActive = {
      run: makeRun({ status: "in_progress", conclusion: null }),
      jobs: [makeJob("Long Job", "in_progress", null, { id: 1002 })],
    };
    const longComplete = { run: makeRun(), jobs: [makeJob("Long Job", "completed", "success", { id: 1002 })] };
    const deadline = await watchRun([longActive, longComplete], {
      args: [RUN_URL, "--timeout", "0.15", "--interval", "0.03"],
    });
    assert.equal(deadline.code, 8, deadline.out);
    assert.match(
      deadline.verdict[0] ?? "",
      /^TIMEOUT: timed out after 0\.15 s; waiting for: 1 job active \(Long Job\)/,
    );
    assert.ok(deadline.verdict.includes("  active: Long Job"));
    assert.equal(runEndpointCalls(deadline.calls).length, 1);
  });

  await t.test("--once exits 8 with PENDING without polling again", async () => {
    const glance = await watchRun(
      [
        {
          run: makeRun({ status: "in_progress", conclusion: null }),
          jobs: [makeJob("Long Job", "in_progress", null, { id: 1002 })],
        },
      ],
      { args: [RUN_URL, "--once"] },
    );
    assert.equal(glance.code, 8, glance.out);
    assert.match(glance.verdict[0] ?? "", /^PENDING: not finished; waiting for: 1 job active \(Long Job\)/);
  });
});

nodeTest("handles GitHub primary, secondary, and abuse-detection rate limits", async (t) => {
  const futureReset = Math.floor(Date.now() / 1000) + 90;
  const primaryLimited = {
    fail: {
      status: 403,
      headers: { "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": String(futureReset) },
      stderr: "gh: API rate limit exceeded (HTTP 403)",
      body: { message: "API rate limit exceeded" },
    },
  };

  await t.test("primary rate limit past timeout waits for timeout without re-polling", async () => {
    const timedOut = await watchRun([primaryLimited], {
      args: [RUN_URL, "--timeout", "0.3", "--interval", "0.02"],
    });
    assert.equal(timedOut.code, 8, timedOut.out + timedOut.err);
    assert.match(timedOut.verdict[0] ?? "", /^TIMEOUT: timed out after 0\.3 s; GitHub primary rate limit/);
    assert.ok(timedOut.out.includes(new Date(futureReset * 1000).toISOString()));
    assert.equal(runEndpointCalls(timedOut.calls).length, 1);
  });

  await t.test("primary rate limit aborts immediately under --once", async () => {
    const onceLimited = await watchRun([primaryLimited], { args: [RUN_URL, "--once"] });
    assert.equal(onceLimited.code, 7, onceLimited.out);
    assert.match(onceLimited.verdict[0] ?? "", /^UNKNOWN: GitHub query failed: GitHub primary rate limit/);
  });

  await t.test("secondary rate limit honors Retry-After and recovers on next poll", async () => {
    const secondaryLimited = {
      fail: {
        status: 403,
        headers: { "Retry-After": "1" },
        stderr: "gh: You have exceeded a secondary rate limit. (HTTP 403)",
        body: { message: "You have exceeded a secondary rate limit." },
      },
    };
    const recovered = await watchRun(
      [secondaryLimited, { run: makeRun(), jobs: [makeJob("Build", "completed", "success", { id: 1001 })] }],
      { args: [RUN_URL, "--timeout", "5", "--interval", "30"] },
    );
    assert.equal(recovered.code, 0, recovered.out + recovered.err);
    assert.equal(recovered.verdict[0], "PASSED");
    const runCalls = runEndpointCalls(recovered.calls);
    assert.equal(runCalls.length, 2);
    const [firstRunCall, secondRunCall] = runCalls;
    assert.ok(firstRunCall !== undefined && secondRunCall !== undefined);
    assert.ok(
      secondRunCall.at - firstRunCall.at >= 950,
      `expected Retry-After wait, got ${secondRunCall.at - firstRunCall.at}ms`,
    );
  });

  await t.test("HTTP 403 abuse detection waits as a secondary rate limit", async () => {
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
    assert.match(abuseTimed.verdict[0] ?? "", /^TIMEOUT: timed out after 0\.3 s; GitHub secondary rate limit/);
    assert.equal(runEndpointCalls(abuseTimed.calls).length, 1);
  });
});

nodeTest("retries transient GitHub query errors, bounds 401 retries, and formats GH_HOST URLs", async (t) => {
  const fail502 = {
    fail: {
      status: 502,
      stderr: "gh: HTTP 502: Bad Gateway",
      body: { message: "Bad Gateway" },
    },
  };
  const fail401 = {
    fail: {
      status: 401,
      stderr: "gh: Bad credentials (HTTP 401)",
      body: { message: "Bad credentials" },
    },
  };
  const okPoll = { run: makeRun(), jobs: [makeJob("Build", "completed", "success", { id: 1001 })] };

  /** @type {readonly { label: string, polls: (typeof fail502 | typeof okPoll)[], args: string[], expectedCode: number, expectedHeadline: RegExp, expectedCalls: number, checkCliInfo?: boolean | undefined }[]} */
  const cases = [
    {
      label: "5 consecutive HTTP 502 responses exhaust retries",
      polls: [fail502],
      args: [RUN_URL, "--interval", "0.02"],
      expectedCode: 7,
      expectedHeadline: /^UNKNOWN: GitHub query failed 5 times in a row:/,
      expectedCalls: 5,
      checkCliInfo: true,
    },
    {
      label: "transient HTTP 502 recovers cleanly",
      polls: [fail502, okPoll],
      args: [RUN_URL, "--interval", "0.02"],
      expectedCode: 0,
      expectedHeadline: /^PASSED$/,
      expectedCalls: 2,
    },
    {
      label: "first HTTP 401 recovers on retry",
      polls: [fail401, okPoll],
      args: [RUN_URL, "--interval", "0.02"],
      expectedCode: 0,
      expectedHeadline: /^PASSED$/,
      expectedCalls: 2,
    },
    {
      label: "persistent HTTP 401 stops after one bounded retry in polling mode",
      polls: [fail401],
      args: [RUN_URL, "--interval", "0.02"],
      expectedCode: 7,
      expectedHeadline: /^UNKNOWN: GitHub query failed:/,
      expectedCalls: 2,
    },
    {
      label: "HTTP 401 aborts immediately under --once",
      polls: [fail401],
      args: [RUN_URL, "--once"],
      expectedCode: 7,
      expectedHeadline: /^UNKNOWN: GitHub query failed:/,
      expectedCalls: 1,
    },
  ];

  for (const { label, polls, args, expectedCode, expectedHeadline, expectedCalls, checkCliInfo } of cases) {
    await t.test(label, async () => {
      const result = await watchRun(polls, { args });
      assert.equal(result.code, expectedCode, result.out);
      assert.match(result.verdict[0] ?? "", expectedHeadline);
      assert.equal(runEndpointCalls(result.calls).length, expectedCalls);
      if (checkCliInfo === true) {
        assert.ok(result.verdict.includes(`run: ${RUN_URL}`));
        assert.ok(result.verdict.some((line) => line.startsWith("github cli: gh-work (")));
      }
    });
  }

  await t.test("query error target URLs follow GH_HOST", async () => {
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
  });
});

nodeTest(
  "Depot CI watches surface workflow errors, retry only transient failures, and apply repo timeouts",
  async (t) => {
    const url = "https://depot.dev/orgs/acme/workflows/wf1";

    /**
     * @param {{ status: string, errorMessage?: string | undefined }} state
     * @param {readonly string[]} argv
     */
    function depotWorkflowPayload(state, argv) {
      const workflowFields = {
        name: "CI",
        status: state.status,
        ...(state.errorMessage !== undefined ? { error_message: state.errorMessage } : {}),
        jobs: [],
      };
      if (argv[1] === "workflow" && argv[2] === "show") {
        const id = argv[3] ?? "wf1";
        return {
          code: 0,
          stdout: `${JSON.stringify({
            run: { run_id: id, repo: "gh/workos/tars", head_sha: HEAD },
            workflow: { workflow_id: id, ...workflowFields },
          })}\n`,
        };
      }
      if (argv[1] === "status") {
        const id = argv[2] ?? "wf1";
        return {
          code: 0,
          stdout: `${JSON.stringify({
            run_id: id,
            status: state.status,
            workflows: [{ workflow_id: id, ...workflowFields }],
          })}\n`,
        };
      }
      throw new Error(`Unexpected depot args: ${argv.join(" ")}`);
    }

    await t.test("surfaces single-line workflow error message", async () => {
      const failed = await watchWithCli(
        [url, "--once"],
        {
          accept: (command) => basename(command) === "depot",
          invoke: (_command, argv) =>
            depotWorkflowPayload({ status: "failed", errorMessage: "No matching runners" }, argv),
        },
        { config: {} },
      );
      assert.equal(failed.code, 4, failed.out + failed.err);
      assert.equal(failed.verdict[0], "FAILED: workflow run completed as failure: No matching runners");
    });

    await t.test("collapses and clips multiline/oversized workflow errors within verdict bounds", async () => {
      const multiline = await watchWithCli(
        [url, "--once"],
        {
          accept: (command) => basename(command) === "depot",
          invoke: (_command, argv) =>
            depotWorkflowPayload(
              { status: "failed", errorMessage: `Runner failed:\n  pool offline\n\n${"x".repeat(3000)}` },
              argv,
            ),
        },
        { config: {} },
      );
      assert.equal(multiline.code, 4, multiline.out + multiline.err);
      assert.ok(multiline.verdict.length <= 20, multiline.out);
      assert.ok(
        Buffer.byteLength(multiline.out) <= 2048,
        `expected <= 2048 bytes, got ${Buffer.byteLength(multiline.out)}`,
      );
      assert.match(
        multiline.verdict[0] ?? "",
        /^FAILED: workflow run completed as failure: Runner failed: pool offline x+…$/,
      );
    });

    await t.test("retries transient CLI failures and recovers cleanly", async () => {
      let failedOnce = false;
      const transient = await watchWithCli(
        [url, "--interval", "0.02", "--timeout", "30"],
        {
          accept: (command) => basename(command) === "depot",
          invoke(_command, argv) {
            if (!failedOnce) {
              failedOnce = true;
              return { code: 1, stderr: "dial tcp: i/o timeout\n" };
            }
            return depotWorkflowPayload({ status: "finished" }, argv);
          },
        },
        { config: {} },
      );
      assert.equal(transient.code, 0, transient.out + transient.err);
      assert.match(transient.out, /retry 1\/5: .*i\/o timeout/);
      assert.equal(transient.verdict[0], "PASSED");
    });

    for (const [label, stderr] of /** @type {const} */ ([
      ["HTTP 401", "HTTP 401: Unauthorized\n"],
      ["HTTP 403", "HTTP 403: Forbidden\n"],
      ["HTTP 404", "HTTP 404: Not Found\n"],
    ])) {
      await t.test(`does not retry permanent Depot ${label} error`, async () => {
        let calls = 0;
        const permanent = await watchWithCli(
          [url, "--interval", "0.02"],
          {
            accept: (command) => basename(command) === "depot",
            invoke() {
              calls += 1;
              return { code: 1, stderr };
            },
          },
          { config: {} },
        );
        assert.equal(permanent.code, 7, permanent.out + permanent.err);
        assert.equal(calls, 1);
      });
    }

    await t.test("applies repository-specific timeoutSeconds from watch-pr.json", async () => {
      const timed = await watchWithCli(
        [url],
        {
          accept: (command) => basename(command) === "depot",
          invoke: (_command, argv) => depotWorkflowPayload({ status: "running" }, argv),
        },
        { config: { "*": { timeoutSeconds: 10 }, "workos/tars": { timeoutSeconds: 5 } } },
      );
      assert.equal(timed.code, 8, timed.out + timed.err);
      assert.match(timed.out, /^TIMEOUT: timed out after 5 s/m);
    });
  },
);
