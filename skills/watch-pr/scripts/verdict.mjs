// Turns one observation of a pull request into the merge-readiness verdict:
// immediate blocking decisions, waiting/readiness state machine, and verdict output.

import {
  expectedChecks,
  matchesCheckName,
  matchesReviewerCheckName,
  partitionChecks,
  reviewerStates,
} from "./verdict-checks.mjs";
import {
  BLOCK_LINES,
  formatBoundedBlock,
  missingText,
  plural,
  render,
  some,
  verdictFields,
} from "./verdict-render.mjs";

export {
  BLOCK_LINES,
  expectedChecks,
  formatBoundedBlock,
  matchesReviewerCheckName,
  partitionChecks,
  plural,
  render,
  reviewerStates,
  some,
  verdictFields,
};

/**
 * @typedef {import("./github.mjs").CheckItem} CheckItem
 * @typedef {import("./github.mjs").MergeQueueInfo} MergeQueueInfo
 * @typedef {import("./github.mjs").PrFacts} PrFacts
 * @typedef {import("./github.mjs").ReviewText} ReviewText
 * @typedef {import("./github.mjs").WorkflowFile} WorkflowFile
 * @typedef {import("./github.mjs").WorkflowRunItem} WorkflowRunItem
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {import("./repo-config.mjs").ReviewerRule} ReviewerRule
 * @typedef {import("./threads.mjs").IssueComment} IssueComment
 * @typedef {import("./threads.mjs").ThreadPartition} ThreadPartition
 * @typedef {import("./triggers.mjs").WorkflowDiff} WorkflowDiff
 * @typedef {import("./verdict-checks.mjs").CheckBuckets} CheckBuckets
 * @typedef {import("./verdict-checks.mjs").ExpectedChecks} ExpectedChecks
 * @typedef {import("./verdict-checks.mjs").ReviewerState} ReviewerState
 * @typedef {import("./verdict-checks.mjs").StaleCheck} StaleCheck
 * @typedef {{ name: string, matching: ReviewerState[] }} MissingRequiredCheck
 * @typedef {import("./verdict-render.mjs").SettledOutcome} SettledOutcome
 * @typedef {import("./verdict-render.mjs").BlockPart} BlockPart
 * @typedef {import("./verdict-render.mjs").VerdictMerge} VerdictMerge
 * @typedef {import("./verdict-render.mjs").VerdictFields} VerdictFields
 * @typedef {{
 *   kind: "waiting",
 *   waiting: string[],
 *   onlyTimedWaits?: boolean | undefined,
 *   staleCheckTimeoutSeconds?: number | undefined,
 * }} WaitingOutcome
 * @typedef {{ kind: "unexplainedMergeBlock", reason: string }} UnexplainedMergeBlock
 * @typedef {SettledOutcome | WaitingOutcome | UnexplainedMergeBlock} ReadinessOutcome
 */

export const EXIT = {
  ready: 0,
  conflicts: 2,
  threads: 3,
  failingChecks: 4,
  timeout: 5,
  mergeGate: 6,
  queryFailed: 7,
  reviewerRejected: 8,
  unknown: 9,
  usage: 64,
};

/** @param {string} sha */
const short = (sha) => sha.slice(0, 7);

/**
 * @param {number} exitCode
 * @param {string} reason
 * @returns {SettledOutcome}
 */
const blocked = (exitCode, reason) => ({ kind: "blocked", exitCode, reason });

/**
 * @param {ThreadPartition} threadState
 * @param {readonly IssueComment[]} unaddressedComments
 * @returns {string}
 */
function threadBlockReason(threadState, unaddressedComments) {
  /** @type {string[]} */
  const reasons = [];
  if (threadState.unresolved.length > 0) {
    reasons.push(plural(threadState.unresolved.length, "unresolved review thread"));
  }
  if (threadState.resurfaced.length > 0) {
    reasons.push(
      threadState.resurfaced.length === 1
        ? "1 resolved review thread with a new reply"
        : `${threadState.resurfaced.length} resolved review threads with new replies`,
    );
  }
  if (unaddressedComments.length > 0) {
    reasons.push(plural(unaddressedComments.length, "unaddressed PR comment"));
  }
  if (reasons.length === 1 && reasons[0] !== undefined) {
    return reasons[0];
  }
  return `${reasons.slice(0, -1).join(", ")} and ${reasons.at(-1) ?? ""}`;
}

