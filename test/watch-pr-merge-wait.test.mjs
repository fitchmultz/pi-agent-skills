import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  OLD,
  check,
  merge,
  object,
  open,
  parseObject,
  thread,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

const MERGE_SHA = "d123456789abcdef0123456789abcdef01234567";
const MERGED_AT = "2026-12-30T16:08:00Z";

nodeTest("--until merged keeps waiting when the PR becomes ready and returns the actual merge", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
  const merged = { pullRequest: open({ state: "MERGED", mergedAt: MERGED_AT, mergeCommit: { oid: MERGE_SHA } }) };
  const args = ["--until", "MeRgEd"];
  const once = await watch([ready], { config: null, args: [...args, "--once", "--json"] });
  assert.equal(once.code, 5, once.out);
  const waiting = parseObject(once.out);
  assert.equal(waiting["until"], "merged");
  assert.match(String(waiting["reason"]), /ready, waiting for merge/);

  const result = await watch([ready, merged], { config: null, args });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /ready, waiting for merge/);
  assert.equal(verdict(result)[0], "MERGED");

  const receipt = await watch([merged], { config: null, args: [...args, "--once", "--json"] });
  assert.equal(receipt.code, 0, receipt.out);
  const fields = parseObject(receipt.out);
  assert.equal(fields["mergedAt"], MERGED_AT);
  assert.equal(fields["mergeCommit"], MERGE_SHA);
});

nodeTest("--until ready has the same snapshot as the default", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
  const args = ["--once", "--json"];
  const standard = await watch([ready], { config: null, args });
  const explicit = await watch([ready], { config: null, args: [...args, "--until", "READY"] });
  assert.equal(standard.code, 0, standard.out);
  assert.equal(explicit.code, 0, explicit.out);
  assert.deepEqual(parseObject(explicit.out), parseObject(standard.out));
});

for (const [name, run, code, reason] of /** @type {const} */ ([
  ["conflicts", () => ({ pullRequest: open({ mergeable: "CONFLICTING" }) }), 2, /merge conflicts/],
  ["unresolved review", () => ({ threads: [thread("a", 1, "Fix this")] }), 3, /thread/],
  ["failed CI", () => ({ checkRuns: [check("CI", "failure")] }), 4, /checks? failed/],
  ["closed PR", () => ({ pullRequest: open({ state: "CLOSED" }) }), 6, /closed without a merge/],
  ["changes requested", () => ({ pullRequest: open({ reviewDecision: "CHANGES_REQUESTED" }) }), 6, /requested changes/],
])) {
  nodeTest(`--until merged stops for ${name} even after readiness`, async () => {
    const ready = { pullRequest: open(), checkRuns: [check("CI", "success")] };
    const result = await watch([ready, { ...ready, ...run() }], { config: null, args: ["--until", "merged"] });
    assert.equal(result.code, code, result.out);
    assert.match(verdict(result)[0], reason);
  });
}

nodeTest("--until merged does not treat an unexplained merge block as a ready PR", async () => {
  const result = await watch(
    [{ pullRequest: open({ mergeStateStatus: "BLOCKED" }), checkRuns: [check("CI", "success")] }],
    {
      config: null,
      args: ["--until", "merged", "--once", "--json"],
    },
  );
  assert.equal(result.code, 9, result.out);
  assert.equal(object(parseObject(result.out)["merge"])["mergeState"], "BLOCKED");
});

for (const [gate, waiting, stopped, reason] of /** @type {const} */ ([
  ["CI", /1 check pending/, { isDraft: true }, /pull request is a draft/],
  ["merge queue", /merge queue/, { mergeStateStatus: "BEHIND" }, /head branch is behind/],
  ["mergeability", /computing mergeability/, { reviewDecision: "REVIEW_REQUIRED" }, /requires an approving review/],
])) {
  nodeTest(`--until merged waits on ${gate} before reporting an otherwise terminal readiness gate`, async () => {
    const settled = { pullRequest: open(stopped), checkRuns: [check("CI", "success")] };
    const pending = {
      CI: { ...settled, checkRuns: [check("CI", null)] },
      "merge queue": {
        ...settled,
        pullRequest: open({
          ...stopped,
          headRefOid: OLD,
          potentialMergeCommit: merge("merge", undefined, OLD),
          mergeQueueEntry: { id: "MQ_1", state: "AWAITING_CHECKS", headCommit: { oid: MERGE_SHA } },
        }),
      },
      mergeability: { ...settled, pullRequest: open({ ...stopped, mergeable: "UNKNOWN" }) },
    };
    const result = await watch([pending[gate], settled], { config: null, args: ["--until", "merged"] });
    assert.equal(result.code, 6, result.out);
    assert.match(result.out, waiting);
    assert.match(verdict(result)[0], reason);
  });
}
