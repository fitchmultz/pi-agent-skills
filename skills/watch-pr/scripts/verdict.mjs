// Turns one observation of a pull request into the merge-readiness verdict:
// what the watcher decides, and the short block it prints last.

import { basename } from "node:path";
import { login } from "./gh-client.mjs";
import { runMatchesPrEvent } from "./github.mjs";
import { DEFAULT_TEXT_REVIEWER_TIMEOUT_SECONDS } from "./repo-config.mjs";
import { GREPTILE_STATUS_MARKER, clip, formatVerdictComment, formatVerdictThread } from "./threads.mjs";
import { classifyWorkflow } from "./triggers.mjs";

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
 * @typedef {{
 *   passed: CheckItem[],
 *   failed: CheckItem[],
 *   pending: CheckItem[],
 *   skipped: CheckItem[],
 *   ignored: CheckItem[],
 * }} CheckBuckets
 * @typedef {{
 *   workflows: string[],
 *   required: string[],
 *   missingWorkflows: string[],
 *   missingRequired: string[],
 *   undetermined: string[],
 *   unreadable: string[],
 *   unverified: string[],
 *   unassociatedUndetermined: boolean,
 *   needsPathProof: boolean,
 * }} ExpectedChecks
 * @typedef {{
 *   name: string,
 *   state: "passed" | "pending" | "rejected" | "unknown",
 *   text: string,
 *   link?: string | null | undefined,
 *   timeoutSeconds?: number | undefined,
 *   timedOut?: boolean | undefined,
 *   elapsedSeconds?: number | undefined,
 * }} ReviewerState
 * @typedef {{ kind: "merged", exitCode: number }
 *   | { kind: "ready", exitCode: number }
 *   | { kind: "blocked", exitCode: number, reason: string }
 *   | { kind: "unknown", exitCode: number, reason: string }} SettledOutcome
 * @typedef {{ kind: "waiting", waiting: string[], onlyTimedWaits?: boolean | undefined }} WaitingOutcome
 * @typedef {SettledOutcome | WaitingOutcome} ReadinessOutcome
 * @typedef {{ items: string[], before: string[], more: string }} BlockPart
 * @typedef {{
 *   mergeable: string,
 *   mergeState: string,
 *   reviewDecision: string | null,
 *   isDraft: boolean,
 *   baseRef: string,
 *   mergeWithoutApproval: boolean,
 *   mergeQueue?: MergeQueueInfo | undefined,
 * }} VerdictMerge
 * @typedef {SettledOutcome & {
 *   verdict: string,
 *   pr: string,
 *   head: string,
 *   state: string,
 *   mergedAt?: string | null | undefined,
 *   mergeCommit?: string | null | undefined,
 *   startHead?: string | undefined,
 *   confirmedHead?: string | undefined,
 *   checks?: CheckBuckets | undefined,
 *   expected?: ExpectedChecks | undefined,
 *   requiredChecksOnly?: boolean | undefined,
 *   reviewers?: ReviewerState[] | undefined,
 *   threads?: ThreadPartition | undefined,
 *   unaddressedComments?: IssueComment[] | undefined,
 *   merge?: VerdictMerge | undefined,
 * }} VerdictFields
 */

/**
 * The block must arrive whole in a background_command completion notice,
 * which carries the last 20 lines and 2048 bytes of a failed job's output
 * (pi packages/coding-agent/src/extensions/background-command/index.ts).
 */
export const BLOCK_LINES = 20;
const BLOCK_BYTES = 2048;
/** Characters of a review thread's first comment shown in the block. */
const THREAD_EXCERPT = 200;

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
 * @param {number} count
 * @param {string} noun
 */
export const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;
/**
 * @param {readonly string[]} names
 * @param {number} [max]
 */
export function some(names, max = 3) {
  return names.length > max ? `${names.slice(0, max).join(", ")} (+${names.length - max} more)` : names.join(", ");
}

/**
 * @param {{ name: string, workflow: string | null }} check
 * @param {ReadonlySet<string>} set
 * @returns {boolean}
 */
function matchesCheckName(check, set) {
  if (set.has(check.name)) {
    return true;
  }
  return check.workflow !== null && check.workflow.length > 0 && set.has(`${check.workflow} / ${check.name}`);
}

/**
 * @param {readonly string[]} reviewerChecks
 * @param {string | null} baseRef
 * @returns {string[]}
 */
function expandReviewerCheckNames(reviewerChecks, baseRef) {
  if (baseRef === null || baseRef.length === 0) {
    return [...reviewerChecks];
  }
  return reviewerChecks.flatMap((name) => [name, `${name} (${baseRef})`]);
}

