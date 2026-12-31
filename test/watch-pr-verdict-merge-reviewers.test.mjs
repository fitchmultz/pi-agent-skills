import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  HEAD,
  OLD,
  check,
  ciRun,
  objects,
  open,
  parseObject,
  runThreads,
  thread,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { greptileScore, requiredCheckRule } from "./fixtures/watch-pr-verdict-merge-scenarios.mjs";

/** @import { Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

for (const [name, review, code, reason] of /** @satisfies {[string, Poll, number, RegExp][]} */ ([
  ["a passing score on an old commit", { comments: [greptileScore(OLD)] }, 5, /5\/5 on 11a9aa0, not on this commit/],
  [
    "a failing score on the current commit",
    { comments: [greptileScore(HEAD, "3/5")] },
    8,
    /Greptile did not sign off: 3\/5 on abe04d4/,
  ],
  [
    "a score without an exact commit",
    { comments: [{ ...greptileScore(HEAD), body: "Confidence Score: 5/5" }] },
    9,
    /text does not name a commit/,
  ],
  [
    "a passing GitHub review bound to the current commit",
    {
      reviews: [
        {
          user: { login: "greptile-apps[bot]" },
          submitted_at: "2026-11-10T16:30:56Z",
          commit_id: HEAD,
          body: "Confidence Score: 5/5",
        },
      ],
    },
    0,
    /Greptile: 5\/5 on abe04d4/,
  ],
])) {
  nodeTest(`review sign-off distinguishes ${name}`, async () => {
    const result = await watch([{ pullRequest: open(), checkRuns: [check("Review bot", "success")], ...review }], {
      repo: "acme/app",
    });
    assert.equal(result.code, code, result.out);
    assert.match(result.out, reason);
  });
}

const reviewer = "TARS review";
for (const [name, conclusion, base, code, reason] of /** @type {const} */ ([
  ["passed", "success", "feature", 0, /TARS review: passed/],
  ["pending", null, "feature", 5, /TARS review: running/],
  ["failed", "failure", "feature", 4, /TARS review: failure/],
  ["cancelled", "cancelled", "feature", 4, /TARS review: cancelled/],
  ["skipped", "skipped", "feature", 8, /TARS review did not sign off: skipped/],
  ["neutral", "neutral", "feature", 8, /TARS review did not sign off: neutral/],
  ["passed on another base", "success", "unrelated", 5, /TARS review: not started/],
])) {
  nodeTest(`stacked reviewer check remains protected under required-only mode when ${name}`, async () => {
    const url = "https://github.com/example/repo/runs/777001";
    const result = await watch(
      [
        {
          pullRequest: open({ baseRefName: "feature" }),
          rules: [requiredCheckRule("CI")],
          checkRuns: [check("CI", "success"), { ...check(`${reviewer} (${base})`, conclusion), html_url: url }],
        },
      ],
      {
        config: { "*": { reviewers: [{ name: reviewer, check: reviewer }] } },
        args: ["--once", "--required-checks-only"],
      },
    );
    assert.equal(result.code, code, result.out);
    assert.match(result.out, reason);
    if (code === 8) {
      assert.ok(
        result.lines.some((line) => line.startsWith(`  ${reviewer}: ${conclusion}`) && line.endsWith(url)),
        result.out,
      );
    }
  });
}

nodeTest(
  "retargeting ignores an old-base cancellation only with evidence of a replacement reviewer check",
  async () => {
    const config = { "*": { reviewers: [{ name: reviewer, check: reviewer }] } };
    const oldName = `${reviewer} (feature)`;
    const before = { pullRequest: open({ baseRefName: "feature" }), checkRuns: [check(oldName, null)] };
    const stale = { ...check(oldName, "cancelled", 10), id: 40 };
    const fresh = { ...check(reviewer, "success", 20), id: 50 };
    const after = { pullRequest: open(), checkRuns: [stale, fresh] };
    const retargeted = await watch([before, after], { config, args: ["--timeout", "120"] });
    assert.equal(retargeted.code, 0, retargeted.out);
    assert.ok(retargeted.lines.includes(`  optional (ignored): ${oldName} (cancelled)`));

    const matrix = { ...stale, name: `${reviewer} (linux)` };
    const oldRun = { ...ciRun("pull_request"), name: "Review", check_suite_id: matrix.check_suite.id };
    const newRun = { ...oldRun, id: oldRun.id + 1, check_suite_id: fresh.check_suite.id };
    const rerun = await watch([{ ...after, checkRuns: [matrix, fresh], runs: [oldRun, newRun] }], { config });
    assert.equal(rerun.code, 0, rerun.out);

    for (const [name, stillBlocking] of /** @satisfies {[string, Poll][]} */ ([
      ["missing active check", { ...after, checkRuns: [stale] }],
      ["older active check", { ...after, checkRuns: [stale, { ...fresh, id: stale.id - 1 }] }],
      ["explicit failure", { ...after, checkRuns: [check(oldName, "failure"), fresh] }],
      ["required old check", { ...after, branch: { protection: { required_status_checks: { contexts: [oldName] } } } }],
      ["different app", { ...after, checkRuns: [{ ...matrix, app: { slug: "unrelated" } }, fresh] }],
      [
        "different workflow",
        {
          ...after,
          checkRuns: [matrix, fresh],
          runs: [oldRun, { ...newRun, name: "Other", path: ".github/workflows/other.yml" }],
        },
      ],
      [
        "same check suite",
        { ...after, checkRuns: [matrix, { ...fresh, check_suite: matrix.check_suite }], runs: [oldRun] },
      ],
    ])) {
      const blocked = await watch([stillBlocking], { config });
      assert.equal(blocked.code, 4, `${name}: ${blocked.out}`);
    }
  },
);

