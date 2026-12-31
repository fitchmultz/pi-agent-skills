// Pure GitHub GraphQL/REST response parsers and PR check/run scoping helpers
// used by `github.mjs`.

import { basename } from "node:path";
import { QueryError, readTogether } from "./gh-client.mjs";
import { nestedRecord } from "./threads.mjs";

// Used for matching only. Symbol keys do not change the JSON check receipt.
export const CHECK_WORKFLOW_SOURCE = Symbol("checkWorkflowSource");

/**
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {{ number: number, baseRef: string | null }} RunPrRef
 * @typedef {{
 *   id: number,
 *   name: string | null,
 *   path: string,
 *   event: string,
 *   suite: number,
 *   status: string,
 *   conclusion: string | null,
 *   link: string,
 *   pullRequests: RunPrRef[] | undefined,
 *   headBranch: string | null,
 *   headRepository: string | null,
 * }} WorkflowRunItem
 * @typedef {{
 *   id?: number | undefined,
 *   name: string,
 *   workflow: string | null,
 *   app: string | null,
 *   state: "passed" | "skipped" | "pending" | "failed",
 *   detail: string | null,
 *   link: string,
 *   detailsUrl?: string | null | undefined,
 *   suite?: number | undefined,
 *   unverified?: boolean | undefined,
 *   [CHECK_WORKFLOW_SOURCE]?: string,
 * }} CheckItem
 * @typedef {{
 *   id: string | null,
 *   state: string | null,
 *   position: number | null,
 *   estimatedTimeToMerge: number | null,
 *   headCommit: string | null,
 *   rollupState: string | null,
 * }} MergeQueueInfo
 * @typedef {{
 *   head: string,
 *   headRef: string | null,
 *   headRepository: string | null,
 *   baseRef: string,
 *   baseHead: string | null,
 *   baseSnapshot: string | null,
 *   state: string,
 *   mergeable: string,
 *   isDraft: boolean,
 *   mergeState: string,
 *   reviewDecision: string | null,
 *   mergeQueue: MergeQueueInfo | null,
 *   mergeHead?: string | null | undefined,
 *   staleMerge?: string | null | undefined,
 *   staleBase?: string | null | undefined,
 *   defaultHead?: string | null | undefined,
 *   workflowTree?: string | null | undefined,
 * }} DiffIdentity
 * @typedef {{
 *   path: string,
 *   text: string | null,
 *   event: string,
 *   canInfer: boolean,
 * }} WorkflowFile
 * @typedef {{
 *   id: number,
 *   name: string,
 *   details_url: string | null,
 *   conclusion: string | null,
 *   status: string,
 *   check_suite?: { id?: number } | null | undefined,
 *   app?: { slug?: string | null } | null | undefined,
 *   html_url?: string | null | undefined,
 *   pullRequests: RunPrRef[] | undefined,
 * }} RawCheckRun
 */

export const PR_FILE_LIMIT = 3000;

