import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  CURSOR,
  DURABLE,
  HEAD,
  OLD,
  PI_WORKFLOWS,
  check,
  ciRun,
  defined,
  merge,
  object,
  objects,
  open,
  parseObject,
  reviewersPassed,
  runThreads,
  thread,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

/** @import { Poll, PullRequest } from "../test-support/watch-pr-verdict-fixtures.mjs" */

nodeTest("draft, behind and approval gates are reported only after pending CI settles", async () => {
  /** @type {[PullRequest, string][]} */
  const gates = [
    [{ isDraft: true }, "pull request is a draft"],
    [{ mergeStateStatus: "BEHIND" }, "head branch is behind main"],
    [{ reviewDecision: "REVIEW_REQUIRED" }, "GitHub requires an approving review"],
  ];
  for (const [gate, reason] of gates) {
    const state = {
      pullRequest: open(gate),
      workflows: { "ci.yml": PI_WORKFLOWS["ci.yml"] },
      checkRuns: reviewersPassed(),
    };
    // A behind branch cannot prove a missing dispatch, but its registered jobs still count.
    const inferred = gate["mergeStateStatus"] === "BEHIND" ? [] : [state];
    const watched = await watch(
      [...inferred, { ...state, runs: [ciRun("pull_request", null)] }, { ...state, runs: [ciRun("pull_request")] }],
      { args: ["--timeout", "180"] },
    );
    assert.equal(watched.code, 6, watched.out);
    assert.equal(watched.sleeps.length, inferred.length + 1, watched.out);
    assert.match(watched.out, /1 check pending/);
    assert.equal(verdict(watched)[0], `BLOCKED: ${reason}`);
  }
});

nodeTest("a private repo's rulesets upgrade notice does not hide classic required checks or other 403s", async () => {
  const required = "classic CI";
  const state = {
    pullRequest: open(),
    checkRuns: [check("unrequired", "success")],
    branch: { protection: { required_status_checks: { enforcement_level: "everyone", contexts: [required] } } },
    fail: {
      endpoint: "/rules/branches/",
      status: 403,
      stderr: "gh: HTTP 403",
      body: { message: "Upgrade to GitHub Pro or make this repository public to enable this feature." },
    },
  };
  const waiting = await watch([state], { config: null });
  assert.equal(waiting.code, 5, waiting.out);
  assert.match(verdict(waiting)[0], /required check not reported \(classic CI\)/);
  const other403 = await watch([{ ...state, fail: { ...state.fail, body: { message: "Resource not accessible" } } }], {
    config: null,
  });
  assert.equal(other403.code, 7, other403.out);
  const classic403 = await watch([{ ...state, fail: { ...state.fail, endpoint: "pi/branches/" } }], { config: null });
  assert.equal(classic403.code, 7, classic403.out);
});

nodeTest("CLI snapshots distinguish a sole unexplained merge block from actionable or unproven readiness", async () => {
  const blocked = { pullRequest: open({ mergeStateStatus: "BLOCKED" }), checkRuns: [check("CI", "success")] };
  const clean = { ...blocked, pullRequest: open() };
  const once = { config: null, subprocess: true, args: ["--once", "--json", "--sha", HEAD] };
  const result = await watch([blocked, clean], once);
  assert.equal(result.code, 9, result.out + result.err);
  assert.equal(result.err, "");
  assert.deepEqual(result.sleeps, []);
  assert.equal(result.calls.filter(({ argv }) => argv.some((arg) => arg.includes("reviewThreads"))).length, 1);
  const fields = parseObject(result.out);
  assert.equal(fields["exitCode"], 9);
  assert.equal(fields["kind"], "unknown");
  assert.equal(fields["state"], "OPEN");
  assert.equal(fields["head"], HEAD);
  assert.equal(fields["reason"], "GitHub blocks the merge and the watcher found no cause");
  assert.equal(fields["verdict"], "UNKNOWN: GitHub blocks the merge and the watcher found no cause");
  assert.deepEqual(fields["merge"], {
    mergeable: "MERGEABLE",
    mergeState: "BLOCKED",
    reviewDecision: null,
    isDraft: false,
    baseRef: "main",
    mergeWithoutApproval: false,
    unexplainedBlock: true,
  });

  for (const [checkRuns, code, kind, reason] of /** @type {const} */ ([
    [[check("CI", "failure")], 4, "blocked", "1 check failed"],
    [[check("CI", null)], 5, "blocked", "not ready; waiting for: 1 check pending"],
    [[], 9, "unknown", `no checks on this commit, and nothing says whether any are expected; ${fields["reason"]}`],
  ])) {
    const other = await watch([{ ...blocked, checkRuns: [...checkRuns] }], once);
    assert.equal(other.code, code, other.out + other.err);
    const otherFields = parseObject(other.out);
    assert.equal(otherFields["kind"], kind);
    assert.equal(otherFields["reason"], reason);
    assert.equal(object(otherFields["merge"])["unexplainedBlock"], undefined);
  }
});

nodeTest("CLI waiting receipts mark only a failed readiness identity confirmation", async () => {
  const ready = { pullRequest: open({ mergeQueueEntry: null }), checkRuns: [check("CI", "success")] };
  const cli = { config: null, subprocess: true };
  const once = { ...cli, args: ["--once", "--json", "--sha", HEAD] };

  for (const [confirm, reason, confirmedHead] of /** @type {const} */ ([
    [{ confirmState: "MERGED" }, "PR state changed during the read", undefined],
    [{ confirmState: "CLOSED" }, "PR state changed during the read", undefined],
    [{ confirmBaseRef: "release" }, "PR base changed during the read", undefined],
    [{ confirmHead: OLD }, "PR head changed during the read", OLD],
  ])) {
    const result = await watch([{ ...ready, ...confirm }], once);
    assert.equal(result.code, 5, result.out + result.err);
    assert.equal(result.err, "");
    assert.deepEqual(result.sleeps, []);
    const fields = parseObject(result.out);
    assert.equal(fields["exitCode"], 5);
    assert.equal(fields["verdict"], `BLOCKED: not ready; waiting for: ${reason}`);
    assert.equal(fields["state"], "OPEN");
    assert.equal(fields["head"], HEAD);
    assert.equal(fields["confirmedHead"], confirmedHead);
    assert.equal(object(fields["merge"])["mergeQueue"], undefined);
    assert.equal(fields["identityChanged"], true);
  }

  const timed = await watch([{ ...ready, confirmBaseRef: "release" }], {
    ...cli,
    args: ["--json", "--sha", HEAD, "--timeout", "10"],
  });
  assert.equal(timed.code, 5, timed.out + timed.err);
  const timedFields = parseObject(timed.out);
  assert.equal(timedFields["verdict"], "BLOCKED: timed out after 10 s; waiting for: PR base changed during the read");
  assert.equal(timedFields["identityChanged"], true);

  const waitingForMerge = await watch([ready], { ...once, args: [...once.args, "--until", "merged"] });
  assert.equal(waitingForMerge.code, 5, waitingForMerge.out + waitingForMerge.err);
  const mergeFields = parseObject(waitingForMerge.out);
  assert.equal(mergeFields["verdict"], "BLOCKED: not ready; waiting for: ready, waiting for merge");
  assert.equal(mergeFields["identityChanged"], undefined);

  const waitingForHead = await watch([ready], { ...once, args: ["--once", "--json", "--sha", OLD] });
  assert.equal(waitingForHead.code, 5, waitingForHead.out + waitingForHead.err);
  const headFields = parseObject(waitingForHead.out);
  assert.equal(headFields["expectedHead"], OLD);
  assert.equal(headFields["identityChanged"], undefined);
});

