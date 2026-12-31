import {
  BASE,
  HEAD,
  OLD,
  PI_WORKFLOWS,
  check,
  ciJobs,
  ciRun,
  open,
  ref,
  reviewersPassed,
  watchedPr,
} from "../../test-support/watch-pr-verdict-fixtures.mjs";

/** @import { Poll } from "../../test-support/watch-pr-verdict-fixtures.mjs" */

export const siblingPr = { ...watchedPr, number: 419 };

/**
 * @param {ReturnType<typeof ciRun>} previous
 * @param {string | null} conclusion
 * @param {typeof watchedPr[]} pullRequests
 */
export function nextCiRun(previous, conclusion, pullRequests) {
  const id = previous.id + 1;
  return {
    ...ciRun(previous.event, conclusion, pullRequests),
    id,
    check_suite_id: previous.check_suite_id + 1,
    html_url: `https://github.com/fitchmultz/pi/actions/runs/${id}`,
  };
}

/** @typedef {ReturnType<typeof ciRun> & {head_branch?: string}} SharedRun */
/**
 * @param {string | null} earlier
 * @param {string | null} later
 * @param {typeof watchedPr[]} [pullRequests]
 * @param {string} [event]
 * @returns {Poll & {
 *   runs: [SharedRun, SharedRun],
 *   checkRuns: (ReturnType<typeof check> & {pull_requests?: typeof watchedPr[]})[]
 * }}
 */
export function sharedCommit(earlier, later, pullRequests = [siblingPr], event = "pull_request") {
  const first = ciRun(event, earlier, [watchedPr]);
  const newest = nextCiRun(first, later, pullRequests);
  const firstJob = check("build", earlier, first.check_suite_id);
  const newestJob = check("build", later, newest.check_suite_id);
  return {
    pullRequest: open({ headRefName: "feature", headRepository: { nameWithOwner: "fitchmultz/pi" } }),
    workflows: { "ci.yml": `on: ${event}\n` },
    runs: [newest, first],
    checkRuns: [newestJob, firstJob, ...reviewersPassed()],
  };
}

/** @param {number} behind_by */
export const comparison = (behind_by, sha = BASE) => ({ base_commit: { sha }, behind_by });

/**
 * @param {string} oid
 * @param {string} parent
 * @param {string} tree
 */
export const commit = (oid, parent, tree) => ({ oid, parents: { nodes: [{ oid: parent }] }, file: { oid: tree } });

export function intermediateBase(snapshot = "mid", tip = BASE) {
  const pullRequest = open({ baseRefOid: snapshot, baseRef: ref(tip) });
  return {
    pullRequest,
    mergeRef: pullRequest.potentialMergeCommit,
    comparison: { ...comparison(2, tip), merge_base_commit: { sha: OLD } },
    workflowHistory: {
      [tip]: [commit(tip, "mid", "same"), commit("mid", OLD, "same"), commit(OLD, "earlier", "same")],
    },
    workflowTrees: { [HEAD]: "same" },
    workflows: { "ci.yml": "on: pull_request" },
    checkRuns: reviewersPassed(),
    runs: [ciRun("pull_request")],
  };
}

/** @param {string | null} conclusion */
export function dispatchedCi(conclusion) {
  return {
    pullRequest: open(),
    workflows: PI_WORKFLOWS,
    checkRuns: [...reviewersPassed(), ...ciJobs(conclusion)],
    runs: [ciRun("workflow_dispatch", conclusion)],
  };
}
