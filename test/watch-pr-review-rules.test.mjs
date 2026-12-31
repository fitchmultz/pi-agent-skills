import assert from "node:assert/strict";
import test from "node:test";
import {
  expectedChecks,
  matchesReviewerCheckName,
  partitionChecks,
  reviewerStates,
} from "../skills/watch-pr/scripts/verdict.mjs";

/**
 * @typedef {import("../skills/watch-pr/scripts/github.mjs").CheckItem} CheckItem
 */

const HEAD_SHA = "a".repeat(40);

/**
 * @param {Pick<CheckItem, "name" | "state"> & Partial<Omit<CheckItem, "name" | "state">>} overrides
 * @returns {CheckItem}
 */
function makeCheck(overrides) {
  return {
    workflow: null,
    app: null,
    detail: null,
    link: "",
    ...overrides,
  };
}

await test("reviewerStates preserves check run links on failed and skipped reviewer checks", () => {
  const rules = [{ name: "TARS review", check: "TARS review" }];
  /** @type {Array<{ check: CheckItem, text: string }>} */
  const cases = [
    {
      check: makeCheck({
        name: "TARS review",
        state: "failed",
        detail: "failure",
        link: "https://github.com/workos/alto/runs/111",
      }),
      text: "failure on aaaaaaa",
    },
    {
      check: makeCheck({
        name: "TARS review",
        state: "skipped",
        detail: "neutral",
        link: "https://github.com/workos/alto/runs/222",
      }),
      text: "neutral on aaaaaaa, not a sign-off",
    },
  ];

  for (const { check, text } of cases) {
    assert.deepEqual(reviewerStates(rules, { head: HEAD_SHA, checks: [check], texts: [] }), [
      { name: "TARS review", state: "rejected", text, link: check.link },
    ]);
  }
});

await test("reviewer retargeting supersedes only cancelled, skipped, or neutral checks and never a genuine failure", () => {
  const rule = { name: "TARS review", check: "TARS review" };
  /** @param {CheckItem["state"]} state @param {string} detail */
  const oldCheck = (state, detail) =>
    makeCheck({ id: 10, name: "TARS review", workflow: null, app: "reviewer", state, detail });
  const fresh = makeCheck({
    id: 20,
    name: "TARS review (feature)",
    workflow: null,
    app: "reviewer",
    state: "passed",
    detail: "success",
  });

  /** @type {readonly [("failed" | "skipped"), string][]} */
  const staleDispositions = [
    ["failed", "cancelled"],
    ["skipped", "neutral"],
    ["skipped", "skipped"],
  ];
  for (const [state, detail] of staleDispositions) {
    const stale = oldCheck(state, detail);
    const protectedBuckets = partitionChecks([stale, fresh], {
      required: ["TARS review"],
      reviewerChecks: ["TARS review"],
      baseRef: "feature",
    });
    const activeBucket = state === "failed" ? protectedBuckets.failed : protectedBuckets.skipped;
    assert.deepEqual(
      activeBucket.map((check) => check.id),
      [10],
      `${state}/${detail} must stay required-protected`,
    );
    assert.deepEqual(protectedBuckets.ignored, []);

    const supersededBuckets = partitionChecks([stale, fresh], {
      required: [],
      reviewerChecks: ["TARS review"],
      baseRef: "feature",
    });
    assert.deepEqual(
      supersededBuckets.ignored.map((check) => check.id),
      [10],
    );

    assert.equal(
      reviewerStates([rule], { head: HEAD_SHA, baseRef: "feature", checks: [stale, fresh], texts: [] })[0]?.state,
      "passed",
    );
    assert.equal(
      reviewerStates([rule], {
        head: HEAD_SHA,
        baseRef: "feature",
        checks: [stale, fresh],
        texts: [],
        required: ["TARS review"],
      })[0]?.state,
      "rejected",
    );
  }

  const genuine = oldCheck("failed", "failure");
  const kept = partitionChecks([genuine, fresh], {
    required: [],
    reviewerChecks: ["TARS review"],
    baseRef: "feature",
  });
  assert.deepEqual(
    kept.failed.map((check) => check.id),
    [10],
  );
  assert.equal(
    reviewerStates([rule], { head: HEAD_SHA, baseRef: "feature", checks: [genuine, fresh], texts: [] })[0]?.state,
    "rejected",
  );
});

await test("an unverified reviewer success cannot sign off or supersede this PR's skipped review", () => {
  const rule = { name: "Review", check: "Review" };
  const skipped = makeCheck({ id: 10, suite: 1, workflow: "CI", name: "Review", state: "skipped" });
  const green = makeCheck({
    id: 20,
    suite: 2,
    workflow: "CI",
    name: "Review (main)",
    state: "passed",
    unverified: true,
  });
  const context = { head: HEAD_SHA, baseRef: "main", texts: [] };

  assert.equal(reviewerStates([rule], { ...context, checks: [green] })[0]?.state, "pending");
  const checks = [skipped, green];
  assert.equal(reviewerStates([rule], { ...context, checks })[0]?.state, "rejected");
  assert.deepEqual(partitionChecks(checks, { reviewerChecks: [rule.check], baseRef: "main" }).skipped, [skipped]);
});

