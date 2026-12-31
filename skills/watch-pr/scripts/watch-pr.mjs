#!/usr/bin/env node
// Watches pull requests for readiness, merge, or selected checks, then prints a
// short verdict as the last output. See ../SKILL.md for the verdict and exit codes.

import {
  MAX_AUTH_FAILURES,
  MAX_QUERY_FAILURES,
  QueryError,
  createProgressLogger,
  createRateLimitBackoff,
  nextPollAt,
  readTogether,
  runWatcherCli,
} from "./gh-client.mjs";
import { createGitHub } from "./github.mjs";
import { ConfigError, DEFAULT_WATCH_TIMEOUT_SECONDS } from "./repo-config.mjs";
import { actionableThreads, unaddressedIssueComments } from "./threads.mjs";
import {
  EXIT,
  assessReadiness,
  expectedChecks,
  immediateOutcome,
  partitionChecks,
  render,
  reviewerStates,
  stillWaiting,
  verdictFields,
} from "./verdict.mjs";
import { USAGE, UsageError, parseWatchArgsForCli } from "./watch-pr-args.mjs";
import { assessSelectedChecks } from "./watch-pr-check-mode.mjs";
import { watchPullRequests } from "./watch-pr-multi.mjs";
import { createPriorCheckReader } from "./watch-pr-stale-checks.mjs";

/**
 * @typedef {import("./watch-pr-args.mjs").WatchOptions} WatchOptions
 * @typedef {import("./watch-pr-multi.mjs").WatchResult} WatchResult
 * @typedef {import("./watch-pr-multi.mjs").PollStep} PollStep
 * @typedef {import("./watch-pr-multi.mjs").WatchSessionContext} WatchSessionContext
 * @typedef {import("./watch-pr-multi.mjs").WatchSession} WatchSession
 * @typedef {import("./verdict-checks.mjs").ReviewerContext} ReviewerContext
 * @typedef {import("./github.mjs").CheckItem} CheckItem
 * @typedef {import("./github.mjs").DiffIdentity} DiffIdentity
 * @typedef {import("./github.mjs").MergeQueueInfo} MergeQueueInfo
 * @typedef {import("./github.mjs").PrFacts} PrFacts
 * @typedef {import("./github.mjs").WorkflowRunItem} WorkflowRunItem
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {import("./repo-config.mjs").ReviewerRule} ReviewerRule
 * @typedef {import("./threads.mjs").IssueComment} IssueComment
 * @typedef {import("./threads.mjs").ThreadPartition} ThreadPartition
 * @typedef {import("./verdict.mjs").CheckBuckets} CheckBuckets
 * @typedef {import("./verdict.mjs").ExpectedChecks} ExpectedChecks
 * @typedef {import("./verdict.mjs").ReadinessOutcome} ReadinessOutcome
 * @typedef {import("./verdict.mjs").ReviewerState} ReviewerState
 * @typedef {{ kind: "query" | "auth", attemptLimit: number } |
 *   { kind: "primary", notBeforeMs: number } |
 *   { kind: "secondary", notBeforeMs: number, attemptLimit: number }} QueryRetry
 * @typedef {{
 *   pr: PrTarget,
 *   startHead: string | null,
 *   confirmedHead?: string | undefined,
 *   configPath: string,
 *   mergeWithoutApproval: boolean,
 *   reviewerRules: ReviewerRule[],
 *   requiredChecksOnly: boolean,
 *   facts: PrFacts,
 *   waitingForHead?: boolean,
 *   repeatedWaitingHead?: boolean,
 *   ejectedMergeQueue?: (MergeQueueInfo & { prHead: string }) | null,
 *   checks?: CheckItem[],
 *   runs?: WorkflowRunItem[],
 *   buckets?: CheckBuckets,
 *   failedQueueChecks?: CheckItem[],
 *   queueFailure?: import("./verdict-render.mjs").MergeQueueFailure | undefined,
 *   identityChanged?: true,
 *   unexplainedBlock?: true,
 *   threads?: ThreadPartition,
 *   unaddressedComments?: IssueComment[],
 *   expected?: ExpectedChecks,
 *   reviewers?: ReviewerState[],
 *   reviewerContext?: ReviewerContext,
 *   checkOutcome?: ReadinessOutcome,
 * }} ObservationView
 */

/**
 * @param {DiffIdentity} current
 * @param {DiffIdentity} facts
 * @returns {string | null}
 */
function changedCheckScopeReason(current, facts) {
  if (current.state !== facts.state) {
    return "PR state changed during the read";
  }
  if (
    current.headRef !== facts.headRef ||
    current.headRepository?.toLowerCase() !== facts.headRepository?.toLowerCase()
  ) {
    return "PR head scope changed during the read";
  }
  return current.baseRef !== facts.baseRef ? "PR base changed during the read" : null;
}

