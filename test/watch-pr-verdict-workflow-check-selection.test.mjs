import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  CI_SUITE,
  HEAD,
  OLD,
  check,
  ciRun,
  defined,
  open,
  reviewersPassed,
  verdict,
  watch,
  watchedPr,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { nextCiRun, sharedCommit, siblingPr } from "./fixtures/watch-pr-verdict-workflows.mjs";

const disputedDispositions = /** @type {const} */ ([
  ["cancelled", "failure"],
  ["skipped", "success"],
  ["skipped", "failure"],
  ["skipped", null],
]);
for (const [first, next] of disputedDispositions) {
  nodeTest(`--check retains verified ${first} over an unlinked ${next ?? "pending"} run`, async () => {
    const state = sharedCommit(first, next, []);
    const [unknown, verified] = state.runs;
    const polls = {
      ...state,
      runs: [
        { ...unknown, name: "CI" },
        { ...verified, name: "CI" },
      ],
      runDetails: { [unknown.id]: unknown },
    };
    const confirmed = { [unknown.id]: { ...unknown, pull_requests: [watchedPr] } };
    const args = ["--once", "--check", "CI / build"];
    const result = await watch([polls], { args, subprocess: first === "cancelled" || next === "success" });
    assert.equal(result.code, 4, result.out);
    assert.ok(result.out.includes(`build (${first})`));

    if (next === null) {
      const noJob = { ...polls, checkRuns: polls.checkRuns.slice(1) };
      const pending = await watch([noJob], { args });
      assert.equal(pending.code, 4, pending.out);
      assert.ok(pending.out.includes(`build (${first})`));
      const confirmedRerun = await watch([{ ...noJob, runDetails: confirmed }], { args });
      assert.equal(confirmedRerun.code, 5, confirmedRerun.out);
    }
    if (next === "success") {
      const passed = await watch([{ ...polls, runDetails: confirmed }], { args });
      assert.equal(passed.code, 0, passed.out);

      const reviewed = await watch([polls], {
        config: { "*": { reviewers: [{ name: "CI review", check: "CI / build" }] } },
      });
      assert.equal(reviewed.code, 8, reviewed.out);
      assert.match(reviewed.out, /CI review did not sign off: skipped on abe04d4/);
    }
    if (next === "failure") {
      const ordinary = await watch([polls], { config: { "*": { optionalChecks: ["CI / build"] } } });
      assert.equal(ordinary.code, 4, ordinary.out);
      assert.match(ordinary.out, /failed: build \(failure\)/);
    }
  });
}

nodeTest("a displaced verified check on a known prior workflow still explains the stale wait", async () => {
  const oldPr = { ...watchedPr, head: { sha: OLD } };
  const skipped = { ...ciRun("pull_request", "skipped", [oldPr]), name: "CI" };
  const unlinked = { ...nextCiRun(skipped, "success", []), name: "CI" };
  const observed = {
    pullRequest: open({ headRefOid: OLD }),
    runs: [{ ...skipped, status: "in_progress", conclusion: null }],
    checkRuns: [check("build", null, skipped.check_suite_id)],
  };
  const moved = {
    pullRequest: open(),
    commits: [OLD, HEAD],
    runsBySha: { [OLD]: [unlinked, skipped] },
    checkRunsBySha: {
      [OLD]: [check("build", "skipped", skipped.check_suite_id), check("build", "success", unlinked.check_suite_id)],
    },
    runDetails: { [unlinked.id]: unlinked },
  };
  const result = await watch([observed, moved], {
    args: ["--interval", "0.05", "--timeout", "20", "--check", "CI / build"],
    subprocess: true,
  });
  assert.equal(result.code, 5, result.out);
  assert.match(verdict(result)[0], /CI \/ build: skipped on 11a9aa0, not on abe04d4/);
});

nodeTest("a newer unverified success cannot displace the PR's passing required check", async () => {
  const state = sharedCommit("success", "success", []);
  state.rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }];
  const result = await watch([state]);
  assert.equal(result.lines[0], "READY", result.out);
});

nodeTest("a newer unverified non-green run never signs off on the watched PR", async () => {
  /** @type {[string | null, number, RegExp][]} */
  const dispositions = [
    ["failure", 4, /failed: build \(failure\)/],
    [null, 5, /1 check pending/],
    ["skipped", 5, /1 required check not reported \(build\)/],
  ];
  for (const [conclusion, code, reason] of dispositions) {
    const state = sharedCommit("success", conclusion, []);
    state.rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }];
    const result = await watch([state]);
    assert.equal(result.code, code, result.out);
    assert.match(result.out, reason);

    const selected = await watch([state], { args: ["--once", "--check", "build"] });
    assert.equal(selected.code, 5, selected.out);
  }
});

