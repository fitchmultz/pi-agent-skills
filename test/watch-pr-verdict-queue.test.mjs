import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  HEAD,
  OLD,
  check,
  merge,
  object,
  objects,
  open,
  parseObject,
  thread,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { QUEUE_SHA, mergeQueueScenario, requiredCheckRule } from "./fixtures/watch-pr-verdict-merge-scenarios.mjs";

/** @import { Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

/** @type {{name: string, extra?: string[], changes?: Poll, code?: number, reason?: string, alreadyQueued?: boolean, reportsEntry?: boolean, changed?: true}[]} */
const snapshots = [
  {
    name: "arrival during confirmation",
    reason: "PR merge queue changed during the read",
    changed: true,
  },
  {
    name: "arrival with a change in merge state",
    extra: ["--until", "merged"],
    changes: { confirmMergeState: "BLOCKED" },
    reason: "PR merge state changed during the read",
    changed: true,
  },
  {
    name: "arrival in required-checks-only mode",
    extra: ["--required-checks-only"],
    changes: { rules: [requiredCheckRule("CI")] },
    reason: "PR merge queue changed during the read",
    changed: true,
  },
  { name: "first sight already queued", alreadyQueued: true, reason: "merge queue" },
  { name: "selected checks ignore queue arrival", extra: ["--check", "CI"], code: 0, reportsEntry: false },
  {
    name: "arrival on a different head",
    changes: { confirmHead: OLD, confirmMerge: merge("new-head-merge", undefined, OLD) },
    reason: "PR head changed during the read",
    reportsEntry: false,
    changed: true,
  },
  {
    name: "queue arrival invalidates an obsolete merge lookup",
    changes: {
      confirmBaseHead: "2".repeat(40),
      fail: { status: 502, query: "$expression:String!", stderr: "gh: HTTP 502: Bad Gateway" },
    },
    reason: "PR base changed during the read",
    changed: true,
  },
];
for (const {
  name,
  extra = [],
  changes = {},
  code = 5,
  reason,
  alreadyQueued = false,
  reportsEntry = true,
  changed,
} of snapshots) {
  nodeTest(`queue snapshot: ${name}`, async () => {
    const { entry, ready, queued } = mergeQueueScenario();
    const poll = alreadyQueued
      ? queued
      : { ...ready, confirmPullRequest: { mergeQueueEntry: entry }, ...structuredClone(changes) };
    const result = await watch([poll], { config: null, args: ["--once", "--json", "--sha", HEAD, ...extra] });
    const fields = parseObject(result.out);
    assert.equal(result.code, code, result.out);
    assert.equal(fields["identityChanged"], changed);
    if (reason !== undefined) {
      assert.ok(String(fields["reason"]).includes(reason), result.out);
    }
    assert.equal(fields["head"], HEAD);
    assert.equal(fields["confirmedHead"], changes.confirmHead);
    const metadata = fields["merge"] === undefined ? undefined : object(fields["merge"])["mergeQueue"];
    if (reportsEntry) {
      const queue = object(metadata);
      assert.equal(queue["id"], entry.id);
      assert.equal(queue["state"], entry.state);
      assert.equal(queue["position"], entry.position);
      assert.equal(queue["headCommit"], QUEUE_SHA);
    } else {
      assert.equal(metadata, undefined);
    }
  });
}

for (const [name, nextHead, queueFailed] of /** @type {const} */ ([
  ["same head with failing queue checks", HEAD, true],
  ["same head without failing queue checks", HEAD, false],
  ["new head with failing queue checks", OLD, true],
  ["new head without failing queue checks", OLD, false],
])) {
  nodeTest(`confirmation-only queue entry still detects ejection on the ${name}`, async () => {
    const { entry, ready, ejected, failed } = mergeQueueScenario();
    const before = {
      ...ready,
      confirmPullRequest: {
        headRefOid: nextHead,
        potentialMergeCommit: merge("confirmed-merge", undefined, nextHead),
        mergeQueueEntry: entry,
      },
    };
    const after = { ...(queueFailed ? failed : ejected), pullRequest: open({ headRefOid: nextHead }) };
    const result = await watch([before, after], { config: null, args: ["--json", "--sha", HEAD, "--timeout", "30"] });
    const fields = parseObject(result.out);
    assert.equal(result.code, queueFailed ? 4 : 6, result.out);
    assert.equal(fields["head"], nextHead);
    assert.equal(fields["identityChanged"], undefined);
    assert.equal(object(fields["merge"])["queueFailure"], "ejected");
    assert.equal(object(fields["merge"])["queueChecksFailed"], queueFailed);
  });
}

