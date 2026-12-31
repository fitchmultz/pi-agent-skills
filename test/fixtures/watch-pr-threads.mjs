import { PI_WORKFLOWS, ciJobs, ciRun, open, reviewersPassed } from "../../test-support/watch-pr-verdict-fixtures.mjs";

/** @import { Poll } from "../../test-support/watch-pr-verdict-fixtures.mjs" */

/**
 * Builds a GraphQL PullRequestReviewThread fixture node.
 * @param {{
 *   id?: string,
 *   isResolved?: boolean,
 *   isOutdated?: boolean,
 *   path?: string,
 *   line?: number | null,
 *   originalLine?: number | null,
 *   comments?: unknown[],
 * }} [options]
 * @returns {{
 *   id: string,
 *   isResolved: boolean,
 *   isOutdated: boolean,
 *   path: string,
 *   line: number | null,
 *   originalLine: number | null,
 *   comments: { nodes: unknown[] },
 * }}
 */
export function richThread({
  id = "PRRT_thread_1",
  isResolved = false,
  isOutdated = false,
  path = "src/app.ts",
  line = 42,
  originalLine = line,
  comments = [],
} = {}) {
  return {
    id,
    isResolved,
    isOutdated,
    path,
    line,
    originalLine,
    comments: { nodes: comments },
  };
}

/**
 * Returns a fresh READY baseline poll state for fitchmultz/pi PR #418.
 * @returns {Poll}
 */
export function piReadyState() {
  return {
    pullRequest: open({ author: { __typename: "User", login: "fitchmultz" } }),
    checkRuns: [...ciJobs("success"), ...reviewersPassed()],
    runs: [ciRun("pull_request")],
    workflows: { "ci.yml": PI_WORKFLOWS["ci.yml"] },
  };
}
