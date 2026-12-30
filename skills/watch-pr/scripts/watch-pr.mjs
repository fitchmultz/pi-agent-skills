#!/usr/bin/env node
// Waits until one pull request is ready to merge or blocked, then prints a
// short verdict as the last output. See ../SKILL.md for the verdict and exit codes.

import { parseArgs } from "node:util";
import {
  MAX_QUERY_FAILURES,
  POLL_INTERVAL_HELP,
  QueryError,
  clampInterval,
  createGhClient,
  createProgressLogger,
  createRateLimitBackoff,
  nextPollAt,
  readTogether,
  waitUntilElapsed,
} from "./gh-client.mjs";
import { createGitHub } from "./github.mjs";
import {
  ConfigError,
  DEFAULT_WATCH_TIMEOUT_SECONDS,
  configPath,
  loadConfig,
  parsePrTarget,
  parseSeconds,
  resolveGitHubCli,
  resolveHeadCommit,
  settingsFor,
} from "./repo-config.mjs";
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

/**
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {import("./github.mjs").CheckItem} CheckItem
 * @typedef {import("./github.mjs").DiffIdentity} DiffIdentity
 * @typedef {import("./github.mjs").MergeQueueInfo} MergeQueueInfo
 * @typedef {import("./github.mjs").PrFacts} PrFacts
 * @typedef {import("./github.mjs").WorkflowRunItem} WorkflowRunItem
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {import("./repo-config.mjs").RepoSettings} RepoSettings
 * @typedef {import("./repo-config.mjs").ReviewerRule} ReviewerRule
 * @typedef {import("./threads.mjs").IssueComment} IssueComment
 * @typedef {import("./threads.mjs").ThreadPartition} ThreadPartition
 * @typedef {import("./verdict.mjs").CheckBuckets} CheckBuckets
 * @typedef {import("./verdict.mjs").ExpectedChecks} ExpectedChecks
 * @typedef {import("./verdict.mjs").ReadinessOutcome} ReadinessOutcome
 * @typedef {import("./verdict.mjs").ReviewerState} ReviewerState
 * @typedef {import("./verdict.mjs").VerdictFields} VerdictFields
 * @typedef {{
 *   prs: PrTarget[],
 *   timeout: number | null,
 *   interval: number | undefined,
 *   sha: string | undefined,
 *   requiredChecksOnly: boolean,
 *   once: boolean,
 *   json: boolean,
 * }} WatchOptions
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
 *   threads?: ThreadPartition,
 *   unaddressedComments?: IssueComment[],
 *   expected?: ExpectedChecks,
 *   reviewers?: ReviewerState[],
 * }} ObservationView
 * @typedef {{
 *   fields: Record<string, unknown> & { exitCode: number, verdict: string, pr: string, head?: string, expectedHead?: string },
 *   text: string,
 * }} WatchResult
 */

const USAGE = `Usage: watch-pr.mjs <number|url> [--repo OWNER/NAME] [--timeout SECONDS] [--interval SECONDS] [--sha SHA|HEAD] [--required-checks-only] [--once]
       watch-pr.mjs --once [--json] <number|url> [<number|url> ...]

Waits until the pull request is ready to merge or blocked. The last output is the verdict.

  <number|url>            pull request number or URL (also --pr NUMBER)
  --repo                  OWNER/NAME; default: the origin remote (also --owner OWNER --repo NAME)
  --timeout               give up after this many seconds; defaults to configured timeoutSeconds
                          or ${DEFAULT_WATCH_TIMEOUT_SECONDS}, 0 waits without limit
  --interval              ${POLL_INTERVAL_HELP}
  --sha                   evaluate only once the pull request head is this commit (HEAD, or 7 to 40 hex digits)
  --required-checks-only  treat non-required checks as optional when pending or cancelled
                          (requires branch protection or rulesets to declare required checks)
  --once                  print the current verdict and exit; multiple PRs print one line each
  --json                  with --once, print a verdict object (array for multiple PRs)
  -h, --help              show this help and exit

Exit: 0 ready or merged, 2 merge conflicts, 3 unresolved or re-surfaced review threads or unaddressed PR comments,
4 failed checks, 5 still waiting (timeout, --once, or --sha not reached / absent on GitHub), 6 draft,
closed, changes requested, approval required or behind base, 7 GitHub query failed, 8 a required
reviewer did not sign off, 9 unknown, 64 usage.
`;

class UsageError extends Error {}

/**
 * @param {DiffIdentity} current
 * @param {PrFacts} facts
 * @returns {string | null}
 */