/**
 * Matches a check-based reviewer rule against exact `ruleCheck` or `${ruleCheck} (${baseRef})`.
 * @param {{ name: string, workflow: string | null }} check
 * @param {string} ruleCheck
 * @param {string | null} [baseRef]
 * @returns {boolean}
 */
export function matchesReviewerCheckName(check, ruleCheck, baseRef = null) {
  const names = new Set(expandReviewerCheckNames([ruleCheck], baseRef));
  return matchesCheckName(check, names);
}

/**
 * @param {CheckItem} check
 * @param {CheckItem} active
 * @returns {boolean}
 */
function sameReviewerSource(check, active) {
  return (
    ((check.workflow === null || check.workflow.length === 0) &&
      (active.workflow === null || active.workflow.length === 0) &&
      check.app !== null &&
      check.app.length > 0 &&
      active.app === check.app) ||
    (check.workflow !== null &&
      check.workflow.length > 0 &&
      active.workflow === check.workflow &&
      check.suite !== active.suite)
  );
}

/**
 * @param {CheckItem} check
 * @returns {boolean}
 */
function isSupersedableReviewerCheck(check) {
  return (check.state === "failed" && check.detail === "cancelled") || check.state === "skipped";
}

/**
 * @param {CheckItem} check
 * @param {readonly CheckItem[]} checks
 * @param {readonly string[]} reviewerChecks
 * @param {string | null} baseRef
 * @returns {boolean}
 */
function isSupersededReviewerDisposition(check, checks, reviewerChecks, baseRef) {
  return isSupersedableReviewerCheck(check) && isSupersededReviewerCheck(check, checks, reviewerChecks, baseRef);
}

/**
 * @param {CheckItem} check
 * @param {readonly CheckItem[]} checks
 * @param {readonly string[]} reviewerChecks
 * @param {string | null} baseRef
 * @returns {boolean}
 */
function isSupersededReviewerCheck(check, checks, reviewerChecks, baseRef) {
  const suffixed = /^(.*) \((\S+)\)$/.exec(check.name);
  const baseName = suffixed?.[1] ?? check.name;
  const oldBase = suffixed?.[2];
  if (oldBase === baseRef) {
    return false;
  }
  if (oldBase === undefined && (baseRef === null || baseRef.length === 0)) {
    return false;
  }
  return reviewerChecks.some(
    (ruleCheck) =>
      matchesReviewerCheckName({ ...check, name: baseName }, ruleCheck) &&
      checks.some(
        (active) =>
          active.unverified !== true &&
          matchesReviewerCheckName(active, ruleCheck, baseRef) &&
          typeof active.id === "number" &&
          typeof check.id === "number" &&
          active.id > check.id &&
          sameReviewerSource(check, active),
      ),
  );
}

/**
 * @param {CheckItem} check
 * @param {CheckBuckets} buckets
 * @param {boolean} isOptional
 * @param {boolean} isCancelled
 * @param {boolean} superseded
 */
function pushCheckBucket(check, buckets, isOptional, isCancelled, superseded) {
  if (superseded || (isOptional && (check.state === "pending" || isCancelled))) {
    buckets.ignored.push(check);
  } else if (check.state === "passed") {
    buckets.passed.push(check);
  } else if (check.state === "skipped") {
    buckets.skipped.push(check);
  } else if (check.state === "pending") {
    buckets.pending.push(check);
  } else {
    buckets.failed.push(check);
  }
}

/**
 * Partitions checks into active buckets and `ignored` (non-required checks that
 * are optional or cancelled reviewer checks superseded after a base change).
 *
 * Fail-closed rules:
 * - Required status checks from branch protection/rulesets and configured
 *   reviewer checks (including `${check} (${baseRef})` stacked-PR names) are NEVER ignored.
 * - A non-required check that explicitly fails (`failure`, `timed_out`,
 *   `action_required`, etc.) STILL counts as `failed`.
 * - `--required-checks-only` only classifies non-required checks as optional
 *   when GitHub actually declares at least one required status check.
 *
 * @param {readonly CheckItem[]} checks
 * @param {{
 *   required?: readonly string[] | undefined,
 *   reviewerChecks?: readonly string[] | undefined,
 *   optionalChecks?: readonly string[] | undefined,
 *   baseRef?: string | null | undefined,
 *   requiredChecksOnly?: boolean | undefined,
 * }} [options]
 * @returns {CheckBuckets}
 */
