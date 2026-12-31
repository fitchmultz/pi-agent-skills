import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { OLD, PI_WORKFLOWS, check, merge, open, verdict, watch } from "../test-support/watch-pr-verdict-fixtures.mjs";
import { requiredCheckRule } from "./fixtures/watch-pr-verdict-merge-scenarios.mjs";

for (const [name, endpoint, message, code] of /** @type {const} */ ([
  [
    "rulesets upgrade notice",
    "/rules/branches/",
    "Upgrade to GitHub Pro or make this repository public to enable this feature.",
    5,
  ],
  ["rulesets permission denial", "/rules/branches/", "Resource not accessible", 7],
  [
    "classic protection permission denial",
    "repos/fitchmultz/pi/branches/",
    "Upgrade to GitHub Pro or make this repository public to enable this feature.",
    7,
  ],
])) {
  nodeTest(`classic required checks remain enforced after a ${name}`, async () => {
    const state = {
      pullRequest: open(),
      checkRuns: [check("optional", "success")],
      branch: { protection: { required_status_checks: { enforcement_level: "everyone", contexts: ["classic CI"] } } },
      fail: { endpoint, status: 403, stderr: "gh: HTTP 403", body: { message } },
    };
    const result = await watch([state], { config: null });
    assert.equal(result.code, code, result.out);
    const headline = verdict(result)[0];
    if (code === 5) {
      assert.match(headline, /required check not reported \(classic CI\)/);
    } else {
      assert.match(headline, /GitHub query failed:/);
      assert.ok(headline.includes(name === "classic protection permission denial" ? message : "HTTP 403"), headline);
    }
  });
}

for (const [name, change, code] of /** @type {const} */ ([
  ["unrelated default-branch advance", {}, 0],
  ["head advance", { confirmHead: OLD }, 5],
  ["base advance", { confirmBaseHead: OLD }, 5],
  ["base retarget", { confirmBaseRef: "main" }, 5],
])) {
  nodeTest(`required-only confirmation distinguishes a ${name} from unrelated workflow identity`, async () => {
    const state = {
      pullRequest: open({ baseRefName: "release", potentialMergeCommit: null, changedFiles: 1 }),
      defaultHead: "before",
      confirmDefaultHead: "after",
      confirmMerge: merge("new"),
      workflows: { "ci.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n" },
      fail: { query: "$expression:String!", status: 502, stderr: "gh: HTTP 502" },
      rules: [requiredCheckRule("CI")],
      checkRuns: [
        check("CI", "success"),
        check("Optional Deploy", null, 9100, "waiting"),
        check("Optional Bench", "cancelled"),
      ],
      ...change,
    };
    const result = await watch([state], { config: null, args: ["--once", "--required-checks-only"] });
    assert.equal(result.code, code, result.out);
    if (code === 0) {
      assert.equal(verdict(result)[0], "READY");
      assert.ok(result.lines.includes("  optional (ignored): Optional Deploy (waiting), Optional Bench (cancelled)"));
    } else {
      assert.match(verdict(result)[0], /PR (head|base) changed during the read/);
    }
  });
}

for (const [name, ci, reviewer, optional, code, reason] of /** @type {const} */ ([
  ["a failed optional check", "success", "success", "failure", 4, /1 check failed/],
  ["a timed-out optional check", "success", "success", "timed_out", 4, /1 check failed/],
  ["a pending required check", null, "success", null, 5, /1 check pending/],
  ["a cancelled required check", "cancelled", "success", null, 4, /1 check failed/],
  ["a missing required check", undefined, "success", null, 5, /1 required check not reported \(CI\)/],
  ["a pending reviewer check", "success", null, null, 5, /Review bot: running/],
  ["a cancelled reviewer check", "success", "cancelled", null, 4, /1 check failed/],
])) {
  nodeTest(`--required-checks-only does not waive ${name}`, async () => {
    const result = await watch(
      [
        {
          pullRequest: open(),
          rules: [requiredCheckRule("CI")],
          checkRuns: [
            ...(ci === undefined ? [] : [check("CI", ci)]),
            check("Review bot", reviewer),
            check("Optional", optional),
          ],
        },
      ],
      {
        config: { "*": { reviewers: [{ name: "Review bot", check: "Review bot" }] } },
        args: ["--once", "--required-checks-only"],
      },
    );
    assert.equal(result.code, code, result.out);
    assert.match(verdict(result)[0], reason);
  });
}

nodeTest("required-only watch settles when the required check passes even with a deployment waiting", async () => {
  const state = { pullRequest: open(), rules: [requiredCheckRule("CI")] };
  const deploy = check("Optional Deploy", null, 9100, "waiting");
  const result = await watch(
    [
      { ...state, checkRuns: [check("CI", null), deploy] },
      { ...state, checkRuns: [check("CI", "success"), deploy] },
    ],
    { config: null, args: ["--required-checks-only", "--interval", "10"] },
  );
  assert.match(result.lines[0], /1 check pending/);
  assert.equal(result.code, 0, result.out);
  assert.equal(verdict(result)[0], "READY");
});

nodeTest("required-only mode is unknown immediately when GitHub declares no required checks", async () => {
  const result = await watch([{ pullRequest: open(), workflows: PI_WORKFLOWS, checkRuns: [check("CI", null)] }], {
    config: null,
    args: ["--once", "--required-checks-only"],
  });
  assert.equal(result.code, 9, result.out);
  assert.equal(
    verdict(result)[0],
    "UNKNOWN: --required-checks-only requested, but GitHub declares no required status checks for main",
  );
});

for (const [conclusion, code] of /** @type {const} */ ([
  [null, 0],
  ["failure", 4],
])) {
  nodeTest(
    `configured advisory check with ${conclusion ?? "pending"} status on a branch without required checks`,
    async () => {
      const task = "TARS verification task";
      const result = await watch(
        [
          {
            pullRequest: open({ baseRefName: "stacked-feature" }),
            checkRuns: [check("verify", "success"), check(task, conclusion)],
          },
        ],
        { config: { "*": { optionalChecks: [task] } } },
      );
      assert.equal(result.code, code, result.out);
      if (code === 0) {
        assert.ok(result.lines.includes(`  optional (ignored): ${task} (in_progress)`));
      } else {
        assert.equal(verdict(result)[0], "BLOCKED: 1 check failed");
      }
    },
  );
}
