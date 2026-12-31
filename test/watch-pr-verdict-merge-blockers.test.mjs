import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  HEAD,
  PI_WORKFLOWS,
  check,
  ciRun,
  object,
  open,
  parseObject,
  thread,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";

for (const [gate, reason] of /** @type {const} */ ([
  [{ isDraft: true }, "pull request is a draft"],
  [{ mergeStateStatus: "BEHIND" }, "head branch is behind main"],
  [{ reviewDecision: "REVIEW_REQUIRED" }, "GitHub requires an approving review"],
])) {
  nodeTest(`waits for pending CI before reporting that ${reason}`, async () => {
    const state = {
      pullRequest: open(gate),
      workflows: { "ci.yml": PI_WORKFLOWS["ci.yml"] },
      checkRuns: [check("lint", "success")],
    };
    // BEHIND cannot prove an absent dispatch, but registered jobs still count.
    const beforeRegistration = "mergeStateStatus" in gate ? [] : [state];
    const watched = await watch(
      [
        ...beforeRegistration,
        { ...state, runs: [ciRun("pull_request", null)] },
        { ...state, runs: [ciRun("pull_request")] },
      ],
      { config: null, args: ["--timeout", "180"] },
    );
    assert.match(watched.out, /1 check pending/);
    assert.equal(watched.code, 6, watched.out);
    assert.equal(verdict(watched)[0], `BLOCKED: ${reason}`);
  });
}

for (const [pr, code, reason] of /** @type {const} */ ([
  [{ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }, 2, "merge conflicts with main"],
  [{ reviewDecision: "CHANGES_REQUESTED" }, 6, "a reviewer requested changes"],
  [{ state: "CLOSED" }, 6, "pull request is closed without a merge"],
])) {
  nodeTest(`reports ${reason} independently of checks and threads`, async () => {
    const result = await watch([{ pullRequest: open(pr), checkRuns: [check("CI", "success")] }], { config: null });
    assert.equal(result.code, code, result.out);
    assert.equal(verdict(result)[0], `BLOCKED: ${reason}`);
  });
}

const unexplained = "GitHub blocks the merge and the watcher found no cause";
for (const [name, conclusion, code, reason] of /** @type {const} */ ([
  ["passed", "success", 9, unexplained],
  ["failed", "failure", 4, "1 check failed"],
  ["pending", null, 5, "not ready; waiting for: 1 check pending"],
  ["unreported", undefined, 9, `no checks on this commit, and nothing says whether any are expected; ${unexplained}`],
])) {
  nodeTest(`an unexplained GitHub merge block is reported separately from ${name} CI`, async () => {
    const result = await watch(
      [
        {
          pullRequest: open({ mergeStateStatus: "BLOCKED" }),
          checkRuns: conclusion === undefined ? [] : [check("CI", conclusion)],
        },
      ],
      { config: null, args: ["--once", "--json", "--sha", HEAD] },
    );
    const fields = parseObject(result.out);
    assert.equal(result.code, code, result.out);
    assert.equal(fields["reason"], reason);
    assert.equal(object(fields["merge"])["unexplainedBlock"], name === "passed" ? true : undefined);
  });
}

nodeTest("independent unresolved threads and explicit check failures have distinct exit codes", async () => {
  const pr = open();
  const blocked = await watch(
    [{ pullRequest: pr, checkRuns: [check("CI", "success")], threads: [thread("a.ts", 3, "Fix this")] }],
    {
      config: null,
    },
  );
  const failed = await watch([{ pullRequest: pr, checkRuns: [check("CI", "failure")] }], { config: null });
  assert.equal(blocked.code, 3, blocked.out);
  assert.equal(verdict(blocked)[0], "BLOCKED: 1 unresolved review thread");
  assert.equal(failed.code, 4, failed.out);
  assert.equal(verdict(failed)[0], "BLOCKED: 1 check failed");
});

nodeTest("the watcher ends after its consecutive transient query failure budget", async () => {
  const result = await watch([{ fail: { stderr: "gh: HTTP 502: Bad Gateway" } }], { args: ["--interval", "10"] });
  assert.equal(result.code, 7, result.out);
  assert.match(verdict(result)[0], /GitHub query failed 5 times in a row: .*HTTP 502/);
  assert.equal(result.calls.length, 5);
});

nodeTest("the watcher does not retry a repository hidden from the configured account", async () => {
  const message = "Could not resolve to a Repository with the name 'fitchmultz/pi'.";
  const result = await watch(
    [
      {
        fail: {
          stderr: `gh: ${message}`,
          body: { data: { repository: null }, errors: [{ type: "NOT_FOUND", path: ["repository"], message }] },
        },
      },
    ],
    { args: ["--interval", "10"] },
  );
  assert.equal(result.code, 7, result.out);
  assert.equal(result.calls.length, 1);
  assert.ok(verdict(result)[0].includes(message));
});