export function partitionChecks(
  checks,
  { required = [], reviewerChecks = [], optionalChecks = [], baseRef = null, requiredChecksOnly = false } = {},
) {
  const requiredSet = new Set(required);
  const protectedSet = new Set([...required, ...expandReviewerCheckNames(reviewerChecks, baseRef)]);
  const optionalSet = new Set(optionalChecks);
  const allowAllNonRequired = requiredChecksOnly && required.length > 0;
  /** @type {CheckBuckets} */
  const buckets = { passed: [], failed: [], pending: [], skipped: [], ignored: [] };
  for (const check of checks) {
    const isProtected = matchesCheckName(check, protectedSet);
    const isOptional = !isProtected && (allowAllNonRequired || matchesCheckName(check, optionalSet));
    const isCancelled = check.state === "failed" && check.detail === "cancelled";
    const superseded =
      !matchesCheckName(check, requiredSet) && isSupersededReviewerDisposition(check, checks, reviewerChecks, baseRef);
    pushCheckBucket(check, buckets, isOptional, isCancelled, superseded);
  }
  return buckets;
}

/**
 * @param {WorkflowFile} file
 * @param {readonly WorkflowRunItem[]} runs
 * @param {number | null} prNumber
 * @param {string} baseRef
 * @returns {boolean}
 */
function workflowFileRan(file, runs, prNumber, baseRef) {
  return runs.some((run) => {
    if (run.path !== file.path) {
      return false;
    }
    if (run.event === "workflow_dispatch") {
      return file.event === "pull_request";
    }
    return (
      run.event === file.event &&
      (run.pullRequests === undefined || run.pullRequests.length === 0 || runMatchesPrEvent(run, { prNumber, baseRef }))
    );
  });
}

/**
 * @param {WorkflowFile} file
 * @param {ExpectedChecks} expected
 * @param {readonly WorkflowRunItem[]} runs
 * @param {number | null} prNumber
 * @param {string} baseRef
 * @param {WorkflowDiff | undefined} diff
 */
function classifyExpectedFile(file, expected, runs, prNumber, baseRef, diff) {
  const name = basename(file.path);
  const ran = workflowFileRan(file, runs, prNumber, baseRef);
  if (!file.canInfer) {
    if (!ran && !expected.unverified.includes(name) && classifyWorkflow(file, baseRef) !== "never") {
      expected.unverified.push(name);
    }
    return;
  }
  const kind = classifyWorkflow(file, baseRef, diff);
  if (kind === "always") {
    expected.workflows.push(name);
  }
  if (ran || kind === "never") {
    return;
  }
  if (kind === "always") {
    expected.missingWorkflows.push(name);
  } else if (kind === "unreadable") {
    expected.unreadable.push(name);
  } else {
    expected.needsPathProof ||= diff === undefined;
    if (
      kind === "filtered" &&
      runs.some((run) => run.event === file.event && runMatchesPrEvent(run, { prNumber, baseRef }))
    ) {
      return;
    }
    expected.undetermined.push(name);
    if (
      runs.some((run) => run.event === file.event && (run.pullRequests === undefined || run.pullRequests.length === 0))
    ) {
      expected.unassociatedUndetermined = true;
    }
  }
}

/**
 * Which checks GitHub still owes this commit.
 *
 * @param {{
 *   files: readonly WorkflowFile[],
 *   baseRef?: string | undefined,
 *   prNumber?: number | null | undefined,
 *   runs?: readonly WorkflowRunItem[] | undefined,
 *   required: readonly string[],
 *   checks: readonly CheckItem[],
 * }} inputs
 * @param {WorkflowDiff} [diff]
 * @returns {ExpectedChecks}
 */
export function expectedChecks({ files, baseRef = "", prNumber = null, runs = [], required, checks }, diff) {
  /** @type {ExpectedChecks} */
  const expected = {
    workflows: [],
    required: [...required],
    missingWorkflows: [],
    missingRequired: [],
    undetermined: [],
    unreadable: [],
    unverified: [],
    unassociatedUndetermined: false,
    needsPathProof: false,
  };
  for (const file of files) {
    classifyExpectedFile(file, expected, runs, prNumber, baseRef, diff);
  }
  const verifiedChecks = checks.filter((check) => check.unverified !== true);
  expected.missingRequired = required.filter((name) => {
    const names = new Set([name]);
    return !verifiedChecks.some((check) => matchesCheckName(check, names));
  });
  return expected;
}

/**
 * @param {Pick<ExpectedChecks, "missingWorkflows" | "missingRequired">} expected
 * @param {{ requiredChecksOnly?: boolean | undefined }} [options]
 * @returns {string}
 */
function missingText({ missingWorkflows, missingRequired }, { requiredChecksOnly = false } = {}) {
  /** @type {string[]} */
  const parts = [];
  if (!requiredChecksOnly && missingWorkflows.length > 0) {
    parts.push(`no run of ${plural(missingWorkflows.length, "workflow")} (${some(missingWorkflows)})`);
  }
  if (missingRequired.length > 0) {
    parts.push(`${plural(missingRequired.length, "required check")} not reported (${some(missingRequired)})`);
  }
  return parts.join("; ");
}