for (const [name, nextHead, extra] of /** @type {const} */ ([
  ["selected-check mode", OLD, ["--check", "CI"]],
  ["an unrelated new head", "3".repeat(40), []],
])) {
  nodeTest(`confirmation-only queue entries do not carry over to ${name}`, async () => {
    const { entry, ready, failed } = mergeQueueScenario();
    const result = await watch(
      [
        {
          ...ready,
          confirmPullRequest: {
            headRefOid: OLD,
            potentialMergeCommit: merge("new-head-merge", undefined, OLD),
            mergeQueueEntry: entry,
          },
        },
        { ...failed, pullRequest: open({ headRefOid: nextHead }) },
      ],
      { config: null, args: ["--json", "--sha", HEAD, "--timeout", "30", ...extra] },
    );
    assert.equal(result.code, 0, result.out);
    const fields = parseObject(result.out);
    assert.equal(fields["head"], nextHead);
    if (fields["merge"] !== undefined) {
      assert.equal(object(fields["merge"])["queueFailure"], undefined);
    }
  });
}

for (const source of ["paginated comments", "head check runs", "head check runs on a different head"]) {
  nodeTest(`queue evidence survives a transient failure reading ${source}`, async () => {
    const { queued, failed, ready } = mergeQueueScenario();
    const differentHead = source === "head check runs on a different head";
    const failure = {
      status: 502,
      stderr: "gh: HTTP 502: Bad Gateway",
      ...(source === "paginated comments"
        ? { query: "comments(first:100," }
        : { endpoint: `/commits/${differentHead ? OLD : HEAD}/check-runs` }),
    };
    const interrupted = differentHead
      ? [queued, { ...ready, pullRequest: open({ headRefOid: OLD, mergeQueueEntry: null }), fail: failure }]
      : [{ ...queued, issueCommentsHasPreviousPage: source === "paginated comments", fail: failure }];
    const result = await watch([...interrupted, failed], {
      config: null,
      args: ["--json", "--interval", "10", "--timeout", "40"],
    });
    assert.equal(result.code, 4, result.out);
    const fields = object(parseObject(result.out)["merge"]);
    assert.equal(fields["queueFailure"], "ejected");
    assert.equal(fields["queueChecksFailed"], true);
  });
}

for (const [outcome, code, failure, reason, queueChecksFailed] of /** @type {const} */ ([
  ["failed checks", 4, "ejected", "ejected from merge queue: 1 check failed on queue commit 4bb79d3", true],
  ["clean ejection", 6, "ejected", "ejected from merge queue before merging (queue commit 4bb79d3)", false],
  ["unmergeable entry", 4, "unmergeable", "merge queue commit 4bb79d3 failed 1 check (UNMERGEABLE)", undefined],
])) {
  nodeTest(`adaptive JSON identifies a queue blocker from ${outcome}`, async () => {
    const { entry, queued, ejected, failed } = mergeQueueScenario();
    let final;
    if (failure === "unmergeable") {
      final = { ...failed, pullRequest: open({ mergeQueueEntry: { ...entry, state: "UNMERGEABLE" } }) };
    } else {
      final = queueChecksFailed ? failed : ejected;
    }
    const result = await watch([queued, final], {
      config: null,
      subprocess: queueChecksFailed === true,
      args: ["--json", "--until", "merged"],
    });
    assert.equal(result.code, code, result.out + result.err);
    const fields = parseObject(result.out);
    assert.equal(fields["exitCode"], code);
    assert.equal(fields["reason"], reason);
    const metadata = object(fields["merge"]);
    assert.equal(metadata["queueFailure"], failure);
    assert.equal(metadata["queueChecksFailed"], queueChecksFailed);
    assert.deepEqual(
      objects(object(fields["checks"])["failed"]).map(({ name }) => name),
      code === 4 ? ["[merge queue] Queue CI"] : [],
    );
    if (failure === "unmergeable") {
      assert.equal(object(metadata["mergeQueue"])["state"], "UNMERGEABLE");
    } else {
      assert.equal(metadata["mergeQueue"], undefined);
    }
  });
}

nodeTest("a fresh snapshot cannot infer prior queue ejection", async () => {
  const { failed } = mergeQueueScenario();
  const result = await watch([failed], { config: null, args: ["--once", "--json"] });
  assert.equal(result.code, 0, result.out);
  assert.equal(object(parseObject(result.out)["merge"])["queueFailure"], undefined);
});

for (const [name, status] of /** @type {const} */ ([
  ["retries the queue commit", 502],
  ["accepts a garbage-collected queue commit", 404],
])) {
  nodeTest(`queue ejection ${name}`, async () => {
    const { queued, failed } = mergeQueueScenario();
    const transient = status === 502;
    const interrupted = {
      ...failed,
      fail: {
        endpoint: `/commits/${QUEUE_SHA}/check-runs`,
        status,
        stderr: `gh: HTTP ${status}`,
        ...(transient ? {} : { body: { message: "No commit found" } }),
      },
    };
    const result = await watch([queued, interrupted, ...(transient ? [failed] : [])], {
      config: null,
      args: ["--interval", "60"],
    });
    assert.equal(result.code, transient ? 4 : 6, result.out);
    assert.equal(
      verdict(result)[0],
      transient
        ? "BLOCKED: ejected from merge queue: 1 check failed on queue commit 4bb79d3"
        : "BLOCKED: ejected from merge queue before merging (queue commit 4bb79d3)",
    );
    if (transient) {
      assert.match(result.out, /retry 1\/5:.*HTTP 502/);
    }
  });
}

