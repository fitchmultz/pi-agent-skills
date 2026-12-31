import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  HEAD,
  OLD,
  check,
  ciRun,
  merge,
  object,
  open,
  parseObject,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

for (const [name, confirm, reason, confirmedHead] of /** @type {const} */ ([
  ["merged", { confirmState: "MERGED" }, "PR state changed", undefined],
  ["closed", { confirmState: "CLOSED" }, "PR state changed", undefined],
  ["retargeted", { confirmBaseRef: "release" }, "PR base changed", undefined],
  ["pushed", { confirmHead: OLD }, "PR head changed", OLD],
])) {
  nodeTest(`an otherwise ready PR that is ${name} during confirmation is pending`, async () => {
    const result = await watch([{ pullRequest: open(), checkRuns: [check("CI", "success")], ...confirm }], {
      config: null,
      subprocess: name === "pushed",
      args: ["--once", "--json", "--sha", HEAD],
    });
    const fields = parseObject(result.out);
    assert.equal(result.code, 5, result.out + result.err);
    assert.equal(fields["exitCode"], 5);
    assert.equal(fields["state"], "OPEN");
    assert.equal(fields["head"], HEAD);
    assert.equal(fields["confirmedHead"], confirmedHead);
    assert.equal(fields["identityChanged"], true);
    assert.equal(fields["reason"], `not ready; waiting for: ${reason} during the read`);
  });
}

for (const [name, args, reason, identityChanged] of /** @type {const} */ ([
  [
    "an adaptive timeout after retargeting",
    ["--sha", HEAD, "--timeout", "10"],
    "timed out after 10 s; waiting for: PR base changed during the read",
    true,
  ],
  [
    "an open PR awaiting merge",
    ["--once", "--sha", HEAD, "--until", "merged"],
    "not ready; waiting for: ready, waiting for merge",
    undefined,
  ],
  ["a PR that has not reached the requested commit", ["--once", "--sha", OLD], undefined, undefined],
])) {
  nodeTest(`JSON distinguishes an identity change from ${name}`, async () => {
    const result = await watch(
      [
        {
          pullRequest: open(),
          checkRuns: [check("CI", "success")],
          ...(identityChanged === true ? { confirmBaseRef: "release" } : {}),
        },
      ],
      { config: null, args: ["--json", ...args] },
    );
    const fields = parseObject(result.out);
    assert.equal(result.code, 5, result.out);
    assert.equal(fields["identityChanged"], identityChanged);
    if (reason === undefined) {
      assert.equal(fields["expectedHead"], OLD);
    } else {
      assert.equal(fields["reason"], reason);
    }
  });
}

nodeTest("a waived approval cannot mask a change in mergeability during confirmation", async () => {
  const ready = {
    pullRequest: open({ mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" }),
    checkRuns: [check("CI", "success")],
  };
  const options = { config: { "*": { mergeWithoutApproval: true } }, args: ["--once", "--json", "--sha", HEAD] };
  const stable = await watch([ready], options);
  assert.equal(stable.code, 0, stable.out);
  // The approval can keep mergeStateStatus BLOCKED while conflicts are recalculated.
  const recalculating = await watch([{ ...ready, confirmPullRequest: { mergeable: "UNKNOWN" } }], options);
  const fields = parseObject(recalculating.out);
  assert.equal(recalculating.code, 5, recalculating.out);
  assert.equal(fields["identityChanged"], true);
  assert.equal(fields["reason"], "not ready; waiting for: PR merge state changed during the read");
  assert.equal(object(fields["merge"])["mergeable"], "MERGEABLE");
});

for (const [scope, checkArgs, change, unchanged] of /** @type {const} */ ([
  ["head branch rename with all checks", [], { headRefName: "renamed-feature" }, false],
  ["head repository change with all checks", [], { headRepository: { nameWithOwner: "contributor/fork" } }, false],
  ["head branch rename with selected checks", ["--check", "CI"], { headRefName: "renamed-feature" }, false],
  [
    "different head repository with selected checks",
    ["--check", "CI"],
    { headRepository: { nameWithOwner: "contributor/fork" } },
    false,
  ],
  [
    "case-only repository spelling and an unrelated base advance with selected checks",
    ["--check", "CI"],
    { headRepository: { nameWithOwner: "Contributor/Pi" } },
    true,
  ],
])) {
  nodeTest(`confirmation attributes same-SHA check results after ${scope}`, async () => {
    const run = { ...ciRun("pull_request"), head_branch: "feature", head_repository: { full_name: "contributor/pi" } };
    const result = await watch(
      [
        {
          pullRequest: open({ headRefName: "feature", headRepository: { nameWithOwner: "contributor/pi" } }),
          runs: [{ ...run, pull_requests: [] }],
          runDetails: { [run.id]: run },
          checkRuns: [check("CI", "success", run.check_suite_id)],
          confirmPullRequest: change,
          ...(unchanged ? { confirmBaseHead: "2".repeat(40) } : {}),
        },
      ],
      { config: null, args: ["--once", "--json", "--sha", HEAD, ...checkArgs] },
    );
    const fields = parseObject(result.out);
    assert.equal(result.code, unchanged ? 0 : 5, result.out);
    assert.equal(fields["head"], HEAD);
    assert.equal(fields["confirmedHead"], undefined);
    assert.equal(fields["identityChanged"], unchanged ? undefined : true);
    if (!unchanged) {
      assert.equal(fields["reason"], "not ready; waiting for: PR head scope changed during the read");
    }
  });
}

nodeTest("readiness cannot be confirmed without the replacement merge revision", async () => {
  const result = await watch(
    [
      {
        pullRequest: open(),
        checkRuns: [check("CI", "success")],
        confirmMerge: merge("stale", OLD),
        fail: { status: 502, query: "$expression:String!", stderr: "gh: HTTP 502: Bad Gateway" },
      },
    ],
    { config: null, args: ["--once", "--json"] },
  );
  assert.equal(result.code, 7, result.out);
  assert.match(String(parseObject(result.out)["reason"]), /502: Bad Gateway/);
});
