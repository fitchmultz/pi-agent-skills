import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  CI_RUN,
  CI_SUITE,
  HEAD,
  PI_WORKFLOWS,
  check,
  ciRun,
  defined,
  open,
  reviewersPassed,
  thread,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { dispatchedCi } from "./fixtures/watch-pr-verdict-workflows.mjs";

/** @import { Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

// fitchmultz/pi#418 on 2026-11-10: GitHub had not created the pull_request run
// of CI. The pull request showed two passed reviewer checks and merge state
// CLEAN for 14 minutes, and a hand-made watcher reported it green.
nodeTest("CI registration can lag until a manual run reports jobs but does not prove PR path skips", async () => {
  const unregistered = { pullRequest: open(), workflows: PI_WORKFLOWS, checkRuns: reviewersPassed() };
  const once = await watch([unregistered]);
  assert.equal(once.code, 5);
  assert.equal(once.lines[0], "BLOCKED: not ready; waiting for: no run of 1 workflow (ci.yml)");
  assert.ok(once.lines.includes("expected checks: not registered: no run of 1 workflow (ci.yml)"));

  // An approval gate must not end the watch before CI registers and reports a failure.
  const needsApproval = {
    ...unregistered,
    pullRequest: open({ reviewDecision: "REVIEW_REQUIRED", mergeStateStatus: "BLOCKED" }),
  };
  const failed = await watch(
    [
      needsApproval,
      {
        ...needsApproval,
        runs: [ciRun("pull_request", "failure")],
        checkRuns: [...reviewersPassed(), check("build", "failure", CI_SUITE)],
      },
    ],
    { args: ["--timeout", "180"] },
  );
  assert.equal(failed.code, 4, failed.out);
  assert.match(failed.lines[0], /no run of 1 workflow \(ci.yml\)/);
  assert.equal(verdict(failed)[0], "BLOCKED: 1 check failed");

  // CI then ran through workflow_dispatch, which the pull request's own check list does not show.
  const running = await watch([dispatchedCi(null)]);
  assert.equal(running.code, 5);
  assert.equal(running.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");
  assert.ok(running.lines.includes("  pending: macos-restart-background"));

  // No pull_request run exists, so nothing shows whether the path-filtered workflows were skipped.
  const watched = await watch([unregistered, dispatchedCi(null), dispatchedCi("success")], {
    args: ["--interval", "0.05"],
  });
  assert.equal(watched.code, 9);
  assert.deepEqual(
    watched.lines.slice(0, 2).map((line) => line.replace(/^\S+ /, "")),
    [
      `waiting on ${HEAD.slice(0, 7)}: no run of 1 workflow (ci.yml)`,
      `waiting on ${HEAD.slice(0, 7)}: 1 check pending`,
    ],
  );
  assert.equal(
    verdict(watched)[0],
    "UNKNOWN: cannot tell whether env.yml, nix.yml were skipped by filters or have not started",
  );
  const registered = await watch([{ ...dispatchedCi("success"), runs: [ciRun("pull_request")] }]);
  assert.equal(registered.code, 0, registered.out);
  assert.ok(registered.lines.includes("expected checks: all present (1 workflow that every push starts)"));
});

// GitHub creates the check of a job that needs another job only when that job
// ends, and a run that needs approval or has an invalid file ends with no job.
nodeTest("a workflow run counts while its jobs do not exist", async () => {
  /**
   * @param {ReturnType<typeof ciRun>} run
   * @param {string[]} jobs
   */
  const state = (run, jobs) => ({
    pullRequest: open(),
    workflows: PI_WORKFLOWS,
    runs: [run],
    checkRuns: [...reviewersPassed(), ...jobs.map((name) => check(name, "success", CI_SUITE))],
  });
  const between = await watch([state(ciRun("pull_request", null), ["build-check"])]);
  assert.equal(between.code, 5);
  assert.equal(between.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");
  assert.ok(between.lines.includes("checks on abe04d4: 3 passed, 0 failed, 1 pending, 0 skipped"));
  assert.ok(between.lines.includes("  pending: workflow ci.yml"));

  const unapproved = await watch([state(ciRun("pull_request", "action_required"), [])]);
  assert.equal(unapproved.code, 4);
  assert.equal(unapproved.lines[0], "BLOCKED: 1 check failed");
  assert.ok(unapproved.lines.includes(`  failed: workflow ci.yml (action_required) ${CI_RUN}`));
});

// 100 `gh pr checks --watch` jobs in 30 days ended on "no checks reported".
nodeTest("a commit without checks can become ready after checks register", async () => {
  const bare = { pullRequest: open() };
  const late = await watch([bare, { ...bare, checkRuns: [check("build", "success")] }], {
    args: ["--interval", "0.05"],
    config: null,
  });
  assert.equal(late.code, 0);
  assert.match(late.lines[0], /waiting on abe04d4: checks may not have registered yet$/);
  assert.equal(verdict(late)[0], "READY");
  assert.ok(
    late.lines.includes("expected checks: none known (no required status checks, no workflow that every push starts)"),
  );
});