for (const state of ["MERGED", "CLOSED", "OPEN"]) {
  nodeTest(
    `leaving the queue with a ${state} PR on GitHub does not imply ejection after merge, close, or push`,
    async () => {
      const { queued, ready } = mergeQueueScenario();
      const final = {
        ...ready,
        pullRequest: open({
          state,
          ...(state === "OPEN" ? { headRefOid: OLD } : {}),
          ...(state === "MERGED" ? { mergeCommit: { oid: QUEUE_SHA } } : {}),
        }),
      };
      const result = await watch([queued, final], {
        config: null,
        args: ["--json", ...(state === "OPEN" ? [] : ["--until", "merged"])],
      });
      const fields = parseObject(result.out);
      assert.equal(result.code, state === "CLOSED" ? 6 : 0, result.out);
      if (state === "MERGED") {
        assert.equal(fields["kind"], "merged");
        assert.equal(fields["mergeCommit"], QUEUE_SHA);
      } else if (state === "CLOSED") {
        assert.equal(fields["reason"], "pull request is closed without a merge");
      } else {
        assert.equal(fields["head"], OLD);
        assert.equal(object(fields["merge"])["queueFailure"], undefined);
      }
    },
  );
}

for (const [blocker, code, headline, headFailures, queueChecksFailed] of /** @type {const} */ ([
  ["head check", 4, "BLOCKED: 1 check failed", ["CI"], true],
  ["head check with cancelled queue check", 4, "BLOCKED: 1 check failed", ["CI"], false],
  ["thread", 3, "BLOCKED: 1 unresolved review thread", [], true],
  ["conflict", 2, "BLOCKED: merge conflicts with main", [], true],
])) {
  nodeTest(`same-head ejection stays visible without overriding an independent ${blocker} blocker`, async () => {
    const { queued, failed } = mergeQueueScenario();
    const final = {
      ...failed,
      ...(code === 4 ? { checkRuns: [check("CI", "failure")] } : {}),
      ...(queueChecksFailed ? {} : { queueCheckRuns: [check("Queue CI", "cancelled")] }),
      ...(code === 3 ? { threads: [thread("src/a.ts", 10, "Fix this")] } : {}),
      ...(code === 2 ? { pullRequest: open({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }) } : {}),
    };
    for (const trackQueue of [true, false]) {
      const result = await watch(trackQueue ? [queued, final] : [final], {
        config: null,
        args: ["--json", "--sha", HEAD, ...(trackQueue ? ["--until", "merged"] : ["--once"])],
      });
      const fields = parseObject(result.out);
      assert.equal(result.code, code, result.out);
      assert.equal(fields["verdict"], headline);
      const metadata = object(fields["merge"]);
      assert.equal(metadata["queueFailure"], trackQueue ? "ejected" : undefined);
      assert.equal(metadata["queueChecksFailed"], trackQueue ? queueChecksFailed : undefined);
      assert.deepEqual(
        objects(object(fields["checks"])["failed"]).map(({ name }) => name),
        trackQueue && queueChecksFailed ? [...headFailures, "[merge queue] Queue CI"] : headFailures,
      );
    }
  });
}

for (const change of ["requeued", "pushed", "selected checks"]) {
  nodeTest(`queue loss does not taint a failed head check after ${change}`, async () => {
    const { entry, queued, failed } = mergeQueueScenario();
    const selected = change === "selected checks";
    const final = {
      ...failed,
      pullRequest: open({
        ...(change === "requeued" ? { mergeQueueEntry: { ...entry, id: "MQE_2" } } : {}),
        ...(change === "pushed" ? { headRefOid: OLD } : {}),
      }),
      checkRuns: [check("CI", "failure")],
    };
    const result = await watch([selected ? { ...queued, checkRuns: [check("CI", null)] } : queued, final], {
      config: null,
      args: ["--json", ...(selected ? ["--check", "CI"] : ["--until", "merged", "--sha", HEAD])],
    });
    assert.equal(result.code, 4, result.out);
    const fields = parseObject(result.out);
    if (selected) {
      assert.match(String(fields["verdict"]), /^BLOCKED: selected checks failed: CI \(failure\)/);
      assert.equal(fields["merge"], undefined);
    } else {
      assert.equal(fields["head"], change === "pushed" ? OLD : HEAD);
      const metadata = object(fields["merge"]);
      assert.equal(metadata["queueFailure"], undefined);
      if (change === "requeued") {
        assert.equal(object(metadata["mergeQueue"])["id"], "MQE_2");
      }
    }
  });
}