/**
 * @param {ReviewerRule} rule
 * @param {string} pendingReason
 * @param {string} head
 * @param {number} elapsedOnHead
 * @param {boolean} isDraft
 * @returns {ReviewerState}
 */
function pendingOrTimedOut(rule, pendingReason, head, elapsedOnHead, isDraft) {
  const timeoutSeconds =
    rule.timeoutSeconds ?? (rule.check === undefined ? DEFAULT_TEXT_REVIEWER_TIMEOUT_SECONDS : undefined);
  if (timeoutSeconds !== undefined && !isDraft && elapsedOnHead >= timeoutSeconds) {
    const waited = Math.floor(elapsedOnHead);
    return {
      name: rule.name,
      state: "unknown",
      text: `no review on ${short(head)} after ${waited} s (timeout ${timeoutSeconds} s; ${pendingReason})`,
      timedOut: true,
      elapsedSeconds: waited,
      timeoutSeconds,
    };
  }
  return {
    name: rule.name,
    state: "pending",
    text: pendingReason,
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
  };
}

/**
 * @param {Extract<ReviewerRule, { check: string }>} rule
 * @param {readonly CheckItem[]} checks
 * @param {string} head
 * @param {string | null} baseRef
 * @param {number} elapsedOnHead
 * @param {boolean} isDraft
 * @param {readonly string[]} required
 * @returns {ReviewerState}
 */
function evaluateCheckReviewer(rule, checks, head, baseRef, elapsedOnHead, isDraft, required) {
  const requiredSet = new Set(required);
  const matching = checks.filter(
    (check) =>
      check.unverified !== true &&
      matchesReviewerCheckName(check, rule.check, baseRef) &&
      !(!matchesCheckName(check, requiredSet) && isSupersededReviewerDisposition(check, checks, [rule.check], baseRef)),
  );
  const on = `on ${short(head)}`;
  if (matching.length === 0) {
    return pendingOrTimedOut(rule, `not started ${on}`, head, elapsedOnHead, isDraft);
  }
  const failed = matching.find((check) => check.state === "failed");
  if (failed) {
    return {
      name: rule.name,
      state: "rejected",
      text: `${failed.detail ?? "failed"} ${on}`,
      link: failed.link.length > 0 ? failed.link : null,
    };
  }
  if (matching.some((check) => check.state === "pending")) {
    return pendingOrTimedOut(rule, `running ${on}`, head, elapsedOnHead, isDraft);
  }
  const skipped = matching.find((check) => check.state === "skipped");
  if (skipped) {
    return {
      name: rule.name,
      state: "rejected",
      text: `${skipped.detail ?? "skipped"} ${on}, not a sign-off`,
      link: skipped.link.length > 0 ? skipped.link : null,
    };
  }
  return { name: rule.name, state: "passed", text: `passed ${on}` };
}

/**
 * @param {import("./repo-config.mjs").TextReviewerRule} rule
 * @param {ReviewText} text
 * @param {string} head
 * @param {number} elapsedOnHead
 * @param {boolean} isDraft
 * @returns {ReviewerState | null}
 */
function matchTextReviewerEntry(rule, text, head, elapsedOnHead, isDraft) {
  const isStatus = GREPTILE_STATUS_MARKER.test(text.body);
  if (isStatus && /\bexcluded authors list\b/i.test(text.body)) {
    return { name: rule.name, state: "passed", text: "skipped (excluded author)" };
  }
  const verdict = rule.verdict.exec(text.body)?.[1];
  if (verdict === undefined) {
    return isStatus ? pendingOrTimedOut(rule, "review in progress", head, elapsedOnHead, isDraft) : null;
  }
  const commit = rule.commit.exec(text.body)?.[1] ?? text.commit;
  if (commit === null || commit.length === 0) {
    return { name: rule.name, state: "unknown", text: `${verdict}, but its text does not name a commit` };
  }
  if (commit.length < 7 || !head.startsWith(commit)) {
    return pendingOrTimedOut(rule, `${verdict} on ${short(commit)}, not on this commit`, head, elapsedOnHead, isDraft);
  }
  if (verdict === rule.pass) {
    return { name: rule.name, state: "passed", text: `${verdict} on ${short(head)}` };
  }
  return {
    name: rule.name,
    state: "rejected",
    text: `${verdict} on ${short(head)} (needs ${rule.pass})`,
    link: text.link !== null && text.link.length > 0 ? text.link : null,
  };
}

/**
 * @param {import("./repo-config.mjs").TextReviewerRule} rule
 * @param {readonly ReviewText[]} texts
 * @param {string} head
 * @param {number} elapsedOnHead
 * @param {boolean} isDraft
 * @returns {ReviewerState}
 */
