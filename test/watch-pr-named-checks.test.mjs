import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  CI_SUITE,
  HEAD,
  OLD,
  check,
  ciRun,
  open,
  parseObject,
  thread,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

nodeTest("--check normalizes selectors and waits only for verified requested checks", async () => {
  const result = await watch(
    [
      {
        pullRequest: open({ isDraft: true, mergeStateStatus: "BEHIND", reviewDecision: "REVIEW_REQUIRED" }),
        threads: [thread("a", 1, "Fix this")],
        issueComments: [{ body: "Blocking issue", author: { login: "reviewer" } }],
        checkRuns: [
          check("Gate", "success", CI_SUITE),
          check("Stacked (main)", "success"),
          check("Unrelated", "failure"),
        ],
        runs: [{ ...ciRun("push"), name: "CI" }],
      },
    ],
    { args: ["--once", "--json", "--check", " CI / Gate ", "--check", "Stacked", "--check", "CI / Gate"] },
  );
  assert.equal(result.code, 0, result.out);
  const fields = parseObject(result.out);
  assert.equal(fields["state"], "OPEN");
  assert.equal(fields["verdict"], "READY");
  assert.deepEqual(fields["selectedChecks"], ["CI / Gate", "Stacked"]);
  assert.ok(
    !result.calls
      .flatMap(({ argv }) => argv)
      .some((value) => /reviewThreads|potentialMergeCommit|\/reviews/.test(value)),
  );
});

nodeTest("--check does not report READY when the head changes during confirmation", async () => {
  const snapshot = { pullRequest: open(), checkRuns: [check("Gate", "success")], confirmHead: OLD };
  const args = ["--once", "--check", "Gate"];
  const json = await watch([snapshot], { args: [...args, "--json"] });
  assert.equal(json.code, 5, json.out);
  const fields = parseObject(json.out);
  assert.match(String(fields["reason"]), /head changed/);
  assert.equal(fields["confirmedHead"], OLD);

  const text = await watch([snapshot], { args });
  assert.equal(text.code, 5, text.out);
  assert.ok(text.out.includes(`commit: evaluated ${HEAD}; head moved to ${OLD}`));
});

for (const conclusion of ["failure", "timed_out", "action_required", "cancelled", "skipped"]) {
  nodeTest(`--check reports ${conclusion} with the check's URL`, async () => {
    const result = await watch(
      [{ pullRequest: open(), checkRuns: [check("Gate", conclusion), check("Other", null)] }],
      {
        args: ["--once", "--check", "Gate"],
      },
    );
    assert.equal(result.code, 4, result.out);
    assert.ok(result.out.includes(`Gate (${conclusion}) https://example.test/Gate`));
  });
}

for (const required of [false, true]) {
  nodeTest(`--check ${required ? "keeps required" : "ignores non-required"} superseded cancellations`, async () => {
    const result = await watch(
      [
        {
          pullRequest: open(),
          checkRuns: [check("Gate", "cancelled", 1), check("Gate (main)", "success", 2)],
          ...(required ? { branch: { protection: { required_status_checks: { contexts: ["Gate"] } } } } : {}),
        },
      ],
      { args: ["--once", "--check", "Gate"] },
    );
    assert.equal(result.code, required ? 4 : 0, result.out);
  });
}

nodeTest("--check distinguishes missing, pending, and stale results in one receipt", async () => {
  const result = await watch(
    [
      {
        pullRequest: open(),
        commits: [OLD, HEAD],
        checkRuns: [check("Pending", null)],
        checkRunsBySha: { [OLD]: [check("Stale", "success")] },
      },
    ],
    { args: ["--once", "--check", "Missing", "--check", "Pending", "--check", "Stale"] },
  );
  assert.equal(result.code, 5, result.out);
  assert.match(
    result.out,
    /Missing: not started on abe04d4; Pending: pending on abe04d4; Stale: success on 11a9aa0, not on abe04d4/,
  );
});

for (const [state, code, kind] of /** @type {const} */ ([
  ["MERGED", 0, "merged"],
  ["CLOSED", 6, "blocked"],
])) {
  nodeTest(`--check stops on a ${state.toLowerCase()} PR without the selected check`, async () => {
    const result = await watch([{ pullRequest: open({ state }) }], { args: ["--once", "--json", "--check", "Gate"] });
    assert.equal(result.code, code, result.out);
    const fields = parseObject(result.out);
    assert.equal(fields["state"], state);
    assert.equal(fields["kind"], kind);
  });
}

for (const args of [
  ["--check", " "],
  ["--check", "CI", "--required-checks-only"],
  ["--check", "CI", "--until", "MERGED"],
  ["--until", "closed"],
  ["419", "--sha", "HEAD"],
]) {
  nodeTest(`rejects ${JSON.stringify(args)} before contacting GitHub`, async () => {
    const result = await watch([], { args });
    assert.equal(result.code, 64, result.out + result.err);
    assert.deepEqual(result.calls, []);
  });
}