/**
 * @param {PrFacts} facts
 * @param {readonly CheckItem[]} failedQueueChecks
 * @param {(MergeQueueInfo & { prHead: string }) | null} ejectedMergeQueue
 * @returns {SettledOutcome | null}
 */
function mergeQueueOutcome(facts, failedQueueChecks, ejectedMergeQueue) {
  if (facts.mergeQueue?.state === "UNMERGEABLE") {
    const qSha = facts.mergeQueue.headCommit !== null ? ` ${short(facts.mergeQueue.headCommit)}` : "";
    return blocked(
      EXIT.failingChecks,
      failedQueueChecks.length > 0
        ? `merge queue commit${qSha} failed ${plural(failedQueueChecks.length, "check")} (UNMERGEABLE)`
        : `merge queue commit${qSha} is UNMERGEABLE`,
    );
  }
  if (ejectedMergeQueue !== null) {
    const qSha = ejectedMergeQueue.headCommit !== null ? ` ${short(ejectedMergeQueue.headCommit)}` : "";
    if (failedQueueChecks.length > 0) {
      return blocked(
        EXIT.failingChecks,
        `ejected from merge queue: ${plural(failedQueueChecks.length, "check")} failed on queue commit${qSha}`,
      );
    }
    return blocked(
      EXIT.mergeGate,
      `ejected from merge queue before merging${qSha.length > 0 ? ` (queue commit${qSha})` : ""}`,
    );
  }
  return null;
}

/**
 * @param {PrFacts} facts
 * @param {readonly ReviewerState[]} reviewers
 * @param {ExpectedChecks} expected
 * @param {boolean} requiredChecksOnly
 * @returns {SettledOutcome | null}
 */
function postQueueImmediateOutcome(facts, reviewers, expected, requiredChecksOnly) {
  const rejected = reviewers.find((reviewer) => reviewer.state === "rejected");
  if (rejected) {
    return blocked(EXIT.reviewerRejected, `${rejected.name} did not sign off: ${rejected.text}`);
  }
  if (requiredChecksOnly && expected.required.length === 0) {
    return {
      kind: "unknown",
      exitCode: EXIT.unknown,
      reason: `--required-checks-only requested, but GitHub declares no required status checks for ${facts.baseRef}`,
    };
  }
  return null;
}

/**
 * Only outcomes that end the watch even if another workflow is about to start.
 * @param {{
 *   facts: PrFacts,
 *   buckets: CheckBuckets,
 *   failedQueueChecks: readonly CheckItem[],
 *   ejectedMergeQueue?: (MergeQueueInfo & { prHead: string }) | null | undefined,
 *   expected: ExpectedChecks,
 *   reviewers: readonly ReviewerState[],
 *   threads: ThreadPartition,
 *   unaddressedComments: readonly IssueComment[],
 *   requiredChecksOnly?: boolean | undefined,
 * }} view
 * @returns {SettledOutcome | null}
 */
export function immediateOutcome({
  facts,
  buckets,
  failedQueueChecks,
  ejectedMergeQueue = null,
  expected,
  reviewers,
  threads: threadState,
  unaddressedComments,
  requiredChecksOnly = false,
}) {
  if (facts.state === "MERGED") {
    return { kind: "merged", exitCode: EXIT.ready };
  }
  if (facts.state === "CLOSED") {
    return blocked(EXIT.mergeGate, "pull request is closed without a merge");
  }
  if (facts.mergeable === "CONFLICTING" || facts.mergeState === "DIRTY") {
    return blocked(EXIT.conflicts, `merge conflicts with ${facts.baseRef}`);
  }
  if (facts.mergeQueue?.state === "UNMERGEABLE") {
    return mergeQueueOutcome(facts, failedQueueChecks, null);
  }
  if (threadState.all.length > 0 || unaddressedComments.length > 0) {
    return blocked(EXIT.threads, threadBlockReason(threadState, unaddressedComments));
  }
  if (buckets.failed.length > 0) {
    return blocked(EXIT.failingChecks, `${plural(buckets.failed.length, "check")} failed`);
  }
  const ejected = mergeQueueOutcome(facts, failedQueueChecks, ejectedMergeQueue);
  if (ejected !== null) {
    return ejected;
  }
  if (facts.reviewDecision === "CHANGES_REQUESTED") {
    return blocked(EXIT.mergeGate, "a reviewer requested changes");
  }
  return postQueueImmediateOutcome(facts, reviewers, expected, requiredChecksOnly);
}