// Check run and workflow run conclusions:
// https://docs.github.com/en/rest/checks/runs#get-a-check-run
const PASSED = new Set(["success"]);
const SKIPPED = new Set(["neutral", "skipped"]);
export const DISABLED = new Set(["disabled_manually", "disabled_inactivity", "disabled_fork"]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function strOrNull(value) {
  return typeof value === "string" ? value : null;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
export function numOrNull(value) {
  return typeof value === "number" ? value : null;
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>[]}
 */
export function recordArray(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isRecord);
}

/**
 * @param {unknown} commits
 * @param {string} head
 * @returns {string[]}
 */
export function parseRecentCommits(commits, head) {
  const nodes = isRecord(commits) ? recordArray(commits["nodes"]) : [];
  return nodes.reverse().flatMap(({ commit }) => {
    const oid = isRecord(commit) ? commit["oid"] : undefined;
    return typeof oid === "string" && oid !== head ? [oid] : [];
  });
}

/**
 * @param {unknown} timelineItems
 * @returns {{ before: string | null, after: string | null }[]}
 */
export function parseForcePushes(timelineItems) {
  const nodes = isRecord(timelineItems) ? recordArray(timelineItems["nodes"]) : [];
  // GitHub's timeline is oldest first. Preserve its ordering for tied timestamps.
  return nodes
    .reverse()
    .sort((a, b) => (strOrNull(b["createdAt"]) ?? "").localeCompare(strOrNull(a["createdAt"]) ?? ""))
    .map((node) => ({
      before: strOrNull(nestedRecord(node, ["beforeCommit"])?.["oid"]),
      after: strOrNull(nestedRecord(node, ["afterCommit"])?.["oid"]),
    }));
}

/**
 * State of a check run or workflow run from its `status` and `conclusion`.
 * @param {{ status: string, conclusion: string | null }} item
 * @returns {"passed" | "skipped" | "pending" | "failed"}
 */
function stateOf({ status, conclusion }) {
  if (status !== "completed") {
    return "pending";
  }
  if (conclusion !== null && PASSED.has(conclusion)) {
    return "passed";
  }
  if (conclusion !== null && SKIPPED.has(conclusion)) {
    return "skipped";
  }
  return "failed";
}

/**
 * @param {unknown} source
 * @returns {RunPrRef[] | undefined}
 */
function pullRequests(source) {
  if (!isRecord(source) || !Array.isArray(source["pull_requests"])) {
    return;
  }
  /** @type {RunPrRef[]} */
  const list = [];
  for (const item of source["pull_requests"]) {
    if (isRecord(item) && typeof item["number"] === "number") {
      const base = isRecord(item["base"]) ? item["base"] : undefined;
      list.push({ number: item["number"], baseRef: strOrNull(base?.["ref"]) });
    }
  }
  return list;
}

/**
 * @param {Pick<WorkflowRunItem, "pullRequests">} run
 * @param {{ prNumber: number | null, baseRef: string }} target
 * @returns {boolean}
 */
export function runMatchesPrEvent(run, { prNumber, baseRef }) {
  return (
    prNumber !== null &&
    run.pullRequests?.some(
      (item) => item.number === prNumber && (baseRef.length === 0 || item.baseRef === null || item.baseRef === baseRef),
    ) === true
  );
}

/**
 * Both the workflow and its jobs can omit PR associations (notably for forks).
 * A different source rules a PR out, but a matching source can target several
 * bases. pull_request_target can report the base itself as the run's branch.
 *
 * @param {WorkflowRunItem} run
 * @param {{ prNumber: number, baseRef: string, headRef: string | null, headRepository: string | null }} target
 * @returns {boolean}
 */
function foreignRun(run, { prNumber, baseRef, headRef, headRepository }) {
  if (run.pullRequests !== undefined && run.pullRequests.length > 0) {
    return !runMatchesPrEvent(run, { prNumber, baseRef });
  }
  if (run.event !== "pull_request") {
    return false;
  }
  const branchMismatch =
    run.headBranch !== null &&
    run.headBranch.length > 0 &&
    headRef !== null &&
    headRef.length > 0 &&
    run.headBranch !== headRef;
  const repoMismatch =
    run.headRepository !== null &&
    run.headRepository.length > 0 &&
    headRepository !== null &&
    headRepository.length > 0 &&
    run.headRepository.toLowerCase() !== headRepository.toLowerCase();
  return branchMismatch || repoMismatch;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isMissingRunError(error) {
  return (
    error instanceof QueryError &&
    !error.authError &&
    error.sso === undefined &&
    error.rateLimit === undefined &&
    (error.status === 404 || error.status === 410)
  );
}

/**
 * @param {WorkflowRunItem} run
 * @returns {boolean}
 */
function isPrWorkflowEvent(run) {
  return run.event === "pull_request" || run.event === "pull_request_target";
}

/**
 * PR events are scoped to the requested PR before comparing runs. Other events
 * can apply to the same commit from different refs, and count separately.
 * @param {WorkflowRunItem} run
 */
export function workflowKey(run) {
  return JSON.stringify(
    isPrWorkflowEvent(run)
      ? [run.path, run.event]
      : [run.path, run.event, run.headBranch, run.headRepository?.toLowerCase() ?? null],
  );
}

/**
 * @param {Pick<RawCheckRun, "pullRequests">} check
 * @param {{ prNumber: number, baseRef: string }} target
 * @returns {boolean}
 */
function foreignCheckRun(check, target) {
  return check.pullRequests !== undefined && check.pullRequests.length > 0 && !runMatchesPrEvent(check, target);
}

/**
 * @param {readonly WorkflowRunItem[]} runs
 * @param {readonly RawCheckRun[]} checkRuns
 * @param {ReadonlySet<number>} excluded
 * @param {{ prNumber: number, baseRef: string }} target
 * @returns {Set<RawCheckRun>}
 */
function collectExcludedChecks(runs, checkRuns, excluded, target) {
  const nonPrSuites = new Set(runs.filter((run) => !isPrWorkflowEvent(run)).map((run) => run.suite));
  /** @type {Set<RawCheckRun>} */
  const excludedChecks = new Set();
  for (const check of checkRuns) {
    const suiteId = check.check_suite?.id;
    const suiteExcluded = suiteId !== undefined && excluded.has(suiteId);
    const isNonPrSuite = suiteId !== undefined && nonPrSuites.has(suiteId);
    if (suiteExcluded || (!isNonPrSuite && foreignCheckRun(check, target))) {
      excludedChecks.add(check);
    }
  }
  return excludedChecks;
}

/**
 * @param {WorkflowRunItem[]} runs
 * @param {RawCheckRun[]} checkRuns
 * @param {{ prNumber: number, baseRef: string, headRef: string | null, headRepository: string | null }} target
 * @param {(id: number) => Promise<unknown>} readRun
 * @returns {Promise<{ excluded: Set<number>, unverified: Set<number>, excludedChecks: Set<RawCheckRun> }>}
 */
export async function scopePrRuns(runs, checkRuns, target, readRun) {
  /** @type {Set<number>} */
  const excluded = new Set();
  /** @type {Set<number>} */
  const unverified = new Set();
  const jobs = Map.groupBy(checkRuns, (check) => check.check_suite?.id);
  /** @type {WorkflowRunItem[]} */
  const ambiguous = [];
  for (const run of runs) {
    if (!isPrWorkflowEvent(run)) {
      continue;
    }
    if (run.pullRequests === undefined || run.pullRequests.length === 0) {
      const associations = (jobs.get(run.suite) ?? []).flatMap((job) => job.pullRequests ?? []);
      if (associations.length > 0) {
        run.pullRequests = associations;
      }
    }
    if (foreignRun(run, target)) {
      excluded.add(run.suite);
    } else if (run.pullRequests === undefined || run.pullRequests.length === 0) {
      ambiguous.push(run);
    }
  }

  // Even a lone green run could satisfy a required check or expected workflow
  // for the wrong PR. Ask once per unresolved run, not once per job.
  /**
   * @param {WorkflowRunItem} run
   * @returns {Promise<void>}
   */
  const resolveAmbiguous = async (run) => {
    try {
      const detail = await readRun(run.id);
      run.pullRequests = pullRequests(detail) ?? run.pullRequests;
      if (isRecord(detail)) {
        run.headBranch = strOrNull(detail["head_branch"]) ?? run.headBranch;
        run.headRepository = strOrNull(nestedRecord(detail, ["head_repository"])?.["full_name"]) ?? run.headRepository;
      }
    } catch (error) {
      if (!isMissingRunError(error)) {
        throw error;
      }
    }
    if (foreignRun(run, target)) {
      excluded.add(run.suite);
    } else if (run.pullRequests === undefined || run.pullRequests.length === 0) {
      unverified.add(run.suite);
    }
  };
  await readTogether(ambiguous.map(resolveAmbiguous));
  return { excluded, unverified, excludedChecks: collectExcludedChecks(runs, checkRuns, excluded, target) };
}

/**
 * Replay reruns in ID order, separately for each workflow and each job name.
 * Unverified greens cannot erase failures, confirmed PR cancellations, or verified passes.
 * Fork runs with no associations on either side can still restart after cancellation.
 *
 * @template {{ id: number, status: string, conclusion: string | null }} T
 * @param {readonly T[]} items
 * @param {(item: T) => string} key
 * @param {(item: T) => number | undefined} suite
 * @param {ReadonlySet<number> | undefined} unverified
 * @returns {Map<string, T>}
 */
export function latestByKey(items, key, suite, unverified) {
  /** @type {Map<string, T>} */
  const latest = new Map();
  for (const [name, group] of Map.groupBy(items, key)) {
    const ordered = [...group].sort((a, b) => a.id - b.id);
    const chosen = ordered.reduce((previous, next) => {
      const nextSuite = suite(next);
      const prevSuite = suite(previous);
      if (nextSuite === undefined || unverified?.has(nextSuite) !== true || prevSuite === nextSuite) {
        return next;
      }
      const previousUnverified = prevSuite !== undefined && unverified.has(prevSuite);
      const state = stateOf(previous);
      if (state !== "failed") {
        return state === "passed" && !previousUnverified && stateOf(next) === "passed" ? previous : next;
      }
      if (previous.conclusion !== "cancelled") {
        return previous;
      }
      if (previousUnverified) {
        return next;
      }
      return stateOf(next) === "failed" && next.conclusion !== "cancelled" ? next : previous;
    });
    latest.set(name, chosen);
  }
  return latest;
}

/**
 * @param {unknown} result
 * @param {string} baseHead
 * @returns {{ behindBy: number | null, mergeBase: string | null } | null}
 */
export function parseComparisonResult(result, baseHead) {
  if (!isRecord(result) || strOrNull(nestedRecord(result, ["base_commit"])?.["sha"]) !== baseHead) {
    return null;
  }
  return {
    behindBy: numOrNull(result["behind_by"]),
    mergeBase: strOrNull(nestedRecord(result, ["merge_base_commit"])?.["sha"]),
  };
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isNotFoundError(error) {
  return (
    error instanceof QueryError &&
    error.status === 404 &&
    !error.authError &&
    error.rateLimit === undefined &&
    error.sso === undefined
  );
}

/**
 * @param {readonly Record<string, unknown>[]} items
 * @returns {{ changedFiles: string[], renamedFrom: Map<string, string> } | null}
 */
export function collectChangedFiles(items) {
  /** @type {Set<string>} */
  const changedFiles = new Set();
  /** @type {Map<string, string>} */
  const renamedFrom = new Map();
  for (const item of items) {
    const name = item["filename"];
    if (typeof name !== "string" || name.length === 0 || changedFiles.has(name)) {
      return null;
    }
    changedFiles.add(name);
    if (item["status"] === "renamed" || item["previous_filename"] !== undefined) {
      if (typeof item["previous_filename"] !== "string" || item["previous_filename"].length === 0) {
        return null;
      }
      renamedFrom.set(name, item["previous_filename"]);
    }
  }
  return { changedFiles: [...changedFiles], renamedFrom };
}

/**
 * @param {Record<string, unknown>} repository
 * @param {string | null | undefined} mergeHead
 * @param {string | null | undefined} staleMerge
 * @param {string | undefined} tree
 * @returns {boolean}
 */
export function isValidWorkflowSourceTree(repository, mergeHead, staleMerge, tree) {
  if (mergeHead !== null && mergeHead !== undefined) {
    return true;
  }
  const source = nestedRecord(repository, ["pull_request"]);
  const sourceOid = strOrNull(source?.["oid"]);
  if (tree === undefined || sourceOid === null || !Array.isArray(source?.["entries"])) {
    return false;
  }
  const staleOid = strOrNull(nestedRecord(repository, ["stale"])?.["oid"]);
  return sourceOid === tree || (staleMerge !== null && staleMerge !== undefined && staleOid === sourceOid);
}

/**
 * @param {unknown} rawRulePages
 * @param {unknown} rawBranchPages
 * @returns {string[]}
 */
export function extractRequiredCheckNames(rawRulePages, rawBranchPages) {
  /** @type {Set<string>} */
  const names = new Set();
  for (const page of Array.isArray(rawRulePages) ? rawRulePages : []) {
    for (const rule of recordArray(page)) {
      if (rule["type"] !== "required_status_checks") {
        continue;
      }
      for (const check of recordArray(nestedRecord(rule, ["parameters"])?.["required_status_checks"])) {
        if (typeof check["context"] === "string") {
          names.add(check["context"]);
        }
      }
    }
  }
  const classic = nestedRecord((Array.isArray(rawBranchPages) ? rawBranchPages : [])[0], [
    "protection",
    "required_status_checks",
  ]);
  if (classic && classic["enforcement_level"] !== "off" && Array.isArray(classic["contexts"])) {
    for (const ctx of classic["contexts"]) {
      if (typeof ctx === "string") {
        names.add(ctx);
      }
    }
  }
  return [...names];
}

/**
 * @param {number | null} changedFilesCount
 * @param {string} head
 * @param {string} baseRef
 * @param {string | null} baseHead
 * @returns {boolean}
 */
export function canReadPullRequestFiles(changedFilesCount, head, baseRef, baseHead) {
  return (
    changedFilesCount !== null &&
    Number.isInteger(changedFilesCount) &&
    changedFilesCount >= 0 &&
    changedFilesCount <= PR_FILE_LIMIT &&
    head.length > 0 &&
    baseRef.length > 0 &&
    baseHead !== null
  );
}

/**
 * @param {unknown} raw
 * @returns {import("./threads.mjs").RawThreadNode}
 */
export function asRawThreadNode(raw) {
  return isRecord(raw) ? raw : {};
}

/**
 * @param {unknown} raw
 * @returns {import("./threads.mjs").RawIssueCommentNode}
 */
export function asRawIssueCommentNode(raw) {
  return isRecord(raw) ? raw : {};
}

/**
 * @param {unknown} raw
 * @returns {RawCheckRun[]}
 */
export function parseCheckRuns(raw) {
  const pages = Array.isArray(raw) ? raw : [];
  /** @type {RawCheckRun[]} */
  const checks = [];
  for (const page of pages) {
    if (!isRecord(page)) {
      continue;
    }
    for (const item of recordArray(page["check_runs"])) {
      if (typeof item["id"] === "number" && typeof item["name"] === "string" && typeof item["status"] === "string") {
        const suiteObj = isRecord(item["check_suite"]) ? item["check_suite"] : undefined;
        const appObj = isRecord(item["app"]) ? item["app"] : undefined;
        checks.push({
          id: item["id"],
          name: item["name"],
          details_url: strOrNull(item["details_url"]),
          conclusion: strOrNull(item["conclusion"]),
          status: item["status"],
          ...(suiteObj !== undefined && typeof suiteObj["id"] === "number"
            ? { check_suite: { id: suiteObj["id"] } }
            : {}),
          ...(appObj !== undefined ? { app: { slug: strOrNull(appObj["slug"]) } } : {}),
          html_url: strOrNull(item["html_url"]),
          pullRequests: pullRequests(item),
        });
      }
    }
  }
  return checks;
}

/**
 * @param {unknown} commit
 * @param {string} head
 * @returns {string | null}
 */
export function testMergeBase(commit, head) {
  const nodes = recordArray(nestedRecord(commit, ["parents"])?.["nodes"]);
  const oid = isRecord(commit) ? strOrNull(commit["oid"]) : null;
  if (oid !== null && head.length > 0 && nodes.length === 2 && strOrNull(nodes[1]?.["oid"]) === head) {
    return strOrNull(nodes[0]?.["oid"]);
  }
  return null;
}

/**
 * @param {unknown} page
 * @param {PrTarget} pr
 * @returns {Record<string, unknown>}
 */
export function pullRequestNode(page, pr) {
  const node = nestedRecord(page, ["data", "repository", "pullRequest"]);
  if (!node) {
    throw new QueryError(`GitHub returned no pull request for ${pr.owner}/${pr.repo}#${pr.number}`);
  }
  return node;
}

/**
 * @param {Record<string, unknown>} node
 * @param {string} baseHead
 * @param {string} head
 * @param {string} baseRef
 * @param {string} identityState
 * @param {string} mergeable
 * @returns {Pick<DiffIdentity, "mergeHead" | "staleMerge" | "staleBase">}
 */
function resolveMergeHeads(node, baseHead, head, baseRef, identityState, mergeable) {
  const potential = nestedRecord(node, ["potentialMergeCommit"]);
  const testBase = testMergeBase(potential, head);
  const potentialOid = strOrNull(potential?.["oid"]);
  const mergeHead = baseHead.length > 0 && testBase === baseHead ? potentialOid : null;
  const stale =
    identityState === "OPEN" &&
    mergeable === "MERGEABLE" &&
    node["mergeStateStatus"] === "CLEAN" &&
    baseRef.length > 0 &&
    baseHead.length > 0 &&
    testBase !== baseHead;
  const staleBase = stale ? testBase : null;
  return { mergeHead, staleMerge: staleBase !== null ? potentialOid : null, staleBase };
}

/**
 * @param {unknown} page
 * @param {PrTarget} pr
 * @param {boolean} workflowRefs
 * @returns {DiffIdentity}
 */
export function extractRevisions(page, pr, workflowRefs) {
  const node = pullRequestNode(page, pr);
  const head = strOrNull(node["headRefOid"]) ?? "";
  const baseRef = strOrNull(node["baseRefName"]) ?? "";
  const baseSnapshot = strOrNull(node["baseRefOid"]);
  const baseHead = strOrNull(nestedRecord(node, ["baseRef", "target"])?.["oid"]);
  /** @type {DiffIdentity} */
  const identity = {
    head,
    headRef: strOrNull(node["headRefName"]),
    headRepository: strOrNull(nestedRecord(node, ["headRepository"])?.["nameWithOwner"]),
    baseRef,
    baseHead,
    baseSnapshot,
    state: strOrNull(node["state"]) ?? "",
    mergeable: strOrNull(node["mergeable"]) ?? "",
    isDraft: node["isDraft"] === true,
    mergeState: strOrNull(node["mergeStateStatus"]) ?? "",
    reviewDecision: strOrNull(node["reviewDecision"]),
    mergeQueue: parseMergeQueue(node["mergeQueueEntry"]),
  };
  if (!workflowRefs) {
    return identity;
  }
  const defaultHead = strOrNull(nestedRecord(page, ["data", "repository", "defaultBranchRef", "target"])?.["oid"]);
  const heads = resolveMergeHeads(node, baseHead ?? "", head, baseRef, identity.state, identity.mergeable);
  return { ...identity, ...heads, defaultHead };
}

/**
 * @param {unknown} raw
 * @returns {MergeQueueInfo | null}
 */
function parseMergeQueue(raw) {
  if (!isRecord(raw)) {
    return null;
  }
  const headCommit = nestedRecord(raw, ["headCommit"]);
  return {
    id: strOrNull(raw["id"]),
    state: strOrNull(raw["state"]),
    position: numOrNull(raw["position"]),
    estimatedTimeToMerge: numOrNull(raw["estimatedTimeToMerge"]),
    headCommit: strOrNull(headCommit?.["oid"]),
    rollupState: strOrNull(nestedRecord(headCommit, ["statusCheckRollup"])?.["state"]),
  };
}

/**
 * @param {unknown} tree
 * @param {string} event
 * @param {boolean} [canInfer]
 * @returns {WorkflowFile[]}
 */
export function workflowFilesFromTree(tree, event, canInfer = false) {
  return recordArray(isRecord(tree) ? tree["entries"] : undefined)
    .filter((entry) => entry["type"] === "blob" && typeof entry["name"] === "string" && /\.ya?ml$/.test(entry["name"]))
    .map((entry) => ({
      path: `.github/workflows/${String(entry["name"])}`,
      text: strOrNull(nestedRecord(entry, ["object"])?.["text"]),
      event,
      canInfer,
    }));
}

/**
 * @param {readonly RawCheckRun[]} jobs
 * @param {readonly WorkflowRunItem[]} runs
 * @param {ReadonlyMap<number, WorkflowRunItem>} bySuite
 * @param {ReadonlyMap<string, WorkflowRunItem>} latestRun
 * @param {ReadonlySet<number> | undefined} unverified
 * @returns {{ checks: CheckItem[], retained: CheckItem[] }}
 */
export function buildCheckItems(jobs, runs, bySuite, latestRun, unverified) {
  /** @param {RawCheckRun} check */
  const suiteOf = (check) => check.check_suite?.id;
  /** @param {RawCheckRun} check */
  const runOf = (check) => {
    const suite = suiteOf(check);
    return suite !== undefined ? bySuite.get(suite) : undefined;
  };
  /** @param {RawCheckRun} check */
  const jobKey = (check) => {
    const run = runOf(check);
    return `${run !== undefined ? workflowKey(run) : `suite ${String(suiteOf(check))}`}\n${check.name}`;
  };

  /**
   * @param {readonly RawCheckRun[]} items
   * @param {ReadonlyMap<string, WorkflowRunItem>} latestRuns
   * @param {ReadonlySet<number>} [unverifiedSuites]
   */
  const latestJobs = (items, latestRuns, unverifiedSuites) =>
    [...latestByKey(items, jobKey, suiteOf, unverifiedSuites).values()].filter((check) => {
      const run = runOf(check);
      if (!run) {
        return true;
      }
      const latest = latestRuns.get(workflowKey(run));
      return latest === run || latest?.status === "completed";
    });

  /** @param {RawCheckRun} check @returns {CheckItem} */
  const checkItem = (check) => {
    const suite = suiteOf(check);
    const run = runOf(check);
    return {
      id: check.id,
      name: check.name,
      workflow: run?.name ?? null,
      app: check.app?.slug ?? null,
      state: stateOf(check),
      detail: check.status !== "completed" ? check.status : check.conclusion,
      link: check.html_url ?? check.details_url ?? "",
      detailsUrl: check.details_url,
      ...(run !== undefined ? { [CHECK_WORKFLOW_SOURCE]: workflowKey(run) } : {}),
      ...(suite !== undefined ? { suite } : {}),
      ...(suite !== undefined && unverified?.has(suite) === true ? { unverified: true } : {}),
    };
  };

  const activeJobs = latestJobs(jobs, latestRun, unverified);
  const checks = activeJobs.map(checkItem);
  /** @type {CheckItem[]} */
  let retained = [];
  if (unverified !== undefined && unverified.size > 0) {
    // Keep the ordinary commit-wide result, including ambiguous failures.
    // A named check can also report a terminal rejection confirmed for the PR,
    // but must not fall back to a pass over newer unverified evidence.
    const active = new Set(activeJobs);
    /** @param {number | undefined} suite */
    const verified = (suite) => suite === undefined || !unverified.has(suite);
    const verifiedRuns = latestByKey(
      runs.filter((run) => verified(run.suite)),
      workflowKey,
      (run) => run.suite,
      undefined,
    );
    retained = latestJobs(
      jobs.filter((check) => verified(suiteOf(check))),
      verifiedRuns,
    )
      .filter((check) => !active.has(check) && check.status === "completed" && stateOf(check) !== "passed")
      .map(checkItem);
  }

  for (const run of runs) {
    const state = stateOf(run);
    const counts = state === "pending" || (state === "failed" && latestRun.get(workflowKey(run)) === run);
    if (!counts || checks.some((check) => check.suite === run.suite && check.state === state)) {
      continue;
    }
    checks.push({
      name: `workflow ${basename(run.path)}`,
      workflow: run.name,
      app: null,
      state,
      detail: run.status !== "completed" ? run.status : run.conclusion,
      link: run.link,
      ...(unverified?.has(run.suite) === true ? { unverified: true } : {}),
    });
  }
  return { checks, retained };
}

/**
 * @param {unknown} raw
 * @returns {WorkflowRunItem[]}
 */
export function parseWorkflowRuns(raw) {
  const pages = Array.isArray(raw) ? raw : [];
  /** @type {WorkflowRunItem[]} */
  const runs = [];
  for (const page of pages) {
    if (!isRecord(page)) {
      continue;
    }
    for (const run of recordArray(page["workflow_runs"])) {
      if (
        typeof run["id"] === "number" &&
        typeof run["path"] === "string" &&
        typeof run["event"] === "string" &&
        typeof run["check_suite_id"] === "number" &&
        typeof run["status"] === "string"
      ) {
        runs.push({
          id: run["id"],
          name: strOrNull(run["name"]),
          path: run["path"],
          event: run["event"],
          suite: run["check_suite_id"],
          status: run["status"],
          conclusion: strOrNull(run["conclusion"]),
          link: strOrNull(run["html_url"]) ?? "",
          pullRequests: pullRequests(run),
          headBranch: strOrNull(run["head_branch"]),
          headRepository: strOrNull(nestedRecord(run, ["head_repository"])?.["full_name"]),
        });
      }
    }
  }
  return runs;
}

/**
 * @param {unknown} raw
 * @returns {CheckItem[]}
 */
export function parseCombinedStatuses(raw) {
  const pages = Array.isArray(raw) ? raw : [];
  /** @type {CheckItem[]} */
  const items = [];
  for (const page of pages) {
    if (!isRecord(page)) {
      continue;
    }
    for (const status of recordArray(page["statuses"])) {
      if (typeof status["context"] !== "string" || typeof status["state"] !== "string") {
        continue;
      }
      /** @type {"passed" | "pending" | "failed"} */
      let state = "failed";
      if (status["state"] === "success") {
        state = "passed";
      } else if (status["state"] === "pending") {
        state = "pending";
      }
      items.push({
        name: status["context"],
        workflow: null,
        app: null,
        state,
        detail: status["state"],
        link: strOrNull(status["target_url"]) ?? "",
      });
    }
  }
  return items;
}
