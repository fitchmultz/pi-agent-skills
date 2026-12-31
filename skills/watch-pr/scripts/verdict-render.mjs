// Bounded verdict block layout and human-readable PR verdict rendering
// shared by `verdict.mjs` and `watch-run-assess.mjs`.

import { clip, formatVerdictComment, formatVerdictThread } from "./threads.mjs";

/**
 * @typedef {import("./github.mjs").CheckItem} CheckItem
 * @typedef {import("./github.mjs").MergeQueueInfo} MergeQueueInfo
 * @typedef {import("./github.mjs").PrFacts} PrFacts
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {import("./threads.mjs").IssueComment} IssueComment
 * @typedef {import("./threads.mjs").ThreadPartition} ThreadPartition
 * @typedef {import("./verdict-checks.mjs").CheckBuckets} CheckBuckets
 * @typedef {import("./verdict-checks.mjs").ExpectedChecks} ExpectedChecks
 * @typedef {import("./verdict-checks.mjs").ReviewerState} ReviewerState
 * @typedef {{ kind: "merged", exitCode: number }
 *   | { kind: "ready", exitCode: number }
 *   | { kind: "blocked", exitCode: number, reason: string, needsInitialCheckRecheck?: true }
 *   | { kind: "unknown", exitCode: number, reason: string, needsInitialCheckRecheck?: true }} SettledOutcome
 * @typedef {{ items: string[], before: string[], more: string }} BlockPart
 * @typedef {"ejected" | "unmergeable"} MergeQueueFailure
 * @typedef {{
 *   mergeable: string,
 *   mergeState: string,
 *   reviewDecision: string | null,
 *   isDraft: boolean,
 *   baseRef: string,
 *   mergeWithoutApproval: boolean,
 *   mergeQueue?: MergeQueueInfo | undefined,
 *   queueFailure?: MergeQueueFailure | undefined,
 *   queueChecksFailed?: boolean,
 *   unexplainedBlock?: true,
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
 *   identityChanged?: true,
 *   staleCheckTimeoutSeconds?: number | undefined,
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
 * @param {Pick<ExpectedChecks, "missingWorkflows" | "missingRequired">} expected
 * @param {{ requiredChecksOnly?: boolean | undefined }} [options]
 * @returns {string}
 */
export function missingText({ missingWorkflows, missingRequired }, { requiredChecksOnly = false } = {}) {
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
 * @param {MergeQueueFailure | undefined} queueFailure
 * @param {boolean} queueChecksFailed
 */
function queueFailureFields(queueFailure, queueChecksFailed) {
  if (queueFailure === undefined) {
    return {};
  }
  return queueFailure === "ejected" ? { queueFailure, queueChecksFailed } : { queueFailure };
}

/**
 * @param {{
 *   facts: PrFacts,
 *   startHead: string | null,
 *   confirmedHead?: string | null | undefined,
 *   identityChanged?: true,
 *   buckets?: CheckBuckets | undefined,
 *   failedQueueChecks?: readonly CheckItem[] | undefined,
 *   queueFailure?: MergeQueueFailure | undefined,
 *   unexplainedBlock?: true,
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
    identityChanged,
    buckets,
    failedQueueChecks = [],
    queueFailure,
    unexplainedBlock,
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
  const identity = {
    ...outcome,
    verdict: headline(outcome),
    pr: facts.url,
    head: facts.head,
    state: facts.state,
    ...(identityChanged === true ? { identityChanged } : {}),
  };
  if (facts.state === "MERGED") {
    return { ...identity, mergedAt: facts.mergedAt, mergeCommit: facts.mergeCommit };
  }
  if (facts.state !== "OPEN" || startHead === null || buckets === undefined) {
    return confirmedHead === null ? identity : { ...identity, confirmedHead };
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
      ...queueFailureFields(queueFailure, failedQueueChecks.length > 0),
      ...(unexplainedBlock === true ? { unexplainedBlock } : {}),
    },
  };
  return openOptionalFields(base, { confirmedHead, expected, reviewers, threads, unaddressedComments });
}

/**
 * @param {string} state
 * @param {string} head
 * @param {string | null | undefined} mergedAt
 * @param {string | null | undefined} mergeCommit
 * @param {string | undefined} confirmedHead
 * @returns {string}
 */
function compactCommitLine(state, head, mergedAt, mergeCommit, confirmedHead) {
  if (state === "OPEN" && confirmedHead !== undefined && confirmedHead !== head) {
    return openCommitLine(head, head, confirmedHead);
  }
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
    top.push(compactCommitLine(state, head, mergedAt, mergeCommit, confirmedHead));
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
