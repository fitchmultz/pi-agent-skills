import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  BASE,
  HEAD,
  OLD,
  PI_WORKFLOWS,
  check,
  ciRun,
  defined,
  merge,
  open,
  ref,
  reviewersPassed,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { commit, comparison, intermediateBase } from "./fixtures/watch-pr-verdict-workflows.mjs";

/** @import { Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

nodeTest("a test merge on an intermediate base is valid only on the unchanged first-parent path", async () => {
  const state = intermediateBase();
  const ready = await watch([state]);
  assert.equal(ready.code, 0, ready.out);

  const [tip, mid, ancestor] = defined(state.workflowHistory[BASE]);
  for (const change of [
    intermediateBase("unrelated"),
    {
      ...intermediateBase("side"),
      comparison: { ...comparison(3), merge_base_commit: { sha: OLD } },
      workflowHistory: { [BASE]: [tip, commit("side", OLD, "same"), mid, ancestor] },
    },
    { workflowHistory: { [BASE]: [commit(BASE, "mid", "edited"), mid, ancestor] } },
    {
      comparison: { ...comparison(3), merge_base_commit: { sha: OLD } },
      workflowHistory: { [BASE]: [commit(BASE, "edit", "same"), commit("edit", "mid", "edited"), mid, ancestor] },
    },
    { workflowHistory: { [BASE]: [tip, mid, commit(OLD, "earlier", "edited")] } },
    { pullRequest: { ...state.pullRequest, potentialMergeCommit: merge("stale", "mid", "other") } },
  ]) {
    const unknown = await watch([{ ...state, ...change }]);
    assert.equal(unknown.code, 9, unknown.out);
    assert.match(unknown.lines[0], /cannot verify the merge/);
  }
});

function editedWorkflows() {
  const state = intermediateBase();
  const edited = { "ci.yml": "on: pull_request" };
  return {
    ...state,
    workflowTrees: { [HEAD]: "edited", merge: "edited", [BASE]: "same" },
    workflowsByRevision: { [HEAD]: edited, merge: edited, [BASE]: { "ci.yml": "on: push" } },
  };
}

nodeTest("a matching stale test merge verifies the PR's edited workflow triggers", async () => {
  const state = editedWorkflows();
  const ready = await watch([state], { subprocess: true });
  assert.equal(ready.code, 0, ready.out);
  assert.match(ready.lines[0], /^READY/);

  const waiting = await watch([{ ...state, runs: [] }]);
  assert.equal(waiting.code, 5, waiting.out);
  assert.match(waiting.lines[0], /no run of 1 workflow \(ci.yml\)/);

  const added = { ...state.workflowsByRevision[HEAD], "extra.yml": "on: pull_request" };
  const withAddition = await watch([
    {
      ...state,
      workflowsByRevision: { ...state.workflowsByRevision, [HEAD]: added, merge: added },
    },
  ]);
  assert.equal(withAddition.code, 5, withAddition.out);
  assert.match(withAddition.lines[0], /no run of 1 workflow \(extra.yml\)/);
});

nodeTest("edited workflows require an intact base history and a matching, readable test-merge tree", async () => {
  const state = editedWorkflows();
  const [, mid, ancestor] = defined(state.workflowHistory[BASE]);
  for (const change of [
    { workflowTrees: { ...state.workflowTrees, merge: "different" } },
    { workflowTrees: { ...state.workflowTrees, merge: null } },
    { workflowTrees: { ...state.workflowTrees, [HEAD]: null, merge: null } },
    { workflowHistory: { [BASE]: [commit(BASE, "mid", "changed"), mid, ancestor] } },
    { pullRequest: { ...state.pullRequest, potentialMergeCommit: null }, mergeRef: null },
  ]) {
    const unknown = await watch([{ ...state, ...change }]);
    assert.equal(unknown.code, 9, unknown.out);
    assert.match(unknown.lines[0], /^UNKNOWN: cannot verify the merge/);
  }
});

nodeTest("a replaced stale test merge invalidates edited workflow proof during and between polls", async () => {
  const state = editedWorkflows();
  const replacement = merge("replacement", "mid");
  const moved = await watch([{ ...state, confirmMerge: replacement, mergeRef: null }]);
  assert.equal(moved.code, 5, moved.out);
  assert.match(moved.lines[0], /workflow revision changed during the read/);

  const pending = { ...state, checkRuns: [...reviewersPassed(), check("build", null)] };
  const changed = {
    ...state,
    pullRequest: { ...state.pullRequest, potentialMergeCommit: replacement },
    mergeRef: replacement,
    workflowTrees: { ...state.workflowTrees, replacement: "different" },
  };
  const unknown = await watch([pending, changed], { args: ["--timeout", "120"] });
  assert.equal(unknown.code, 9, unknown.out);
  assert.match(verdict(unknown)[0], /cannot verify the merge/);
});

nodeTest("the test merge can lag the tip independently of the recorded PR base", async () => {
  const state = intermediateBase();
  const [tip, , ancestor] = defined(state.workflowHistory[BASE]);
  const mid = commit("mid", "snapshot", "same");
  const snapshot = commit("snapshot", OLD, "same");
  const pr = {
    ...state,
    pullRequest: { ...state.pullRequest, baseRefOid: "snapshot" },
    comparison: { ...comparison(3), merge_base_commit: { sha: OLD } },
    workflowHistory: { [BASE]: [tip, mid, snapshot, ancestor] },
  };
  for (const baseRefOid of ["snapshot", BASE]) {
    for (const mergeRef of [null, pr.mergeRef]) {
      const ready = await watch([{ ...pr, mergeRef, pullRequest: { ...pr.pullRequest, baseRefOid } }]);
      assert.equal(ready.code, 0, ready.out);
    }
  }

  const offChain = merge("off-chain", "side");
  const unrelated = { ...pr, pullRequest: { ...pr.pullRequest, potentialMergeCommit: offChain }, mergeRef: offChain };
  const wrongHead = merge("stale", "mid", "other");
  for (const change of [
    { mergeRef: merge("different", "mid") },
    { mergeRef: merge("merge", "snapshot") },
    { mergeRef: merge("merge", "mid", "other") },
    { pullRequest: { ...pr.pullRequest, potentialMergeCommit: wrongHead }, mergeRef: wrongHead },
    { pullRequest: { ...pr.pullRequest, baseRefOid: "unrelated" } },
    unrelated,
    {
      comparison: { ...comparison(4), merge_base_commit: { sha: OLD } },
      workflowHistory: {
        [BASE]: [commit(BASE, "edit", "same"), commit("edit", "mid", "edited"), mid, snapshot, ancestor],
      },
    },
  ]) {
    const unknown = await watch([{ ...pr, ...change }]);
    assert.equal(unknown.code, 9, unknown.out);
    assert.match(unknown.lines[0], /cannot verify the merge/);
  }

  const pending = { ...pr, checkRuns: [...reviewersPassed(), check("build", null)] };
  const changed = await watch([pending, unrelated], { args: ["--timeout", "120"] });
  assert.equal(changed.code, 9, changed.out);
  assert.match(verdict(changed)[0], /cannot verify the merge/);
});

nodeTest("cached workflow history proves only the same recorded base on a connected tip", async () => {
  const pending = { ...intermediateBase(), checkRuns: [...reviewersPassed(), check("build", null)] };
  const advanced = {
    ...intermediateBase("mid", "next"),
    comparison: { ...comparison(3, "next"), merge_base_commit: { sha: OLD } },
    workflowHistory: { next: [commit("next", BASE, "same")] },
  };
  const options = { args: ["--timeout", "120"] };
  const ready = await watch([pending, advanced], options);
  assert.equal(ready.code, 0, ready.out);

  const rewritten = intermediateBase("mid", "rewritten");
  rewritten.workflowHistory["rewritten"] = [
    commit("rewritten", "other", "same"),
    commit("other", OLD, "same"),
    commit(OLD, "earlier", "same"),
  ];
  for (const next of [intermediateBase("unrelated"), rewritten]) {
    const unknown = await watch([pending, next], options);
    assert.equal(unknown.code, 9, unknown.out);
    assert.match(verdict(unknown)[0], /cannot verify the merge/);
  }
});

nodeTest("a stale test merge cannot supply workflows, but identical trees on both sides can", async () => {
  const stale = merge("stale", OLD);
  const history = [commit(BASE, "mid", "same"), commit("mid", OLD, "same"), commit(OLD, "earlier", "same")];
  const state = {
    pullRequest: open({ baseRefOid: OLD, baseRef: ref(BASE), potentialMergeCommit: stale, changedFiles: 1 }),
    mergeRef: stale,
    comparison: { ...comparison(2), merge_base_commit: { sha: OLD } },
    workflowHistory: { [BASE]: history },
    workflowTrees: { [HEAD]: "same" },
    workflowsByRevision: {
      [HEAD]: { "ci.yml": "on: pull_request", "docs.yml": "on:\n  pull_request:\n    paths: ['docs/**']\n" },
      stale: { "obsolete.yml": "on: pull_request" },
    },
    prFiles: [{ filename: "src/main.ts" }],
    checkRuns: reviewersPassed(),
    runs: [ciRun("pull_request", "success", [])],
  };
  for (const mergeRef of [null, stale]) {
    const ready = await watch([{ ...state, mergeRef }], { subprocess: mergeRef === null });
    assert.equal(ready.code, 0, ready.out);
    assert.ok(ready.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
  }
  for (const change of [
    { workflowTrees: {} },
    { workflowTrees: { [HEAD]: "edited" } },
    { workflowHistory: { [BASE]: [history[0], commit("mid", OLD, "edited"), history[2]] } },
    { workflowHistory: { [BASE]: [history[0], history[2]] } },
    { comparison: comparison(0) },
    { comparison: { ...comparison(2), merge_base_commit: { sha: "other" } } },
    { pullRequest: { ...state.pullRequest, potentialMergeCommit: null } },
    { pullRequest: { ...state.pullRequest, potentialMergeCommit: merge("stale", OLD, "other") } },
    { mergeRef: merge("different", OLD, "other") },
  ]) {
    const unknown = await watch([{ ...state, ...change }]);
    assert.equal(unknown.code, 9, unknown.out);
    assert.match(unknown.lines[0], /cannot verify the merge/);
  }
  /** @type {[Poll, RegExp][]} */
  const changes = [
    [{ runs: [] }, /no run of 1 workflow \(ci.yml\)/],
    [{ prFiles: [{ filename: "docs/change.md" }] }, /no run of 1 workflow \(docs.yml\)/],
    [
      {
        defaultHead: "default",
        workflowsByRevision: {
          ...state.workflowsByRevision,
          default: { "target.yml": "on: pull_request_target" },
        },
      },
      /cannot verify the workflow triggers at dispatch for target.yml/,
    ],
  ];
  for (const [change, reason] of changes) {
    const blocked = await watch([{ ...state, ...change }]);
    assert.match(blocked.lines[0], reason, blocked.out);
  }
  for (const change of [{ confirmMerge: merge("different", OLD) }, { confirmMerge: merge("current") }]) {
    const moved = await watch([{ ...state, runs: [ciRun("pull_request")], ...change }]);
    assert.equal(moved.code, 5, moved.out);
    assert.match(moved.lines[0], /changed during the read/);
  }
});

