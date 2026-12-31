import { check, open } from "../../test-support/watch-pr-verdict-fixtures.mjs";

export const QUEUE_SHA = "4bb79d38ac92ef62b2d35f24b8a1ec284941db97";

export function mergeQueueScenario() {
  const entry = { id: "MQE_1", state: "AWAITING_CHECKS", position: 1, headCommit: { oid: QUEUE_SHA } };
  const ready = { pullRequest: open({ mergeQueueEntry: null }), checkRuns: [check("CI", "success")] };
  const queued = { ...ready, pullRequest: open({ mergeQueueEntry: entry }) };
  const ejected = { ...ready, queueHead: QUEUE_SHA };
  const failed = { ...ejected, queueCheckRuns: [check("Queue CI", "failure")] };
  return { entry, ready, queued, ejected, failed };
}

/** @param {string} name */
export function requiredCheckRule(name) {
  return { type: "required_status_checks", parameters: { required_status_checks: [{ context: name }] } };
}

/** @param {string} sha */
export function greptileScore(sha, score = "5/5") {
  return {
    user: { login: "greptile-apps[bot]" },
    updated_at: "2026-11-10T16:30:56Z",
    body: `Confidence Score: ${score} (https://github.com/acme/app/commit/${sha})`,
  };
}