nodeTest("CLI invalidates READY when mergeability becomes unknown while the review gate stays blocked", async () => {
  const ready = {
    pullRequest: open({ mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" }),
    checkRuns: [check("CI", "success")],
  };
  const options = {
    config: { "*": { mergeWithoutApproval: true } },
    subprocess: true,
    args: ["--once", "--json", "--sha", HEAD],
  };
  const unchanged = await watch([ready], options);
  assert.equal(unchanged.code, 0, unchanged.out + unchanged.err);
  assert.equal(parseObject(unchanged.out)["identityChanged"], undefined);

  // An outstanding approval can keep mergeStateStatus BLOCKED while conflict detection recalculates.
  const recalculating = await watch([{ ...ready, confirmPullRequest: { mergeable: "UNKNOWN" } }], options);
  assert.equal(recalculating.code, 5, recalculating.out + recalculating.err);
  const fields = parseObject(recalculating.out);
  assert.equal(fields["identityChanged"], true);
  assert.equal(fields["reason"], "not ready; waiting for: PR merge state changed during the read");
  assert.equal(object(fields["merge"])["mergeable"], "MERGEABLE");

  const conflict = await watch(
    [{ ...ready, pullRequest: open({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }) }],
    options,
  );
  assert.equal(conflict.code, 2, conflict.out + conflict.err);
  assert.equal(parseObject(conflict.out)["identityChanged"], undefined);
});

nodeTest("CLI invalidates READY when a PR enters the merge queue before confirmation", async () => {
  const ready = { pullRequest: open({ mergeQueueEntry: null }), checkRuns: [check("CI", "success")] };
  const entry = { id: "MQE_1", state: "QUEUED", position: 1 };
  const duringConfirmation = { ...ready, confirmPullRequest: { mergeQueueEntry: entry } };
  const options = { config: null, subprocess: true, args: ["--once", "--json", "--sha", HEAD] };
  const raced = await watch([duringConfirmation], options);
  assert.equal(raced.code, 5, raced.out + raced.err);
  const fields = parseObject(raced.out);
  assert.equal(fields["identityChanged"], true);
  assert.equal(fields["reason"], "not ready; waiting for: PR merge queue changed during the read");
  assert.equal(object(object(fields["merge"])["mergeQueue"])["id"], entry.id);

  const blocked = await watch([{ ...duringConfirmation, confirmMergeState: "BLOCKED" }], {
    ...options,
    args: [...options.args, "--until", "merged"],
  });
  assert.equal(blocked.code, 5, blocked.out + blocked.err);
  const blockedFields = parseObject(blocked.out);
  assert.equal(blockedFields["identityChanged"], true);
  assert.equal(blockedFields["reason"], "not ready; waiting for: PR merge state changed during the read");
  assert.equal(object(object(blockedFields["merge"])["mergeQueue"])["id"], entry.id);

  const required = await watch(
    [
      {
        ...duringConfirmation,
        rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI" }] } }],
      },
    ],
    { ...options, args: [...options.args, "--required-checks-only"] },
  );
  assert.equal(required.code, 5, required.out + required.err);
  assert.equal(parseObject(required.out)["identityChanged"], true);

  const queued = await watch([{ ...ready, pullRequest: open({ mergeQueueEntry: entry }) }], options);
  assert.equal(queued.code, 5, queued.out + queued.err);
  const queuedFields = parseObject(queued.out);
  assert.equal(queuedFields["identityChanged"], undefined);
  assert.equal(object(object(queuedFields["merge"])["mergeQueue"])["id"], entry.id);

  const selected = await watch([duringConfirmation], { ...options, args: [...options.args, "--check", "CI"] });
  assert.equal(selected.code, 0, selected.out + selected.err);
  assert.equal(parseObject(selected.out)["identityChanged"], undefined);

  const moved = await watch(
    [
      {
        ...ready,
        confirmPullRequest: {
          headRefOid: OLD,
          potentialMergeCommit: merge("new-head-merge", undefined, OLD),
          mergeQueueEntry: entry,
        },
      },
    ],
    options,
  );
  assert.equal(moved.code, 5, moved.out + moved.err);
  const movedFields = parseObject(moved.out);
  assert.equal(movedFields["head"], HEAD);
  assert.equal(movedFields["confirmedHead"], OLD);
  assert.equal(movedFields["identityChanged"], true);
  assert.equal(object(movedFields["merge"])["mergeQueue"], undefined);
});

nodeTest("CLI keeps queue history when the queue entry is only seen during READY confirmation", async () => {
  const queueHead = "3".repeat(40);
  const ready = { pullRequest: open({ mergeQueueEntry: null }), checkRuns: [check("CI", "success")] };
  const entry = { id: "MQE_1", state: "AWAITING_CHECKS", headCommit: { oid: queueHead } };
  const queued = { ...ready, confirmPullRequest: { mergeQueueEntry: entry } };
  const options = { config: null, subprocess: true, args: ["--json", "--interval", "10", "--timeout", "30"] };
  for (const failed of [false, true]) {
    const queueCheckRuns = failed ? [check("Queue CI", "failure")] : [];
    const result = await watch([queued, { ...ready, queueHead, queueCheckRuns }], options);
    assert.equal(result.code, failed ? 4 : 6, result.out + result.err);
    const fields = parseObject(result.out);
    assert.equal(fields["identityChanged"], undefined);
    assert.equal(object(fields["merge"])["queueFailure"], "ejected");
    assert.equal(object(fields["merge"])["queueChecksFailed"], failed);
  }
});

nodeTest("CLI tracks the queue for a new head first seen during READY confirmation", async () => {
  const queueHead = "3".repeat(40);
  const entry = { id: "MQE_1", state: "AWAITING_CHECKS", headCommit: { oid: queueHead } };
  const checkRuns = [check("CI", "success")];
  const before = {
    pullRequest: open(),
    checkRuns,
    confirmPullRequest: {
      headRefOid: OLD,
      potentialMergeCommit: merge("new-head-merge", undefined, OLD),
      mergeQueueEntry: entry,
    },
  };
  const options = { config: null, subprocess: true, args: ["--json", "--sha", HEAD, "--timeout", "30"] };
  const next = { pullRequest: open({ headRefOid: OLD }), checkRuns, queueHead };
  for (const failed of [true, false]) {
    const result = await watch(
      [before, { ...next, queueCheckRuns: failed ? [check("Queue CI", "failure")] : [] }],
      options,
    );
    assert.equal(result.code, failed ? 4 : 6, result.out + result.err);
    const fields = parseObject(result.out);
    assert.equal(fields["head"], OLD);
    assert.equal(object(fields["merge"])["queueFailure"], "ejected");
    assert.equal(object(fields["merge"])["queueChecksFailed"], failed);
  }

  const selected = await watch([before, next], { ...options, args: [...options.args, "--check", "CI"] });
  const otherHead = "4".repeat(40);
  const unrelated = await watch([before, { ...next, pullRequest: open({ headRefOid: otherHead }) }], options);
  for (const [result, head] of /** @type {const} */ ([
    [selected, OLD],
    [unrelated, otherHead],
  ])) {
    assert.equal(result.code, 0, result.out + result.err);
    assert.equal(parseObject(result.out)["head"], head);
    assert.equal(
      result.calls.some(({ argv }) => argv.some((arg) => arg.includes(queueHead))),
      false,
    );
  }
});

nodeTest("CLI keeps queue membership through failed enrichment and skips obsolete confirmation lookups", async () => {
  const queueHead = "3".repeat(40);
  const entry = { id: "MQE_1", state: "AWAITING_CHECKS", headCommit: { oid: queueHead } };
  const ready = { pullRequest: open({ mergeQueueEntry: null }), checkRuns: [check("CI", "success")] };
  const ejected = { ...ready, queueHead, queueCheckRuns: [check("Queue CI", "failure")] };
  const failure = { status: 502, stderr: "gh: HTTP 502: Bad Gateway", body: { message: "Bad Gateway" } };
  const options = { config: null, subprocess: true, args: ["--json", "--interval", "10", "--timeout", "30"] };
  const confirmation = {
    ...ready,
    confirmPullRequest: { mergeQueueEntry: entry },
    confirmBaseHead: "2".repeat(40),
    fail: { ...failure, query: "$expression:String!" },
  };
  const queued = { ...ready, pullRequest: open({ mergeQueueEntry: entry }) };
  for (const before of [
    confirmation,
    { ...queued, issueCommentsHasPreviousPage: true, fail: { ...failure, query: "comments(first:100," } },
    { ...queued, fail: { ...failure, endpoint: `/commits/${HEAD}/check-runs` } },
  ]) {
    const result = await watch([before, ejected], options);
    assert.equal(result.code, 4, result.out + result.err);
    const fields = parseObject(result.out);
    assert.equal(object(fields["merge"])["queueFailure"], "ejected");
    assert.equal(object(fields["merge"])["queueChecksFailed"], true);
  }

  const snapshot = await watch([confirmation], { ...options, args: ["--once", "--json"] });
  assert.equal(snapshot.code, 5, snapshot.out + snapshot.err);
  assert.equal(
    snapshot.calls.some(({ argv }) => argv.some((arg) => arg.includes("$expression:String!"))),
    false,
  );
  const fields = parseObject(snapshot.out);
  assert.equal(fields["identityChanged"], true);
  assert.equal(object(object(fields["merge"])["mergeQueue"])["id"], entry.id);

  const needsFallback = await watch([{ ...ready, confirmMerge: merge("stale", OLD), fail: confirmation.fail }], {
    ...options,
    args: ["--once", "--json"],
  });
  assert.equal(needsFallback.code, 7, needsFallback.out + needsFallback.err);
  const fallbackFields = parseObject(needsFallback.out);
  assert.match(String(fallbackFields["reason"]), /502: Bad Gateway/);
  assert.equal(fallbackFields["merge"], undefined);
});

nodeTest("CLI remembers queue membership across an unqueued poll that fails on a different head", async () => {
  const queueHead = "3".repeat(40);
  const ready = { pullRequest: open({ mergeQueueEntry: null }), checkRuns: [check("CI", "success")] };
  const queued = {
    ...ready,
    pullRequest: open({ mergeQueueEntry: { id: "MQE_1", state: "AWAITING_CHECKS", headCommit: { oid: queueHead } } }),
  };
  const failed = {
    ...ready,
    pullRequest: open({ headRefOid: OLD, mergeQueueEntry: null }),
    fail: { endpoint: `/commits/${OLD}/check-runs`, status: 502, stderr: "gh: HTTP 502: Bad Gateway" },
  };
  const ejected = { ...ready, queueHead, queueCheckRuns: [check("Queue CI", "failure")] };
  const result = await watch([queued, failed, ejected], {
    config: null,
    subprocess: true,
    args: ["--json", "--interval", "10", "--timeout", "40"],
  });
  assert.equal(result.code, 4, result.out + result.err);
  assert.equal(object(parseObject(result.out)["merge"])["queueFailure"], "ejected");
});

nodeTest(
  "CLI invalidates checks attributed to a changed head branch or repository even when its SHA matches",
  async () => {
    const headRepository = { nameWithOwner: "contributor/pi" };
    const run = {
      ...ciRun("pull_request"),
      head_branch: "feature",
      head_repository: { full_name: headRepository.nameWithOwner },
    };
    const ready = {
      pullRequest: open({ headRefName: "feature", headRepository }),
      runs: [{ ...run, pull_requests: [] }],
      runDetails: { [run.id]: run },
      checkRuns: [check("CI", "success", run.check_suite_id)],
    };
    const args = ["--once", "--json", "--sha", HEAD];
    for (const checks of [[], ["--check", "CI"]]) {
      const options = { config: null, subprocess: true, args: [...args, ...checks] };
      for (const change of [
        { headRefName: "renamed-feature" },
        { headRepository: { nameWithOwner: "contributor/fork" } },
      ]) {
        const moved = await watch([{ ...ready, confirmPullRequest: change }], options);
        assert.equal(moved.code, 5, moved.out + moved.err);
        const fields = parseObject(moved.out);
        assert.equal(fields["identityChanged"], true);
        assert.equal(fields["reason"], "not ready; waiting for: PR head scope changed during the read");
        assert.equal(fields["head"], HEAD);
        assert.equal(fields["confirmedHead"], undefined);
      }
    }

    const unchanged = await watch(
      [
        {
          ...ready,
          confirmBaseHead: "2".repeat(40),
          confirmPullRequest: { headRepository: { nameWithOwner: "Contributor/Pi" } },
        },
      ],
      { config: null, subprocess: true, args: [...args, "--check", "CI"] },
    );
    assert.equal(unchanged.code, 0, unchanged.out + unchanged.err);
    assert.equal(parseObject(unchanged.out)["identityChanged"], undefined);
  },
);

nodeTest("a reviewer signs off only on the head commit", async () => {
  /**
   * @param {string} score
   * @param {string} sha
   */
  const greptile = (score, sha) => ({
    user: { login: "greptile-apps[bot]" },
    updated_at: "2026-11-10T16:30:56Z",
    body: `<h2>Confidence Score: ${score}</h2>\n<sub>Last reviewed commit: ["fix"](https://github.com/acme/app/commit/${sha})</sub>`,
  });
  /** @param {Poll} state */
  const run = (state) => watch([{ pullRequest: open(), ...state }], { repo: "acme/app" });
  const bot = [check("Review bot", "success")];

  const stale = await run({ checkRuns: bot, comments: [greptile("5/5", OLD)] });
  assert.equal(stale.code, 5);
  assert.equal(stale.lines[0], "BLOCKED: not ready; waiting for: Greptile: 5/5 on 11a9aa0, not on this commit");

  const low = await run({ checkRuns: bot, comments: [greptile("3/5", HEAD)] });
  assert.equal(low.code, 8);
  assert.equal(low.lines[0], "BLOCKED: Greptile did not sign off: 3/5 on abe04d4 (needs 5/5)");

  const notStarted = await run({ checkRuns: [check("build", "success")], comments: [greptile("5/5", HEAD)] });
  assert.equal(notStarted.code, 5);
  assert.equal(notStarted.lines[0], "BLOCKED: not ready; waiting for: Review bot: not started on abe04d4");

  // A rule that cannot be evaluated is not a sign-off.
  const noCommit = await run({
    checkRuns: bot,
    comments: [{ ...greptile("5/5", HEAD), body: "Confidence Score: 5/5" }],
  });
  assert.equal(noCommit.code, 9);
  assert.equal(noCommit.lines[0], "UNKNOWN: Greptile: 5/5, but its text does not name a commit");

  // The score can also be the body of a review, which GitHub ties to a commit.
  const review = await run({
    checkRuns: bot,
    reviews: [
      {
        user: { login: "greptile-apps[bot]" },
        submitted_at: "2026-11-10T16:30:56Z",
        commit_id: HEAD,
        body: "Confidence Score: 5/5",
      },
    ],
  });
  assert.equal(review.code, 0);
  assert.ok(review.lines.includes("  Greptile: 5/5 on abe04d4"));

  const misspelled = await watch([{ pullRequest: open() }], { config: { acme: { reviewer: [] } }, repo: "acme/app" });
  assert.equal(misspelled.code, 64);
  assert.match(misspelled.err, /"acme" has the unknown key "reviewer"/);
});

nodeTest("blockers keep the packaged watcher's exit codes", async () => {
  const ok = reviewersPassed();
  /** @param {Poll} state */
  const exit = async (state) => {
    const result = await watch([{ checkRuns: ok, ...state }]);
    return [result.code, result.lines[0]];
  };
  assert.deepEqual(await exit({ pullRequest: open({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }) }), [
    2,
    "BLOCKED: merge conflicts with main",
  ]);
  assert.deepEqual(await exit({ pullRequest: open(), threads: [thread("a.ts", 3, "Fix this")] }), [
    3,
    "BLOCKED: 1 unresolved review thread",
  ]);
  assert.deepEqual(await exit({ pullRequest: open(), checkRuns: [...ok, check("build", "failure")] }), [
    4,
    "BLOCKED: 1 check failed",
  ]);
  assert.deepEqual(await exit({ pullRequest: open({ isDraft: true }) }), [6, "BLOCKED: pull request is a draft"]);
  assert.deepEqual(await exit({ pullRequest: open({ reviewDecision: "CHANGES_REQUESTED" }) }), [
    6,
    "BLOCKED: a reviewer requested changes",
  ]);
  assert.deepEqual(await exit({ pullRequest: open({ state: "CLOSED" }) }), [
    6,
    "BLOCKED: pull request is closed without a merge",
  ]);
  assert.deepEqual(await exit({ pullRequest: open({ mergeStateStatus: "BEHIND" }) }), [
    6,
    "BLOCKED: head branch is behind main",
  ]);
  assert.deepEqual(await exit({ pullRequest: open({ mergeStateStatus: "BLOCKED" }) }), [
    9,
    "UNKNOWN: GitHub blocks the merge and the watcher found no cause",
  ]);
  // A watch that is still waiting at its time limit ends and says what it waited for.
  const slow = await watch([{ pullRequest: open(), checkRuns: [check(DURABLE, null), check(CURSOR, "success")] }], {
    args: ["--timeout", "0.3", "--interval", "0.05"],
  });
  assert.equal(slow.code, 5);
  assert.equal(
    verdict(slow)[0],
    `BLOCKED: timed out after 0.3 s; waiting for: 1 check pending; ${DURABLE}: running on abe04d4`,
  );
  assert.deepEqual(
    (
      await watch([
        { pullRequest: open({ state: "MERGED", mergedAt: "2026-11-10T17:16:21Z", mergeCommit: { oid: "96ab2f855" } }) },
      ])
    ).lines,
    [
      "MERGED",
      "pr: https://github.com/fitchmultz/pi/pull/418",
      `commit: ${HEAD} merged at 2026-11-10T17:16:21Z as 96ab2f8`,
    ],
  );

  // A failed read is retried five times; the packaged watcher has the same budget.
  const failed = await watch([{ pullRequest: open() }], {
    args: ["--interval", "0.05"],
    fail: { stderr: "gh: HTTP 502: Bad Gateway" },
  });
  assert.equal(failed.code, 7);
  assert.equal(failed.calls.length, 5);
  assert.deepEqual(verdict(failed).slice(0, 2), [
    "BLOCKED: GitHub query failed 5 times in a row: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    "pr: https://github.com/fitchmultz/pi/pull/418",
  ]);
  assert.match(defined(verdict(failed)[2]), /^github cli: gh-personal \(.*watch-pr\.json\)$/);

  // The wrong account cannot see the repository. Repeating that read cannot help.
  const stderr = "gh: Could not resolve to a Repository with the name 'fitchmultz/pi'.";
  const hidden = await watch([{ pullRequest: open() }], {
    args: ["--interval", "0.05"],
    fail: {
      stderr,
      body: {
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", path: ["repository"], message: stderr.slice(4) }],
      },
    },
  });
  assert.equal(hidden.code, 7);
  assert.equal(hidden.calls.length, 1);
  assert.equal(hidden.lines[0], `BLOCKED: GitHub query failed: gh-personal api graphql exited 1: ${stderr}`);
  assert.equal((await watch([{ pullRequest: open() }], { args: ["--interval", "0"] })).code, 64);
});

nodeTest(
  "--required-checks-only settles non-required pending/cancelled checks and fails closed without required checks",
  async () => {
    const rules = [
      { type: "required_status_checks", parameters: { required_status_checks: [{ context: "Depot CI / verify" }] } },
    ];
    const greptilePass = {
      user: { login: "greptile-apps[bot]" },
      updated_at: "2026-11-10T16:30:56Z",
      body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
    };
    const state = {
      pullRequest: open({ mergeStateStatus: "CLEAN" }),
      rules,
      workflows: PI_WORKFLOWS,
      checkRuns: [
        check("Review bot", "success"),
        check("Depot CI / verify", "success"),
        check("Optional Deploy", null, 9100, "waiting"),
        check("Cancelled Bench", "cancelled", 9101),
      ],
      comments: [greptilePass],
    };
    // Only the PR head and base matter here. An unrelated default-branch push
    // and an unavailable test merge must not trigger workflow discovery.
    const release = {
      ...state,
      pullRequest: open({ baseRefName: "release", potentialMergeCommit: null, changedFiles: 1 }),
      defaultHead: "before",
      confirmDefaultHead: "after",
      confirmMerge: merge("new"),
      workflows: { "ci.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n" },
    };
    const options = { repo: "acme/app", args: ["--once", "--required-checks-only"] };
    const ready = await watch([release], options);
    assert.equal(ready.code, 0, ready.out);
    assert.ok(
      !ready.calls.some(({ argv }) =>
        argv.some((arg) =>
          /defaultBranchRef|potentialMergeCommit|object\(expression:|\/compare\/|\/pulls\/418\/files/.test(arg),
        ),
      ),
    );
    assert.equal(ready.lines[0], "READY");
    assert.ok(
      ready.lines.includes(`checks on ${HEAD.slice(0, 7)}: 2 passed, 0 failed, 0 pending, 0 skipped, 2 optional`),
    );
    assert.ok(ready.lines.includes("  optional (ignored): Optional Deploy (waiting), Cancelled Bench (cancelled)"));
    assert.ok(ready.lines.includes("expected checks: all required present (1 required check; --required-checks-only)"));
    for (const move of [{ confirmHead: OLD }, { confirmBaseHead: OLD }, { confirmBaseRef: "main" }]) {
      const stale = await watch([{ ...release, ...move }], options);
      assert.equal(stale.code, 5, stale.out);
      assert.match(stale.lines[0], /PR (head|base) changed during the read/);
    }

    // Settles on poll transition as soon as the required check passes, while a manual-approval deploy job stays waiting.
    const poll1 = {
      ...state,
      checkRuns: [
        check("Review bot", "success"),
        check("Depot CI / verify", null, 9105, "in_progress"),
        check("Optional Deploy", null, 9100, "waiting"),
      ],
    };
    const settled = await watch([poll1, state], {
      repo: "acme/app",
      args: ["--required-checks-only", "--interval", "0.05"],
    });
    assert.equal(settled.code, 0, settled.out);
    assert.match(settled.lines[0], /waiting on abe04d4: 1 check pending$/);
    assert.equal(verdict(settled)[0], "READY");

    // Non-required explicit failure or timed_out STILL blocks even with --required-checks-only.
    for (const conclusion of ["failure", "timed_out"]) {
      const failedOptional = await watch(
        [
          {
            ...state,
            checkRuns: [...state.checkRuns, check("Optional Lint", conclusion, 9102)],
          },
        ],
        { repo: "acme/app", args: ["--once", "--required-checks-only"] },
      );
      assert.equal(failedOptional.code, 4, `expected exit 4 for ${conclusion}: ${failedOptional.out}`);
      assert.equal(failedOptional.lines[0], "BLOCKED: 1 check failed");
    }

    // Fail-closed: required checks declared by branch protection/rulesets are NEVER ignored.
    const reqPending = await watch(
      [
        {
          ...state,
          checkRuns: [check("Review bot", "success"), check("Depot CI / verify", null, 9103, "in_progress")],
        },
      ],
      { repo: "acme/app", args: ["--once", "--required-checks-only"] },
    );
    assert.equal(reqPending.code, 5, reqPending.out);
    assert.equal(reqPending.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");

    const reqCancelled = await watch(
      [
        {
          ...state,
          checkRuns: [check("Review bot", "success"), check("Depot CI / verify", "cancelled", 9104)],
        },
      ],
      { repo: "acme/app", args: ["--once", "--required-checks-only"] },
    );
    assert.equal(reqCancelled.code, 4, reqCancelled.out);
    assert.equal(reqCancelled.lines[0], "BLOCKED: 1 check failed");

    // Fail-closed: configured reviewer checks are NEVER ignored even if not listed in GitHub rules.
    const revPending = await watch(
      [
        {
          ...state,
          checkRuns: [check("Review bot", null, 9106, "in_progress"), check("Depot CI / verify", "success")],
        },
      ],
      { repo: "acme/app", args: ["--once", "--required-checks-only"] },
    );
    assert.equal(revPending.code, 5, revPending.out);
    assert.match(revPending.lines[0], /Review bot: running/);

    const revCancelled = await watch(
      [
        {
          ...state,
          checkRuns: [check("Review bot", "cancelled", 9107), check("Depot CI / verify", "success")],
        },
      ],
      { repo: "acme/app", args: ["--once", "--required-checks-only"] },
    );
    assert.equal(revCancelled.code, 4, revCancelled.out);
    assert.equal(revCancelled.lines[0], "BLOCKED: 1 check failed");

    // Missing required check STILL waits under --required-checks-only.
    const missingReq = await watch(
      [
        {
          ...state,
          checkRuns: [check("Review bot", "success"), check("Optional Deploy", null, 9100, "waiting")],
        },
      ],
      { repo: "acme/app", args: ["--once", "--required-checks-only"] },
    );
    assert.equal(missingReq.code, 5, missingReq.out);
    assert.equal(
      missingReq.lines[0],
      "BLOCKED: not ready; waiting for: 1 required check not reported (Depot CI / verify)",
    );

    // Fail-closed: if GitHub declares no required status checks, --required-checks-only returns UNKNOWN (exit 9).
    const noRules = await watch(
      [
        {
          pullRequest: open(),
          checkRuns: [...reviewersPassed(), check("build", "success")],
        },
      ],
      { args: ["--once", "--required-checks-only"] },
    );
    assert.equal(noRules.code, 9, noRules.out);
    assert.equal(
      noRules.lines[0],
      "UNKNOWN: --required-checks-only requested, but GitHub declares no required status checks for main",
    );

    // Must fail closed immediately even when pending checks or an always-on workflow are still waiting.
    const noRulesPending = await watch(
      [
        {
          pullRequest: open(),
          workflows: PI_WORKFLOWS,
          checkRuns: [...reviewersPassed(), check("build", null)],
        },
      ],
      { args: ["--once", "--required-checks-only"] },
    );
    assert.equal(noRulesPending.code, 9, noRulesPending.out);
    assert.equal(
      noRulesPending.lines[0],
      "UNKNOWN: --required-checks-only requested, but GitHub declares no required status checks for main",
    );
    assert.ok(noRulesPending.lines.includes("expected checks: none declared (required by --required-checks-only)"));
  },
);

nodeTest("EXIT.reviewerRejected surfaces the failing or skipped reviewer check run URL", async () => {
  const greptilePass = {
    user: { login: "greptile-apps[bot]" },
    updated_at: "2026-11-10T16:30:56Z",
    body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
  };
  const neutralReviewerCheck = {
    ...check("Review bot", "neutral"),
    details_url: "https://workos.com",
    html_url: "https://github.com/acme/app/runs/987654321",
  };
  const rejected = await watch(
    [
      {
        pullRequest: open(),
        checkRuns: [check("build", "success"), neutralReviewerCheck],
        comments: [greptilePass],
      },
    ],
    { repo: "acme/app" },
  );
  assert.equal(rejected.code, 8, rejected.out);
  assert.equal(
    rejected.lines[0],
    `BLOCKED: Review bot did not sign off: neutral on ${HEAD.slice(0, 7)}, not a sign-off`,
  );
  assert.ok(
    rejected.lines.includes(
      `  Review bot: neutral on ${HEAD.slice(0, 7)}, not a sign-off https://github.com/acme/app/runs/987654321`,
    ),
    rejected.out,
  );
});

nodeTest(
  "check-based TARS review matches `TARS review (<baseRef>)` on stacked PRs and stays protected under --required-checks-only",
  async () => {
    const stackedBase = "readonly-main-followup";
    const SUFFIXED = `TARS review (${stackedBase})`;
    const stackedConfig = {
      "*": { gh: "gh-work" },
      "workos/alto": {
        mergeWithoutApproval: true,
        reviewers: [{ name: "TARS review", check: "TARS review" }],
      },
    };
    const rules = [
      { type: "required_status_checks", parameters: { required_status_checks: [{ context: "Depot CI / verify" }] } },
    ];
    const pr = open({ url: "https://github.com/workos/alto/pull/3488", baseRefName: stackedBase });

    // 1. Passed on suffixed check -> READY.
    const passed = await watch(
      [
        {
          pullRequest: pr,
          rules,
          checkRuns: [check("Depot CI / verify", "success"), check(SUFFIXED, "success")],
        },
      ],
      { repo: "workos/alto", config: stackedConfig, args: ["--once", "--required-checks-only"] },
    );
    assert.equal(passed.code, 0, passed.out);
    assert.equal(passed.lines[0], "READY");
    assert.ok(passed.lines.includes(`  TARS review: passed on ${HEAD.slice(0, 7)}`));

    // 2. Pending on suffixed check -> protected even under --required-checks-only (waits, exit 5).
    const pending = await watch(
      [
        {
          pullRequest: pr,
          rules,
          checkRuns: [
            check("Depot CI / verify", "success"),
            check(SUFFIXED, null, 4401, "in_progress"),
            check("Optional Bench", null, 4402, "in_progress"),
          ],
        },
      ],
      { repo: "workos/alto", config: stackedConfig, args: ["--once", "--required-checks-only"] },
    );
    assert.equal(pending.code, 5, pending.out);
    assert.match(pending.lines[0], /TARS review: running on abe04d4/);
    assert.ok(pending.lines.includes("  optional (ignored): Optional Bench (in_progress)"));

    // 3. Failed or cancelled on suffixed check -> fail-closed even under --required-checks-only.
    const failedCheck = {
      ...check(SUFFIXED, "failure", 4403),
      html_url: "https://github.com/workos/alto/runs/777001",
    };
    const failed = await watch(
      [
        {
          pullRequest: pr,
          rules,
          checkRuns: [check("Depot CI / verify", "success"), failedCheck],
        },
      ],
      { repo: "workos/alto", config: stackedConfig, args: ["--once", "--required-checks-only"] },
    );
    assert.equal(failed.code, 4, failed.out);
    assert.ok(
      failed.lines.includes(`  TARS review: failure on ${HEAD.slice(0, 7)} https://github.com/workos/alto/runs/777001`),
    );

    const cancelled = await watch(
      [
        {
          pullRequest: pr,
          rules,
          checkRuns: [check("Depot CI / verify", "success"), check(SUFFIXED, "cancelled", 4404)],
        },
      ],
      { repo: "workos/alto", config: stackedConfig, args: ["--once", "--required-checks-only"] },
    );
    assert.equal(cancelled.code, 4, cancelled.out);

    // 4. Skipped/neutral on suffixed check -> rejected (exit 8) with check run link.
    const skippedCheck = {
      ...check(SUFFIXED, "skipped", 4405),
      html_url: "https://github.com/workos/alto/runs/777002",
    };
    const skipped = await watch(
      [
        {
          pullRequest: pr,
          rules,
          checkRuns: [check("Depot CI / verify", "success"), skippedCheck],
        },
      ],
      { repo: "workos/alto", config: stackedConfig, args: ["--once"] },
    );
    assert.equal(skipped.code, 8, skipped.out);
    assert.equal(
      skipped.lines[0],
      `BLOCKED: TARS review did not sign off: skipped on ${HEAD.slice(0, 7)}, not a sign-off`,
    );
    assert.ok(
      skipped.lines.includes(
        `  TARS review: skipped on ${HEAD.slice(0, 7)}, not a sign-off https://github.com/workos/alto/runs/777002`,
      ),
    );

    // 5. A suffix for a DIFFERENT branch does NOT satisfy the reviewer rule.
    const wrongBase = await watch(
      [
        {
          pullRequest: pr,
          checkRuns: [check("Depot CI / verify", "success"), check("TARS review (unrelated-branch)", "success")],
        },
      ],
      { repo: "workos/alto", config: stackedConfig, args: ["--once"] },
    );
    assert.equal(wrongBase.code, 5, wrongBase.out);
    assert.match(wrongBase.lines[0], /TARS review: not started on abe04d4/);
  },
);

nodeTest("retargeting ignores only an old-base cancellation backed by an active-base reviewer check", async () => {
  const rule = { name: "TARS review", check: "TARS review" };
  const config = { "*": { reviewers: [rule] } };
  const oldName = "TARS review (feature)";
  const before = { pullRequest: open({ baseRefName: "feature" }), checkRuns: [check(oldName, null)] };
  const stale = check(oldName, "cancelled");
  const fresh = check("TARS review", "success");
  const after = { pullRequest: open(), checkRuns: [stale, fresh] };
  const retargeted = await watch([before, after], { config, args: ["--timeout", "120"] });
  assert.equal(retargeted.code, 0, retargeted.out);
  assert.ok(retargeted.lines.includes(`  optional (ignored): ${oldName} (cancelled)`));
  const matrix = { ...stale, name: "TARS review (linux)" };
  const oldRun = { ...ciRun("pull_request"), name: "Review", check_suite_id: matrix.check_suite.id };
  const newRun = { ...oldRun, id: oldRun.id + 1, check_suite_id: fresh.check_suite.id };
  const rerun = await watch([{ ...after, checkRuns: [stale, fresh], runs: [oldRun, newRun] }], { config });
  assert.equal(rerun.code, 0, rerun.out);
  for (const stillBlocking of [
    { ...after, checkRuns: [stale] },
    { ...after, checkRuns: [stale, { ...fresh, id: stale.id - 1 }] },
    { ...after, checkRuns: [check(oldName, "failure"), fresh] },
    { ...after, branch: { protection: { required_status_checks: { contexts: [oldName] } } } },
    { ...after, checkRuns: [{ ...matrix, app: { slug: "unrelated" } }, fresh] },
    {
      ...after,
      checkRuns: [matrix, fresh],
      runs: [oldRun, { ...newRun, name: "Other", path: ".github/workflows/other.yml" }],
    },
    { ...after, checkRuns: [matrix, { ...fresh, check_suite: matrix.check_suite }], runs: [oldRun] },
  ]) {
    const blocked = await watch([stillBlocking], { config });
    assert.equal(blocked.code, 4, blocked.out);
  }
});

nodeTest("check reviewers cap a missing or stuck check without waiving GitHub-required checks", async () => {
  const name = "TARS review";
  const rule = { name, check: name, timeoutSeconds: 45 };
  const config = { "*": { reviewers: [rule] } };
  /** @param {string[]} contexts */
  const branchRequiring = (...contexts) => ({ protection: { required_status_checks: { contexts } } });
  const absent = { pullRequest: open(), branch: branchRequiring(name), checkRuns: [check("lint", "success")] };
  const running = { ...absent, checkRuns: [...absent.checkRuns, check(name, null)] };
  const args = ["--interval", "400", "--timeout", "800"];
  /** @type {[string, typeof absent][]} */
  const snapshots = [
    ["not started", absent],
    ["running", running],
  ];
  for (const [pendingReason, snapshot] of snapshots) {
    const watched = await watch([snapshot], { config, args });
    assert.equal(watched.code, 9, watched.out);
    assert.match(
      verdict(watched)[0],
      new RegExp(
        `^UNKNOWN: TARS review: no review on abe04d4 after 45 s \\(timeout 45 s; ${pendingReason} on abe04d4\\)$`,
      ),
    );
    assert.deepEqual(watched.sleeps, [45_000]);
    if (pendingReason === "not started") {
      assert.ok(watched.lines.includes(`expected checks: not registered: 1 required check not reported (${name})`));
    }

    const buildWaiting = {
      ...snapshot,
      branch: branchRequiring(name, "build"),
      checkRuns: [...snapshot.checkRuns, ...(pendingReason === "running" ? [check("build", null)] : [])],
    };
    const buildDone = { ...buildWaiting, checkRuns: [...snapshot.checkRuns, check("build", "success")] };
    const waitedForBuild = await watch([buildWaiting, buildDone], { config, args });
    assert.equal(waitedForBuild.code, 9, waitedForBuild.out);
    assert.match(verdict(waitedForBuild)[0], /after 400 s \(timeout 45 s;/);
    assert.deepEqual(waitedForBuild.sleeps, [400_000]);
  }

  const withoutProtection = { ...absent, branch: undefined };
  const draft = await watch([{ ...withoutProtection, pullRequest: open({ isDraft: true }) }], { config, args });
  assert.equal(draft.code, 6, draft.out);
  assert.deepEqual(draft.sleeps, []);
  const untimed = await watch([withoutProtection], {
    config: { "*": { reviewers: [{ name, check: name }] } },
    args: ["--timeout", "60"],
  });
  assert.equal(untimed.code, 5, untimed.out);
  assert.match(verdict(untimed)[0], /timed out after 60 s; waiting for: TARS review: not started/);
});

nodeTest("Greptile's excluded-author notice satisfies review and does not block pr-threads", async () => {
  const author = { __typename: "Bot", login: "greptile-apps[bot]" };
  const exclude = "<!-- greptile-status -->\nPR author is in the excluded authors list.";
  const state = {
    pullRequest: open({ author: { __typename: "Bot", login: "dependabot[bot]" } }),
    checkRuns: [check("Review bot", "success")],
    comments: [{ user: { login: author.login }, updated_at: "2026-11-24T12:00:00Z", body: exclude }],
    issueComments: [
      { id: "IC_notice", author, body: exclude, createdAt: "2026-11-24T12:00:00Z" },
      {
        id: "IC_status",
        author,
        body: "<!-- greptile-status -->\n**medium**: Review status summary",
        createdAt: "2026-11-24T11:59:00Z",
      },
    ],
  };
  const skipped = await watch([state], { repo: "acme/app", args: ["--once", "--json"] });
  assert.equal(skipped.code, 0, skipped.out);
  const payload = parseObject(skipped.out);
  assert.deepEqual(objects(payload["reviewers"])[0], {
    name: "Greptile",
    state: "passed",
    text: "skipped (excluded author)",
  });
  assert.deepEqual(payload["unaddressedComments"], []);
  const listed = await runThreads([state], { args: ["418", "--repo", "acme/app", "--json"] });
  assert.equal(listed.code, 0, listed.err);
  assert.equal(parseObject(listed.out)["unaddressedCommentCount"], 0);

  const wrongAuthor = await watch(
    [
      {
        ...state,
        comments: [{ ...defined(state.comments[0]), user: { login: "another[bot]" } }],
        issueComments: [
          {
            ...defined(state.issueComments[0]),
            author: { ...defined(state.issueComments[0]).author, login: "another[bot]" },
          },
        ],
      },
    ],
    { repo: "acme/app" },
  );
  assert.equal(wrongAuthor.code, 5, wrongAuthor.out);
  assert.match(verdict(wrongAuthor)[0], /Greptile: no review found$/);
});

nodeTest(
  "a newer Greptile status supersedes the old score, but quoted status markers do not hide findings",
  async () => {
    const author = { __typename: "Bot", login: "greptile-apps[bot]" };
    const state = {
      pullRequest: open({ author: { login: "contributor" } }),
      checkRuns: [check("Review bot", "success")],
      comments: [
        {
          user: { login: author.login },
          updated_at: "2026-11-24T12:00:00Z",
          body: `Confidence Score: 5/5\n/commit/${HEAD}`,
        },
        {
          user: { login: author.login },
          updated_at: "2026-11-24T12:01:00Z",
          body: " \n<!-- GREPTILE-status-->\nReview in progress.",
        },
      ],
    };
    const waiting = await watch([state], { repo: "acme/app" });
    assert.equal(waiting.code, 5, waiting.out);
    assert.match(verdict(waiting)[0], /Greptile: review in progress$/);

    /** @type {[typeof author, string][]} */
    const findings = [
      [
        { __typename: "Bot", login: "another[bot]" },
        "<!-- greptile-status -->\n**blocks · high**: The status marker is quoted above.",
      ],
      [author, "**blocks · high**: This finding quotes `<!-- greptile-status -->`."],
    ];
    for (const [findingAuthor, body] of findings) {
      const blocked = await watch([{ ...state, issueComments: [{ id: "IC_finding", author: findingAuthor, body }] }], {
        repo: "acme/app",
      });
      assert.equal(blocked.code, 3, blocked.out);
      assert.match(verdict(blocked)[0], /unaddressed PR comment/);
    }
  },
);

nodeTest(
  "silent text-based reviewers (Greptile) enforce the 600s per-head stall cap without aborting CI early or breaking --once",
  async () => {
    /** @param {string} sha */
    const greptileOn = (sha, score = "5/5") => ({
      user: { login: "greptile-apps[bot]" },
      updated_at: "2026-11-10T16:30:56Z",
      body: `Confidence Score: ${score} (https://github.com/acme/app/commit/${sha})`,
    });
    const ciPending = {
      pullRequest: open({ url: "https://github.com/acme/app/pull/3481" }),
      checkRuns: [check("Review bot", "success"), check("Depot CI / verify", null, 5001, "in_progress")],
    };
    const ciGreenNoGreptile = {
      pullRequest: open({ url: "https://github.com/acme/app/pull/3481" }),
      checkRuns: [check("Review bot", "success"), check("Depot CI / verify", "success")],
      comments: [],
    };
    const ciGreenStaleGreptile = {
      ...ciGreenNoGreptile,
      comments: [greptileOn(OLD, "5/5")],
    };
    const ciGreenSignedGreptile = {
      ...ciGreenNoGreptile,
      comments: [greptileOn(HEAD, "5/5")],
    };

    // Test 8: --once (and --once --json) on a brand-new commit (elapsedOnHead === 0) stays pending (exit 5), never UNKNOWN.
    const onceFresh = await watch([ciGreenNoGreptile], { repo: "acme/app", args: ["--once"] });
    assert.equal(onceFresh.code, 5, onceFresh.out);
    assert.equal(onceFresh.lines[0], "BLOCKED: not ready; waiting for: Greptile: no review found");

    const onceFreshJson = parseObject(
      (await watch([ciGreenStaleGreptile], { repo: "acme/app", args: ["--once", "--json"] })).out,
    );
    assert.equal(onceFreshJson["exitCode"], 5);
    assert.equal(onceFreshJson["kind"], "blocked");
    const greptile = defined(objects(onceFreshJson["reviewers"]).find((r) => r["name"] === "Greptile"));
    assert.equal(greptile["state"], "pending");
    assert.equal(greptile["timeoutSeconds"], 600);

    // Test 3: Greptile signing off within 600s (at poll 5 = 240s) -> READY (exit 0).
    const signedWithinCap = await watch(
      [ciPending, ciGreenNoGreptile, ciGreenNoGreptile, ciGreenNoGreptile, ciGreenSignedGreptile],
      { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
    );
    assert.equal(signedWithinCap.code, 0, signedWithinCap.out);
    assert.equal(verdict(signedWithinCap)[0], "READY");
    assert.equal(signedWithinCap.sleeps.length, 4);

    // Test 4 & Test 7a: CI green at 3 min (poll 4 = 180s) + Greptile stall ("5/5 on <olderSha>, not on this commit")
    // -> exits at 600s (not 3600s!) with UNKNOWN (exit 9), and logs a 300s heartbeat while waiting unchanged.
    const wallStart = performance.now();
    const ciGreenAt3MinStale = await watch(
      [
        { ...ciPending, comments: [greptileOn(OLD, "5/5")] }, // 0s
        { ...ciPending, comments: [greptileOn(OLD, "5/5")] }, // 60s
        { ...ciPending, comments: [greptileOn(OLD, "5/5")] }, // 120s
        ciGreenStaleGreptile, // 180s onward (repeats)
      ],
      { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
    );
    const wallSeconds = (performance.now() - wallStart) / 1000;
    assert.equal(ciGreenAt3MinStale.code, 9, ciGreenAt3MinStale.out);
    const totalSimulatedSeconds = ciGreenAt3MinStale.sleeps.reduce((sum, ms) => sum + ms, 0) / 1000;
    assert.ok(
      totalSimulatedSeconds + wallSeconds >= 600 && totalSimulatedSeconds <= 601,
      `expected ~600s wait (sleeps=${totalSimulatedSeconds}s, wall=${wallSeconds}s)`,
    );
    assert.match(
      verdict(ciGreenAt3MinStale)[0],
      /^UNKNOWN: Greptile: no review on abe04d4 after 60\d s \(timeout 600 s; 5\/5 on 11a9aa0, not on this commit\)$/,
    );
    // Waiting text stopped changing at 180s; 300s later (480s) a heartbeat pulse was logged.
    assert.ok(
      ciGreenAt3MinStale.lines.some((line) =>
        /waiting on abe04d4: Greptile: 5\/5 on 11a9aa0, not on this commit \(\d+ s elapsed\)$/.test(line),
      ),
      `expected 300s heartbeat line in:\n${ciGreenAt3MinStale.out}`,
    );

    // Test 7b: "no review found" stall state also exits 9 at 600s with UNKNOWN.
    const noReviewStall = await watch([ciGreenNoGreptile], {
      repo: "acme/app",
      args: ["--interval", "60", "--timeout", "3600"],
    });
    assert.equal(noReviewStall.code, 9, noReviewStall.out);
    assert.match(
      verdict(noReviewStall)[0],
      /^UNKNOWN: Greptile: no review on abe04d4 after 60\d s \(timeout 600 s; no review found\)$/,
    );

    // Test 5: CI green at 12 min (poll 13 = 720s) + Greptile stall -> does NOT abort at 10 min while CI is pending;
    // exits immediately on poll 13 (12 sleeps = ~720s) with 0s extra delay once CI settles.
    const ciGreenAt12Min = await watch([...Array.from({ length: 12 }, () => ciPending), ciGreenNoGreptile], {
      repo: "acme/app",
      args: ["--interval", "60", "--timeout", "3600"],
    });
    assert.equal(ciGreenAt12Min.code, 9, ciGreenAt12Min.out);
    assert.equal(ciGreenAt12Min.sleeps.length, 12);
    assert.match(
      verdict(ciGreenAt12Min)[0],
      /^UNKNOWN: Greptile: no review on abe04d4 after 72\d s \(timeout 600 s; no review found\)$/,
    );

    // Test 6: Head SHA advancing mid-watch (at 8 min = poll 9, OLD -> HEAD) resets headFirstSeenAt,
    // giving the new head a full fresh 600s window instead of expiring 2 min later at 600s total.
    const oldNoGreptile = {
      pullRequest: open({ url: "https://github.com/acme/app/pull/3481", headRefOid: OLD }),
      checkRuns: [check("Review bot", "success"), check("Depot CI / verify", "success")],
      comments: [],
    };
    const headResetThenPass = await watch(
      [
        ...Array.from({ length: 8 }, () => oldNoGreptile), // 0s..420s on OLD (8 polls = 480s before poll 9)
        ...Array.from({ length: 4 }, () => ciGreenNoGreptile), // 480s..660s on HEAD (only 0s..180s on HEAD!)
        ciGreenSignedGreptile, // 720s total (240s on HEAD < 600s cap) -> READY!
      ],
      { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
    );
    assert.equal(headResetThenPass.code, 0, headResetThenPass.out);
    assert.equal(verdict(headResetThenPass)[0], "READY");
    assert.equal(
      verdict(headResetThenPass)[2],
      `commit: ${HEAD} (head moved during this watch; it started on ${OLD.slice(0, 7)})`,
    );

    // Actionable blockers (threads, failing checks, conflicts) still take precedence over a timed-out text reviewer.
    const threadAfterStall = await watch(
      [
        ...Array.from({ length: 10 }, () => ciPending),
        { ...ciGreenNoGreptile, threads: [thread("src/a.ts", 10, "Fix leak")] },
      ],
      { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
    );
    assert.equal(threadAfterStall.code, 3, threadAfterStall.out);
    assert.equal(verdict(threadAfterStall)[0], "BLOCKED: 1 unresolved review thread");
  },
);

nodeTest(
  "optionalChecks settles named advisory checks on stacked branches and mergeQueueEntry tracks merge-queue outcomes",
  async () => {
    const QUEUE_SHA = "4bb79d38ac92ef62b2d35f24b8a1ec284941db97";
    const altoConfig = {
      "*": { gh: "gh-work" },
      "workos/alto": {
        mergeWithoutApproval: true,
        optionalChecks: ["TARS verification task"],
        reviewers: [{ name: "TARS review", check: "TARS review" }],
      },
    };
    const stackedPr = open({ url: "https://github.com/workos/alto/pull/3482", baseRefName: "stacked-feature" });

    // 1. optionalChecks ignores pending "TARS verification task" even when GitHub declares 0 required checks on stacked branch.
    const stackedReady = await watch(
      [
        {
          pullRequest: stackedPr,
          rules: [],
          checkRuns: [
            check("Depot CI / verify", "success"),
            check("TARS review (stacked-feature)", "success"),
            check("TARS verification task", null, 7001, "in_progress"),
          ],
        },
      ],
      { repo: "workos/alto", config: altoConfig, args: ["--once"] },
    );
    assert.equal(stackedReady.code, 0, stackedReady.out);
    assert.ok(stackedReady.lines.includes("  optional (ignored): TARS verification task (in_progress)"));

    // Explicit failure of an optionalCheck still blocks with exit 4.
    const stackedOptFailed = await watch(
      [
        {
          pullRequest: stackedPr,
          rules: [],
          checkRuns: [
            check("Depot CI / verify", "success"),
            check("TARS review (stacked-feature)", "success"),
            check("TARS verification task", "failure", 7002),
          ],
        },
      ],
      { repo: "workos/alto", config: altoConfig, args: ["--once"] },
    );
    assert.equal(stackedOptFailed.code, 4, stackedOptFailed.out);

    // 2. Merge queue: waits while AWAITING_CHECKS, then exits 0 (MERGED) when GitHub merges it.
    const inQueue = {
      pullRequest: open({
        url: "https://github.com/workos/alto/pull/3482",
        mergeQueueEntry: { id: "MQE_1", state: "AWAITING_CHECKS", position: 1, headCommit: { oid: QUEUE_SHA } },
      }),
      checkRuns: [check("Depot CI / verify", "success"), check("TARS review", "success")],
    };
    const merged = {
      pullRequest: open({
        url: "https://github.com/workos/alto/pull/3482",
        state: "MERGED",
        mergedAt: "2026-12-03T20:45:00Z",
        mergeCommit: { oid: QUEUE_SHA },
      }),
    };
    const queueLanded = await watch([inQueue, merged], {
      repo: "workos/alto",
      config: altoConfig,
      args: ["--interval", "60"],
    });
    assert.equal(queueLanded.code, 0, queueLanded.out);
    assert.match(queueLanded.lines[0], /waiting on abe04d4: merge queue \(#1, AWAITING_CHECKS on 4bb79d3\)$/);
    assert.equal(verdict(queueLanded)[0], "MERGED");

    // 3. Merge queue ejection on same head surfaces failed queue-commit checks instead of falsely returning READY.
    const ejectedWithQueueFailure = {
      pullRequest: open({ url: "https://github.com/workos/alto/pull/3482", mergeQueueEntry: null }),
      queueHead: QUEUE_SHA,
      checkRuns: [check("Depot CI / verify", "success"), check("TARS review", "success")],
      queueCheckRuns: [check("Depot CI / local-stack", "failure", 7010)],
    };
    const ejected = await watch([inQueue, ejectedWithQueueFailure], {
      repo: "workos/alto",
      config: altoConfig,
      args: ["--interval", "60"],
    });
    assert.equal(ejected.code, 4, ejected.out);
    assert.equal(verdict(ejected)[0], "BLOCKED: ejected from merge queue: 1 check failed on queue commit 4bb79d3");
    assert.ok(verdict(ejected).some((line) => line.includes("failed: [merge queue] Depot CI / local-stack (failure)")));

    // 4. Transient 502 reading the queue commit retries instead of silently collapsing exit 4 into exit 6;
    //    an explicit 404 (GC'd queue commit) still settles cleanly as exit 6.
    const transientQueue502 = {
      ...ejectedWithQueueFailure,
      fail: { endpoint: `/commits/${QUEUE_SHA}/check-runs`, status: 502, stderr: "gh: HTTP 502: Bad Gateway" },
    };
    const retriedEjection = await watch([inQueue, transientQueue502, ejectedWithQueueFailure], {
      repo: "workos/alto",
      config: altoConfig,
      args: ["--interval", "60"],
    });
    assert.equal(retriedEjection.code, 4, retriedEjection.out);
    assert.match(retriedEjection.out, /retry 1\/5:.*HTTP 502/);
    assert.equal(
      verdict(retriedEjection)[0],
      "BLOCKED: ejected from merge queue: 1 check failed on queue commit 4bb79d3",
    );

    const missingQueueCommit = {
      ...ejectedWithQueueFailure,
      fail: {
        endpoint: `/commits/${QUEUE_SHA}/check-runs`,
        status: 404,
        body: { message: "No commit found" },
        stderr: "gh: HTTP 404",
      },
    };
    const missingEjection = await watch([inQueue, missingQueueCommit], {
      repo: "workos/alto",
      config: altoConfig,
      args: ["--interval", "60"],
    });
    assert.equal(missingEjection.code, 6, missingEjection.out);
    assert.equal(
      verdict(missingEjection)[0],
      "BLOCKED: ejected from merge queue before merging (queue commit 4bb79d3)",
    );
  },
);

nodeTest("adaptive JSON retains the actual merge queue blocker after GitHub removes the entry", async () => {
  const queueSha = "4bb79d38ac92ef62b2d35f24b8a1ec284941db97";
  const queueEntry = { id: "MQE_1", state: "AWAITING_CHECKS", position: 1, headCommit: { oid: queueSha } };
  const ready = { pullRequest: open({ mergeQueueEntry: null }), checkRuns: [check("CI", "success")] };
  const queued = { ...ready, pullRequest: open({ mergeQueueEntry: queueEntry }) };
  const ejected = { ...ready, queueHead: queueSha };
  const ejectedWithFailure = { ...ejected, queueCheckRuns: [check("Queue CI", "failure")] };
  const unmergeable = {
    ...ejectedWithFailure,
    pullRequest: open({ mergeQueueEntry: { ...queueEntry, state: "UNMERGEABLE" } }),
  };
  const cli = { config: null, subprocess: true };
  const adaptive = { ...cli, args: ["--json", "--until", "merged"] };
  const once = { ...cli, args: ["--once", "--json"] };

  for (const [final, code, queueFailure, reason, failedNames] of /** @type {const} */ ([
    [
      ejectedWithFailure,
      4,
      "ejected",
      "ejected from merge queue: 1 check failed on queue commit 4bb79d3",
      ["[merge queue] Queue CI"],
    ],
    [ejected, 6, "ejected", "ejected from merge queue before merging (queue commit 4bb79d3)", []],
    [
      unmergeable,
      4,
      "unmergeable",
      "merge queue commit 4bb79d3 failed 1 check (UNMERGEABLE)",
      ["[merge queue] Queue CI"],
    ],
  ])) {
    const result = await watch([queued, final], adaptive);
    assert.equal(result.code, code, result.out + result.err);
    const fields = parseObject(result.out);
    assert.equal(result.out, `${JSON.stringify(fields, null, 2)}\n`);
    assert.equal(result.err, "");
    assert.deepEqual(result.sleeps, [15_000]);
    assert.equal(fields["exitCode"], code);
    assert.equal(fields["pr"], ready.pullRequest.url);
    assert.equal(fields["head"], HEAD);
    assert.equal(fields["state"], "OPEN");
    assert.equal(fields["kind"], "blocked");
    assert.equal(fields["reason"], reason);
    assert.deepEqual(
      objects(object(fields["checks"])["failed"]).map((entry) => entry["name"]),
      failedNames,
    );
    const mergeFields = object(fields["merge"]);
    assert.equal(mergeFields["queueFailure"], queueFailure);
    assert.equal(mergeFields["queueChecksFailed"], queueFailure === "ejected" ? failedNames.length > 0 : undefined);
    if (queueFailure === "unmergeable") {
      assert.equal(object(mergeFields["mergeQueue"])["state"], "UNMERGEABLE");
    } else {
      assert.equal(mergeFields["mergeQueue"], undefined);
    }
    if (queueFailure === "ejected") {
      const fresh = await watch([final], once);
      assert.equal(fresh.code, 0, fresh.out + fresh.err);
      const snapshot = parseObject(fresh.out);
      assert.equal(snapshot["kind"], "ready");
      assert.equal(snapshot["head"], fields["head"]);
      assert.equal(object(snapshot["merge"])["queueFailure"], undefined);
    }
  }

  const queuedSnapshot = await watch([queued], once);
  assert.equal(queuedSnapshot.code, 5, queuedSnapshot.out);
  const queuedMerge = object(parseObject(queuedSnapshot.out)["merge"]);
  assert.equal(queuedMerge["queueFailure"], undefined);
  assert.equal(queuedMerge["queueChecksFailed"], undefined);
  assert.deepEqual(queuedMerge["mergeQueue"], {
    id: queueEntry.id,
    state: queueEntry.state,
    position: queueEntry.position,
    estimatedTimeToMerge: null,
    headCommit: queueSha,
    rollupState: null,
  });

  const merged = { pullRequest: open({ state: "MERGED", mergeCommit: { oid: queueSha } }) };
  const landed = await watch([queued, merged], adaptive);
  assert.equal(landed.code, 0, landed.out);
  const landedFields = parseObject(landed.out);
  assert.equal(landedFields["kind"], "merged");
  assert.equal(landedFields["mergeCommit"], queueSha);
  assert.equal(landedFields["merge"], undefined);

  const closed = { pullRequest: open({ state: "CLOSED" }) };
  const closedResult = await watch([queued, closed], adaptive);
  assert.equal(closedResult.code, 6, closedResult.out + closedResult.err);
  const closedFields = parseObject(closedResult.out);
  assert.equal(closedFields["verdict"], "BLOCKED: pull request is closed without a merge");
  assert.equal(closedFields["merge"], undefined);

  const moved = { ...ready, pullRequest: open({ headRefOid: OLD, mergeQueueEntry: null }) };
  const reached = await watch([queued, moved], { ...cli, args: ["--json"] });
  assert.equal(reached.code, 0, reached.out);
  const reachedFields = parseObject(reached.out);
  assert.equal(reachedFields["head"], OLD);
  assert.equal(reachedFields["kind"], "ready");
  assert.equal(object(reachedFields["merge"])["queueFailure"], undefined);
});

nodeTest(
  "same-head queue loss survives an immediate head, thread, or conflict blocker without changing the verdict",
  async () => {
    const queueSha = "4bb79d38ac92ef62b2d35f24b8a1ec284941db97";
    const queueEntry = { id: "MQE_1", state: "AWAITING_CHECKS", position: 1, headCommit: { oid: queueSha } };
    const ready = { pullRequest: open({ mergeQueueEntry: null }), checkRuns: [check("CI", "success")] };
    const queued = { ...ready, pullRequest: open({ mergeQueueEntry: queueEntry }) };
    const ejected = { ...ready, queueHead: queueSha, queueCheckRuns: [check("Queue CI", "failure")] };
    const headFailed = { ...ejected, checkRuns: [check("CI", "failure")] };
    const headOnlyFailed = { ...headFailed, queueCheckRuns: [check("Queue CI", "cancelled")] };
    const threadBlocked = { ...ejected, threads: [thread("src/a.ts", 10, "Fix this")] };
    const conflicting = { ...ejected, pullRequest: open({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }) };
    const cli = { config: null, subprocess: true };
    const adaptive = { ...cli, args: ["--json", "--until", "merged", "--sha", HEAD] };
    const once = { ...cli, args: ["--once", "--json", "--sha", HEAD] };

    for (const [final, code, headline, headFailures, queueChecksFailed] of /** @type {const} */ ([
      [headFailed, 4, "BLOCKED: 1 check failed", ["CI"], true],
      [headOnlyFailed, 4, "BLOCKED: 1 check failed", ["CI"], false],
      [threadBlocked, 3, "BLOCKED: 1 unresolved review thread", [], true],
      [conflicting, 2, "BLOCKED: merge conflicts with main", [], true],
    ])) {
      const result = await watch([queued, final], adaptive);
      assert.equal(result.code, code, result.out + result.err);
      assert.deepEqual(result.sleeps, [15_000]);
      const fields = parseObject(result.out);
      assert.equal(fields["exitCode"], code);
      assert.equal(fields["verdict"], headline);
      assert.equal(object(fields["merge"])["queueFailure"], "ejected");
      assert.equal(object(fields["merge"])["queueChecksFailed"], queueChecksFailed);
      assert.equal(object(fields["merge"])["mergeQueue"], undefined);
      assert.deepEqual(
        objects(object(fields["checks"])["failed"]).map((entry) => entry["name"]),
        queueChecksFailed ? [...headFailures, "[merge queue] Queue CI"] : headFailures,
      );

      const fresh = await watch([final], once);
      assert.equal(fresh.code, code, fresh.out + fresh.err);
      assert.equal(fresh.err, "");
      assert.deepEqual(fresh.sleeps, []);
      const freshFields = parseObject(fresh.out);
      assert.equal(freshFields["exitCode"], code);
      assert.equal(freshFields["verdict"], headline);
      assert.equal(object(freshFields["merge"])["queueFailure"], undefined);
      assert.equal(object(freshFields["merge"])["queueChecksFailed"], undefined);
      assert.deepEqual(
        objects(object(freshFields["checks"])["failed"]).map((entry) => entry["name"]),
        headFailures,
      );
    }

    const requeued = {
      ...headFailed,
      pullRequest: open({ mergeQueueEntry: { ...queueEntry, id: "MQE_2" } }),
    };
    const requeueResult = await watch([queued, requeued], adaptive);
    assert.equal(requeueResult.code, 4, requeueResult.out + requeueResult.err);
    const requeueMerge = object(parseObject(requeueResult.out)["merge"]);
    assert.equal(requeueMerge["queueFailure"], undefined);
    assert.equal(object(requeueMerge["mergeQueue"])["id"], "MQE_2");

    const moved = { ...headFailed, pullRequest: open({ headRefOid: OLD }) };
    const movedResult = await watch([queued, moved], adaptive);
    assert.equal(movedResult.code, 4, movedResult.out + movedResult.err);
    const movedFields = parseObject(movedResult.out);
    assert.equal(movedFields["head"], OLD);
    assert.equal(object(movedFields["merge"])["queueFailure"], undefined);

    const selected = await watch([{ ...queued, checkRuns: [check("CI", null)] }, headFailed], {
      ...cli,
      args: ["--json", "--check", "CI"],
    });
    assert.equal(selected.code, 4, selected.out + selected.err);
    const selectedFields = parseObject(selected.out);
    assert.match(String(selectedFields["verdict"]), /^BLOCKED: selected checks failed: CI \(failure\)/);
    assert.equal(selectedFields["merge"], undefined);
  },
);