/**
 * @param {ExpectedChecks} expected
 * @returns {string}
 */
function undeterminedReason(expected) {
  const suffix = expected.unassociatedUndetermined
    ? ` (workflow run lacks PR association${expected.required.length > 0 ? "; pass --required-checks-only to gate on required checks" : ""})`
    : "";
  const verb = expected.undetermined.length === 1 ? "was" : "were";
  const aux = expected.undetermined.length === 1 ? "has" : "have";
  return `cannot tell whether ${some(expected.undetermined)} ${verb} skipped by filters or ${aux} not started${suffix}`;
}

/**
 * @param {PrFacts} facts
 * @param {readonly CheckItem[]} checks
 * @param {ExpectedChecks} expected
 * @param {boolean} requiredChecksOnly
 * @returns {string[]}
 */
function absentReadinessReasons(facts, checks, expected, requiredChecksOnly) {
  /** @type {string[]} */
  const absent = [];
  const hasMergeOrTree =
    (facts.mergeHead !== null && facts.mergeHead !== undefined) ||
    (facts.workflowTree !== null && facts.workflowTree !== undefined);
  const hasDefault = facts.defaultHead !== null && facts.defaultHead !== undefined;
  if (!requiredChecksOnly && (!hasMergeOrTree || !hasDefault)) {
    absent.push("cannot verify the merge or default-branch revision for workflow triggers");
  }
  if (!requiredChecksOnly && expected.unverified.length > 0) {
    absent.push(`cannot verify the workflow triggers at dispatch for ${some(expected.unverified)} (no run on this PR)`);
  }
  if (!requiredChecksOnly && expected.undetermined.length > 0) {
    absent.push(undeterminedReason(expected));
  }
  if (checks.length === 0 && expected.workflows.length + expected.required.length === 0) {
    absent.push("no checks on this commit, and nothing says whether any are expected");
  }
  return absent;
}

/**
 * @param {PrFacts} facts
 * @param {readonly string[]} absent
 * @param {ExpectedChecks} expected
 * @param {readonly ReviewerState[]} reviewers
 * @param {boolean} mergeWithoutApproval
 * @param {boolean} requiredChecksOnly
 * @returns {SettledOutcome | UnexplainedMergeBlock}
 */
function settledReadinessOutcome(facts, absent, expected, reviewers, mergeWithoutApproval, requiredChecksOnly) {
  if (facts.isDraft) {
    return blocked(EXIT.mergeGate, "pull request is a draft");
  }
  if (facts.mergeState === "BEHIND") {
    return blocked(EXIT.mergeGate, `head branch is behind ${facts.baseRef}`);
  }
  if (facts.reviewDecision === "REVIEW_REQUIRED" && !mergeWithoutApproval) {
    return blocked(EXIT.mergeGate, "GitHub requires an approving review");
  }
  const unknown = [
    ...(!requiredChecksOnly ? expected.unreadable.map((name) => `cannot read the triggers of ${name}`) : []),
    ...absent,
    ...reviewers
      .filter((reviewer) => reviewer.state === "unknown")
      .map((reviewer) => `${reviewer.name}: ${reviewer.text}`),
  ];
  if (facts.mergeState === "BLOCKED" && facts.reviewDecision !== "REVIEW_REQUIRED") {
    const reason = "GitHub blocks the merge and the watcher found no cause";
    if (unknown.length === 0) {
      return { kind: "unexplainedMergeBlock", reason };
    }
    unknown.push(reason);
  }
  if (unknown.length > 0) {
    return { kind: "unknown", exitCode: EXIT.unknown, reason: unknown.join("; ") };
  }
  return { kind: "ready", exitCode: EXIT.ready };
}

