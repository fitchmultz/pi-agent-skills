import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  CI_SUITE,
  check,
  ciRun,
  defined,
  open,
  reviewersPassed,
  watch,
  watchedPr,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { nextCiRun, sharedCommit, siblingPr } from "./fixtures/watch-pr-verdict-workflows.mjs";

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
