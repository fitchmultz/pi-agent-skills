import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  BASE,
  CI_SUITE,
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
  thread,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

/** @import { Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

const { classifyWorkflow } = await import("../skills/watch-pr/scripts/triggers.mjs");

/** @param {number} behind_by */
const comparison = (behind_by, sha = BASE) => ({ base_commit: { sha }, behind_by });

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
    const green = {
      ...state,
      runs: [
        ciRun("pull_request", "success", [{ number: 418, base: { ref: "release" } }]),
        {
          ...ciRun("pull_request_target", "success", [{ number: 418, base: { ref: "release" } }]),
          path: ".github/workflows/target.yml",
        },
      ],
    };
    const ready = await watch([green]);
    assert.equal(ready.code, 0, ready.out);
    assert.equal(
      ready.calls.some(({ argv }) => argv.includes("expression=refs/pull/418/merge")),
      false,
    );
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
      assert.equal(
        changed.calls.filter(({ argv }) => defined(argv[1]).includes("/compare/")).length,
        change.pullRequest ? 2 : 1,
      );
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
  const target = ciRun("pull_request_target", "success", [{ number: 418, base: { ref: "release" } }]);
  const ready = await watch(
    [{ ...state, runs: [target, { ...target, path: ".github/workflows/release.yml" }] }],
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

/**
 * @param {string} oid
 * @param {string} parent
 * @param {string} tree
 */
const commit = (oid, parent, tree) => ({ oid, parents: { nodes: [{ oid: parent }] }, file: { oid: tree } });

function intermediateBase(snapshot = "mid", tip = BASE) {
  const pullRequest = open({ baseRefOid: snapshot, baseRef: ref(tip) });
  return {
    pullRequest,
    mergeRef: pullRequest.potentialMergeCommit,
    comparison: { ...comparison(2, tip), merge_base_commit: { sha: OLD } },
    workflowHistory: {
      [tip]: [commit(tip, "mid", "same"), commit("mid", OLD, "same"), commit(OLD, "earlier", "same")],
    },
    workflowTrees: { [HEAD]: "same" },
    workflows: { "ci.yml": "on: pull_request" },
    checkRuns: reviewersPassed(),
    runs: [ciRun("pull_request")],
  };
}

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
  assert.ok(ready.calls.some(({ argv }) => argv.includes("tip=next") && argv.includes("count=1")));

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
  for (const change of [
    { confirmHead: OLD },
    { confirmBaseRef: "release" },
    { confirmBaseHead: "next" },
    { confirmDefaultHead: "next" },
    { confirmMerge: merge("different", OLD) },
    { confirmMerge: merge("current") },
    { confirmMergeState: "UNKNOWN" },
    { confirmState: "MERGED" },
    { confirmIsDraft: true },
    { confirmReviewDecision: "CHANGES_REQUESTED" },
  ]) {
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
  const history = advanced.calls.filter(({ argv }) => argv.some((arg) => arg.startsWith("tip=")));
  assert.deepEqual(
    history.map(({ argv }) => argv.find((arg) => arg.startsWith("tip="))),
    [`tip=${BASE}`, `tip=${OLD}`, "tip=next"],
  );
  assert.ok(defined(history.at(-1)).argv.includes("count=1"));
  // A recorded snapshot tracking each new tip must also reuse the previous walk.
  const tracking = await watch(
    [
      { ...pending, pullRequest: openedBehind.pullRequest },
      { ...next, pullRequest: { ...next.pullRequest, baseRefOid: "next" } },
    ],
    { args: ["--timeout", "120"] },
  );
  assert.equal(tracking.code, 0, tracking.out);
  const read = tracking.calls.find(({ argv }) => argv.includes("tip=next"));
  assert.equal(
    defined(read).argv.find((arg) => arg.startsWith("count=")),
    "count=1",
  );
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

nodeTest("an anchored paths-ignore list proves a skip only when every changed file is covered", async () => {
  const firmware = `on:
  pull_request:
    paths-ignore: &not-firmware
      - '**.md'
      - 'companion/**'
      - package.json
  push:
    paths-ignore: *not-firmware
`;
  const files = ["companion/native.test.ts", "package.json", "README.md", "docs/setup.md"];
  const state = {
    pullRequest: open({ changedFiles: files.length }),
    prFiles: files.map((filename) => ({ filename })),
    checkRuns: reviewersPassed(),
    workflows: { "firmware.yml": firmware, "ci.yml": "on:\n  pull_request:\n    types: [labeled]\n" },
    runs: [ciRun("pull_request")],
  };
  for (const run of [ciRun("pull_request", "success", []), ciRun("pull_request")]) {
    const covered = await watch([{ ...state, runs: [run] }]);
    assert.equal(covered.code, 0, covered.out);
    assert.ok(!covered.calls.some(({ argv }) => defined(argv[1]).includes("/actions/workflows?")));
  }
  // A label run on this PR cannot substitute for a firmware run. A source change
  // must keep waiting beyond the first poll, until the firmware run registers.
  const source = { ...state, pullRequest: open({ changedFiles: 1 }), prFiles: [{ filename: "src/main.c" }] };
  const pending = await watch([source]);
  assert.equal(pending.code, 5, pending.out);
  assert.match(pending.lines[0], /no run of 1 workflow \(firmware.yml\)/);
  const launched = { ...source, runs: [{ ...ciRun("pull_request"), path: ".github/workflows/firmware.yml" }] };
  const watched = await watch([source, source, launched], { args: ["--timeout", "180"] });
  assert.equal(watched.code, 0, watched.out);
  assert.equal(watched.calls.filter(({ argv }) => defined(argv[1]).includes("/pulls/418/files")).length, 1);

  for (const prFiles of [
    [],
    [{}],
    [{ filename: "README.md", status: "renamed" }],
    [{ filename: "README.md", previous_filename: "src/main.c" }],
  ]) {
    const result = await watch([{ ...source, prFiles }]);
    assert.equal(result.code, 9, result.out);
    assert.match(result.lines[0], /cannot tell whether firmware.yml was skipped/);
  }
  const plain = firmware.replace("&not-firmware", "");
  /** @param {string} text */
  const classify = (text, changedFiles = files) =>
    classifyWorkflow({ event: "pull_request", text }, "main", { changedFiles });
  assert.equal(classify(firmware), "never");
  assert.equal(classify(firmware, [...files, "src/main.c"]), "always");
  assert.equal(classify(plain, ["src/main.c"]), "always");
  assert.equal(
    classifyWorkflow({ event: "pull_request", text: plain }, "main", { changedFiles: null }),
    "undetermined",
  );
  assert.equal(classify(firmware.replace("**.md", "**.m?")), "undetermined");
  assert.equal(classify(firmware.replace("**.md", "**.m?"), ["package.json"]), "never");
  assert.equal(classify(firmware.replace("**.md", "!package.json"), ["package.json"]), "undetermined");
  assert.equal(classify(firmware.replace("&not-firmware", "*not-firmware")), "unreadable");
  assert.equal(classify("on:\n  pull_request:\n    paths-ignore: &empty\n"), "unreadable");
});

nodeTest(
  "a workflow with anchored paths and no run uses the complete PR diff to decide if it was skipped",
  async () => {
    const front = `on:
  pull_request:
    paths: &front-paths
      - 'src/**'
  push:
    paths: *front-paths
`;
    const state = {
      pullRequest: open({ changedFiles: 1 }),
      workflows: { "front.yml": front },
      checkRuns: reviewersPassed(),
      runs: [],
    };
    const skipped = await watch([{ ...state, prFiles: [{ filename: "README.md" }] }]);
    assert.equal(skipped.code, 0, skipped.out);
    assert.ok(skipped.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
    const needed = await watch([{ ...state, prFiles: [{ filename: "src/app.ts" }] }]);
    assert.equal(needed.code, 5, needed.out);
    assert.match(needed.lines[0], /no run of 1 workflow \(front\.yml\)/);
    const partial = await watch([
      { ...state, pullRequest: open({ changedFiles: 2 }), prFiles: [{ filename: "README.md" }] },
    ]);
    assert.equal(partial.code, 9, partial.out);

    const workflow = { event: "pull_request", text: front };
    const rename = { changedFiles: ["README.md"], renamedFrom: new Map([["README.md", "src/app.ts"]]) };
    assert.equal(classifyWorkflow(workflow, "main", rename), "always");
    assert.equal(classifyWorkflow(workflow, "main", { ...rename, pathLimit: 0 }), "filtered");
    const alias = `on:
  push:
    paths: &front-paths
      - 'src/**'
  pull_request:
    paths: *front-paths
`;
    assert.equal(classifyWorkflow({ ...workflow, text: alias }, "main", rename), "unreadable");
    assert.equal(
      classifyWorkflow({ ...workflow, text: front.replace("'src/**'", "'src/[ab].ts'") }, "main", rename),
      "filtered",
    );
  },
);

nodeTest("a green PR run does not prove that a missing paths workflow was skipped", async () => {
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    workflows: {
      "ci.yml": "on: pull_request\n",
      "frontend.yml": "on:\n  pull_request:\n    paths: ['src/**']\n",
    },
    checkRuns: [...reviewersPassed(), check("build", "success", CI_SUITE)],
    runs: [ciRun("pull_request")],
  };
  const needed = await watch([{ ...state, prFiles: [{ filename: "src/button.tsx" }] }]);
  assert.equal(needed.code, 5, needed.out);
  assert.match(needed.lines[0], /no run of 1 workflow \(frontend\.yml\)/);
  const skipped = await watch([{ ...state, prFiles: [{ filename: "README.md" }] }]);
  assert.equal(skipped.lines[0], "READY", skipped.out);
  const unavailable = await watch([
    { ...state, fail: { endpoint: "/pulls/418/files", status: 404, stderr: "gh: HTTP 404: Not Found" } },
  ]);
  assert.ok(unavailable.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
  assert.equal(unavailable.lines[0], "READY", unavailable.out);
});

nodeTest("a transient pullRequestFiles failure propagates instead of proving a path skip", async () => {
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    workflows: { "front.yml": "on:\n  pull_request:\n    paths: ['src/**']\n" },
    checkRuns: reviewersPassed(),
    runs: [],
  };
  for (const status of [401, 502]) {
    const result = await watch(
      [
        {
          ...state,
          fail: {
            endpoint: "/pulls/418/files",
            status,
            body: { message: status === 401 ? "Bad credentials" : "Bad Gateway" },
            stderr: `gh: HTTP ${status}`,
          },
        },
      ],
      { args: ["--once"] },
    );
    assert.equal(result.code, 7, result.out);
    assert.match(result.lines[0], /^BLOCKED: GitHub query failed/);
    assert.equal(result.calls.filter(({ argv }) => defined(argv[1]).includes("/pulls/418/files")).length, 1);
  }
});

nodeTest("flow collections below on identify pull request events and filters", () => {
  /** @param {string} events */
  const classify = (events) =>
    classifyWorkflow({ event: "pull_request", text: `on:\n  ${events}\n` }, "main", { changedFiles: ["README.md"] });
  assert.equal(classify("{pull_request: {paths: ['src/**']}}"), "never");
  assert.equal(classify("[push, workflow_dispatch]"), "never");
  assert.equal(classify("[push, pull_request]"), "always");
});

nodeTest("flow collections below trigger keys preserve branch and path filters", () => {
  const text = `on:
  pull_request:
    branches: [main]
    paths:
      ["src/**", "tools/*.js"]
  workflow_dispatch:
`;
  /**
   * @param {string} base
   * @param {string} file
   */
  const classify = (base, file) => classifyWorkflow({ event: "pull_request", text }, base, { changedFiles: [file] });
  assert.equal(classify("main", "README.md"), "never");
  assert.equal(classify("main", "tools/build.js"), "always");
  assert.equal(classify("release", "src/index.js"), "never");
  const mapping = "on:\n  pull_request:\n    {branches: [main],\n     paths: ['src/**']}\n";
  assert.equal(classifyWorkflow({ event: "pull_request", text: mapping }, "release"), "never");
});

nodeTest("a non-ignored file requires a run only when the base branch is known to match", async () => {
  /** @param {string} branch */
  const classify = (branch) =>
    classifyWorkflow(
      { event: "pull_request", text: `on:\n  pull_request:\n    ${branch}\n    paths-ignore: ['docs/**']\n` },
      "main",
      { changedFiles: ["src/main.c"] },
    );
  assert.equal(classify("branches: [main]"), "always");
  assert.equal(classify("branches-ignore: [release]"), "always");
  assert.equal(classify("branches: [release]"), "never");
  assert.equal(classify("branches-ignore: [main]"), "never");
  assert.equal(classify("branches: [main, '!ma*']"), "undetermined");
  assert.equal(classify("branches-ignore: ['ma*']"), "undetermined");
});

nodeTest("Actions limits count files, not names; an old rename path alone cannot require a run", async () => {
  /**
   * @param {number} count
   * @param {{filename: string, previous_filename: string}} change
   */
  const checkFileLimit = async (count, change, host = "github.com") => {
    const result = await watch([
      {
        pullRequest: open({ changedFiles: count, url: `https://${host}/fitchmultz/pi/pull/418` }),
        workflows: { "ci.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n" },
        checkRuns: reviewersPassed(),
        prFiles: [...Array.from({ length: count - 1 }, (_, i) => ({ filename: `docs/${i}` })), change],
      },
    ]);
    return result.code;
  };
  const source = { filename: "src/new.c", previous_filename: "src/old.c" };
  const docs = { filename: "docs/new", previous_filename: "docs/old" };
  assert.equal(await checkFileLimit(3000, source), 5);
  assert.equal(await checkFileLimit(3001, source), 9);
  assert.equal(await checkFileLimit(300, source, "github.example.com"), 5);
  assert.equal(await checkFileLimit(301, source, "github.example.com"), 9);
  assert.equal(await checkFileLimit(301, docs, "github.example.com"), 0);
});

nodeTest("a positive path match requires a run only within the Actions file limit", () => {
  const workflow = { event: "pull_request", text: "on:\n  pull_request:\n    paths: ['src/**']\n" };
  const changedFiles = [...Array.from({ length: 300 }, (_, i) => `docs/${i}`), "src/app.ts"];
  assert.equal(classifyWorkflow(workflow, "main", { changedFiles }), "filtered");
  assert.equal(classifyWorkflow(workflow, "main", { changedFiles, pathLimit: 300 }), "filtered");
  assert.equal(classifyWorkflow(workflow, "main", { changedFiles, pathLimit: 3000 }), "always");
});

nodeTest("workflow triggers decide whether a push must start a run", async () => {
  /**
   * @param {string} text
   * @param {string} base
   */
  const classify = (text, base) => classifyWorkflow({ event: "pull_request", text }, base);
  /** @param {string} base */
  const kinds = (base) =>
    Object.fromEntries(Object.entries(PI_WORKFLOWS).map(([name, text]) => [name, classify(text, base)]));
  assert.deepEqual(kinds("main"), {
    "ci.yml": "always",
    "nix.yml": "filtered",
    "env.yml": "filtered",
    "pr-gate.yml": "never",
    "npm-audit.yml": "never",
  });
  // A stacked pull request targets a feature branch, which `branches: [main]` excludes.
  assert.deepEqual(kinds("feature"), {
    "ci.yml": "never",
    "nix.yml": "never",
    "env.yml": "never",
    "pr-gate.yml": "never",
    "npm-audit.yml": "never",
  });
  /** @type {[string, string][]} */
  const triggers = [
    ["on: pull_request\n", "always"],
    ["'on': [push, pull_request_target] # every change\n", "never"],
    ["on:\n- push\n- pull_request\njobs: {}\n", "always"],
    ["on:\n  pull_request:\n    types: [opened, reopened, synchronize, edited]\n", "always"],
    ["on:\n  pull_request:\n    branches:\n    - main\n    paths-ignore:\n    - 'docs/**'\n", "undetermined"],
    ["on:\n  pull_request:\n    branches: ['release/**']\n", "filtered"],
    ["on: {pull_request: {types: [labeled]}, push: {branches: [main]}}\n", "never"],
    [
      "on:\n  workflow_dispatch:\n    inputs:\n      pr:\n        description: |\n          Number: of the pull_request\n",
      "never",
    ],
    ["on:\n  pull_request: &filters\n    branches: [main]\n", "unreadable"],
    ["name: no triggers\njobs: {}\n", "unreadable"],
    // A tab counts only inside the `on:` section, not in a job's script.
    ["on:\n\tpull_request:\n", "unreadable"],
    [
      "on:\n  schedule:\n  - cron: '0 3 * * *'\njobs:\n  build:\n    steps:\n    - run: |\n        cat > Makefile <<'EOF'\n        all:\n        \tmake it\n        EOF\n",
      "never",
    ],
    ["on: pull_request\njobs:\n  build:\n    steps:\n    - run: |\n        \techo tab\n", "always"],
  ];
  for (const [text, kind] of triggers) {
    assert.equal(classify(text, "main"), kind, text);
  }

  /** @param {string} text @param {string[] | null} changedFiles */
  const classifyFiles = (text, changedFiles) =>
    classifyWorkflow({ event: "pull_request", text }, "main", { changedFiles });
  const pathsOnly = "on:\n  pull_request:\n    paths:\n      - 'src/**'\n";
  assert.equal(classifyFiles(pathsOnly, ["src/index.ts"]), "always");
  assert.equal(classifyFiles(pathsOnly, ["README.md"]), "never");
  assert.equal(
    classifyFiles("on:\n  pull_request:\n    paths:\n      - 'src/**'\n      - '!src/ignored.ts'\n", [
      "src/ignored.ts",
    ]),
    "filtered",
  );
  assert.equal(classify("on:\n  pull_request:\n    branches: [main]\n", "main"), "always");
  assert.equal(classify("on:\n  pull_request:\n    branches-ignore: [release]\n", "main"), "always");

  const unreadable = await watch([
    {
      pullRequest: open(),
      checkRuns: reviewersPassed(),
      workflows: { "ci.yml": "on:\n  pull_request: &filters\n    branches: [main]\n" },
    },
  ]);
  assert.equal(unreadable.code, 9);
  assert.equal(unreadable.lines[0], "UNKNOWN: cannot read the triggers of ci.yml");
});