nodeTest("an intermediate base preserves proven path skips, not missing workflow runs", async () => {
  const state = {
    ...intermediateBase(),
    pullRequest: open({
      baseRefOid: "mid",
      baseRef: ref(BASE),
      potentialMergeCommit: merge("current"),
      changedFiles: 1,
    }),
    workflows: {
      ...PI_WORKFLOWS,
      "firmware.yml":
        "on:\n  pull_request:\n    paths-ignore: &not-firmware\n      - '**.md'\n  push:\n    paths-ignore: *not-firmware\n",
    },
    prFiles: [{ filename: "README.md" }],
    runs: [ciRun("pull_request", "success", [])],
  };
  const ready = await watch([state]);
  assert.equal(ready.code, 0, ready.out);
  const missing = await watch([{ ...state, prFiles: [{ filename: "src/main.c" }] }]);
  assert.equal(missing.code, 5, missing.out);
  assert.match(missing.lines[0], /no run of 1 workflow \(firmware.yml\)/);
});

nodeTest("an advancing base preserves path skips only across an unchanged workflow history and diff", async () => {
  const initial = commit(OLD, "earlier", "workflows");
  const state = {
    pullRequest: open({ baseRefOid: OLD, baseRef: ref(BASE), potentialMergeCommit: merge("current"), changedFiles: 1 }),
    comparison: { ...comparison(1), merge_base_commit: { sha: OLD } },
    workflowHistory: { [BASE]: [commit(BASE, OLD, "workflows")], [OLD]: [initial] },
    workflows: {
      "ci.yml": PI_WORKFLOWS["ci.yml"],
      "env.yml": "on:\n  pull_request:\n    paths: ['packages/durable/test/env-*']\n",
      "nix.yml": "on:\n  pull_request:\n    paths: ['packages/*/package.json']\n",
    },
    prFiles: [{ filename: "packages/coding-agent/nested/package.json" }],
    runs: [ciRun("pull_request", "success", [])],
    checkRuns: reviewersPassed(),
  };
  // The branch can advance before the PR opens (recorded base = tip)
  // or after it opens (recorded base = merge base).
  const openedBehind = { ...state, pullRequest: { ...state.pullRequest, baseRefOid: BASE } };
  for (const pr of [state, openedBehind]) {
    const ready = await watch([pr]);
    assert.equal(ready.code, 0, ready.out);
    assert.ok(ready.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
  }
  /** @type {[string, string][]} */
  const matchingFiles = [
    ["packages/coding-agent/package.json", "nix.yml"],
    ["packages/durable/test/env-linux.ts", "env.yml"],
  ];
  for (const [filename, workflow] of matchingFiles) {
    const matching = await watch([{ ...state, prFiles: [{ filename }] }]);
    assert.equal(matching.code, 5, matching.out);
    assert.match(matching.lines[0], new RegExp(`no run of 1 workflow \\(${workflow}\\)`));
  }
  const next = {
    ...state,
    pullRequest: open({
      baseRefOid: OLD,
      baseRef: ref("next"),
      potentialMergeCommit: merge("next-merge", "next"),
      changedFiles: 1,
    }),
    comparison: { ...comparison(2, "next"), merge_base_commit: { sha: OLD } },
    workflowHistory: { ...state.workflowHistory, next: [commit("next", BASE, "workflows")] },
  };
  const pending = { ...state, checkRuns: [...reviewersPassed(), check("build", null)] };
  const advanced = await watch([pending, next], { args: ["--timeout", "120"] });
  assert.equal(advanced.code, 0, advanced.out);
  // A recorded snapshot tracking each new tip must also reuse the previous walk.
  const tracking = await watch(
    [
      { ...pending, pullRequest: openedBehind.pullRequest },
      { ...next, pullRequest: { ...next.pullRequest, baseRefOid: "next" } },
    ],
    { args: ["--timeout", "120"] },
  );
  assert.equal(tracking.code, 0, tracking.out);
  const edited = await watch(
    [
      pending,
      {
        ...next,
        workflowHistory: { ...next.workflowHistory, next: [commit("next", BASE, "edited")] },
      },
    ],
    { args: ["--timeout", "120"] },
  );
  assert.equal(edited.code, 9, edited.out);
  for (const change of [
    { comparison: comparison(1) },
    { comparison: { ...comparison(1), merge_base_commit: { sha: "different" } } },
    { workflowHistory: { [BASE]: [commit(BASE, OLD, "changed"), initial] } },
    {
      comparison: { ...comparison(2), merge_base_commit: { sha: OLD } },
      workflowHistory: { [BASE]: [commit(BASE, "mid", "workflows"), commit("mid", OLD, "changed"), initial] },
    },
    { workflowHistory: { [BASE]: [commit(BASE, "missing", "workflows"), initial] } },
  ]) {
    for (const pr of [state, openedBehind]) {
      const result = await watch([{ ...pr, ...change }]);
      assert.equal(result.code, 9, result.out);
      assert.match(result.lines[0], /cannot verify the workflow triggers at dispatch/);
    }
  }
});
