import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  BASE,
  HEAD,
  OLD,
  check,
  ciRun,
  defined,
  merge,
  open,
  ref,
  reviewersPassed,
  thread,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { comparison, dispatchedCi, nextCiRun } from "./fixtures/watch-pr-verdict-workflows.mjs";

/** @import { Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

nodeTest(
  "PR workflows use the verified merge tree, target workflows use the default branch, never the stale head",
  async () => {
    const docsSkip = "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n";
    const state = {
      pullRequest: open({
        changedFiles: 1,
        baseRefName: "release",
        baseRefOid: OLD,
        baseRef: ref(BASE),
        potentialMergeCommit: merge("merge"),
      }),
      comparison: comparison(1),
      defaultHead: "default",
      checkRuns: reviewersPassed(),
      prFiles: [{ filename: "docs/readme.md" }],
      workflowsByRevision: {
        [HEAD]: { "ci.yml": docsSkip },
        merge: { "ci.yml": "on: pull_request", "wrong.yml": "on: pull_request_target" },
        default: { "target.yml": "on: pull_request_target", "wrong.yml": "on: pull_request" },
      },
    };
    const missing = await watch([state]);
    assert.equal(missing.code, 9, missing.out);
    assert.match(missing.lines[0], /cannot verify the workflow triggers at dispatch for ci.yml, target.yml/);
    const prRun = ciRun("pull_request", "success", [{ number: 418, base: { ref: "release" } }]);
    const green = {
      ...state,
      runs: [
        prRun,
        {
          ...nextCiRun(prRun, "success", [{ number: 418, base: { ref: "release" }, head: { sha: HEAD } }]),
          event: "pull_request_target",
          path: ".github/workflows/target.yml",
        },
      ],
    };
    const ready = await watch([green]);
    assert.equal(ready.code, 0, ready.out);
    const movedBase = await watch([{ ...green, confirmBaseHead: "new-release" }]);
    assert.equal(movedBase.code, 5, movedBase.out);
    assert.match(movedBase.lines[0], /PR base changed during the read/);
    for (const moved of [{ confirmMerge: merge("new-merge") }, { confirmDefaultHead: "new-default" }]) {
      const changed = await watch([{ ...green, ...moved }]);
      assert.equal(changed.code, 5, changed.out);
      assert.match(changed.lines[0], /workflow revision changed/);
    }
  },
);

nodeTest(
  "a target workflow or PR workflow added after dispatch cannot create a missing run on the same PR head",
  async () => {
    const ci = { "ci.yml": "on: pull_request" };
    const state = {
      pullRequest: open({ baseRefName: "release" }),
      defaultHead: "before",
      workflowsByRevision: {
        [HEAD]: ci,
        merge: ci,
        updated: { ...ci, "extra.yml": "on: pull_request" },
        after: { "target.yml": "on: pull_request_target" },
      },
      runs: [ciRun("pull_request", "success", [{ number: 418, base: { ref: "release" } }])],
      checkRuns: reviewersPassed(),
    };
    const newBase = open({
      baseRefName: "release",
      baseRefOid: OLD,
      potentialMergeCommit: merge("updated", OLD),
    });
    /** @type {[Poll, string][]} */
    const changes = [
      [{ defaultHead: "after" }, "target.yml"],
      [{ pullRequest: newBase, comparison: comparison(1, OLD) }, "extra.yml"],
    ];
    for (const [change, name] of changes) {
      const changed = await watch(
        [
          { ...state, checkRuns: [...reviewersPassed(), check("build", null)] },
          { ...state, ...change },
        ],
        { args: ["--timeout", "120"] },
      );
      assert.equal(changed.code, 9, changed.out);
      assert.ok(
        verdict(changed)[0].includes(`cannot verify the workflow triggers at dispatch for ${name}`),
        changed.out,
      );
      assert.equal(changed.sleeps.length, 1);
    }

    const registered = await watch([
      {
        ...state,
        pullRequest: newBase,
        comparison: comparison(1, OLD),
        runs: [...state.runs, { ...ciRun("workflow_dispatch"), path: ".github/workflows/extra.yml" }],
      },
    ]);
    assert.equal(registered.code, 0, registered.out);

    const forkRun = { ...ciRun("pull_request_target", "success", []), path: ".github/workflows/target.yml" };
    const fork = await watch([{ ...state, defaultHead: "after", runs: [...state.runs, forkRun] }]);
    assert.equal(fork.code, 0, fork.out);
  },
);