nodeTest("a displaced verified skip cannot satisfy an ordinary required check", async () => {
  const state = sharedCommit("skipped", "success", []);
  state.rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }];
  const result = await watch([state]);
  assert.equal(result.code, 5, result.out);
  assert.match(result.out, /1 required check not reported \(build\)/);
});

nodeTest("a required check from an unverified workflow run does not satisfy the requirement", async () => {
  const state = {
    pullRequest: open(),
    workflows: { "ci.yml": "on:\n  pull_request:\n" },
    runs: [ciRun("pull_request", "success", [])],
    checkRuns: [...reviewersPassed(), check("build", "success", CI_SUITE)],
    rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }],
  };
  const result = await watch([state]);
  assert.equal(result.code, 5, result.out);
  assert.match(result.lines[0], /1 required check not reported \(build\)/);
});

nodeTest(
  "external app checks scoped to another PR or base are excluded per job while empty associations stay",
  async () => {
    const externalSuite = 990_001;
    /** @param {Record<string, unknown>} extra */
    const externalCheck = (extra) => ({ ...check("External Gate", "success", externalSuite), ...extra });
    const withoutSuite = {
      ...externalCheck({ pull_requests: [siblingPr] }),
      check_suite: undefined,
    };

    // Explicit sibling PR association on a non-Actions check app (with or without check_suite) cannot pass --check.
    for (const foreign of [externalCheck({ pull_requests: [siblingPr] }), withoutSuite]) {
      const blocked = await watch([{ pullRequest: open(), checkRuns: [foreign] }], {
        args: ["--once", "--check", "External Gate"],
      });
      assert.equal(blocked.code, 5, blocked.out);
      assert.match(blocked.lines[0], /External Gate: not started on abe04d4/);
    }

    // An external app check tied to an older base on the same PR is excluded once retargeted.
    const wrongBase = await watch(
      [{ pullRequest: open({ baseRefName: "release" }), checkRuns: [externalCheck({ pull_requests: [watchedPr] })] }],
      { args: ["--once", "--check", "External Gate"] },
    );
    assert.equal(wrongBase.code, 5, wrongBase.out);
    assert.match(wrongBase.lines[0], /External Gate: not started on abe04d4/);

    // Per-job filtering inside a shared external check_suite keeps this PR's job and drops only the sibling's job.
    const ownFailure = { ...check("External Gate", "failure", externalSuite), pull_requests: [watchedPr] };
    const siblingSuccess = { ...check("External Gate", "success", externalSuite), pull_requests: [siblingPr] };
    const keptFailure = await watch([{ pullRequest: open(), checkRuns: [ownFailure, siblingSuccess] }], {
      args: ["--once", "--check", "External Gate"],
    });
    assert.equal(keptFailure.code, 4, keptFailure.out);
    assert.match(keptFailure.lines[0], /External Gate \(failure\)/);

    const ownEmpty = { ...check("External Gate", "success", externalSuite), pull_requests: [] };
    const siblingFailure = { ...check("External Gate", "failure", externalSuite), pull_requests: [siblingPr] };
    const keptEmpty = await watch([{ pullRequest: open(), checkRuns: [ownEmpty, siblingFailure] }], {
      args: ["--once", "--check", "External Gate"],
    });
    assert.equal(keptEmpty.code, 0, keptEmpty.out);
    assert.equal(keptEmpty.lines[0], "READY");

    // External app check with empty associations and missing check_suite is preserved.
    const noSuiteEmpty = { ...check("External Gate", "success"), check_suite: undefined, pull_requests: [] };
    const preserved = await watch([{ pullRequest: open(), checkRuns: [noSuiteEmpty] }], {
      args: ["--once", "--check", "External Gate"],
    });
    assert.equal(preserved.code, 0, preserved.out);
    assert.equal(preserved.lines[0], "READY");
  },
);