/**
 * @param {DiffIdentity} current
 * @param {DiffIdentity} facts
 * @returns {string | null}
 */
function changedMergeReadinessReason(current, facts) {
  if (current.isDraft !== facts.isDraft) {
    return "PR draft state changed during the read";
  }
  if (current.mergeable !== facts.mergeable || current.mergeState !== facts.mergeState) {
    return "PR merge state changed during the read";
  }
  if (current.reviewDecision !== facts.reviewDecision) {
    return "PR review decision changed during the read";
  }
  if (current.baseHead !== facts.baseHead || current.baseSnapshot !== facts.baseSnapshot) {
    return "PR base changed during the read";
  }
  // An observed queue entry already prevents READY; position and ETA are not readiness inputs.
  if ((current.mergeQueue === null) !== (facts.mergeQueue === null)) {
    return "PR merge queue changed during the read";
  }
  return null;
}

/**
 * @param {readonly string[]} shas
 * @returns {string[]}
 */
function displayShas(...shas) {
  const short = shas.map((sha) => sha.slice(0, 7));
  return new Set(short).size === shas.length ? short : [...shas];
}

/**
 * @template T
 * @param {Map<string, Promise<T>>} cache
 * @param {string} key
 * @param {() => Promise<T>} read
 * @returns {Promise<T>}
 */
function cachedRead(cache, key, read) {
  const existing = cache.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const pending = read().catch((/** @type {unknown} */ error) => {
    cache.delete(key);
    throw error;
  });
  cache.set(key, pending);
  return pending;
}

/**
 * @param {{
 *   facts: PrFacts,
 *   ejectedMergeQueue: MergeQueueInfo | null,
 *   github: ReturnType<typeof createGitHub>,
 *   pr: PrTarget,
 * }} input
 * @returns {Promise<{ checks: CheckItem[] }>}
 */
function readQueueChecks({ facts, ejectedMergeQueue, github, pr }) {
  const queueHeadToInspect =
    facts.mergeQueue?.state === "UNMERGEABLE" ? facts.mergeQueue.headCommit : (ejectedMergeQueue?.headCommit ?? null);
  return queueHeadToInspect !== null && queueHeadToInspect !== facts.head
    ? github.commitChecks(pr, queueHeadToInspect).catch((/** @type {unknown} */ error) => {
        if (error instanceof QueryError && (error.status === 404 || error.status === 422)) {
          return { checks: [] };
        }
        throw error;
      })
    : Promise.resolve({ checks: [] });
}

/**
 * @param {ObservationView} view
 * @returns {{
 *   facts: PrFacts,
 *   checks: CheckItem[],
 *   buckets: CheckBuckets,
 *   failedQueueChecks: CheckItem[],
 *   ejectedMergeQueue: (MergeQueueInfo & { prHead: string }) | null | undefined,
 *   expected: ExpectedChecks,
 *   reviewers: ReviewerState[],
 *   threads: ThreadPartition,
 *   unaddressedComments: IssueComment[],
 *   mergeWithoutApproval: boolean,
 *   reviewerRules: ReviewerRule[],
 *   requiredChecksOnly: boolean,
 * } | null}
 */
function toOpenView(view) {
  if (
    view.buckets === undefined ||
    view.expected === undefined ||
    view.reviewers === undefined ||
    view.threads === undefined ||
    view.unaddressedComments === undefined ||
    view.checks === undefined ||
    view.failedQueueChecks === undefined
  ) {
    return null;
  }
  return {
    facts: view.facts,
    checks: view.checks,
    buckets: view.buckets,
    failedQueueChecks: view.failedQueueChecks,
    ejectedMergeQueue: view.ejectedMergeQueue,
    expected: view.expected,
    reviewers: view.reviewers,
    threads: view.threads,
    unaddressedComments: view.unaddressedComments,
    mergeWithoutApproval: view.mergeWithoutApproval,
    reviewerRules: view.reviewerRules,
    requiredChecksOnly: view.requiredChecksOnly,
  };
}

/**
 * Preserves an observed queue loss even when another immediate blocker takes precedence.
 * @param {NonNullable<ReturnType<typeof toOpenView>>} view
 * @param {number} exitCode
 * @returns {import("./verdict-render.mjs").MergeQueueFailure | undefined}
 */
function queueFailureFor({ facts, ejectedMergeQueue }, exitCode) {
  if (ejectedMergeQueue) {
    return "ejected";
  }
  if (exitCode === EXIT.failingChecks && facts.mergeQueue?.state === "UNMERGEABLE") {
    return "unmergeable";
  }
  return;
}