nodeTest("a base deletion and restoration can leave identical head and merge rules but no dispatch", async () => {
  const ci = { "ci.yml": "on: pull_request" };
  const restored = { ...ci, "extra.yml": "on: pull_request" };
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    comparison: comparison(2),
    workflowsByRevision: { [HEAD]: restored, merge: restored },
    checkRuns: reviewersPassed(),
    runs: [ciRun("pull_request")],
    prFiles: [{ filename: "docs/notes.md" }],
  };
  // The original dispatch only saw ci.yml. GitHub may still report CLEAN.
  const observed = await watch([state], { args: ["--timeout", "180"] });
  assert.equal(observed.code, 9, observed.out);
  assert.match(verdict(observed)[0], /cannot verify the workflow triggers at dispatch for extra.yml/);
  assert.equal(observed.sleeps.length, 1);

  // Neither a disappearance nor a newly matching ignore proves a historical skip.
  const ignores = { ...ci, "extra.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n" };
  for (const workflowsByRevision of [
    { [HEAD]: restored, merge: ci },
    { [HEAD]: ignores, merge: ignores },
  ]) {
    const unknown = await watch([{ ...state, workflowsByRevision }]);
    assert.equal(unknown.code, 9, unknown.out);
    assert.ok(!unknown.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
  }
  for (const result of [{}, comparison(0, OLD)]) {
    const unknown = await watch([{ ...state, comparison: result }]);
    assert.equal(unknown.code, 9, unknown.out);
  }
  const behind = await watch([{ ...state, pullRequest: open({ mergeStateStatus: "BEHIND" }) }]);
  assert.equal(behind.code, 6, behind.out);
});

