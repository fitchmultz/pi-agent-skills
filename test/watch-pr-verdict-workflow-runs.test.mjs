import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  CI_RUN,
  CI_SUITE,
  DURABLE,
  HEAD,
  OLD,
  PI_WORKFLOWS,
  check,
  ciJobs,
  ciRun,
  defined,
  open,
  reviewersPassed,
  thread,
  verdict,
  watch,
  watchedPr,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

/** @import { Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

// fitchmultz/pi#418 on 2026-11-10: GitHub had not created the pull_request run
// of CI. The pull request showed two passed reviewer checks and merge state
// CLEAN for 14 minutes, and a hand-made watcher reported it green.
nodeTest("a commit whose CI has not started is never READY", async () => {
  const unregistered = { pullRequest: open(), workflows: PI_WORKFLOWS, checkRuns: reviewersPassed() };
  const once = await watch([unregistered]);
  assert.equal(once.code, 5);
  assert.equal(once.lines[0], "BLOCKED: not ready; waiting for: no run of 1 workflow (ci.yml)");
  assert.ok(once.lines.includes(`checks on ${HEAD.slice(0, 7)}: 2 passed, 0 failed, 0 pending, 0 skipped`));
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
  /** @param {string | null} last */
  const dispatched = (last) => ({
    ...unregistered,
    checkRuns: [...reviewersPassed(), ...ciJobs(last)],
    runs: [ciRun("workflow_dispatch", last)],
  });
  const running = await watch([dispatched(null)]);
  assert.equal(running.code, 5);
  assert.equal(running.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");
  assert.ok(running.lines.includes("  pending: macos-restart-background"));

  // No pull_request run exists, so nothing shows whether the path-filtered workflows were skipped.
  const watched = await watch([unregistered, dispatched(null), dispatched("success")], {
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

  // A pull_request run tied to a different PR cannot prove path-filtered workflows on this PR were skipped.
  const otherPrRun = await watch([
    {
      ...dispatched("success"),
      runs: [
        ciRun("workflow_dispatch"),
        {
          ...ciRun("pull_request", "success", [{ number: 419, base: { ref: "release" }, head: { sha: HEAD } }]),
          id: 42858443184,
          check_suite_id: CI_SUITE + 1,
        },
      ],
    },
  ]);
  assert.equal(otherPrRun.code, 9);
  assert.equal(
    otherPrRun.lines[0],
    "UNKNOWN: cannot tell whether env.yml, nix.yml were skipped by filters or have not started",
  );

  // A fork PR run with empty pull_requests: [] is ruled out cleanly when the complete changed-file list
  // proves path-filtered workflows did not match.
  const forkDocsOnly = await watch([
    {
      ...dispatched("success"),
      pullRequest: open({ changedFiles: 1 }),
      prFiles: [{ filename: "README.md" }],
      runs: [ciRun("pull_request", "success", [])],
    },
  ]);
  assert.equal(forkDocsOnly.code, 0, forkDocsOnly.out);
  assert.equal(forkDocsOnly.lines[0], "READY");

  // A matching path requires a workflow run. Without the file list, the missing PR association leaves it UNKNOWN.
  const forkMatchedPath = await watch([
    {
      ...dispatched("success"),
      pullRequest: open({ changedFiles: 1 }),
      prFiles: [{ filename: "flake.nix" }],
      runs: [ciRun("pull_request", "success", [])],
      branch: { protection: { enabled: true, required_status_checks: { contexts: ["build-check"] } } },
    },
  ]);
  assert.equal(forkMatchedPath.code, 5, forkMatchedPath.out);
  assert.equal(
    forkMatchedPath.lines[0],
    "BLOCKED: not ready; waiting for: no run of 1 workflow (nix.yml); 1 required check not reported (build-check)",
  );

  const unassociatedNoFiles = await watch([{ ...dispatched("success"), runs: [ciRun("pull_request", "success", [])] }]);
  assert.equal(unassociatedNoFiles.code, 9);
  assert.equal(
    unassociatedNoFiles.lines[0],
    "UNKNOWN: cannot tell whether env.yml, nix.yml were skipped by filters or have not started (workflow run lacks PR association)",
  );

  // A matching extension under `paths` proves the workflow should have run.
  const forkGlobWorkflow = await watch([
    {
      ...dispatched("success"),
      workflows: {
        "ci.yml": PI_WORKFLOWS["ci.yml"],
        "js.yml": "name: JS\non:\n  pull_request:\n    branches: [main]\n    paths:\n      - '**.js'\njobs: {}\n",
      },
      pullRequest: open({ changedFiles: 1 }),
      prFiles: [{ filename: "src/index.js" }],
      runs: [ciRun("pull_request", "success", [])],
    },
  ]);
  assert.equal(forkGlobWorkflow.code, 5, forkGlobWorkflow.out);
  assert.equal(forkGlobWorkflow.lines[0], "BLOCKED: not ready; waiting for: no run of 1 workflow (js.yml)");

  // Retargeting a PR without changing head invalidates the cached changed-file list and blocks false READY.
  const multiBranchWorkflows = {
    "ci.yml": "name: CI\non:\n  pull_request:\n    branches: [main, release]\njobs: {}\n",
    "nix.yml": "name: Nix\non:\n  pull_request:\n    branches: [main, release]\n    paths: ['flake.nix']\njobs: {}\n",
  };
  const forkRetargeted = await watch(
    [
      {
        ...dispatched("success"),
        workflows: multiBranchWorkflows,
        pullRequest: open({
          baseRefName: "main",
          baseRefOid: "1111111111111111111111111111111111111111",
          changedFiles: 1,
        }),
        confirmBaseRef: "release",
        confirmBaseHead: "2222222222222222222222222222222222222222",
        prFiles: [{ filename: "README.md" }],
        runs: [ciRun("pull_request", "success", [])],
      },
      {
        ...dispatched("success"),
        workflows: multiBranchWorkflows,
        pullRequest: open({
          baseRefName: "release",
          baseRefOid: "2222222222222222222222222222222222222222",
          changedFiles: 1,
        }),
        prFiles: [{ filename: "flake.nix" }],
        runs: [ciRun("pull_request", "success", [])],
      },
    ],
    { args: ["--interval", "0.05", "--timeout", "20"] },
  );
  assert.equal(forkRetargeted.code, 5, forkRetargeted.out);
  assert.equal(
    verdict(forkRetargeted)[0],
    "BLOCKED: timed out after 20 s; waiting for: no run of 1 workflow (nix.yml)",
  );

  // Under --once, a base move during READY confirmation exits 5 immediately instead of re-polling
  // (the second stable green poll ensures a retry regression fails fast with exit 0 instead of hanging).
  const stableGreenPoll = {
    ...dispatched("success"),
    workflows: multiBranchWorkflows,
    pullRequest: open({ baseRefName: "main", baseRefOid: "2222222222222222222222222222222222222222" }),
    runs: [ciRun("pull_request")],
  };
  const onceBaseMoved = await watch(
    [
      {
        ...dispatched("success"),
        workflows: multiBranchWorkflows,
        pullRequest: open({ baseRefName: "main", baseRefOid: "1111111111111111111111111111111111111111" }),
        confirmBaseHead: "2222222222222222222222222222222222222222",
        runs: [ciRun("pull_request")],
      },
      stableGreenPoll,
    ],
    { args: ["--once"] },
  );
  assert.equal(onceBaseMoved.code, 5, onceBaseMoved.out);
  assert.equal(onceBaseMoved.lines[0], "BLOCKED: not ready; waiting for: PR base changed during the read");

  // Under --once, a head push during READY confirmation reports the moved head without relabeling evaluated checks.
  const onceHeadMoved = await watch(
    [
      {
        ...dispatched("success"),
        workflows: multiBranchWorkflows,
        pullRequest: open(),
        confirmHead: OLD,
        runs: [ciRun("pull_request")],
      },
      stableGreenPoll,
    ],
    { args: ["--once"] },
  );
  assert.equal(onceHeadMoved.code, 5, onceHeadMoved.out);
  assert.equal(onceHeadMoved.lines[0], "BLOCKED: not ready; waiting for: PR head changed during the read");
  assert.equal(onceHeadMoved.lines[2], `commit: evaluated ${HEAD}; head moved to ${OLD}`);
  assert.match(defined(onceHeadMoved.lines[3]), new RegExp(`^checks on ${HEAD.slice(0, 7)}: `));

  // With the pull_request run, GitHub has evaluated every pull_request workflow for this commit.
  const registered = await watch([{ ...dispatched("success"), runs: [ciRun("pull_request")] }]);
  assert.equal(registered.code, 0);
  assert.deepEqual(registered.lines, [
    "READY",
    "pr: https://github.com/fitchmultz/pi/pull/418",
    `commit: ${HEAD} (head did not move during this watch)`,
    `checks on ${HEAD.slice(0, 7)}: 5 passed, 0 failed, 0 pending, 0 skipped`,
    "expected checks: all present (1 workflow that every push starts)",
    "reviewers:",
    `  ${DURABLE}: passed on ${HEAD.slice(0, 7)}`,
    `  Cursor automation: passed on ${HEAD.slice(0, 7)}`,
    "unresolved review threads: 0",
    "merge: MERGEABLE; GitHub merge state CLEAN; review decision none",
  ]);
});

const siblingPr = { ...watchedPr, number: 419 };

nodeTest("a push or another PR's run of the same workflow cannot stand in for this PR's CI", async () => {
  const state = {
    pullRequest: open(),
    checkRuns: [...reviewersPassed(), check("lint", "success", CI_SUITE)],
    workflows: { "ci.yml": "on: [push, pull_request, workflow_dispatch]\n" },
  };
  const sibling = ciRun("pull_request", "success", [siblingPr]);
  /** @type {[ReturnType<typeof ciRun>, ReturnType<typeof ciRun>?][]} */
  const runs = [
    [ciRun("push")],
    [sibling],
    [ciRun("pull_request", "success", []), sibling],
    [ciRun("pull_request", "success", [{ ...watchedPr, base: { ref: "release" } }])],
  ];
  for (const [run, detail = run] of runs) {
    const missing = await watch([{ ...state, runs: [run], runDetails: { [run.id]: detail } }]);
    assert.equal(missing.code, 5, missing.out);
    assert.match(missing.lines[0], /no run of 1 workflow \(ci.yml\)/);
  }
});

/**
 * @param {ReturnType<typeof ciRun>} previous
 * @param {string | null} conclusion
 * @param {typeof watchedPr[]} pullRequests
 */
function nextCiRun(previous, conclusion, pullRequests) {
  const id = previous.id + 1;
  return {
    ...ciRun(previous.event, conclusion, pullRequests),
    id,
    check_suite_id: previous.check_suite_id + 1,
    html_url: `https://github.com/fitchmultz/pi/actions/runs/${id}`,
  };
}

/** @typedef {ReturnType<typeof ciRun> & {head_branch?: string}} SharedRun */
/**
 * @param {string | null} earlier
 * @param {string | null} later
 * @param {typeof watchedPr[]} [pullRequests]
 * @param {string} [event]
 * @returns {Poll & {
 *   runs: [SharedRun, SharedRun],
 *   checkRuns: (ReturnType<typeof check> & {pull_requests?: typeof watchedPr[]})[]
 * }}
 */
function sharedCommit(earlier, later, pullRequests = [siblingPr], event = "pull_request") {
  const first = ciRun(event, earlier, [watchedPr]);
  const newest = nextCiRun(first, later, pullRequests);
  const firstJob = check("build", earlier, first.check_suite_id);
  const newestJob = check("build", later, newest.check_suite_id);
  return {
    pullRequest: open({ headRefName: "feature", headRepository: { nameWithOwner: "fitchmultz/pi" } }),
    workflows: { "ci.yml": `on: ${event}\n` },
    runs: [newest, first],
    checkRuns: [newestJob, firstJob, ...reviewersPassed()],
  };
}

nodeTest("shared commit: a newer sibling success cannot clear the watched PR's failure", async () => {
  const result = await watch([sharedCommit("failure", "success")]);
  assert.equal(result.code, 4, result.out);
  assert.match(result.out, /failed: build \(failure\)/);
});

for (const conclusion of ["failure", null]) {
  nodeTest(`shared commit: a sibling's ${conclusion ?? "pending job"} cannot block a healthy PR`, async () => {
    const result = await watch([sharedCommit("success", conclusion)]);
    assert.equal(result.code, 0, result.out);
  });
}

nodeTest("shared commit: only a rerun associated with this PR and base can replace its failure", async () => {
  /** @type {[typeof watchedPr[], number][]} */
  const reruns = [
    [[watchedPr], 0],
    [[siblingPr, watchedPr], 0],
    [[{ ...watchedPr, base: { ref: "release" } }], 4],
  ];
  for (const [associations, code] of reruns) {
    const result = await watch([sharedCommit("failure", "success", associations)]);
    assert.equal(result.code, code, result.out);
  }
});

nodeTest("shared commit: pull_request_target runs without jobs still belong to their own PR", async () => {
  for (const conclusion of ["action_required", null]) {
    const state = sharedCommit("success", conclusion, [siblingPr], "pull_request_target");
    state.checkRuns.shift();
    const result = await watch([state]);
    assert.equal(result.code, 0, result.out);
  }
  const state = sharedCommit("action_required", "success", [siblingPr], "pull_request_target");
  state.checkRuns = reviewersPassed();
  const failed = await watch([state]);
  assert.equal(failed.code, 4, failed.out);
  assert.match(failed.out, /failed: workflow ci.yml \(action_required\)/);
});

/** @type {[string, string, number][]} */
const otherBranches = [
  ["failure", "success", 4],
  ["success", "failure", 0],
];
for (const [earlier, later, code] of otherBranches) {
  nodeTest(`shared commit: another head branch's ${later} is excluded even with empty PR lists`, async () => {
    const state = sharedCommit(earlier, later, []);
    state.runs[1].pull_requests = [];
    state.runs[1].head_branch = "feature";
    state.runs[0].head_branch = "other-feature";
    const result = await watch([state]);
    assert.equal(result.code, code, result.out);
    assert.ok(result.calls.some(({ argv }) => argv.some((arg) => arg.includes("headRefName"))));
  });
}

nodeTest("shared commit: a job's PR association identifies its run when the run list omits it", async () => {
  /** @type {[typeof watchedPr, number][]} */
  const jobs = [
    [siblingPr, 4],
    [watchedPr, 0],
  ];
  for (const [association, code] of jobs) {
    const state = sharedCommit("failure", "success", []);
    defined(state.checkRuns[0]).pull_requests = [association];
    const result = await watch([state]);
    assert.equal(result.code, code, result.out);
  }
});

/** @type {[string, string, typeof watchedPr | null, number][]} */
const runAssociations = [
  ["failure", "success", siblingPr, 4],
  ["failure", "success", watchedPr, 0],
  ["failure", "success", null, 4],
  ["success", "failure", siblingPr, 0],
];
for (const [earlier, later, association, code] of runAssociations) {
  nodeTest(`shared commit: run details link a contested ${later} to ${association?.number ?? "no PR"}`, async () => {
    const state = sharedCommit(earlier, later, []);
    const [run] = state.runs;
    run.head_branch = "feature";
    state.runDetails = { [run.id]: { ...run, pull_requests: association ? [association] : [] } };
    const result = await watch([state], { subprocess: association === watchedPr });
    assert.equal(result.code, code, result.out);
    assert.ok(result.calls.some(({ argv }) => argv[1] === `repos/fitchmultz/pi/actions/runs/${run.id}`));
  });
}

nodeTest("shared commit: only a verified success can clear the watched PR's cancellation", async () => {
  const state = sharedCommit("cancelled", "success", []);
  const [run, watched] = state.runs;
  const alone = await watch([{ ...state, runs: [watched], checkRuns: state.checkRuns.slice(1) }]);
  assert.equal(alone.code, 4, alone.out);

  /** @type {[typeof watchedPr[], number | null][]} */
  const reruns = [
    [[watchedPr], 0],
    [[siblingPr], alone.code],
    [[], alone.code],
  ];
  for (const [pull_requests, code] of reruns) {
    state.runDetails = { [run.id]: { ...run, pull_requests } };
    const result = await watch([state]);
    assert.equal(result.code, code, result.out);
    if (code === alone.code) {
      assert.match(result.out, /failed: build \(cancelled\)/);
    }
    assert.ok(result.calls.some(({ argv }) => argv[1] === `repos/fitchmultz/pi/actions/runs/${run.id}`));
  }
});

/** @type {[string, string | null][]} */
const disputedDispositions = [
  ["cancelled", "failure"],
  ["skipped", "success"],
  ["skipped", "failure"],
  ["skipped", null],
];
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

nodeTest("shared commit: a failure on a separate workflow can belong to another PR", async () => {
  const state = sharedCommit("success", "failure", []);
  const [run] = state.runs;
  run.path = ".github/workflows/other.yml";
  defined(state.checkRuns[0]).name = "package";
  /** @type {[typeof watchedPr, number][]} */
  const associations = [
    [siblingPr, 0],
    [watchedPr, 4],
  ];
  for (const [association, code] of associations) {
    state.runDetails = { [run.id]: { ...run, pull_requests: [association] } };
    const result = await watch([state]);
    assert.equal(result.code, code, result.out);
  }
});

nodeTest("shared commit: a verified rerun clears an older unlinked failure of the same job", async () => {
  const state = sharedCommit("failure", "success", [watchedPr]);
  state.runs[1].pull_requests = [];
  state.runs.reverse();
  state.checkRuns.reverse();
  const result = await watch([state]);
  assert.equal(result.code, 0, result.out);
});

nodeTest("shared commit: a verified lint run cannot validate an earlier unlinked build", async () => {
  const state = sharedCommit("failure", "success", []);
  const lint = nextCiRun(state.runs[0], "success", [watchedPr]);
  state.runs.unshift(lint);
  state.checkRuns.unshift(check("lint", "success", lint.check_suite_id));
  const result = await watch([state]);
  assert.equal(result.code, 4, result.out);
  assert.match(result.out, /failed: build \(failure\)/);
});

nodeTest("shared commit: an unlinked success cannot clear a workflow failure without jobs", async () => {
  const state = sharedCommit("action_required", "success", []);
  state.checkRuns.splice(1, 1);
  const result = await watch([state]);
  assert.equal(result.code, 4, result.out);
  assert.match(result.out, /failed: workflow ci.yml \(action_required\)/);
});

nodeTest("shared commit: a sibling's job cannot satisfy a required check", async () => {
  for (const listed of [[siblingPr], []]) {
    const state = sharedCommit("success", "success", listed);
    const [run] = state.runs;
    state.runDetails = { [run.id]: { ...run, pull_requests: [siblingPr] } };
    defined(state.checkRuns[1]).name = "test";
    state.rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }];
    const result = await watch([state], { args: ["--once", "--required-checks-only"] });
    assert.equal(result.code, 5, result.out);
    assert.match(result.lines[0], /required check not reported \(build\)/);
  }
});