function evaluateTextReviewer(rule, texts, head, elapsedOnHead, isDraft) {
  for (const text of texts) {
    if (text.author !== login(rule.author)) {
      continue;
    }
    const matched = matchTextReviewerEntry(rule, text, head, elapsedOnHead, isDraft);
    if (matched !== null) {
      return matched;
    }
  }
  return pendingOrTimedOut(rule, "no review found", head, elapsedOnHead, isDraft);
}

/**
 * State of each required reviewer on the head commit.
 *
 * `passed` is a sign-off on this commit. `pending` can still change without a
 * new push. `rejected` cannot. `unknown` means the rule could not be evaluated.
 *
 * @param {readonly ReviewerRule[]} rules
 * @param {{
 *   head: string,
 *   baseRef?: string | null | undefined,
 *   checks: readonly CheckItem[],
 *   texts: readonly ReviewText[],
 *   elapsedOnHead?: number | undefined,
 *   isDraft?: boolean | undefined,
 *   required?: readonly string[] | undefined,
 * }} context
 * @returns {ReviewerState[]}
 */
export function reviewerStates(
  rules,
  { head, baseRef = null, checks, texts, elapsedOnHead = 0, isDraft = false, required = [] },
) {
  return rules.map((rule) =>
    rule.check !== undefined
      ? evaluateCheckReviewer(rule, checks, head, baseRef, elapsedOnHead, isDraft, required)
      : evaluateTextReviewer(rule, texts, head, elapsedOnHead, isDraft),
  );
}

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
 * @returns {SettledOutcome}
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
    unknown.push("GitHub blocks the merge and the watcher found no cause");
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
 *   activeMissingRequired: readonly string[],
 *   matchingReviewers: (check: { name: string, workflow: string | null }) => ReviewerState[],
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
  matchingReviewers,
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
  const missingTimed = activeMissingRequired.every((name) =>
    matchingReviewers({ name, workflow: null }).some((reviewer) => reviewer.timeoutSeconds !== undefined),
  );
  return (
    missingTimed && reviewers.every((reviewer) => reviewer.state !== "pending" || reviewer.timeoutSeconds !== undefined)
  );
}

/**
 * @param {PrFacts} facts
 * @param {CheckBuckets} buckets
 * @param {ExpectedChecks} expected
 * @param {readonly ReviewerState[]} reviewers
 * @param {readonly ReviewerRule[]} reviewerRules
 * @param {boolean} requiredChecksOnly
 * @returns {WaitingOutcome | null}
 */