nodeTest("an Enterprise target workflow can come from the PR base instead of the default branch", async () => {
  const state = {
    pullRequest: open({
      baseRefName: "release",
      changedFiles: 1,
      url: "https://git.example.org/fitchmultz/pi/pull/418",
    }),
    defaultHead: "default",
    workflowsByRevision: {
      [BASE]: { "ci.yml": "on: pull_request_target", "release.yml": "on: pull_request_target" },
      default: { "ci.yml": "on:\n  pull_request_target:\n    paths-ignore: ['docs/**']\n" },
    },
    prFiles: [{ filename: "docs/readme.md" }],
    checkRuns: reviewersPassed(),
    runs: [ciRun("pull_request")],
  };
  const options = { env: { GH_HOST: "git.example.org" } };
  const unknown = await watch([state], options);
  assert.equal(unknown.code, 9, unknown.out);
  assert.match(unknown.lines[0], /cannot verify the workflow triggers at dispatch for ci.yml, release.yml/);
  assert.ok(!unknown.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
  const association = [{ number: 418, base: { ref: "release" }, head: { sha: HEAD } }];
  const target = ciRun("pull_request_target", "success", association);
  const ready = await watch(
    [
      {
        ...state,
        runs: [target, { ...nextCiRun(target, "success", association), path: ".github/workflows/release.yml" }],
      },
    ],
    options,
  );
  assert.equal(ready.code, 0, ready.out);
});

nodeTest("merge verification follows the PR base branch when baseRefOid lags behind", async () => {
  const state = {
    pullRequest: open({ baseRefOid: OLD, baseRef: ref(BASE), potentialMergeCommit: merge("current") }),
    checkRuns: reviewersPassed(),
  };
  const ready = await watch([state]);
  assert.equal(ready.code, 0, ready.out);
  assert.ok(ready.calls.some(({ argv }) => defined(argv[1]).endsWith(`/compare/${BASE}...${HEAD}?per_page=1`)));
  const stale = merge("stale", OLD);
  for (const baseRef of [ref(BASE), null]) {
    const rejected = await watch([
      {
        ...state,
        pullRequest: { ...state.pullRequest, baseRef, potentialMergeCommit: stale },
        mergeRef: stale,
      },
    ]);
    assert.equal(rejected.code, 9, rejected.out);
    assert.match(rejected.lines[0], /cannot verify the merge/);
  }
});

nodeTest("a stale potential merge falls back only to a merge ref with the current parents", async () => {
  const stale = {
    pullRequest: open({ potentialMergeCommit: merge("stale", BASE, OLD), changedFiles: 1 }),
    workflowsByRevision: { current: { "ci.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n" } },
    checkRuns: reviewersPassed(),
    prFiles: [{ filename: "docs/readme.md" }],
  };
  const ready = await watch([{ ...stale, mergeRef: merge("current") }]);
  assert.equal(ready.code, 0, ready.out);
  assert.ok(ready.calls.some(({ argv }) => argv.includes("expression=refs/pull/418/merge")));
  const unverified = await watch([{ ...stale, mergeRef: merge("current", OLD, HEAD) }]);
  assert.equal(unverified.code, 9, unverified.out);
  assert.match(unverified.lines[0], /cannot verify the merge/);
});

nodeTest("a missing PR head ref cannot poison the PR read; only a missing SHA comparison is optional", async () => {
  const state = {
    pullRequest: open(),
    missingHeadRef: true,
    workflows: { "ci.yml": "on: pull_request" },
    checkRuns: reviewersPassed(),
  };
  const missing = {
    endpoint: "/compare/",
    status: 404,
    body: { message: "Not Found" },
    stderr: "gh: Not Found (HTTP 404)",
  };
  const unknown = await watch([{ ...state, fail: missing }]);
  assert.equal(unknown.code, 9, unknown.out);
  assert.match(unknown.lines[0], /cannot verify the workflow triggers at dispatch for ci.yml/);
  assert.ok(unknown.calls.some(({ argv }) => defined(argv[1]).endsWith(`/compare/${BASE}...${HEAD}?per_page=1`)));
  const blocked = await watch([{ ...state, fail: missing, threads: [thread("src/main.ts", 1, "Please fix")] }]);
  assert.equal(blocked.code, 3, blocked.out);
  const failed = await watch([{ ...state, fail: missing, checkRuns: [check("lint", "failure")] }]);
  assert.equal(failed.code, 4, failed.out);
  for (const status of [401, 403, 429, 502]) {
    const error = await watch([{ ...state, fail: { endpoint: "/compare/", status, stderr: `gh: HTTP ${status}` } }]);
    assert.equal(error.code, 7, error.out);
  }
});

nodeTest("a base move under --once never repolls a green workflow", async () => {
  const multiBranchWorkflows = {
    "ci.yml": "name: CI\non:\n  pull_request:\n    branches: [main, release]\njobs: {}\n",
    "nix.yml": "name: Nix\non:\n  pull_request:\n    branches: [main, release]\n    paths: ['flake.nix']\njobs: {}\n",
  };
  // Under --once, a base move during READY confirmation exits 5 immediately instead of re-polling
  // (the second stable green poll ensures a retry regression fails fast with exit 0 instead of hanging).
  const stableGreenPoll = {
    ...dispatchedCi("success"),
    workflows: multiBranchWorkflows,
    pullRequest: open({ baseRefName: "main", baseRefOid: "2222222222222222222222222222222222222222" }),
    runs: [ciRun("pull_request")],
  };
  const onceBaseMoved = await watch(
    [
      {
        ...dispatchedCi("success"),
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
  assert.deepEqual(onceBaseMoved.sleeps, []);
});