nodeTest("shared commit: push and manual workflows still count regardless of PR associations", async () => {
  for (const event of ["push", "workflow_dispatch"]) {
    const state = sharedCommit("success", "failure");
    state.runs[0].event = event;
    const result = await watch([state]);
    assert.equal(result.code, 4, result.out);
    assert.match(result.out, /failed: build \(failure\)/);
  }
});

for (const event of ["push", "workflow_dispatch"]) {
  for (const source of ["branch", "repository"]) {
    nodeTest(`same commit: a ${event} success from another ${source} cannot clear a job failure`, async () => {
      const failed = {
        ...ciRun(event, "failure", [watchedPr]),
        head_sha: HEAD,
        head_branch: "feature",
        head_repository: { full_name: "fitchmultz/pi" },
      };
      const passed = {
        ...nextCiRun(failed, "success", [siblingPr]),
        head_sha: HEAD,
        head_branch: "feature",
        head_repository: { full_name: "Fitchmultz/pi" },
      };
      const other =
        source === "branch"
          ? { ...passed, head_branch: "another-feature" }
          : { ...passed, head_repository: { full_name: "fork/pi" } };
      const state = {
        pullRequest: open(),
        checkRuns: [check("build", "failure", failed.check_suite_id), check("build", "success", passed.check_suite_id)],
        runs: [other, failed],
      };
      const options = { config: null, subprocess: event === "push" && source === "branch" };
      const result = await watch([state], options);
      assert.equal(result.code, 4, result.out);
      assert.match(result.out, /failed: build \(failure\)/);

      const rerun = await watch([{ ...state, runs: [passed, failed] }], { config: null });
      assert.equal(rerun.code, 0, rerun.out);
    });
  }
}