function collectWaitingState(facts, buckets, expected, reviewers, reviewerRules, requiredChecksOnly) {
  /** @param {{ name: string, workflow: string | null }} check */
  const matchingReviewers = (check) =>
    reviewerRules.flatMap((rule, index) => {
      const state = reviewers[index];
      return rule.check !== undefined &&
        state !== undefined &&
        matchesReviewerCheckName(check, rule.check, facts.baseRef)
        ? [state]
        : [];
    });
  /** @param {readonly ReviewerState[]} matching */
  const allTimedOut = (matching) => matching.length > 0 && matching.every((reviewer) => reviewer.timedOut === true);
  /** @type {string[]} */
  const waiting = [];
  const { pending, uncappedCheck } = countPendingChecks(buckets.pending, matchingReviewers, allTimedOut);
  if (pending > 0) {
    waiting.push(`${plural(pending, "check")} pending`);
  }
  const activeMissingRequired = expected.missingRequired.filter(
    (name) => !allTimedOut(matchingReviewers({ name, workflow: null })),
  );
  const missing = missingText({ ...expected, missingRequired: activeMissingRequired }, { requiredChecksOnly });
  if (missing.length > 0) {
    waiting.push(missing);
  }
  const mergeabilityUnknown = facts.mergeable === "UNKNOWN" || facts.mergeState === "UNKNOWN";
  if (mergeabilityUnknown) {
    waiting.push("GitHub is still computing mergeability");
  }
  if (!facts.isDraft) {
    waiting.push(...reviewers.filter((reviewer) => reviewer.state === "pending").map((r) => `${r.name}: ${r.text}`));
  }
  if (facts.mergeQueue !== null) {
    const pos = facts.mergeQueue.position !== null ? `#${facts.mergeQueue.position}, ` : "";
    const qSha = facts.mergeQueue.headCommit !== null ? ` on ${short(facts.mergeQueue.headCommit)}` : "";
    waiting.push(`merge queue (${pos}${facts.mergeQueue.state ?? "queued"}${qSha})`);
  }
  if (waiting.length === 0) {
    return null;
  }
  return {
    kind: "waiting",
    waiting,
    onlyTimedWaits: isOnlyTimedWaits({
      facts,
      expected,
      reviewers,
      activeMissingRequired,
      matchingReviewers,
      uncappedCheck,
      mergeabilityUnknown,
      requiredChecksOnly,
    }),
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
 * @param {{ firstLook: boolean }} options
 * @returns {ReadinessOutcome}
 */
export function assessReadiness(
  { facts, checks, buckets, expected, reviewers, mergeWithoutApproval, reviewerRules, requiredChecksOnly },
  { firstLook },
) {
  const absent = absentReadinessReasons(facts, checks, expected, requiredChecksOnly);
  const waiting = collectWaitingState(facts, buckets, expected, reviewers, reviewerRules, requiredChecksOnly);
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

/**
 * @param {SettledOutcome} outcome
 * @returns {string}
 */
function headline(outcome) {
  if (outcome.kind === "ready") {
    return "READY";
  }
  if (outcome.kind === "merged") {
    return "MERGED";
  }
  return clip(`${outcome.kind === "unknown" ? "UNKNOWN" : "BLOCKED"}: ${outcome.reason}`, 400);
}

/**
 * @param {ExpectedChecks} expected
 * @param {{ requiredChecksOnly?: boolean | undefined }} [options]
 * @returns {string}
 */
function expectedLine(expected, { requiredChecksOnly = false } = {}) {
  if (requiredChecksOnly && expected.required.length === 0) {
    return "expected checks: none declared (required by --required-checks-only)";
  }
  const enforceRequiredOnly = requiredChecksOnly && expected.required.length > 0;
  const missing = missingText(expected, { requiredChecksOnly: enforceRequiredOnly });
  if (missing.length > 0) {
    return `expected checks: not registered: ${missing}`;
  }
  if (enforceRequiredOnly) {
    return `expected checks: all required present (${plural(expected.required.length, "required check")}; --required-checks-only)`;
  }
  const unknown = [...expected.undetermined, ...expected.unreadable, ...expected.unverified];
  if (unknown.length > 0) {
    return `expected checks: unknown for ${some(unknown)} (no run on this commit)`;
  }
  /** @type {string[]} */
  const known = [];
  if (expected.workflows.length > 0) {
    known.push(`${plural(expected.workflows.length, "workflow")} that every push starts`);
  }
  if (expected.required.length > 0) {
    known.push(plural(expected.required.length, "required check"));
  }
  return known.length > 0
    ? `expected checks: all present (${known.join(", ")})`
    : "expected checks: none known (no required status checks, no workflow that every push starts)";
}

/**
 * @param {VerdictMerge} facts
 * @param {boolean} mergeWithoutApproval
 * @returns {string}
 */
function mergeLine(facts, mergeWithoutApproval) {
  const approvalNote =
    facts.reviewDecision === "REVIEW_REQUIRED" && mergeWithoutApproval
      ? " (configuration allows a merge without approval)"
      : "";
  const parts = [
    facts.mergeable,
    `GitHub merge state ${facts.mergeState}`,
    `review decision ${facts.reviewDecision ?? "none"}${approvalNote}`,
  ];
  if (facts.mergeQueue !== undefined) {
    const pos = facts.mergeQueue.position !== null ? ` #${facts.mergeQueue.position}` : "";
    const qSha = facts.mergeQueue.headCommit !== null ? ` (${short(facts.mergeQueue.headCommit)})` : "";
    parts.push(`merge queue${pos} ${facts.mergeQueue.state ?? "queued"}${qSha}`);
  }
  if (facts.isDraft) {
    parts.push("draft");
  }
  return `merge: ${parts.join("; ")}`;
}

/** @param {string} text */
const bytes = (text) => Buffer.byteLength(text);
/**
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function clipBytes(text, max) {
  if (bytes(text) <= max) {
    return text;
  }
  let end = text.length;
  while (bytes(text.slice(0, end)) > max - 3) {
    end--;
  }
  return `${text.slice(0, end)}\u2026`;
}

/**
 * Renders a bounded verdict block fitting within BLOCK_LINES lines and BLOCK_BYTES bytes.
 * @param {readonly string[]} top
 * @param {readonly BlockPart[]} parts
 * @param {{ order?: readonly BlockPart[], bottom?: readonly string[] }} [options]
 * @returns {string}
 */
export function formatBoundedBlock(top, parts, { order = parts, bottom = [] } = {}) {
  /** @param {ReadonlyMap<BlockPart, number>} shown */
  const build = (shown) => [
    ...top,
    ...order.flatMap((part) => {
      const visible = shown.get(part) ?? 0;
      return [
        ...part.before,
        ...part.items.slice(0, visible),
        ...(visible < part.items.length ? [`  ... ${part.items.length - visible} more ${part.more}`] : []),
      ];
    }),
    ...bottom,
  ];
  /** @param {readonly string[]} lines */
  const fits = (lines) => lines.length <= BLOCK_LINES && bytes(lines.join("\n")) < BLOCK_BYTES;
  /** @type {Map<BlockPart, number>} */
  const shown = new Map(parts.map((part) => [part, 0]));
  for (let grew = true; grew;) {
    grew = false;
    for (const part of parts) {
      const current = shown.get(part) ?? 0;
      if (current === part.items.length) {
        continue;
      }
      shown.set(part, current + 1);
      if (fits(build(shown))) {
        grew = true;
      } else {
        shown.set(part, current);
      }
    }
  }
  let lines = build(shown);
  // Without any item the block has at most 12 lines; 100 bytes each always fit.
  for (let width = 400; !fits(lines) && width >= 60; width -= 100) {
    lines = lines.map((line) => clipBytes(line, width));
  }
  if (lines.length > BLOCK_LINES) {
    lines = lines.slice(0, BLOCK_LINES);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * @param {VerdictFields} fields
 * @param {{
 *   confirmedHead: string | null,
 *   expected: ExpectedChecks | undefined,
 *   reviewers: readonly ReviewerState[] | undefined,
 *   threads: ThreadPartition | undefined,
 *   unaddressedComments: readonly IssueComment[] | undefined,
 * }} opt
 * @returns {VerdictFields}
 */
function openOptionalFields(fields, opt) {
  const next = { ...fields };
  if (opt.confirmedHead !== null && opt.confirmedHead !== fields.head) {
    next.confirmedHead = opt.confirmedHead;
  }
  if (opt.expected !== undefined) {
    next.expected = opt.expected;
  }
  if (opt.reviewers !== undefined) {
    next.reviewers = [...opt.reviewers];
  }
  if (opt.threads !== undefined) {
    next.threads = opt.threads;
  }
  if (opt.unaddressedComments !== undefined) {
    next.unaddressedComments = [...opt.unaddressedComments];
  }
  return next;
}

/**
 * @param {{
 *   facts: PrFacts,
 *   startHead: string | null,
 *   confirmedHead?: string | null | undefined,
 *   buckets?: CheckBuckets | undefined,
 *   failedQueueChecks?: readonly CheckItem[] | undefined,
 *   expected?: ExpectedChecks | undefined,
 *   reviewers?: readonly ReviewerState[] | undefined,
 *   mergeWithoutApproval?: boolean | undefined,
 *   threads?: ThreadPartition | undefined,
 *   unaddressedComments?: readonly IssueComment[] | undefined,
 *   requiredChecksOnly?: boolean | undefined,
 * }} view
 * @param {SettledOutcome} outcome
 * @returns {VerdictFields}
 */
export function verdictFields(
  {
    facts,
    startHead,
    confirmedHead = null,
    buckets,
    failedQueueChecks = [],
    expected,
    reviewers,
    mergeWithoutApproval = false,
    threads,
    unaddressedComments,
    requiredChecksOnly = false,
  },
  outcome,
) {
  /** @type {VerdictFields} */
  const identity = { ...outcome, verdict: headline(outcome), pr: facts.url, head: facts.head, state: facts.state };
  if (facts.state === "MERGED") {
    return { ...identity, mergedAt: facts.mergedAt, mergeCommit: facts.mergeCommit };
  }
  if (facts.state !== "OPEN" || startHead === null || buckets === undefined) {
    return identity;
  }
  const queueFailures = failedQueueChecks.map((check) => ({ ...check, name: `[merge queue] ${check.name}` }));
  /** @type {VerdictFields} */
  const base = {
    ...identity,
    startHead,
    checks: queueFailures.length > 0 ? { ...buckets, failed: [...buckets.failed, ...queueFailures] } : buckets,
    requiredChecksOnly,
    merge: {
      mergeable: facts.mergeable,
      mergeState: facts.mergeState,
      reviewDecision: facts.reviewDecision,
      isDraft: facts.isDraft,
      baseRef: facts.baseRef,
      mergeWithoutApproval,
      ...(facts.mergeQueue !== null ? { mergeQueue: facts.mergeQueue } : {}),
    },
  };
  return openOptionalFields(base, { confirmedHead, expected, reviewers, threads, unaddressedComments });
}

/**
 * @param {string} state
 * @param {string} head
 * @param {string | null | undefined} mergedAt
 * @param {string | null | undefined} mergeCommit
 * @returns {string}
 */
function closedCommitLine(state, head, mergedAt, mergeCommit) {
  if (state !== "MERGED") {
    return `commit: ${head}`;
  }
  const mergeSuffix = mergeCommit !== null && mergeCommit !== undefined ? ` as ${short(mergeCommit)}` : "";
  return `commit: ${head} merged at ${mergedAt ?? ""}${mergeSuffix}`;
}

/**
 * @param {string} head
 * @param {string} startHead
 * @param {string | undefined} confirmedHead
 * @returns {string}
 */
function openCommitLine(head, startHead, confirmedHead) {
  if (confirmedHead !== undefined && confirmedHead !== head) {
    return `commit: evaluated ${head}; head moved to ${confirmedHead}`;
  }
  const moveLabel =
    startHead === head
      ? "head did not move during this watch"
      : `head moved during this watch; it started on ${short(startHead)}`;
  return `commit: ${head} (${moveLabel})`;
}

/**
 * @param {CheckBuckets} buckets
 * @returns {string}
 */
function checkCountSummary(buckets) {
  const parts = [
    `${buckets.passed.length} passed`,
    `${buckets.failed.length} failed`,
    `${buckets.pending.length} pending`,
    `${buckets.skipped.length} skipped`,
  ];
  if (buckets.ignored.length > 0) {
    parts.push(`${buckets.ignored.length} optional`);
  }
  return parts.join(", ");
}

/**
 * The bounded human verdict. Reviewers, failed checks and threads are listed while they fit.
 * @param {VerdictFields} fields
 * @param {{ pr: PrTarget, configPath: string }} context
 * @returns {string}
 */
export function render(fields, { pr, configPath }) {
  const {
    verdict,
    pr: url,
    head,
    startHead = head,
    confirmedHead,
    state,
    mergedAt,
    mergeCommit,
    checks: buckets,
    expected,
    requiredChecksOnly,
    reviewers = [],
    threads: threadState = { unresolved: [], resurfaced: [], all: [] },
    unaddressedComments = [],
    merge,
  } = fields;
  const top = [verdict, `pr: ${url}`];
  if (state !== "OPEN" || buckets === undefined || expected === undefined || merge === undefined) {
    top.push(closedCommitLine(state, head, mergedAt, mergeCommit));
    return `${top.join("\n")}\n`;
  }
  top.push(openCommitLine(head, startHead, confirmedHead));
  top.push(`checks on ${short(head)}: ${checkCountSummary(buckets)}`);
  const pendingNames = buckets.pending.map((check) => check.name);
  const ignoredLabels = buckets.ignored.map((check) => `${check.name} (${check.detail ?? "unknown"})`);
  const threadHeading =
    threadState.resurfaced.length > 0
      ? `unresolved review threads: ${threadState.unresolved.length} (+${threadState.resurfaced.length} resolved with new ${threadState.resurfaced.length === 1 ? "reply" : "replies"})`
      : `unresolved review threads: ${threadState.unresolved.length}`;
  /** @type {BlockPart} */
  const reviewerPart = {
    items: reviewers.map((reviewer) => {
      const base = clip(`  ${reviewer.name}: ${reviewer.text}`, 200);
      return reviewer.state === "rejected" && reviewer.link !== null && reviewer.link !== undefined
        ? `${base} ${reviewer.link}`
        : base;
    }),
    before: [
      ...(pendingNames.length > 0 ? [clip(`  pending: ${some(pendingNames)}`, 300)] : []),
      ...(ignoredLabels.length > 0 ? [clip(`  optional (ignored): ${some(ignoredLabels)}`, 300)] : []),
      clip(expectedLine(expected, { requiredChecksOnly }), 400),
      reviewers.length > 0 ? "reviewers:" : `reviewers: no rule for ${pr.owner}/${pr.repo} in ${configPath}`,
    ],
    more: "reviewers",
  };
  /** @type {BlockPart} */
  const failedPart = {
    items: buckets.failed.map(
      (check) => `  failed: ${clip(check.name, 80)} (${check.detail ?? "unknown"}) ${check.link}`,
    ),
    before: [],
    more: "failed checks",
  };
  /** @type {BlockPart} */
  const threadPart = {
    items: threadState.all.map((thread) => formatVerdictThread(thread, THREAD_EXCERPT)),
    before: [threadHeading],
    more: "threads",
  };
  /** @type {BlockPart[]} */
  const parts = [reviewerPart, failedPart, threadPart];
  /** @type {BlockPart[]} */
  const order = [failedPart, reviewerPart, threadPart];
  if (unaddressedComments.length > 0) {
    /** @type {BlockPart} */
    const commentPart = {
      items: unaddressedComments.map((comment) => formatVerdictComment(comment, THREAD_EXCERPT)),
      before: [`unaddressed PR comments: ${unaddressedComments.length}`],
      more: "PR comments",
    };
    parts.push(commentPart);
    order.push(commentPart);
  }
  return formatBoundedBlock(top, parts, { order, bottom: [mergeLine(merge, merge.mergeWithoutApproval)] });
}