/**
 * @param {readonly CheckItem[]} pendingChecks
 * @param {(check: { name: string, workflow: string | null }) => ReviewerState[]} matchingReviewers
 * @param {(matching: readonly ReviewerState[]) => boolean} allTimedOut
 * @returns {{ pending: number, uncappedCheck: boolean }}
 */
function countPendingChecks(pendingChecks, matchingReviewers, allTimedOut) {
  let pending = 0;
  let uncappedCheck = false;
  for (const check of pendingChecks) {
    const matching = matchingReviewers(check);
    if (allTimedOut(matching)) {
      continue;
    }
    pending++;
    uncappedCheck ||= matching.length === 0 || matching.some((reviewer) => reviewer.timeoutSeconds === undefined);
  }
  return { pending, uncappedCheck };
}

/**
 * @param {{
 *   facts: PrFacts,
 *   expected: ExpectedChecks,
 *   reviewers: readonly ReviewerState[],
 *   activeMissingRequired: readonly MissingRequiredCheck[],
 *   uncappedCheck: boolean,
 *   mergeabilityUnknown: boolean,
 *   requiredChecksOnly: boolean,
 * }} input
 * @returns {boolean}
 */
function isOnlyTimedWaits({
  facts,
  expected,
  reviewers,
  activeMissingRequired,
  uncappedCheck,
  mergeabilityUnknown,
  requiredChecksOnly,
}) {
  if (facts.isDraft || uncappedCheck || mergeabilityUnknown || facts.mergeQueue !== null) {
    return false;
  }
  if (!requiredChecksOnly && expected.missingWorkflows.length > 0) {
    return false;
  }
  const missingTimed = activeMissingRequired.every(({ matching }) =>
    matching.some((reviewer) => reviewer.timeoutSeconds !== undefined),
  );
  return (
    missingTimed && reviewers.every((reviewer) => reviewer.state !== "pending" || reviewer.timeoutSeconds !== undefined)
  );
}

/**
 * @param {readonly ReviewerState[]} pending
 * @param {readonly MissingRequiredCheck[]} missing
 */
function staleReviewerTimeout(pending, missing) {
  if (
    pending.length === 0 ||
    pending.some((reviewer) => reviewer.staleHead === undefined) ||
    missing.some(
      ({ matching }) => !matching.some((reviewer) => reviewer.state === "pending" && reviewer.staleHead !== undefined),
    )
  ) {
    return;
  }
  return Math.max(...pending.map((reviewer) => reviewer.timeoutSeconds ?? 0));
}

/**
 * @param {PrFacts} facts
 * @param {CheckBuckets} buckets
 * @param {ExpectedChecks} expected
 * @param {readonly ReviewerState[]} reviewers
 * @param {readonly ReviewerRule[]} reviewerRules
 * @param {boolean} requiredChecksOnly
 * @param {ReadonlyMap<string, StaleCheck> | undefined} staleChecks
 * @returns {WaitingOutcome | null}
 */