nodeTest("push/manual jobs keep push semantics and unverified fork PR runs still cannot pass --check", async () => {
  // Even if GitHub attaches sibling PR metadata to a push or workflow_dispatch job, push semantics remain intact.
  for (const event of ["push", "workflow_dispatch"]) {
    const state = sharedCommit("success", "failure");
    state.runs[0].event = event;
    defined(state.checkRuns[0]).pull_requests = [siblingPr];
    const failed = await watch([state]);
    assert.equal(failed.code, 4, failed.out);
    assert.match(failed.out, /failed: build \(failure\)/);

    const passed = await watch(
      [
        {
          pullRequest: open(),
          runs: [ciRun(event, "success", [siblingPr])],
          checkRuns: [{ ...check("build", "success", CI_SUITE), pull_requests: [siblingPr] }],
        },
      ],
      { args: ["--once", "--check", "build"] },
    );
    assert.equal(passed.code, 0, passed.out);
    assert.equal(passed.lines[0], "READY");
  }

  // Unverified fork pull_request runs with empty associations still cannot pass --check.
  const unverifiedFork = await watch(
    [
      {
        pullRequest: open(),
        runs: [ciRun("pull_request", "success", [])],
        checkRuns: [{ ...check("build", "success", CI_SUITE), pull_requests: [] }],
      },
    ],
    { args: ["--once", "--check", "build"] },
  );
  assert.equal(unverifiedFork.code, 5, unverifiedFork.out);
  assert.match(unverifiedFork.lines[0], /build: not started on abe04d4/);
});

nodeTest(
  "--check blocks READY on mid-read base retarget even for unchanged SHA while ignoring unrelated merge gates",
  async () => {
    // Retarget main -> release mid-read must not let `Gate (main)` claim READY.
    const suffixedMidRead = {
      pullRequest: open({ baseRefName: "main" }),
      checkRuns: [check("Gate (main)", "success")],
      confirmBaseRef: "release",
    };
    const onceSuffixed = await watch([suffixedMidRead], { args: ["--once", "--check", "Gate"] });
    assert.equal(onceSuffixed.code, 5, onceSuffixed.out);
    assert.equal(onceSuffixed.lines[0], "BLOCKED: not ready; waiting for: PR base changed during the read");

    const polledSuffixed = await watch(
      [
        suffixedMidRead,
        { pullRequest: open({ baseRefName: "release" }), checkRuns: [check("Gate (main)", "success")] },
        {
          pullRequest: open({ baseRefName: "release" }),
          checkRuns: [check("Gate (main)", "success"), check("Gate (release)", "success")],
        },
      ],
      { args: ["--interval", "0.05", "--timeout", "60", "--check", "Gate"] },
    );
    assert.equal(polledSuffixed.code, 0, polledSuffixed.out);
    assert.match(polledSuffixed.lines[0], /PR base changed during the read/);
    assert.match(defined(polledSuffixed.lines[1]), /Gate: not started on abe04d4/);
    assert.equal(verdict(polledSuffixed)[0], "READY");

    // Retarget main -> release mid-read must not let an old-base PR workflow result claim READY.
    const oldBaseWorkflow = {
      pullRequest: open({ baseRefName: "main" }),
      runs: [ciRun("pull_request", "success", [watchedPr])],
      checkRuns: [check("build", "success", CI_SUITE)],
      confirmBaseRef: "release",
    };
    const onceWorkflow = await watch([oldBaseWorkflow], { args: ["--once", "--check", "build"] });
    assert.equal(onceWorkflow.code, 5, onceWorkflow.out);
    assert.equal(onceWorkflow.lines[0], "BLOCKED: not ready; waiting for: PR base changed during the read");

    const polledWorkflow = await watch(
      [
        oldBaseWorkflow,
        {
          pullRequest: open({ baseRefName: "release" }),
          runs: [ciRun("pull_request", "success", [watchedPr])],
          checkRuns: [check("build", "success", CI_SUITE)],
        },
      ],
      { args: ["--interval", "0.05", "--timeout", "20", "--check", "build"] },
    );
    assert.equal(polledWorkflow.code, 5, polledWorkflow.out);
    assert.match(polledWorkflow.lines[0], /PR base changed during the read/);
    assert.equal(
      verdict(polledWorkflow)[0],
      "BLOCKED: timed out after 20 s; waiting for: build: not started on abe04d4",
    );

    // Unrelated merge gates changing mid-read (draft, behind, review decision, base head advance on same baseRef) stay ignored.
    for (const mutation of [
      { confirmIsDraft: true },
      { confirmMergeState: "BEHIND" },
      { confirmReviewDecision: "CHANGES_REQUESTED" },
      { confirmBaseHead: OLD },
    ]) {
      const ignored = await watch(
        [
          {
            pullRequest: open({ baseRefName: "main" }),
            checkRuns: [check("Gate (main)", "success")],
            ...mutation,
          },
        ],
        { args: ["--once", "--check", "Gate"] },
      );
      assert.equal(ignored.code, 0, ignored.out);
      assert.equal(ignored.lines[0], "READY");
    }
  },
);
