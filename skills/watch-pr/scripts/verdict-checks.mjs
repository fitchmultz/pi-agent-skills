// Check partitioning, expected workflow/required-check tracking, and
// required reviewer evaluation for pull-request merge-readiness verdicts.

import { basename } from "node:path";
import { login } from "./gh-client.mjs";
import { CHECK_WORKFLOW_SOURCE } from "./github-parse.mjs";
import { runMatchesPrEvent } from "./github.mjs";
import { DEFAULT_TEXT_REVIEWER_TIMEOUT_SECONDS } from "./repo-config.mjs";
import { GREPTILE_STATUS_MARKER } from "./threads.mjs";
import { classifyWorkflow } from "./triggers.mjs";

/**
 * @typedef {import("./github.mjs").CheckItem} CheckItem
 * @typedef {import("./github.mjs").ReviewText} ReviewText
 * @typedef {import("./github.mjs").WorkflowFile} WorkflowFile
 * @typedef {import("./github.mjs").WorkflowRunItem} WorkflowRunItem
 * @typedef {import("./repo-config.mjs").ReviewerRule} ReviewerRule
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
 *   staleHead?: string | undefined,
 * }} ReviewerState
 * @typedef {{ head: string, checks: readonly [CheckItem, ...CheckItem[]] }} StaleCheck
 * @typedef {{
 *   head: string,
 *   baseRef?: string | null | undefined,
 *   checks: readonly CheckItem[],
 *   texts: readonly ReviewText[],
 *   elapsedOnHead?: number | undefined,
 *   isDraft?: boolean | undefined,
 *   required?: readonly string[] | undefined,
 *   staleChecks?: ReadonlyMap<string, StaleCheck> | undefined,
 * }} ReviewerContext
 */

const STALE_CHECK_TIMEOUT_SECONDS = 300;

/** @param {number | undefined} configured */
export const staleCheckCap = (configured) =>
  Math.min(configured ?? STALE_CHECK_TIMEOUT_SECONDS, STALE_CHECK_TIMEOUT_SECONDS);

/** @param {string} sha */
const short = (sha) => sha.slice(0, 7);

/**
 * @param {{ name: string, workflow: string | null }} check
 * @param {ReadonlySet<string>} set
 * @returns {boolean}
 */