await test("expectedChecks requests path proof for filtered workflows and matches verified workflow-qualified checks", () => {
  const file = {
    path: ".github/workflows/js.yml",
    text: "on:\n  pull_request:\n    paths: ['**.js']\n",
    event: "pull_request",
    canInfer: true,
  };
  const verified = expectedChecks({
    files: [file],
    baseRef: "main",
    prNumber: 1,
    runs: [],
    required: ["Review / build"],
    checks: [makeCheck({ name: "build", workflow: "Review", state: "passed" })],
  });
  assert.equal(verified.needsPathProof, true);
  assert.deepEqual(verified.undetermined, ["js.yml"]);
  assert.deepEqual(verified.missingRequired, []);

  const unverified = expectedChecks({
    files: [file],
    baseRef: "main",
    prNumber: 1,
    runs: [],
    required: ["Review / build"],
    checks: [makeCheck({ name: "build", workflow: "Review", state: "passed", unverified: true })],
  });
  assert.deepEqual(unverified.missingRequired, ["Review / build"]);
});

await test("matchesReviewerCheckName matches exact and base-qualified reviewer check names", () => {
  /** @type {Array<[string, boolean]>} */
  const cases = [
    ["TARS review", true],
    ["TARS review (readonly-main-followup)", true],
    ["TARS review (other-branch)", false],
  ];
  for (const [name, expected] of cases) {
    assert.equal(matchesReviewerCheckName({ name, workflow: null }, "TARS review", "readonly-main-followup"), expected);
  }
});

await test("partitionChecks protects required and reviewer checks under requiredChecksOnly and optionalChecks and fails closed otherwise", () => {
  const checks = [
    makeCheck({ name: "CI / required", workflow: null, state: "pending", detail: "in_progress" }),
    makeCheck({ name: "TARS review", workflow: null, state: "failed", detail: "cancelled" }),
    makeCheck({ name: "Deploy to Production", workflow: "Build & Deploy", state: "pending", detail: "waiting" }),
    makeCheck({ name: "Canary", workflow: null, state: "failed", detail: "cancelled" }),
    makeCheck({ name: "Staging", workflow: null, state: "failed", detail: "timed_out" }),
  ];

  const requiredOnly = partitionChecks(checks, {
    required: ["CI / required"],
    reviewerChecks: ["TARS review"],
    requiredChecksOnly: true,
  });
  assert.deepEqual(
    requiredOnly.pending.map((c) => c.name),
    ["CI / required"],
  );
  assert.deepEqual(
    requiredOnly.failed.map((c) => c.name),
    ["TARS review", "Staging"],
  );
  assert.deepEqual(
    requiredOnly.ignored.map((c) => c.name),
    ["Deploy to Production", "Canary"],
  );

  // Reviewer check in optionalChecks remains protected; non-reviewer optionalChecks are ignored.
  const stackedChecks = [
    makeCheck({
      name: "TARS review (readonly-main-followup)",
      workflow: null,
      state: "pending",
      detail: "in_progress",
    }),
    makeCheck({ name: "TARS verification task", workflow: null, state: "pending", detail: "in_progress" }),
  ];
  const protectedReviewer = partitionChecks(stackedChecks, {
    required: [],
    reviewerChecks: ["TARS review", "TARS verification task"],
    optionalChecks: ["TARS verification task"],
    baseRef: "readonly-main-followup",
  });
  assert.deepEqual(protectedReviewer.ignored, []);
  assert.deepEqual(
    protectedReviewer.pending.map((c) => c.name),
    ["TARS review (readonly-main-followup)", "TARS verification task"],
  );

  const stackedOptional = partitionChecks(stackedChecks, {
    required: [],
    reviewerChecks: ["TARS review"],
    optionalChecks: ["TARS verification task"],
    baseRef: "readonly-main-followup",
  });
  assert.deepEqual(
    stackedOptional.pending.map((c) => c.name),
    ["TARS review (readonly-main-followup)"],
  );
  assert.deepEqual(
    stackedOptional.ignored.map((c) => c.name),
    ["TARS verification task"],
  );

  // Fail-closed: without declared required checks or without requiredChecksOnly, nothing is ignored.
  const noRequired = partitionChecks(checks, {
    required: [],
    reviewerChecks: ["TARS review"],
    requiredChecksOnly: true,
  });
  assert.deepEqual(noRequired.ignored, []);
  assert.deepEqual(
    noRequired.pending.map((c) => c.name),
    ["CI / required", "Deploy to Production"],
  );

  const defaultMode = partitionChecks(checks, {
    required: ["CI / required"],
    reviewerChecks: ["TARS review"],
  });
  assert.deepEqual(defaultMode.ignored, []);
});