/**
 * @param {PrTarget} pr
 * @param {WatchOptions} options
 * @param {WatchSessionContext} context
 * @returns {WatchSession}
 */
function createWatchSession(pr, options, { settingsPath, settings, env, shared, cli, elapsed }) {
  const { interval, sha, requiredChecksOnly, once, selectedChecks, until } = options;
  const checkOnly = selectedChecks.length > 0;
  const workflowRefs = !requiredChecksOnly && !checkOnly;
  const timeout = options.timeout ?? settings.timeoutSeconds ?? DEFAULT_WATCH_TIMEOUT_SECONDS;
  const deadline = once || timeout === 0 ? Infinity : timeout;
  const { executable, source } = cli;
  const github = createGitHub(shared.client);
  const priorChecks = createPriorCheckReader(github, pr, shared.priorChecks, elapsed);
  const reviewerChecks = settings.reviewers.flatMap((rule) => (rule.check !== undefined ? [rule.check] : []));
  const optionalChecks = settings.optionalChecks;
  const textReviewerRules = settings.reviewers.filter((rule) => rule.check === undefined);
  const needsTexts = textReviewerRules.length > 0;
  /** @type {Map<string, Promise<import("./github.mjs").WorkflowFile[] | null>>} */
  const workflowFiles = new Map();
  /** @type {Map<string, Promise<{ canInferPr: boolean, tree?: string } | null>>} */
  const comparisons = new Map();
  /** @type {Map<string, Promise<string[]>>} */
  const requiredChecks = new Map();
  /** @type {Map<string, Promise<import("./github.mjs").PullRequestFilesResult | null>>} */
  const prChangedFiles = new Map();
  /** @type {string | undefined} */
  let currentHead;
  let headFirstSeenAt = 0;
  /** @type {{ view: ObservationView, waiting: string[], expectedHead?: string | undefined } | null} */
  let lastWaiting = null;
  /** @type {{ head: string, state: "OPEN", merge: { mergeQueue: MergeQueueInfo } } | undefined} */
  let queueEvidence;
  /** @type {{ startHead: string | null, initialObservedHead: string | null, supersededShaMove: { from: string, to: string } | null, activeMergeQueue: (MergeQueueInfo & { prHead: string }) | null, headReached: boolean, checkedMissingCommit: boolean }} */
  const tracker = {
    startHead: null,
    initialObservedHead: null,
    supersededShaMove: null,
    activeMergeQueue: null,
    headReached: sha === undefined,
    checkedMissingCommit: false,
  };
  const remaining = () => (timeout > 0 ? Math.max(0, timeout - elapsed()) : Infinity);
  const timedOut = () => remaining() === 0;

  /** @param {string} head @param {PrFacts["forcePushes"][number]} [forcePush] */
  function observeHead(head, forcePush) {
    priorChecks.observe(head, forcePush);
    if (currentHead !== head) {
      currentHead = head;
      headFirstSeenAt = elapsed();
    }
  }

  /**
   * @param {string} head
   * @returns {{ kind: "reached" } | { kind: "waiting" } | { kind: "superseded", from: string }}
   */
  function targetHeadTransition(head) {
    if (tracker.headReached || sha === undefined || head.startsWith(sha)) {
      return { kind: "reached" };
    }
    const from = tracker.initialObservedHead;
    return from === null || head === from ? { kind: "waiting" } : { kind: "superseded", from };
  }

  /**
   * @param {PrFacts} facts
   * @param {ObservationView} view
   * @returns {ObservationView | null}
   */
  function checkTargetHead(facts, view) {
    const transition = targetHeadTransition(facts.head);
    if (transition.kind === "waiting") {
      const repeatedWaitingHead = tracker.initialObservedHead !== null;
      tracker.initialObservedHead ??= facts.head;
      return { ...view, waitingForHead: true, repeatedWaitingHead };
    }
    tracker.headReached = true;
    if (transition.kind === "superseded") {
      tracker.supersededShaMove = { from: transition.from, to: facts.head };
      tracker.startHead ??= transition.from;
    }
    return null;
  }

  /** @returns {Promise<ObservationView>} */
  async function observe() {
    const startedAt = elapsed();
    const facts = await github.pullRequest(pr, { workflowRefs, checkOnly, onIdentity: recordQueueMembership });
    observeHead(facts.head, facts.forcePushes[0]);
    /** @type {ObservationView} */
    const view = {
      pr,
      startHead: tracker.startHead,
      configPath: settingsPath,
      mergeWithoutApproval: settings.mergeWithoutApproval,
      reviewerRules: settings.reviewers,
      requiredChecksOnly,
      facts,
    };
    if (facts.state !== "OPEN") {
      return view;
    }
    const waitingView = checkTargetHead(facts, view);
    if (waitingView !== null) {
      return waitingView;
    }
    tracker.startHead ??= facts.head;
    view.startHead = tracker.startHead;
    if (checkOnly) {
      view.checkOutcome = await observeSelectedChecks(facts);
      return view;
    }
    return observeMergeReadiness(view, startedAt);
  }

  /** @param {PrFacts} facts @returns {Promise<ReadinessOutcome>} */
  async function observeSelectedChecks(facts) {
    const [{ scopedChecks: checks }, required] = await readTogether([
      github.commitChecks(pr, facts.head, facts),
      cachedRead(requiredChecks, facts.baseRef, () => github.requiredChecks(pr, facts.baseRef)),
    ]);
    priorChecks.rememberWorkflows(facts, checks);
    const names = selectedChecks;
    const input = { facts, checks, names, required, reviewers: settings.reviewers };
    const current = assessSelectedChecks({ ...input, stale: new Map() });
    if (current.kind !== "waiting") {
      return current;
    }
    const stale = await priorChecks.find(facts, checks, names, required);
    return assessSelectedChecks({ ...input, stale });
  }

  /** @param {DiffIdentity} facts */
  function recordQueueMembership({ head, state, mergeQueue }) {
    if (checkOnly || state !== "OPEN" || mergeQueue === null || targetHeadTransition(head).kind === "waiting") {
      return null;
    }
    tracker.activeMergeQueue = { ...mergeQueue, prHead: head };
    queueEvidence = { head, state, merge: { mergeQueue } };
    return mergeQueue;
  }

  /** @param {ObservationView} view @param {number} startedAt @returns {Promise<ObservationView>} */
  async function observeMergeReadiness(view, startedAt) {
    const { facts } = view;
    const now = elapsed();
    // Keep the pre-deadline reviewer state if the PR read itself crossed the watch deadline.
    const asOf = now < deadline ? now : startedAt;
    const elapsedOnHead = Math.max(0, asOf - headFirstSeenAt);
    const ejectedMergeQueue =
      facts.mergeQueue === null && tracker.activeMergeQueue?.prHead === facts.head ? tracker.activeMergeQueue : null;
    view.ejectedMergeQueue = ejectedMergeQueue;
    const [commitCheckResult, required, texts, queueCheckResult] = await readTogether([
      github.commitChecks(pr, facts.head, facts),
      cachedRead(requiredChecks, facts.baseRef, () => github.requiredChecks(pr, facts.baseRef)),
      needsTexts ? github.reviewTexts(pr, facts) : Promise.resolve([]),
      readQueueChecks({ facts, ejectedMergeQueue, github, pr }),
    ]);
    const { checks, scopedChecks, runs } = commitCheckResult;
    priorChecks.rememberWorkflows(facts, scopedChecks);
    view.checks = checks;
    view.runs = runs;
    view.buckets = partitionChecks(checks, {
      required,
      reviewerChecks,
      optionalChecks,
      baseRef: facts.baseRef,
      requiredChecksOnly,
    });
    view.failedQueueChecks = queueCheckResult.checks.filter(
      (check) => check.state === "failed" && check.detail !== "cancelled",
    );
    view.threads = actionableThreads(facts.allThreads, { prAuthor: facts.author });
    view.unaddressedComments = unaddressedIssueComments(facts.issueComments, {
      prAuthor: facts.author,
      textReviewerRules,
    });
    view.expected = expectedChecks({ files: [], required, checks });
    view.reviewerContext = {
      head: facts.head,
      baseRef: facts.baseRef,
      checks: scopedChecks,
      texts,
      elapsedOnHead,
      isDraft: facts.isDraft,
      required,
    };
    view.reviewers = reviewerStates(settings.reviewers, view.reviewerContext);
    return view;
  }

  /**
   * @param {DiffIdentity} facts
   * @returns {boolean}
   */
  function hasWorkflowSource(facts) {
    const hasMerge = facts.mergeHead !== null && facts.mergeHead !== undefined;
    const hasStale = facts.staleMerge !== null && facts.staleMerge !== undefined;
    return (hasMerge || hasStale) && facts.defaultHead !== null && facts.defaultHead !== undefined;
  }

  /**
   * @param {PrFacts} facts
   * @param {boolean} canInferPr
   * @param {string | undefined} tree
   * @returns {string}
   */
  function workflowSourceKey(facts, canInferPr, tree) {
    const baseKey = facts.mergeHead ?? `${facts.head}:${facts.baseHead ?? ""}:${tree ?? ""}:${facts.staleMerge ?? ""}`;
    return `${baseKey}:${facts.defaultHead ?? ""}:${String(canInferPr)}`;
  }

  /**
   * @param {ObservationView} view
   */
  async function loadWorkflowFiles(view) {
    const { facts } = view;
    await github.resolveWorkflowRefs(pr, facts);
    if (!hasWorkflowSource(facts)) {
      return null;
    }
    const hasMerge = facts.mergeHead !== null && facts.mergeHead !== undefined;
    const comparison =
      facts.mergeState === "BEHIND"
        ? null
        : await cachedRead(
            comparisons,
            `${facts.baseHead ?? ""}...${facts.head}:${facts.baseSnapshot ?? ""}:${facts.staleBase ?? ""}`,
            () => github.workflowComparison(pr, facts),
          );
    const canInferPr = comparison?.canInferPr ?? false;
    const tree = comparison?.tree;
    if (!hasMerge && tree === undefined) {
      return null;
    }
    const files = await cachedRead(workflowFiles, workflowSourceKey(facts, canInferPr, tree), () =>
      github.workflowFiles(pr, { ...facts, canInferPr, tree, url: facts.url }),
    );
    if (files && !hasMerge && tree !== undefined) {
      facts.workflowTree = tree;
    }
    return files;
  }

  /** @param {ObservationView} view */
  async function discoverWorkflows(view) {
    const { facts, checks = [], runs = [], expected: prevExpected } = view;
    const files = await loadWorkflowFiles(view);
    if (!files) {
      return;
    }
    const inputs = {
      files,
      baseRef: facts.baseRef,
      prNumber: pr.number,
      runs,
      required: prevExpected?.required ?? [],
      checks,
    };
    let nextExpected = expectedChecks(inputs);
    if (nextExpected.needsPathProof) {
      const diffKey = `${facts.baseRef}\0${facts.baseHead ?? ""}\0${facts.baseSnapshot ?? ""}\0${facts.head}\0${String(facts.changedFilesCount)}`;
      let diff = null;
      try {
        diff = await cachedRead(prChangedFiles, diffKey, () => github.pullRequestFiles(pr, facts));
      } catch (error) {
        if (!(error instanceof QueryError && (error.notFound || error.status === 404))) {
          throw error;
        }
      }
      if (diff !== null) {
        nextExpected = expectedChecks(inputs, diff);
      }
    }
    if (nextExpected.missingWorkflows.length > 0) {
      const disabled = await github.disabledWorkflowPaths(pr);
      const excluded = new Set(
        nextExpected.missingWorkflows.filter((name) => disabled.has(`.github/workflows/${name}`)),
      );
      nextExpected.missingWorkflows = nextExpected.missingWorkflows.filter((name) => !excluded.has(name));
      nextExpected.workflows = nextExpected.workflows.filter((name) => !excluded.has(name));
    }
    view.expected = nextExpected;
  }

  const logPrefix = options.prs.length > 1 ? `${pr.owner}/${pr.repo}#${pr.number}: ` : "";
  /** @param {string} text */
  const log = (text) => {
    if (!options.json) {
      process.stdout.write(`${new Date().toISOString()} ${logPrefix}${text}\n`);
    }
  };
  const logProgress = createProgressLogger(log, elapsed);
  /**
   * @param {number} exitCode
   * @param {string} reason
   * @param {boolean} [nonRetryable]
   * @param {QueryRetry} [queryRetry]
   * @returns {WatchResult}
   */
  function queryBlocked(exitCode, reason, nonRetryable = false, queryRetry) {
    const envHost = (env["GH_HOST"] ?? "").trim();
    const host = pr.host ?? (envHost.length > 0 ? envHost : "github.com");
    const url = `https://${host}/${pr.owner}/${pr.repo}/pull/${pr.number}`;
    const verdict = `BLOCKED: ${reason}`;
    return {
      fields: {
        kind: "blocked",
        exitCode,
        reason,
        verdict,
        pr: url,
        githubCli: { executable, source },
        ...(exitCode === EXIT.queryFailed && nonRetryable ? { retryable: false } : {}),
        ...(once && options.json && queryRetry !== undefined ? { queryRetry } : {}),
        ...(exitCode === EXIT.queryFailed && options.json ? queueEvidence : undefined),
      },
      text: `${verdict}\npr: ${url}\ngithub cli: ${executable} (${source})\n`,
    };
  }
  /**
   * @param {ObservationView} view
   * @returns {Promise<ReadinessOutcome>}
   */
  async function confirmReadyIdentity(view) {
    const current = await github.diffIdentity(pr, { workflowRefs, mergeReadiness: !checkOnly });
    const confirmedQueue = recordQueueMembership(current);
    observeHead(current.head);
    if (current.head !== view.facts.head) {
      if (once || timedOut()) {
        view.confirmedHead = current.head;
      }
      return { kind: "waiting", waiting: ["PR head changed during the read"] };
    }
    const identityReason =
      changedCheckScopeReason(current, view.facts) ??
      (checkOnly ? null : changedMergeReadinessReason(current, view.facts));
    if (confirmedQueue !== null) {
      view.facts.mergeQueue = confirmedQueue;
    }
    if (identityReason !== null) {
      return { kind: "waiting", waiting: [identityReason] };
    }
    if (workflowRefs) {
      if (current.defaultHead !== view.facts.defaultHead) {
        return { kind: "waiting", waiting: ["workflow revision changed during the read"] };
      }
      await github.resolveWorkflowRefs(pr, current);
      if (
        current.mergeHead !== view.facts.mergeHead ||
        (view.facts.workflowTree !== undefined && current.staleMerge !== view.facts.staleMerge)
      ) {
        return { kind: "waiting", waiting: ["workflow revision changed during the read"] };
      }
    }
    return { kind: "ready", exitCode: EXIT.ready };
  }

  /**
   * A read can overrun both deadlines. Refresh the timed reviewer verdict only when its cap wins.
   * @param {ReadinessOutcome} outcome
   */
  function elapsedAfterReviewerDeadline(outcome) {
    if (once || outcome.kind !== "waiting" || outcome.staleCheckTimeoutSeconds === undefined) {
      return null;
    }
    const now = elapsed();
    const reviewerDeadline = headFirstSeenAt + outcome.staleCheckTimeoutSeconds;
    return reviewerDeadline < deadline && reviewerDeadline <= now ? now - headFirstSeenAt : null;
  }

  /**
   * @param {ObservationView} view
   * @returns {Promise<ReadinessOutcome>}
   */
  async function evaluateObservation(view) {
    if (view.checkOutcome !== undefined) {
      return view.checkOutcome;
    }
    const openView = toOpenView(view);
    if (openView === null) {
      return view.facts.state === "MERGED"
        ? { kind: "merged", exitCode: EXIT.ready }
        : { kind: "blocked", exitCode: EXIT.mergeGate, reason: "pull request is closed without a merge" };
    }
    const immediate = immediateOutcome(openView);
    if (immediate !== null) {
      view.queueFailure = queueFailureFor(openView, immediate.exitCode);
      return immediate;
    }
    if (workflowRefs) {
      await discoverWorkflows(view);
      if (view.expected !== undefined) {
        openView.expected = view.expected;
      }
    }
    const context = view.reviewerContext;
    const staleChecks =
      context === undefined
        ? undefined
        : await priorChecks.find(view.facts, context.checks, reviewerChecks, context.required ?? []);
    if (context !== undefined && staleChecks !== undefined && staleChecks.size > 0) {
      view.reviewers = reviewerStates(settings.reviewers, { ...context, staleChecks });
      openView.reviewers = view.reviewers;
    }
    const readinessOptions = {
      firstLook: !once && !seen.has(view.facts.head),
      reportFirstLook: once,
      staleChecks,
    };
    const outcome = assessReadiness(openView, readinessOptions);
    const elapsedOnHead = elapsedAfterReviewerDeadline(outcome);
    if (context === undefined || elapsedOnHead === null) {
      return outcome;
    }
    view.reviewers = reviewerStates(settings.reviewers, { ...context, staleChecks, elapsedOnHead });
    openView.reviewers = view.reviewers;
    return assessReadiness(openView, readinessOptions);
  }

  /**
   * @param {ObservationView} view
   * @param {string} requestedSha
   * @returns {Promise<WatchResult | null>}
   */
  async function handleWaitingForHead(view, requestedSha) {
    const [requested = requestedSha, current = view.facts.head] = displayShas(requestedSha, view.facts.head);
    const reason = `the head to reach ${requested}: now ${current}`;
    let outcome =
      once || timedOut() ? stillWaiting([reason], once ? "not ready" : `timed out after ${timeout} s`) : null;
    if (
      outcome === null &&
      view.repeatedWaitingHead === true &&
      !tracker.checkedMissingCommit &&
      requestedSha.length === 40 &&
      requestedSha.startsWith(view.facts.head.slice(0, 7))
    ) {
      const exists = await github.commitExists(pr, requestedSha);
      tracker.checkedMissingCommit = true;
      if (!exists) {
        outcome = {
          kind: "blocked",
          exitCode: EXIT.timeout,
          reason: `--sha ${requestedSha} does not exist on GitHub; PR head is ${view.facts.head} (pass --sha HEAD or a git-provided commit ID)`,
        };
      }
    }
    if (outcome !== null) {
      const fields = { ...verdictFields(view, outcome), expectedHead: requestedSha };
      return { fields, text: `${fields.verdict}\npr: ${fields.pr}\n` };
    }
    lastWaiting = { view, waiting: [reason], expectedHead: requestedSha };
    logProgress(`waiting for ${reason}`);
    return null;
  }

  /**
   * @param {ObservationView} view
   * @param {import("./verdict-render.mjs").SettledOutcome} outcome
   * @param {number} [staleCap]
   * @returns {{ done: true, result: WatchResult }}
   */
  function settleOutcome(view, outcome, staleCap) {
    const fields = verdictFields(view, outcome);
    if (once && options.json && view.facts.state === "OPEN" && staleCap !== undefined) {
      fields.staleCheckTimeoutSeconds = staleCap;
    }
    return { done: true, result: { fields, text: render(fields, view) } };
  }

  /** @param {ObservationView} view @param {string} reason @returns {PollStep} */
  function recheckMergeBlock(view, reason) {
    const head = view.facts.head;
    const wake = nextPollAt(elapsed(), interval);
    if (once || wake >= deadline || mergeBlockRechecks.has(head)) {
      if (options.json) {
        view.unexplainedBlock = true;
      }
      return settleOutcome(view, { kind: "unknown", exitCode: EXIT.unknown, reason });
    }
    mergeBlockRechecks.add(head);
    const waiting = "GitHub to refresh its merge state";
    lastWaiting = { view, waiting: [waiting] };
    logProgress(`waiting on ${head.slice(0, 7)}: ${waiting}`);
    return { done: false, wake };
  }

  /**
   * @param {ObservationView} view
   * @param {ReadinessOutcome} outcome
   * @returns {{ done: true, result: WatchResult } | { done: false, wake: number }}
   */
  function finalizeOutcome(view, outcome) {
    // A failed poll must not clear previously observed membership.
    if (tracker.activeMergeQueue !== null && tracker.activeMergeQueue.prHead !== view.facts.head) {
      tracker.activeMergeQueue = null;
    }
    if (outcome.kind === "unexplainedMergeBlock") {
      return recheckMergeBlock(view, outcome.reason);
    }
    if (outcome.kind !== "waiting") {
      return settleOutcome(view, outcome);
    }
    const cap = outcome.staleCheckTimeoutSeconds;
    const capDeadline = cap === undefined ? Infinity : headFirstSeenAt + cap;
    const selectedStaleDeadline = checkOnly ? capDeadline : Infinity;
    if (once || (timedOut() && deadline <= selectedStaleDeadline)) {
      const why = once ? "not ready" : `timed out after ${timeout} s`;
      return settleOutcome(view, stillWaiting(outcome.waiting, why), cap);
    }
    if (cap !== undefined && elapsed() >= selectedStaleDeadline) {
      return settleOutcome(view, {
        kind: "unknown",
        exitCode: EXIT.unknown,
        reason: `timed out after ${cap} s; waiting for: ${outcome.waiting.join("; ")}`,
      });
    }
    lastWaiting = { view, waiting: outcome.waiting };
    logProgress(`waiting on ${view.facts.head.slice(0, 7)}: ${outcome.waiting.join("; ")}`);
    return { done: false, wake: Math.min(nextPollAt(elapsed(), interval), capDeadline) };
  }

  /**
   * @returns {Promise<PollStep>}
   */
  async function runOnePoll() {
    const view = await observe();
    if (tracker.supersededShaMove !== null && sha !== undefined) {
      const move = tracker.supersededShaMove;
      const [from = "", to = "", requested = sha] = displayShas(move.from, move.to, sha);
      tracker.supersededShaMove = null;
      logProgress(`head moved from ${from} to ${to} while waiting for ${requested}; following ${to}`);
    }
    if (view.waitingForHead === true && sha !== undefined) {
      const result = await handleWaitingForHead(view, sha);
      if (result !== null) {
        return { done: true, result };
      }
      return { done: false, wake: nextPollAt(elapsed(), interval) };
    }
    let outcome = await evaluateObservation(view);
    if (outcome.kind === "ready") {
      outcome = await confirmReadyIdentity(view);
      if (retryChangedHead(outcome)) {
        return { done: false, wake: elapsed() };
      }
      if (outcome.kind === "waiting") {
        view.identityChanged = true;
      }
    }
    seen.add(view.facts.head);
    if (outcome.kind === "ready" && until === "merged") {
      outcome = { kind: "waiting", waiting: ["ready, waiting for merge"] };
    }
    return finalizeOutcome(view, outcome);
  }

  /** @param {ReadinessOutcome} outcome */
  function retryChangedHead(outcome) {
    return (
      outcome.kind === "waiting" && outcome.waiting[0] === "PR head changed during the read" && !once && !timedOut()
    );
  }

  const backoff = createRateLimitBackoff({ interval, maxFailures: MAX_QUERY_FAILURES });
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Set<string>} */
  const mergeBlockRechecks = new Set();
  /** @type {string | undefined} */
  let lastQueryError;
  /**
   * @param {QueryError} error
   * @param {import("./gh-client.mjs").RateLimitInfo} limit
   * @param {number} startedAt
   * @param {boolean} expired
   * @returns {PollStep}
   */
  function handleRateLimit(error, limit, startedAt, expired) {
    const now = elapsed();
    const decision = shared.onRateLimit(error, limit, startedAt);
    const { description } = decision;
    if (expired && !once) {
      return { done: true, result: queryBlocked(EXIT.timeout, `timed out after ${timeout} s; ${description}`) };
    }
    if (decision.action === "abort") {
      /** @type {QueryRetry | undefined} */
      let retry;
      if (decision.retryAtMs !== undefined) {
        retry =
          limit.kind === "secondary"
            ? { kind: "secondary", notBeforeMs: decision.retryAtMs, attemptLimit: MAX_QUERY_FAILURES }
            : { kind: "primary", notBeforeMs: decision.retryAtMs };
      }
      return { done: true, result: queryBlocked(EXIT[decision.kind], decision.message, false, retry) };
    }
    lastQueryError = description;
    const waitSeconds = Math.max(0, shared.notBefore - now);
    log(
      `${description}; ${waitSeconds >= remaining() ? "waiting for the watch timeout" : `next poll in ${Math.ceil(waitSeconds)} s`}`,
    );
    return { done: false, wake: shared.notBefore };
  }

  /** @param {unknown} error @param {number} startedAt @returns {PollStep} */
  function handlePollError(error, startedAt) {
    if (!(error instanceof QueryError)) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    const state = { once, timedOut: timedOut(), timeout };
    if (error.rateLimit !== undefined) {
      return handleRateLimit(error, error.rateLimit, startedAt, state.timedOut);
    }
    const decision = backoff.onFailure(error, state);
    if (decision.action === "abort") {
      /** @type {QueryRetry | undefined} */
      const retry = error.retryable
        ? {
            kind: error.authError ? "auth" : "query",
            attemptLimit: error.authError ? MAX_AUTH_FAILURES : MAX_QUERY_FAILURES,
          }
        : undefined;
      return { done: true, result: queryBlocked(EXIT[decision.kind], decision.message, !error.retryable, retry) };
    }
    log(`retry ${decision.failures}/${decision.maxFailures}: ${error.message}`);
    lastQueryError = `GitHub query failed: ${error.message}`;
    return { done: false, wake: nextPollAt(elapsed(), interval) };
  }

  return {
    shared,
    deadline,
    async poll() {
      const startedAt = elapsed();
      queueEvidence = undefined;
      try {
        const step = await runOnePoll();
        lastQueryError = undefined;
        backoff.reset();
        if (shared.rateLimit !== undefined && startedAt >= shared.notBefore) {
          shared.rateBackoff.reset();
          shared.rateLimit = undefined;
        }
        return step;
      } catch (error) {
        return handlePollError(error, startedAt);
      }
    },
    onTimeout() {
      const label = `timed out after ${timeout} s`;
      const failure = lastQueryError ?? (shared.notBefore > elapsed() ? shared.rateLimit?.description : undefined);
      if (failure !== undefined) {
        return queryBlocked(EXIT.timeout, `${label}; ${failure}`);
      }
      const waiting = lastWaiting;
      if (waiting === null) {
        return queryBlocked(EXIT.timeout, `${label}; waiting for a GitHub observation`);
      }
      const outcome = stillWaiting(waiting.waiting, label);
      const fields = {
        ...verdictFields(waiting.view, outcome),
        ...(waiting.expectedHead !== undefined ? { expectedHead: waiting.expectedHead } : {}),
      };
      const text =
        waiting.expectedHead !== undefined ? `${fields.verdict}\npr: ${fields.pr}\n` : render(fields, waiting.view);
      return { fields, text };
    },
  };
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>}
 */
export async function runWatchPr(argv, env = process.env) {
  try {
    const options = await parseWatchArgsForCli(argv, env);
    if (options === null) {
      process.stdout.write(USAGE);
      return 0;
    }
    return await watchPullRequests(options, env, createWatchSession);
  } catch (error) {
    if (!(error instanceof UsageError) && !(error instanceof ConfigError)) {
      throw error;
    }
    process.stderr.write(`watch-pr: ${error.message}\n${error instanceof UsageError ? USAGE : ""}`);
    return EXIT.usage;
  }
}

if (import.meta.main) {
  process.exitCode = await runWatcherCli(() => runWatchPr(process.argv.slice(2), process.env));
}