// A private repository on 2026-11-10: 15 checks passed, but none of the nine
// required Depot CI checks had been reported 75 minutes after the push.
nodeTest("required status checks that were never reported keep the pull request from READY", async () => {
  const rules = [
    { type: "pull_request", parameters: {} },
    {
      type: "required_status_checks",
      parameters: { required_status_checks: [{ context: "Depot CI / verify" }, { context: "Depot CI / checks" }] },
    },
  ];
  const state = {
    pullRequest: open({ mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" }),
    rules,
    checkRuns: [check("Review bot", "success")],
    statuses: [{ context: "app-verify", state: "success", target_url: "" }],
    comments: [
      {
        user: { login: "greptile-apps[bot]" },
        updated_at: "2026-11-10T16:30:56Z",
        body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
      },
    ],
  };
  const missing = await watch([state], { repo: "acme/app" });
  assert.equal(missing.code, 5);
  assert.equal(
    missing.lines[0],
    "BLOCKED: not ready; waiting for: 2 required checks not reported (Depot CI / verify, Depot CI / checks)",
  );

  const reported = await watch(
    [
      {
        ...state,
        checkRuns: [...state.checkRuns, check("Depot CI / verify", "success"), check("Depot CI / checks", "success")],
      },
    ],
    { repo: "acme/app" },
  );
  assert.equal(reported.code, 0);
  assert.ok(reported.lines.includes("expected checks: all present (2 required checks)"));
});

nodeTest("delayed PR workflows and unreported required checks keep waiting up to the watch timeout", async () => {
  const missingWorkflow = {
    pullRequest: open(),
    workflows: { "ci.yml": "on: pull_request\njobs: {}" },
    checkRuns: [check("lint", "success")],
  };
  const args = ["--interval", "400", "--timeout", "1200"];
  const missing = await watch([missingWorkflow], { config: null, args });
  assert.equal(missing.code, 5, missing.out);
  assert.equal(verdict(missing)[0], "BLOCKED: timed out after 1200 s; waiting for: no run of 1 workflow (ci.yml)");

  const required = {
    ...missingWorkflow,
    branch: { protection: { required_status_checks: { enforcement_level: "everyone", contexts: ["TARS review"] } } },
  };
  const waiting = await watch([required], { config: null, args });
  assert.equal(waiting.code, 5, waiting.out);
  assert.equal(
    verdict(waiting)[0],
    "BLOCKED: timed out after 1200 s; waiting for: no run of 1 workflow (ci.yml); 1 required check not reported (TARS review)",
  );
  const late = await watch(
    [
      required,
      required,
      {
        ...required,
        runs: [ciRun("pull_request")],
        checkRuns: [...required.checkRuns, check("TARS review", "success")],
      },
    ],
    { config: null, args },
  );
  assert.equal(late.code, 0, late.out);
  assert.deepEqual(late.sleeps, [400_000, 400_000]);
  const requiredOnly = await watch([{ ...required, checkRuns: [check("TARS review", "success")] }], {
    config: null,
    args: ["--once", "--required-checks-only"],
  });
  assert.equal(requiredOnly.code, 0, requiredOnly.out);
});

nodeTest("a workflow lookup error does not hide an already known blocker", async () => {
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    prFiles: [{ filename: "src/main.c" }],
    workflows: {
      "ci.yml": "on: pull_request",
      "firmware.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n",
    },
    fail: { endpoint: "/actions/workflows?", status: 503, body: { message: "Unavailable" }, stderr: "gh: HTTP 503" },
  };
  /** @type {[string, Poll, number][]} */
  const blockers = [
    [
      "failed check",
      {
        runs: [ciRun("pull_request", "failure")],
        checkRuns: [...reviewersPassed(), check("build", "failure", CI_SUITE)],
      },
      4,
    ],
    [
      "open thread",
      {
        pullRequest: open({ potentialMergeCommit: null }),
        checkRuns: reviewersPassed(),
        threads: [thread("src/main.c", 1, "Please fix")],
      },
      3,
    ],
    ["merge conflict", { pullRequest: open({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }) }, 2],
    ["changes requested", { pullRequest: open({ reviewDecision: "CHANGES_REQUESTED" }) }, 6],
  ];
  for (const [name, blocker, code] of blockers) {
    const result = await watch([{ ...state, ...blocker }], { args: ["--timeout", "120"] });
    assert.equal(result.code, code, `${name}: ${result.out}`);
    assert.deepEqual(result.sleeps, [], name);
  }
});

nodeTest(
  "only explicitly disabled workflows stop waiting for an inferred run, never for a required check",
  async () => {
    const path = ".github/workflows/firmware.yml";
    const state = {
      pullRequest: open({ changedFiles: 1 }),
      prFiles: [{ filename: "src/main.c" }],
      workflows: { "firmware.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n" },
      runs: [ciRun("pull_request")],
      checkRuns: reviewersPassed(),
      workflowPages: [
        [
          { path: "dynamic/firmware.yml", state: "disabled_manually" },
          { path, state: "active" },
        ],
      ],
    };
    const disabled = { ...state, workflowPages: [[], [{ path, state: "disabled_manually" }]] };
    const watched = await watch([state, disabled], { args: ["--timeout", "180"] });
    assert.equal(watched.code, 0, watched.out);
    assert.match(watched.lines[0], /no run of 1 workflow \(firmware.yml\)/);
    assert.equal(watched.calls.filter(({ argv }) => defined(argv[1]).includes("/actions/workflows?")).length, 2);

    const required = await watch([
      {
        ...disabled,
        branch: { protection: { required_status_checks: { contexts: ["Firmware"] } } },
      },
    ]);
    assert.equal(required.code, 5, required.out);
    assert.equal(required.lines[0], "BLOCKED: not ready; waiting for: 1 required check not reported (Firmware)");
    const failed = await watch([
      {
        ...disabled,
        runs: [{ ...ciRun("pull_request", "failure"), path }],
        checkRuns: [...reviewersPassed(), check("Firmware", "failure", CI_SUITE)],
      },
    ]);
    assert.equal(failed.code, 4, failed.out);
    assert.ok(!failed.calls.some(({ argv }) => defined(argv[1]).includes("/actions/workflows?")));
    const unavailable = await watch([
      {
        ...state,
        fail: { endpoint: "/actions/workflows?", status: 404, body: { message: "Not Found" }, stderr: "gh: HTTP 404" },
      },
    ]);
    assert.equal(unavailable.code, 7, unavailable.out);
  },
);