function changedIdentityReason(current, facts) {
  if (current.state !== facts.state) {
    return "PR state changed during the read";
  }
  if (current.isDraft !== facts.isDraft) {
    return "PR draft state changed during the read";
  }
  if (current.mergeState !== facts.mergeState) {
    return "PR merge state changed during the read";
  }
  if (current.reviewDecision !== undefined && current.reviewDecision !== facts.reviewDecision) {
    return "PR review decision changed during the read";
  }
  if (
    current.baseRef !== facts.baseRef ||
    current.baseHead !== facts.baseHead ||
    current.baseSnapshot !== facts.baseSnapshot
  ) {
    return "PR base changed during the read";
  }
  return null;
}

/**
 * @param {readonly string[]} argv
 */
function parseWatchArgs(argv) {
  try {
    return parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        repo: { type: "string" },
        owner: { type: "string" },
        pr: { type: "string" },
        timeout: { type: "string" },
        interval: { type: "string" },
        sha: { type: "string" },
        "required-checks-only": { type: "boolean", default: false },
        once: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

/**
 * @param {string | undefined} rawSha
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string | undefined>}
 */
async function resolveShaOption(rawSha, env) {
  if (rawSha === undefined) {
    return;
  }
  if (rawSha === "HEAD") {
    const resolved = await resolveHeadCommit({ env });
    if (resolved.error !== undefined) {
      throw new UsageError(resolved.error);
    }
    return resolved.sha;
  }
  const sha = rawSha.toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(sha)) {
    throw new UsageError(`--sha must be HEAD or the 7 to 40 hex digits of a commit, not: ${rawSha}`);
  }
  return sha;
}

/**
 * @param {Record<string, string | boolean | undefined>} values
 * @param {readonly string[]} positionals
 * @returns {string[]}
 */
function parseWatchTargets(values, positionals) {
  if (positionals.length > 1 && values["once"] !== true) {
    throw new UsageError("name one pull request when polling; multiple PRs require --once");
  }
  if (values["json"] === true && values["once"] !== true) {
    throw new UsageError("--json requires --once");
  }
  if (positionals.length > 0 && values["pr"] !== undefined) {
    throw new UsageError("name the pull request once");
  }
  const targets = typeof values["pr"] === "string" ? [values["pr"]] : [...positionals];
  if (targets.length === 0) {
    throw new UsageError("name the pull request: a number or a URL");
  }
  return targets;
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<WatchOptions | null>}
 */
async function parse(argv, env) {
  const { values, positionals } = parseWatchArgs(argv);
  if (values.help) {
    return null;
  }
  const targets = parseWatchTargets(values, positionals);
  /** @type {PrTarget[]} */
  const prs = [];
  for (const target of targets) {
    const resolved = await parsePrTarget(target, { owner: values.owner, repo: values.repo });
    if (resolved.error !== undefined) {
      throw new UsageError(resolved.error);
    }
    prs.push(resolved.pr);
  }
  const sha = await resolveShaOption(values.sha, env);
  return {
    prs,
    timeout: values.timeout === undefined ? null : parseSeconds("timeout", values.timeout, { zero: true }, UsageError),
    interval:
      values.interval === undefined
        ? undefined
        : clampInterval(parseSeconds("interval", values.interval, { zero: false }, UsageError)),
    sha,
    requiredChecksOnly: values["required-checks-only"],
    once: values.once,
    json: values.json,
  };
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<number>}
 */
async function main(argv, env) {
  const options = await parse(argv, env);
  if (options === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  const settingsPath = configPath(env);
  const config = loadConfig(settingsPath);
  /** @type {WatchResult[]} */
  const results = [];
  /** @type {Map<string, GhClient>} */
  const clients = new Map();
  /**
   * @param {string} executable
   * @param {string | undefined} host
   */
  const clientFor = (executable, host) => {
    const key = `${executable}\0${host ?? ""}`;
    const existing = clients.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const created = createGhClient(executable, { env, host });
    clients.set(key, created);
    return created;
  };
  try {
    for (const pr of options.prs) {
      const settings = settingsFor(config, pr.owner, pr.repo);
      results.push(await watch(pr, options, { settingsPath, settings, env, clientFor }));
    }
  } finally {
    for (const client of clients.values()) {
      client.close();
    }
  }
  if (options.json) {
    const verdicts = results.map((result) => result.fields);
    process.stdout.write(`${JSON.stringify(verdicts.length === 1 ? verdicts[0] : verdicts, null, 2)}\n`);
  } else if (results.length === 1 && results[0] !== undefined) {
    process.stdout.write(results[0].text);
  } else {
    for (const { fields } of results) {
      const head =
        fields.head !== undefined && fields.expectedHead === undefined ? ` (${fields.head.slice(0, 7)})` : "";
      process.stdout.write(`${fields.pr}  ${fields.verdict}${head}\n`);
    }
  }
  return Math.max(...results.map(({ fields }) => fields.exitCode));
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
 *   activeMergeQueue: (MergeQueueInfo & { prHead: string }) | null,
 *   facts: PrFacts,
 *   github: ReturnType<typeof createGitHub>,
 *   pr: PrTarget,
 * }} input
 * @returns {{
 *   activeMergeQueue: (MergeQueueInfo & { prHead: string }) | null,
 *   ejectedMergeQueue: (MergeQueueInfo & { prHead: string }) | null,
 *   queueChecksRead: Promise<{ checks: CheckItem[] }>,
 * }}
 */
function prepareQueueChecks({ activeMergeQueue, facts, github, pr }) {
  let nextActive = activeMergeQueue;
  /** @type {(MergeQueueInfo & { prHead: string }) | null} */
  let ejectedMergeQueue = null;
  if (facts.mergeQueue !== null) {
    nextActive = { ...facts.mergeQueue, prHead: facts.head };
  } else if (nextActive?.prHead === facts.head) {
    ejectedMergeQueue = nextActive;
  } else if (nextActive !== null) {
    nextActive = null;
  }
  const queueHeadToInspect =
    facts.mergeQueue?.state === "UNMERGEABLE" ? facts.mergeQueue.headCommit : (ejectedMergeQueue?.headCommit ?? null);
  /** @type {Promise<{ checks: CheckItem[] }>} */
  const queueChecksRead =
    queueHeadToInspect !== null && queueHeadToInspect !== facts.head
      ? github.commitChecks(pr, queueHeadToInspect).catch((/** @type {unknown} */ error) => {
          if (error instanceof QueryError && (error.status === 404 || error.status === 422)) {
            return { checks: [] };
          }
          throw error;
        })
      : Promise.resolve({ checks: [] });
  return { activeMergeQueue: nextActive, ejectedMergeQueue, queueChecksRead };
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
 * @param {PrTarget} pr
 * @param {WatchOptions} options
 * @param {{
 *   settingsPath: string,
 *   settings: RepoSettings,
 *   env: NodeJS.ProcessEnv,
 *   clientFor: (executable: string, host?: string) => GhClient,
 * }} context
 * @returns {Promise<WatchResult>}
 */
async function watch(pr, options, { settingsPath, settings, env, clientFor }) {
  const { interval, sha, requiredChecksOnly, once } = options;
  const workflowRefs = !requiredChecksOnly;
  const timeout = options.timeout ?? settings.timeoutSeconds ?? DEFAULT_WATCH_TIMEOUT_SECONDS;
  const { executable, source } = resolveGitHubCli(settings, { env, settingsPath });
  const client = clientFor(executable, pr.host);
  const github = createGitHub(client);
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
  /** @type {Map<string, number>} */
  const headFirstSeenAt = new Map();
  /** @type {{ view: ObservationView, waiting: string[], expectedHead?: string | undefined } | null} */
  let lastWaiting = null;
  /** @returns {{ view: ObservationView, waiting: string[], expectedHead?: string | undefined } | null} */
  const getLastWaiting = () => lastWaiting;
  /** @type {{ startHead: string | null, initialObservedHead: string | null, supersededShaMove: { from: string, to: string } | null, activeMergeQueue: (MergeQueueInfo & { prHead: string }) | null, headReached: boolean, checkedMissingCommit: boolean }} */
  const tracker = {
    startHead: null,
    initialObservedHead: null,
    supersededShaMove: null,
    activeMergeQueue: null,
    headReached: sha === undefined,
    checkedMissingCommit: false,
  };
  const started = performance.now();
  const elapsed = () => (performance.now() - started) / 1000;
  const remaining = () => (timeout > 0 ? Math.max(0, timeout - elapsed()) : Infinity);
  const timedOut = () => remaining() === 0;

  /**
   * @param {PrFacts} facts
   * @param {ObservationView} view
   * @returns {ObservationView | null}
   */
  function checkTargetHead(facts, view) {
    if (tracker.headReached || sha === undefined) {
      return null;
    }
    if (facts.head.startsWith(sha)) {
      tracker.headReached = true;
      return null;
    }
    if (tracker.initialObservedHead === null || facts.head === tracker.initialObservedHead) {
      const repeatedWaitingHead = tracker.initialObservedHead !== null;
      tracker.initialObservedHead ??= facts.head;
      return { ...view, waitingForHead: true, repeatedWaitingHead };
    }
    tracker.headReached = true;
    tracker.supersededShaMove = { from: tracker.initialObservedHead, to: facts.head };
    tracker.startHead ??= tracker.initialObservedHead;
    return null;
  }

  /** @returns {Promise<ObservationView>} */
  async function observe() {
    const facts = await github.pullRequest(pr, { workflowRefs });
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
    const nowElapsed = elapsed();
    if (!headFirstSeenAt.has(facts.head)) {
      headFirstSeenAt.set(facts.head, nowElapsed);
    }
    const elapsedOnHead = Math.max(0, nowElapsed - (headFirstSeenAt.get(facts.head) ?? nowElapsed));
    const queue = prepareQueueChecks({ activeMergeQueue: tracker.activeMergeQueue, facts, github, pr });
    tracker.activeMergeQueue = queue.activeMergeQueue;
    view.ejectedMergeQueue = queue.ejectedMergeQueue;
    const [commitCheckResult, required, texts, queueCheckResult] = await readTogether([
      github.commitChecks(pr, facts.head, facts),
      cachedRead(requiredChecks, facts.baseRef, () => github.requiredChecks(pr, facts.baseRef)),
      needsTexts ? github.reviewTexts(pr, facts) : Promise.resolve([]),
      queue.queueChecksRead,
    ]);
    const { checks, runs } = commitCheckResult;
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
    view.reviewers = reviewerStates(settings.reviewers, {
      head: facts.head,
      baseRef: facts.baseRef,
      checks,
      texts,
      elapsedOnHead,
      isDraft: facts.isDraft,
      required,
    });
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

  /** @param {number} [deadline] */
  const sleep = (deadline = nextPollAt(elapsed(), interval)) => waitUntilElapsed(deadline, { elapsed, remaining });
  /** @param {string} text */
  const log = (text) => process.stdout.write(`${new Date().toISOString()} ${text}\n`);
  const logProgress = createProgressLogger(log, elapsed);
  /**
   * @param {number} exitCode
   * @param {string} reason
   * @returns {WatchResult}
   */
  function queryBlocked(exitCode, reason) {
    const envHost = (env["GH_HOST"] ?? "").trim();
    const host = pr.host ?? (envHost.length > 0 ? envHost : "github.com");
    const url = `https://${host}/${pr.owner}/${pr.repo}/pull/${pr.number}`;
    const verdict = `BLOCKED: ${reason}`;
    return {
      fields: { kind: "blocked", exitCode, reason, verdict, pr: url, githubCli: { executable, source } },
      text: `${verdict}\npr: ${url}\ngithub cli: ${executable} (${source})\n`,
    };
  }
  /**
   * @param {ObservationView} view
   * @returns {Promise<ReadinessOutcome>}
   */
  async function confirmReadyIdentity(view) {
    const current = await github.diffIdentity(pr, { workflowRefs });
    if (current.head !== view.facts.head) {
      if (once || timedOut()) {
        view.confirmedHead = current.head;
      }
      return { kind: "waiting", waiting: ["PR head changed during the read"] };
    }
    const identityReason = changedIdentityReason(current, view.facts);
    if (identityReason !== null) {
      return { kind: "waiting", waiting: [identityReason] };
    }
    if (
      workflowRefs &&
      (current.mergeHead !== view.facts.mergeHead ||
        current.defaultHead !== view.facts.defaultHead ||
        (view.facts.workflowTree !== undefined && current.staleMerge !== view.facts.staleMerge))
    ) {
      return { kind: "waiting", waiting: ["workflow revision changed during the read"] };
    }
    return { kind: "ready", exitCode: EXIT.ready };
  }

  /**
   * @param {ObservationView} view
   * @returns {Promise<ReadinessOutcome>}
   */
  async function evaluateObservation(view) {
    const openView = toOpenView(view);
    if (openView === null) {
      return view.facts.state === "MERGED"
        ? { kind: "merged", exitCode: EXIT.ready }
        : { kind: "blocked", exitCode: EXIT.mergeGate, reason: "pull request is closed without a merge" };
    }
    const immediate = immediateOutcome(openView);
    if (immediate !== null) {
      return immediate;
    }
    if (workflowRefs) {
      await discoverWorkflows(view);
      if (view.expected !== undefined) {
        openView.expected = view.expected;
      }
    }
    return assessReadiness(openView, { firstLook: !once && !seen.has(view.facts.head) });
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
   * @param {ReadinessOutcome} outcome
   * @returns {{ done: true, result: WatchResult } | { done: false, wake: number }}
   */
  function finalizeOutcome(view, outcome) {
    if (outcome.kind === "waiting" && (once || timedOut())) {
      const still = stillWaiting(outcome.waiting, once ? "not ready" : `timed out after ${timeout} s`);
      return finalizeOutcome(view, still);
    }
    if (outcome.kind !== "waiting") {
      /** @type {VerdictFields} */
      const fields = verdictFields(view, outcome);
      return { done: true, result: { fields, text: render(fields, view) } };
    }
    lastWaiting = { view, waiting: outcome.waiting };
    logProgress(`waiting on ${view.facts.head.slice(0, 7)}: ${outcome.waiting.join("; ")}`);
    let wake = nextPollAt(elapsed(), interval);
    if (outcome.onlyTimedWaits === true) {
      const firstSeen = headFirstSeenAt.get(view.facts.head) ?? elapsed();
      const deadlines = (view.reviewers ?? [])
        .filter((reviewer) => reviewer.state === "pending" && reviewer.timeoutSeconds !== undefined)
        .map((reviewer) => firstSeen + (reviewer.timeoutSeconds ?? 0));
      if (deadlines.length > 0) {
        wake = Math.min(wake, Math.max(...deadlines));
      }
    }
    return { done: false, wake };
  }

  /**
   * @returns {Promise<{ done: true, result: WatchResult } | { done: false, wake?: number }>}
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
      backoff.reset();
      return { done: false };
    }
    let outcome = await evaluateObservation(view);
    if (outcome.kind === "ready") {
      outcome = await confirmReadyIdentity(view);
      if (
        outcome.kind === "waiting" &&
        outcome.waiting[0] === "PR head changed during the read" &&
        !once &&
        !timedOut()
      ) {
        backoff.reset();
        return { done: false, wake: -1 };
      }
    }
    seen.add(view.facts.head);
    backoff.reset();
    return finalizeOutcome(view, outcome);
  }

  const backoff = createRateLimitBackoff({ interval, maxFailures: MAX_QUERY_FAILURES });
  /** @type {Set<string>} */
  const seen = new Set();
  /**
   * @param {unknown} error
   * @returns {Promise<WatchResult | null>}
   */
  async function handlePollError(error) {
    if (!(error instanceof QueryError)) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    if (error.rateLimit !== undefined) {
      const decision = backoff.onRateLimit(error.rateLimit, { once, timedOut: timedOut(), timeout });
      if (decision.action === "abort") {
        return queryBlocked(EXIT[decision.kind], decision.message);
      }
      const wake = elapsed() + decision.waitSeconds;
      log(
        `${decision.description}; ${decision.waitSeconds >= remaining() ? "waiting for the watch timeout" : `next poll in ${Math.ceil(decision.waitSeconds)} s`}`,
      );
      await waitUntilElapsed(wake, { elapsed, remaining });
      return timedOut() ? queryBlocked(EXIT.timeout, `timed out after ${timeout} s; ${decision.description}`) : null;
    }
    const decision = backoff.onFailure(error, { once, timedOut: timedOut(), timeout });
    if (decision.action === "abort") {
      return queryBlocked(EXIT[decision.kind], decision.message);
    }
    log(`retry ${decision.failures}/${decision.maxFailures}: ${error.message}`);
    await sleep();
    if (timedOut()) {
      return queryBlocked(EXIT.timeout, `timed out after ${timeout} s; GitHub query failed: ${error.message}`);
    }
    return null;
  }

  for (;;) {
    const waiting = getLastWaiting();
    if (timedOut() && waiting !== null) {
      const outcome = stillWaiting(waiting.waiting, `timed out after ${timeout} s`);
      const fields = {
        ...verdictFields(waiting.view, outcome),
        ...(waiting.expectedHead !== undefined ? { expectedHead: waiting.expectedHead } : {}),
      };
      const text =
        waiting.expectedHead !== undefined ? `${fields.verdict}\npr: ${fields.pr}\n` : render(fields, waiting.view);
      return { fields, text };
    }
    try {
      const step = await runOnePoll();
      if (step.done) {
        return step.result;
      }
      if (step.wake !== -1) {
        await sleep(step.wake);
      }
    } catch (error) {
      const blocked = await handlePollError(error);
      if (blocked !== null) {
        return blocked;
      }
    }
  }
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>}
 */
export async function runWatchPr(argv, env = process.env) {
  try {
    return await main(argv, env);
  } catch (error) {
    if (!(error instanceof UsageError) && !(error instanceof ConfigError)) {
      throw error;
    }
    process.stderr.write(`watch-pr: ${error.message}\n${error instanceof UsageError ? USAGE : ""}`);
    return EXIT.usage;
  }
}

if (import.meta.main) {
  process.exitCode = await runWatchPr(process.argv.slice(2), process.env);
}