for (const conclusion of ["cancelled", "skipped"]) {
  for (const source of ["workflow file", "event"]) {
    nodeTest(`a new check from another ${source} cannot hide a ${conclusion} CI / test`, async () => {
      const first = { ...ciRun("pull_request", conclusion), name: "CI" };
      const rerun = { ...nextCiRun(first, "success", [watchedPr]), name: "CI" };
      const other =
        source === "workflow file" ? { ...rerun, path: ".github/workflows/other.yml" } : { ...rerun, event: "push" };
      const state = {
        pullRequest: open(),
        checkRuns: [
          check("test", conclusion, first.check_suite_id),
          check("test (main)", "success", rerun.check_suite_id),
        ],
        runs: [other, first],
      };
      const args = ["--once", "--check", "CI / test"];
      const result = await watch([state], {
        args,
        config: null,
        subprocess: conclusion === "cancelled" && source === "workflow file",
      });
      assert.equal(result.code, 4, result.out);
      assert.ok(result.out.includes(`test (${conclusion})`));

      const sameSource = { ...state, runs: [rerun, first] };
      const superseded = await watch([sameSource], { args, config: null });
      assert.equal(superseded.code, 0, superseded.out);

      const branch = { protection: { required_status_checks: { contexts: ["CI / test"] } } };
      const required = await watch([{ ...sameSource, branch }], { args, config: null });
      assert.equal(required.code, 4, required.out);
    });
  }
}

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
nodeTest("a commit without checks is waited on, then reported as unknown, never as ready", async () => {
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

  const never = await watch([bare], { args: ["--interval", "0.05"], config: null });
  assert.equal(never.code, 9);
  assert.equal(verdict(never)[0], "UNKNOWN: no checks on this commit, and nothing says whether any are expected");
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
  assert.deepEqual(reported.lines.slice(3), [
    "checks on abe04d4: 4 passed, 0 failed, 0 pending, 0 skipped",
    "expected checks: all present (2 required checks)",
    "reviewers:",
    "  Greptile: 5/5 on abe04d4",
    "  Review bot: passed on abe04d4",
    "unresolved review threads: 0",
    "merge: MERGEABLE; GitHub merge state BLOCKED; review decision REVIEW_REQUIRED (configuration allows a merge without approval)",
  ]);

  // Without that setting, the review that GitHub requires blocks.
  const comments = [{ ...state.comments[0], body: defined(state.comments[0]).body.replace("acme/app", "acme/other") }];
  const unapproved = await watch([{ ...state, rules: [], comments }], { repo: "acme/other" });
  assert.equal(unapproved.code, 6);
  assert.equal(unapproved.lines[0], "BLOCKED: GitHub requires an approving review");
  assert.equal(
    unapproved.lines.at(-1),
    "merge: MERGEABLE; GitHub merge state BLOCKED; review decision REVIEW_REQUIRED",
  );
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

/** @typedef {{id: number, path: string, event: string, check_suite_id: number, status: string, conclusion: string}} WorkflowRun */
// Seen on a real pull request: one cancelled and one successful run of verify.yml on the same commit.
nodeTest("a workflow that ran again on the commit counts once for each job name", async () => {
  /** @type {[WorkflowRun, WorkflowRun]} */
  const runs = [
    {
      id: 42853700001,
      path: ".github/workflows/verify.yml",
      event: "pull_request",
      check_suite_id: 116058344570,
      status: "completed",
      conclusion: "cancelled",
    },
    {
      id: 42853900002,
      path: ".github/workflows/verify.yml",
      event: "pull_request",
      check_suite_id: 116058673261,
      status: "completed",
      conclusion: "success",
    },
  ];
  const result = await watch([
    {
      pullRequest: open(),
      runs,
      checkRuns: [
        ...reviewersPassed(),
        check("verify", "cancelled", 116058344570),
        check("verify", "success", 116058673261),
      ],
    },
  ]);
  assert.equal(result.code, 0);
  assert.ok(result.lines.includes("checks on abe04d4: 3 passed, 0 failed, 0 pending, 0 skipped"));

  // The cancelled run's check does not count as a failure while the new run has no job yet.
  const restarted = await watch([
    {
      pullRequest: open(),
      runs: [runs[0], { ...runs[1], status: "queued", conclusion: null }],
      checkRuns: [...reviewersPassed(), check("verify", "cancelled", 116058344570)],
    },
  ]);
  assert.equal(restarted.code, 5);
  assert.equal(restarted.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");
  assert.ok(restarted.lines.includes("  pending: workflow verify.yml"));

  // Seen on a real pull request: a later run of the same workflow and event held a different job. Both jobs count.
  const relabeled = await watch([
    {
      pullRequest: open(),
      runs: [{ ...runs[0], conclusion: "failure" }, runs[1]],
      checkRuns: [
        ...reviewersPassed(),
        check("Verification task", "failure", 116058344570),
        check("Verification unchanged", "success", 116058673261),
      ],
    },
  ]);
  assert.equal(relabeled.code, 4);
  assert.ok(relabeled.lines.includes("checks on abe04d4: 3 passed, 1 failed, 0 pending, 0 skipped"));
});

nodeTest("known blockers win before any lookup for a different workflow's missing run", async () => {
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    prFiles: [{ filename: "src/main.c" }],
    workflows: {
      "ci.yml": "on: pull_request",
      "firmware.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n",
    },
    fail: { endpoint: "/actions/workflows?", status: 503, body: { message: "Unavailable" }, stderr: "gh: HTTP 503" },
  };
  const failed = await watch([
    {
      ...state,
      runs: [ciRun("pull_request", "failure")],
      checkRuns: [...reviewersPassed(), check("build", "failure", CI_SUITE)],
    },
  ]);
  assert.equal(failed.code, 4, failed.out);
  const review = await watch(
    [
      {
        ...state,
        pullRequest: open({ potentialMergeCommit: null }),
        checkRuns: reviewersPassed(),
        threads: [thread("src/main.c", 1, "Please fix")],
      },
    ],
    { args: ["--timeout", "120"] },
  );
  assert.equal(review.code, 3, review.out);
  const conflict = await watch([
    { ...state, pullRequest: open({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }) },
  ]);
  assert.equal(conflict.code, 2, conflict.out);
  const changes = await watch([{ ...state, pullRequest: open({ reviewDecision: "CHANGES_REQUESTED" }) }]);
  assert.equal(changes.code, 6, changes.out);
  for (const result of [failed, review, conflict, changes]) {
    assert.deepEqual(result.sleeps, []);
    assert.ok(
      !result.calls.some(({ argv }) =>
        argv.some((arg) => /object\(expression:|\/compare\/|\/pulls\/418\/files|\/actions\/workflows\?/.test(arg)),
      ),
    );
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

nodeTest("a transient run-detail failure retries instead of treating the suite as unverified", async () => {
  const ambiguous = ciRun("pull_request", "success", []);
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    workflows: { "ci.yml": "on:\n  pull_request:\n" },
    checkRuns: [...reviewersPassed(), check("build", "success", CI_SUITE)],
    runs: [ambiguous],
    runDetails: { [ambiguous.id]: { ...ambiguous, pull_requests: [watchedPr] } },
  };
  const failed = {
    ...state,
    fail: {
      endpoint: `actions/runs/${ambiguous.id}`,
      status: 502,
      stderr: "gh: HTTP 502: Bad Gateway",
      body: { message: "Bad Gateway" },
    },
  };
  const recovered = await watch([failed, state], { args: ["--interval", "0.05", "--timeout", "120"] });
  assert.equal(recovered.code, 0, recovered.out);
  assert.ok(recovered.lines.some((line) => /retry 1\/5: .*HTTP 502: Bad Gateway/.test(line)));
  assert.equal(
    recovered.calls.filter(({ argv }) => defined(argv[1]) === `repos/fitchmultz/pi/actions/runs/${ambiguous.id}`)
      .length,
    2,
  );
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