export function matchesCheckName(check, set) {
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
  const source = check[CHECK_WORKFLOW_SOURCE];
  const activeSource = active[CHECK_WORKFLOW_SOURCE];
  if (source !== undefined || activeSource !== undefined) {
    return source !== undefined && source === activeSource && check.suite !== active.suite;
  }
  return (
    (check.workflow === null || check.workflow.length === 0) &&
    (active.workflow === null || active.workflow.length === 0) &&
    check.app !== null &&
    check.app.length > 0 &&
    active.app === check.app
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
 * @param {readonly CheckItem[]} checks
 * @param {string} name
 * @param {string | null} baseRef
 * @param {readonly string[]} required
 * @returns {CheckItem[]}
 */
export function matchingVerifiedChecks(checks, name, baseRef, required) {
  const requiredSet = new Set(required);
  return checks.filter(
    (check) =>
      check.unverified !== true &&
      matchesReviewerCheckName(check, name, baseRef) &&
      !(!matchesCheckName(check, requiredSet) && isSupersededReviewerDisposition(check, checks, [name], baseRef)),
  );
}

/**
 * @param {StaleCheck} stale
 * @param {string} head
 * @returns {string}
 */
export function staleCheckText(stale, head) {
  const [representative] = stale.checks;
  return `${representative.detail ?? representative.state} on ${short(stale.head)}, not on ${short(head)}`;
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
 * @param {ReviewerContext} context
 * @returns {ReviewerState}
 */
function checkNotStarted(rule, { head, elapsedOnHead = 0, isDraft = false, staleChecks }) {
  const stale = staleChecks?.get(rule.check);
  if (stale === undefined) {
    return pendingOrTimedOut(rule, `not started on ${short(head)}`, head, elapsedOnHead, isDraft);
  }
  const timeoutSeconds = staleCheckCap(rule.timeoutSeconds);
  return {
    ...pendingOrTimedOut({ ...rule, timeoutSeconds }, staleCheckText(stale, head), head, elapsedOnHead, isDraft),
    staleHead: stale.head,
  };
}

/**
 * @param {Extract<ReviewerRule, { check: string }>} rule
 * @param {ReviewerContext} context
 * @returns {ReviewerState}
 */
function evaluateCheckReviewer(rule, context) {
  const { checks, head, baseRef = null, elapsedOnHead = 0, isDraft = false, required = [] } = context;
  const matching = matchingVerifiedChecks(checks, rule.check, baseRef, required);
  const on = `on ${short(head)}`;
  if (matching.length === 0) {
    return checkNotStarted(rule, context);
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

/** @typedef {{ kind: "excluded" | "status" | "current" | "unbound" | "stale", result: ReviewerState }} TextMatch */

/**
 * @param {import("./repo-config.mjs").TextReviewerRule} rule
 * @param {ReviewText} text
 * @param {string} head
 * @param {number} elapsedOnHead
 * @param {boolean} isDraft
 * @returns {TextMatch | null}
 */
function matchTextReviewerEntry(rule, text, head, elapsedOnHead, isDraft) {
  const isStatus = GREPTILE_STATUS_MARKER.test(text.body);
  if (isStatus && /\bexcluded authors list\b/i.test(text.body)) {
    return { kind: "excluded", result: { name: rule.name, state: "passed", text: "skipped (excluded author)" } };
  }
  const verdict = rule.verdict.exec(text.body)?.[1];
  if (verdict === undefined) {
    return isStatus
      ? { kind: "status", result: pendingOrTimedOut(rule, "review in progress", head, elapsedOnHead, isDraft) }
      : null;
  }
  const commit = rule.commit.exec(text.body)?.[1] ?? text.commit;
  if (commit === null || commit.length === 0) {
    return {
      kind: "unbound",
      result: { name: rule.name, state: "unknown", text: `${verdict}, but its text does not name a commit` },
    };
  }
  if (commit.length < 7 || !head.startsWith(commit)) {
    return {
      kind: "stale",
      result: pendingOrTimedOut(
        rule,
        `${verdict} on ${short(commit)}, not on this commit`,
        head,
        elapsedOnHead,
        isDraft,
      ),
    };
  }
  if (verdict === rule.pass) {
    return { kind: "current", result: { name: rule.name, state: "passed", text: `${verdict} on ${short(head)}` } };
  }
  return {
    kind: "current",
    result: {
      name: rule.name,
      state: "rejected",
      text: `${verdict} on ${short(head)} (needs ${rule.pass})`,
      link: text.link !== null && text.link.length > 0 ? text.link : null,
    },
  };
}

/**
 * @typedef {{
 *   rejected?: ReviewerState | undefined,
 *   passed?: ReviewerState | undefined,
 *   excluded?: ReviewerState | undefined,
 *   status?: ReviewerState | undefined,
 *   unbound?: ReviewerState | undefined,
 *   stale?: ReviewerState | undefined,
 * }} TextGroupSummary
 */

/**
 * @param {TextGroupSummary} group
 * @param {TextMatch} matched
 */
function recordTextMatch(group, matched) {
  if (matched.kind === "current") {
    if (matched.result.state === "rejected") {
      group.rejected ??= matched.result;
    } else {
      group.passed ??= matched.result;
    }
  } else {
    group[matched.kind] ??= matched.result;
  }
}

/** @param {TextGroupSummary} group */
function textGroupFallback(group) {
  // Within one timestamp, explicit progress is actionable, and an unbound
  // score is more informative than a score known to belong to another commit.
  return group.status ?? group.unbound ?? group.stale;
}

/**
 * @param {TextGroupSummary} group
 * @param {ReviewerState | undefined} priorStatus
 * @param {ReviewerState | undefined} priorFallback
 * @returns {ReviewerState | undefined}
 */
function settleTextGroup(group, priorStatus, priorFallback) {
  if (group.rejected !== undefined) {
    return priorStatus ?? group.rejected;
  }
  if (group.passed !== undefined) {
    return priorStatus ?? group.status ?? group.passed;
  }
  if (group.excluded !== undefined && priorFallback === undefined && textGroupFallback(group) === undefined) {
    return group.excluded;
  }
  return;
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
  const author = login(rule.author);
  /** @type {ReviewerState | undefined} */
  let fallback;
  /** @type {ReviewerState | undefined} */
  let status;
  /** @type {string | undefined} */
  let groupAt;
  /** @type {TextGroupSummary} */
  let group = {};
  for (const text of texts) {
    if (text.author !== author) {
      continue;
    }
    const matched = matchTextReviewerEntry(rule, text, head, elapsedOnHead, isDraft);
    if (matched === null) {
      continue;
    }
    if (groupAt !== undefined && text.at !== groupAt) {
      const settled = settleTextGroup(group, status, fallback);
      if (settled !== undefined) {
        return settled;
      }
      status ??= group.status;
      fallback ??= textGroupFallback(group);
      group = {};
    }
    groupAt = text.at;
    recordTextMatch(group, matched);
  }
  return (
    settleTextGroup(group, status, fallback) ??
    fallback ??
    textGroupFallback(group) ??
    pendingOrTimedOut(rule, "no review found", head, elapsedOnHead, isDraft)
  );
}

/**
 * State of each required reviewer on the head commit.
 *
 * `passed` is a sign-off on this commit. `pending` can still change without a
 * new push. `rejected` cannot. `unknown` means the rule could not be evaluated.
 *
 * @param {readonly ReviewerRule[]} rules
 * @param {ReviewerContext} context
 * @returns {ReviewerState[]}
 */
export function reviewerStates(rules, context) {
  const { head, texts, elapsedOnHead = 0, isDraft = false } = context;
  return rules.map((rule) =>
    rule.check !== undefined
      ? evaluateCheckReviewer(rule, context)
      : evaluateTextReviewer(rule, texts, head, elapsedOnHead, isDraft),
  );
}
