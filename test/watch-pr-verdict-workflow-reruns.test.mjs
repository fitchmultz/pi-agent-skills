import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  HEAD,
  check,
  ciRun,
  open,
  reviewersPassed,
  watch,
  watchedPr,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { nextCiRun, siblingPr } from "./fixtures/watch-pr-verdict-workflows.mjs";

for (const event of ["push", "workflow_dispatch"]) {
  for (const source of ["branch", "repository"]) {
    nodeTest(`same commit: a ${event} success from another ${source} cannot clear a job failure`, async () => {
      const failed = {
        ...ciRun(event, "failure", [watchedPr]),
        head_sha: HEAD,
        head_branch: "feature",
        head_repository: { full_name: "fitchmultz/pi" },
      };
      const passed = {
        ...nextCiRun(failed, "success", [siblingPr]),
        head_sha: HEAD,
        head_branch: "feature",
        head_repository: { full_name: "Fitchmultz/pi" },
      };
      const other =
        source === "branch"
          ? { ...passed, head_branch: "another-feature" }
          : { ...passed, head_repository: { full_name: "fork/pi" } };
      const state = {
        pullRequest: open(),
        checkRuns: [check("build", "failure", failed.check_suite_id), check("build", "success", passed.check_suite_id)],
        runs: [other, failed],
      };
      const options = { config: null, subprocess: event === "push" && source === "branch" };
      const result = await watch([state], options);
      assert.equal(result.code, 4, result.out);
      assert.match(result.out, /failed: build \(failure\)/);

      const rerun = await watch([{ ...state, runs: [passed, failed] }], { config: null });
      assert.equal(rerun.code, 0, rerun.out);
    });
  }
}

for (const conclusion of ["cancelled", "skipped"]) {
  for (const source of ["workflow file", "event"]) {
    nodeTest(`a new check from another ${source} cannot hide a ${conclusion} CI / test`, async () => {
      const first = { ...ciRun("pull_request", conclusion), name: "CI" };
      const rerun = { ...nextCiRun(first, "success", [watchedPr]), name: "CI" };
      const other =
        source === "workflow file" ? { ...rerun, path: ".github/workflows/other.yml" } : { ...rerun, event: "push" };
      const state = {
        pullRequest: open(),
        checkRuns: [
          check("test", conclusion, first.check_suite_id),
          check("test (main)", "success", rerun.check_suite_id),
        ],
        runs: [other, first],
      };
      const args = ["--once", "--check", "CI / test"];
      const result = await watch([state], {
        args,
        config: null,
        subprocess: conclusion === "cancelled" && source === "workflow file",
      });
      assert.equal(result.code, 4, result.out);
      assert.ok(result.out.includes(`test (${conclusion})`));

      const sameSource = { ...state, runs: [rerun, first] };
      const superseded = await watch([sameSource], { args, config: null });
      assert.equal(superseded.code, 0, superseded.out);

      const branch = { protection: { required_status_checks: { contexts: ["CI / test"] } } };
      const required = await watch([{ ...sameSource, branch }], { args, config: null });
      assert.equal(required.code, 4, required.out);
    });
  }
}

// Seen on a real pull request: one cancelled and one successful run of verify.yml on the same commit.
nodeTest("a workflow that ran again on the commit counts once for each job name", async () => {
  const path = ".github/workflows/verify.yml";
  const first = { ...ciRun("pull_request", "cancelled", []), path };
  const latest = { ...nextCiRun(first, "success", []), path };
  const result = await watch([
    {
      pullRequest: open(),
      runs: [first, latest],
      checkRuns: [
        ...reviewersPassed(),
        check("verify", "cancelled", first.check_suite_id),
        check("verify", "success", latest.check_suite_id),
      ],
    },
  ]);
  assert.equal(result.code, 0);
  assert.ok(result.lines.includes("checks on abe04d4: 3 passed, 0 failed, 0 pending, 0 skipped"));

  // The cancelled run's check does not count as a failure while the new run has no job yet.
  const restarted = await watch([
    {
      pullRequest: open(),
      runs: [first, { ...latest, status: "queued", conclusion: null }],
      checkRuns: [...reviewersPassed(), check("verify", "cancelled", first.check_suite_id)],
    },
  ]);
  assert.equal(restarted.code, 5);
  assert.equal(restarted.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");
  assert.ok(restarted.lines.includes("  pending: workflow verify.yml"));

  // Seen on a real pull request: a later run of the same workflow and event held a different job. Both jobs count.
  const relabeled = await watch([
    {
      pullRequest: open(),
      runs: [{ ...first, conclusion: "failure" }, latest],
      checkRuns: [
        ...reviewersPassed(),
        check("Verification task", "failure", first.check_suite_id),
        check("Verification unchanged", "success", latest.check_suite_id),
      ],
    },
  ]);
  assert.equal(relabeled.code, 4);
  assert.ok(relabeled.lines.includes("checks on abe04d4: 3 passed, 1 failed, 0 pending, 0 skipped"));
});