for (const pending of ["not started", "running"]) {
  nodeTest(`reviewer cap still honors declared CI when the review is ${pending}`, async () => {
    const config = { "*": { reviewers: [{ name: reviewer, check: reviewer, timeoutSeconds: 45 }] } };
    const checkRuns = [check("lint", "success"), ...(pending === "running" ? [check(reviewer, null)] : [])];
    const state = { pullRequest: open(), rules: [requiredCheckRule(reviewer)], checkRuns };
    const args = ["--interval", "400", "--timeout", "800"];
    const timed = await watch([state], { config, args });
    assert.equal(timed.code, 9, timed.out);
    assert.match(verdict(timed)[0], new RegExp(`after 45 s \\(timeout 45 s; ${pending} on abe04d4\\)`));
    assert.deepEqual(timed.sleeps, [45_000]);

    const withBuild = { ...state, rules: [requiredCheckRule(reviewer), requiredCheckRule("build")] };
    const blockedByCi = await watch(
      [
        { ...withBuild, checkRuns: [...checkRuns, ...(pending === "running" ? [check("build", null)] : [])] },
        { ...withBuild, checkRuns: [...checkRuns, check("build", "success")] },
      ],
      { config, args },
    );
    assert.equal(blockedByCi.code, 9, blockedByCi.out);
    assert.match(verdict(blockedByCi)[0], /after 400 s \(timeout 45 s;/);
    assert.deepEqual(blockedByCi.sleeps, [400_000]);
  });
}

nodeTest("a missing check reviewer does not delay a draft or impose a cap without configuration", async () => {
  const rule = { name: reviewer, check: reviewer };
  const state = { pullRequest: open(), checkRuns: [check("lint", "success")] };
  const draft = await watch([{ ...state, pullRequest: open({ isDraft: true }) }], {
    config: { "*": { reviewers: [{ ...rule, timeoutSeconds: 45 }] } },
    args: ["--timeout", "60"],
  });
  assert.equal(draft.code, 6, draft.out);
  assert.deepEqual(draft.sleeps, []);
  const uncapped = await watch([state], { config: { "*": { reviewers: [rule] } }, args: ["--timeout", "60"] });
  assert.equal(uncapped.code, 5, uncapped.out);
  assert.match(verdict(uncapped)[0], /timed out after 60 s; waiting for: TARS review: not started/);
});

nodeTest(
  "the trusted exclusion notice signs off and stays out of the thread list; a spoof does not sign off",
  async () => {
    const author = { __typename: "Bot", login: "greptile-apps[bot]" };
    const exclude = "<!-- greptile-status -->\nPR author is in the excluded authors list.";
    const notice = { id: "IC_notice", author, body: exclude, createdAt: "2026-11-24T12:00:00Z" };
    const state = {
      pullRequest: open({ author: { __typename: "Bot", login: "dependabot[bot]" } }),
      checkRuns: [check("Review bot", "success")],
      issueComments: [
        notice,
        {
          ...notice,
          id: "IC_status",
          body: "<!-- greptile-status -->\n**medium**: Review status summary",
          createdAt: "2026-11-24T11:59:00Z",
        },
      ],
    };
    const options = { repo: "acme/app", args: ["--once", "--json"] };
    const trusted = await watch([state], options);
    assert.equal(trusted.code, 0, trusted.out);
    const fields = parseObject(trusted.out);
    assert.deepEqual(objects(fields["reviewers"])[0], {
      name: "Greptile",
      state: "passed",
      text: "skipped (excluded author)",
    });
    assert.deepEqual(fields["unaddressedComments"], []);
    const listed = await runThreads([state], { args: ["418", "--repo", "acme/app", "--json"] });
    assert.equal(listed.code, 0, listed.err);
    assert.equal(parseObject(listed.out)["unaddressedCommentCount"], 0);

    const spoof = await watch(
      [{ ...state, issueComments: [{ ...notice, author: { ...author, login: "another[bot]" } }] }],
      options,
    );
    assert.equal(spoof.code, 5, spoof.out);
    assert.match(String(parseObject(spoof.out)["reason"]), /Greptile: no review found$/);
  },
);

for (const [name, login, body] of /** @type {const} */ ([
  [
    "another author's marker",
    "another[bot]",
    "<!-- greptile-status -->\n**blocks · high**: The status marker is quoted above.",
  ],
  [
    "the trusted reviewer's quoted marker",
    "greptile-apps[bot]",
    "**blocks · high**: This finding quotes `<!-- greptile-status -->`.",
  ],
])) {
  nodeTest(`Greptile status filtering leaves a finding with ${name} actionable`, async () => {
    const result = await watch(
      [
        {
          pullRequest: open(),
          checkRuns: [check("Review bot", "success")],
          issueComments: [{ id: "IC_finding", author: { __typename: "Bot", login }, body }],
        },
      ],
      { repo: "acme/app" },
    );
    assert.equal(result.code, 3, result.out);
    assert.match(verdict(result)[0], /unaddressed PR comment/);
  });
}

for (const [name, comments, reason] of /** @type {const} */ ([
  ["missing", [], "no review found"],
  ["stale", [greptileScore(OLD)], "5/5 on 11a9aa0, not on this commit"],
])) {
  nodeTest(`a ${name} text review is pending in a snapshot and unknown after the default stall cap`, async () => {
    const state = {
      pullRequest: open(),
      checkRuns: [check("Review bot", "success")],
      comments: structuredClone([...comments]),
    };
    const snapshot = await watch([state], { repo: "acme/app", args: ["--once", "--json"] });
    assert.equal(snapshot.code, 5, snapshot.out);
    const report = objects(parseObject(snapshot.out)["reviewers"]).find((entry) => entry["name"] === "Greptile");
    assert.equal(report?.["state"], "pending");
    assert.equal(report["timeoutSeconds"], 600);

    const result = await watch([state], { repo: "acme/app", args: ["--interval", "120", "--timeout", "3600"] });
    assert.equal(result.code, 9, result.out);
    assert.equal(
      result.sleeps.reduce((sum, ms) => sum + ms, 0),
      600_000,
    );
    assert.equal(verdict(result)[0], `UNKNOWN: Greptile: no review on abe04d4 after 600 s (timeout 600 s; ${reason})`);
    assert.ok(
      result.lines.some((line) => line.includes(`${reason} (360 s elapsed)`)),
      result.out,
    );
  });
}

for (const [name, code] of /** @type {const} */ ([
  ["CI settles", 9],
  ["an unresolved thread appears", 3],
])) {
  nodeTest(`an overdue text reviewer does not end the watch early before ${name}`, async () => {
    const ready = { pullRequest: open(), checkRuns: [check("Review bot", "success"), check("build", "success")] };
    const pending = { ...ready, checkRuns: [check("Review bot", "success"), check("build", null)] };
    const final = code === 3 ? { ...ready, threads: [thread("src/a.ts", 10, "Fix leak")] } : ready;
    const result = await watch([...Array.from({ length: 3 }, () => pending), final], {
      repo: "acme/app",
      args: ["--interval", "240", "--timeout", "3600"],
    });
    assert.equal(result.code, code, result.out);
    assert.deepEqual(result.sleeps, [240_000, 240_000, 240_000]);
    assert.match(
      verdict(result)[0],
      code === 3 ? /^BLOCKED: 1 unresolved review thread$/ : /after 720 s \(timeout 600 s; no review found\)/,
    );
  });
}

nodeTest("a new head gets its own reviewer stall window", async () => {
  const ready = { pullRequest: open(), checkRuns: [check("Review bot", "success"), check("build", "success")] };
  const old = { ...ready, pullRequest: open({ headRefOid: OLD }) };
  const result = await watch([old, old, ready, { ...ready, comments: [greptileScore(HEAD)] }], {
    repo: "acme/app",
    args: ["--interval", "240", "--timeout", "3600"],
  });
  assert.equal(result.code, 0, result.out);
  assert.equal(verdict(result)[0], "READY");
  assert.equal(verdict(result)[2], `commit: ${HEAD} (head moved during this watch; it started on ${OLD.slice(0, 7)})`);
});