function collectWaitingState(facts, buckets, expected, reviewers, reviewerRules, requiredChecksOnly, staleChecks) {
  /** @param {(ruleCheck: string) => boolean} matches */
  const matchingStates = (matches) =>
    reviewerRules.flatMap((rule, index) => {
      const state = reviewers[index];
      return rule.check !== undefined && state !== undefined && matches(rule.check) ? [state] : [];
    });
  /** @param {{ name: string, workflow: string | null }} check */
  const matchingReviewers = (check) =>
    matchingStates((ruleCheck) => matchesReviewerCheckName(check, ruleCheck, facts.baseRef));
  /** @param {string} name @returns {MissingRequiredCheck} */
  const requiredCheck = (name) => {
    const names = new Set([name]);
    return {
      name,
      matching: matchingStates((ruleCheck) => {
        const stale = staleChecks?.get(ruleCheck);
        // A required context may omit the workflow. Use the verified check's real name and workflow to link it.
        return stale === undefined
          ? matchesReviewerCheckName({ name, workflow: null }, ruleCheck, facts.baseRef)
          : matchesCheckName(stale.check, names);
      }),
    };
  };
  /** @param {readonly ReviewerState[]} matching */
  const allTimedOut = (matching) => matching.length > 0 && matching.every((reviewer) => reviewer.timedOut === true);
  /** @type {string[]} */
  const waiting = [];
  const { pending, uncappedCheck } = countPendingChecks(buckets.pending, matchingReviewers, allTimedOut);
  if (pending > 0) {
    waiting.push(`${plural(pending, "check")} pending`);
  }
  const activeMissingRequired = expected.missingRequired
    .map(requiredCheck)
    .filter(({ matching }) => !allTimedOut(matching));
  const missing = missingText(
    { ...expected, missingRequired: activeMissingRequired.map(({ name }) => name) },
    { requiredChecksOnly },
  );
  if (missing.length > 0) {
    waiting.push(missing);
  }
  const mergeabilityUnknown = facts.mergeable === "UNKNOWN" || facts.mergeState === "UNKNOWN";
  if (mergeabilityUnknown) {
    waiting.push("GitHub is still computing mergeability");
  }
  const pendingReviewers = reviewers.filter((reviewer) => reviewer.state === "pending");
  if (!facts.isDraft) {
    waiting.push(...pendingReviewers.map((r) => `${r.name}: ${r.text}`));
  }
  if (facts.mergeQueue !== null) {
    const pos = facts.mergeQueue.position !== null ? `#${facts.mergeQueue.position}, ` : "";
    const qSha = facts.mergeQueue.headCommit !== null ? ` on ${short(facts.mergeQueue.headCommit)}` : "";
    waiting.push(`merge queue (${pos}${facts.mergeQueue.state ?? "queued"}${qSha})`);
  }
  if (waiting.length === 0) {
    return null;
  }
  const onlyTimedWaits = isOnlyTimedWaits({
    facts,
    expected,
    reviewers,
    activeMissingRequired,
    uncappedCheck,
    mergeabilityUnknown,
    requiredChecksOnly,
  });
  return {
    kind: "waiting",
    waiting,
    onlyTimedWaits,
    staleCheckTimeoutSeconds:
      onlyTimedWaits && pending === 0 ? staleReviewerTimeout(pendingReviewers, activeMissingRequired) : undefined,
  };
}

/**
 * Wait for observed and expected checks before applying the remaining merge gates.
 * On the first poll, GitHub may still be registering runs for this commit.
 *
 * @param {{
 *   facts: PrFacts,
 *   checks: readonly CheckItem[],
 *   buckets: CheckBuckets,
 *   expected: ExpectedChecks,
 *   reviewers: readonly ReviewerState[],
 *   mergeWithoutApproval: boolean,
 *   reviewerRules: readonly ReviewerRule[],
 *   requiredChecksOnly: boolean,
 * }} view
 * @param {{ firstLook: boolean, staleChecks?: ReadonlyMap<string, StaleCheck> | undefined }} options
 * @returns {ReadinessOutcome}
 */
export function assessReadiness(
  { facts, checks, buckets, expected, reviewers, mergeWithoutApproval, reviewerRules, requiredChecksOnly },
  { firstLook, staleChecks },
) {
  const absent = absentReadinessReasons(facts, checks, expected, requiredChecksOnly);
  const waiting = collectWaitingState(
    facts,
    buckets,
    expected,
    reviewers,
    reviewerRules,
    requiredChecksOnly,
    staleChecks,
  );
  if (waiting !== null) {
    return waiting;
  }
  if (firstLook && absent.length > 0) {
    return { kind: "waiting", waiting: ["checks may not have registered yet"] };
  }
  return settledReadinessOutcome(facts, absent, expected, reviewers, mergeWithoutApproval, requiredChecksOnly);
}

/**
 * The outcome when the watch stops while it is still waiting.
 * @param {readonly string[]} waiting
 * @param {string} why
 * @returns {SettledOutcome}
 */
export function stillWaiting(waiting, why) {
  return blocked(EXIT.timeout, `${why}; waiting for: ${waiting.join("; ")}`);
}
