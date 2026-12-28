// Read-only GitHub queries for the watcher, built on the shared gh-client.
// Every REST read names the commit it is about, so one poll never mixes two heads.

import { basename } from "node:path";
import { QueryError, RULESETS_PLAN_LIMIT, createGhClient, login, readTogether, segment } from "./gh-client.mjs";
import { normalizeIssueComment, normalizeThread } from "./threads.mjs";

export { QueryError, login, readTogether };

/**
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {import("./repo-config.mjs").RepoRef} RepoRef
 * @typedef {import("./threads.mjs").IssueComment} IssueComment
 * @typedef {import("./threads.mjs").ReviewThread} ReviewThread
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
 *   mergeHead?: string | null | undefined,
 *   staleMerge?: string | null | undefined,
 *   staleBase?: string | null | undefined,
 *   defaultHead?: string | null | undefined,
 *   workflowTree?: string | null | undefined,
 * }} DiffIdentity
 * @typedef {DiffIdentity & {
 *   url: string,
 *   isDraft: boolean,
 *   mergedAt: string | null,
 *   mergeCommit: string | null,
 *   mergeQueue: MergeQueueInfo | null,
 *   mergeState: string,
 *   reviewDecision: string | null,
 *   author: string | null,
 *   changedFilesCount: number | null,
 *   threads: ReviewThread[],
 *   resurfacedThreads: ReviewThread[],
 *   allThreads: ReviewThread[],
 *   issueComments: IssueComment[],
 * }} PrFacts
 * @typedef {{
 *   path: string,
 *   text: string | null,
 *   event: string,
 *   canInfer: boolean,
 * }} WorkflowFile
 * @typedef {{
 *   author: string,
 *   body: string,
 *   at: string,
 *   commit: string | null,
 *   link: string | null,
 * }} ReviewText
 * @typedef {{
 *   changedFiles: string[],
 *   renamedFrom: Map<string, string>,
 *   pathLimit: number | undefined,
 * }} PullRequestFilesResult
 * @typedef {{
 *   id: number,
 *   name: string,
 *   details_url: string | null,
 *   conclusion: string | null,
 *   status: string,
 *   check_suite?: { id?: number } | null | undefined,
 *   app?: { slug?: string | null } | null | undefined,
 *   html_url?: string | null | undefined,
 *   pull_requests?: unknown,
 * }} RawCheckRun
 */

const PR_FILE_LIMIT = 3000;

const MERGE_COMMIT = `oid parents(first:3){nodes{oid}}`;
// A PR's baseRefOid can lag behind the branch used to build its test merge.
const DIFF = `headRefOid headRefName headRepository{nameWithOwner} baseRefName baseRefOid baseRef{target{oid}}`;
const DEFAULT_BRANCH = `defaultBranchRef{target{oid}}`;
const POTENTIAL_MERGE = `potentialMergeCommit{${MERGE_COMMIT}}`;
/** @param {boolean} workflowRefs */
const pullRequestQuery = (workflowRefs) => `query($owner:String!,$repo:String!,$number:Int!,$endCursor:String){
  repository(owner:$owner,name:$repo){${workflowRefs ? DEFAULT_BRANCH : ""} pullRequest(number:$number){
    ${DIFF} ${workflowRefs ? `${POTENTIAL_MERGE} changedFiles` : ""}
    url state mergeable isDraft mergedAt mergeStateStatus reviewDecision
    author{__typename login}
    mergeCommit{oid}
    mergeQueueEntry{id state position estimatedTimeToMerge headCommit{oid statusCheckRollup{state}}}
    comments(last:100){
      pageInfo{hasPreviousPage}
      nodes{
        id fullDatabaseId author{__typename login} body url createdAt updatedAt isMinimized
      }
    }
    reviewThreads(first:100,after:$endCursor){
      pageInfo{hasNextPage endCursor}
      nodes{
        id isResolved isOutdated path line originalLine
        rootComment:comments(first:1){
          nodes{
            id fullDatabaseId commit{oid} originalCommit{oid} author{__typename login} body url createdAt outdated
          }
        }
        comments(last:20){
          totalCount
          nodes{
            id fullDatabaseId commit{oid} originalCommit{oid} author{__typename login} body url createdAt outdated
          }
        }
      }
    }
  }}
}`;
const ISSUE_COMMENTS = `query($owner:String!,$repo:String!,$number:Int!,$endCursor:String){
  repository(owner:$owner,name:$repo){pullRequest(number:$number){
    comments(first:100,after:$endCursor){
      pageInfo{hasNextPage endCursor}
      nodes{
        id fullDatabaseId author{__typename login} body url createdAt updatedAt isMinimized
      }
    }
  }}
}`;
const COMMIT_EXISTS = `query($owner:String!,$repo:String!,$oid:GitObjectID!){
  repository(owner:$owner,name:$repo){object(oid:$oid){... on Commit{oid}}}
}`;
/** @param {boolean} workflowRefs */
const diffIdentityQuery = (workflowRefs) => `query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){${workflowRefs ? DEFAULT_BRANCH : ""} pullRequest(number:$number){
    ${DIFF} ${workflowRefs ? `state mergeable mergeStateStatus ${POTENTIAL_MERGE}` : ""}
  }}
}`;
const MERGE_REF = `query($owner:String!,$repo:String!,$expression:String!){
  repository(owner:$owner,name:$repo){object(expression:$expression){... on Commit{${MERGE_COMMIT}}}}
}`;
const BASE_HISTORY = `query($owner:String!,$repo:String!,$tip:GitObjectID!,$count:Int!){
  repository(owner:$owner,name:$repo){object(oid:$tip){... on Commit{
    history(first:$count){nodes{oid parents(first:1){nodes{oid}} file(path:".github/workflows"){oid}}}
  }}}
}`;
const WORKFLOWS = `query($owner:String!,$repo:String!,$head:String!,$source:String!,$target:String!,$base:String!,
  $checkBase:Boolean!,$canInferPr:Boolean!,$stale:String,$checkStale:Boolean!){
  repository(owner:$owner,name:$repo){
    head:object(expression:$head) @skip(if:$canInferPr){...workflows}
    pull_request:object(expression:$source){...workflows}
    stale:object(expression:$stale) @include(if:$checkStale){... on Tree{oid}}
    pull_request_target:object(expression:$target){...workflows}
    base:object(expression:$base) @include(if:$checkBase){...workflows}
  }
}
fragment workflows on Tree {
  oid
  entries{name type object{... on Blob{text}}}
}`;

// Check run and workflow run conclusions:
// https://docs.github.com/en/rest/checks/runs#get-a-check-run
const PASSED = new Set(["success"]);
const SKIPPED = new Set(["neutral", "skipped"]);
const DISABLED = new Set(["disabled_manually", "disabled_inactivity", "disabled_fork"]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function strOrNull(value) {
  return typeof value === "string" ? value : null;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function numOrNull(value) {
  return typeof value === "number" ? value : null;
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>[]}
 */
function recordArray(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isRecord);
}

/**
 * @param {unknown} obj
 * @param {readonly string[]} keys
 * @returns {Record<string, unknown> | undefined}
 */
function nestedRecord(obj, keys) {
  /** @type {unknown} */
  let current = obj;
  for (const key of keys) {
    if (!isRecord(current)) {
      return;
    }
    current = current[key];
  }
  return isRecord(current) ? current : undefined;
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
  if (!isRecord(source) || !Array.isArray(source.pull_requests)) {
    return;
  }
  /** @type {RunPrRef[]} */
  const list = [];
  for (const item of source.pull_requests) {
    if (isRecord(item) && typeof item.number === "number") {
      const base = isRecord(item.base) ? item.base : undefined;
      list.push({ number: item.number, baseRef: strOrNull(base?.ref) });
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

/** @param {WorkflowRunItem} run */
const workflowKey = (run) => `${run.path} ${run.event}`;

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
 * @param {WorkflowRunItem[]} runs
 * @param {RawCheckRun[]} checkRuns
 * @param {{ prNumber: number, baseRef: string, headRef: string | null, headRepository: string | null }} target
 * @param {(id: number) => Promise<unknown>} readRun
 * @returns {Promise<{ excluded: Set<number>, unverified: Set<number> }>}
 */
async function scopePrRuns(runs, checkRuns, target, readRun) {
  /** @type {Set<number>} */
  const excluded = new Set();
  /** @type {Set<number>} */
  const unverified = new Set();
  const jobs = Map.groupBy(checkRuns, (check) => check.check_suite?.id);
  /** @type {WorkflowRunItem[]} */
  const ambiguous = [];
  for (const run of runs) {
    if (run.event !== "pull_request" && run.event !== "pull_request_target") {
      continue;
    }
    if (run.pullRequests === undefined || run.pullRequests.length === 0) {
      const associations = (jobs.get(run.suite) ?? []).flatMap((job) => pullRequests(job) ?? []);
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
        run.headBranch = strOrNull(detail.head_branch) ?? run.headBranch;
        run.headRepository = strOrNull(nestedRecord(detail, ["head_repository"])?.full_name) ?? run.headRepository;
      }
    } catch (error) {
      if (!isUnavailableRunError(error)) {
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
  return { excluded, unverified };
}

/**
 * Replay reruns in ID order, separately for each workflow and each job name.
 * Unverified greens cannot erase failures or confirmed PR cancellations.
 * Fork runs with no associations on either side can still restart after cancellation.
 *
 * @template {{ id: number, status: string, conclusion: string | null }} T
 * @param {readonly T[]} items
 * @param {(item: T) => string} key
 * @param {(item: T) => number | undefined} suite
 * @param {ReadonlySet<number> | undefined} unverified
 * @returns {Map<string, T>}
 */
function latestByKey(items, key, suite, unverified) {
  /** @type {Map<string, T>} */
  const latest = new Map();
  for (const [name, group] of Map.groupBy(items, key)) {
    const ordered = [...group].sort((a, b) => a.id - b.id);
    const chosen = ordered.reduce((previous, next) => {
      const nextSuite = suite(next);
      const prevSuite = suite(previous);
      if (
        nextSuite === undefined ||
        unverified?.has(nextSuite) !== true ||
        prevSuite === nextSuite ||
        stateOf(previous) !== "failed"
      ) {
        return next;
      }
      if (previous.conclusion !== "cancelled") {
        return previous;
      }
      if (prevSuite !== undefined && unverified.has(prevSuite)) {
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
function parseComparisonResult(result, baseHead) {
  if (!isRecord(result) || strOrNull(nestedRecord(result, ["base_commit"])?.sha) !== baseHead) {
    return null;
  }
  return {
    behindBy: numOrNull(result.behind_by),
    mergeBase: strOrNull(nestedRecord(result, ["merge_base_commit"])?.sha),
  };
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isNotFoundError(error) {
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
function collectChangedFiles(items) {
  /** @type {Set<string>} */
  const changedFiles = new Set();
  /** @type {Map<string, string>} */
  const renamedFrom = new Map();
  for (const item of items) {
    const name = item.filename;
    if (typeof name !== "string" || name.length === 0 || changedFiles.has(name)) {
      return null;
    }
    changedFiles.add(name);
    if (item.status === "renamed" || item.previous_filename !== undefined) {
      if (typeof item.previous_filename !== "string" || item.previous_filename.length === 0) {
        return null;
      }
      renamedFrom.set(name, item.previous_filename);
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
function isValidWorkflowSourceTree(repository, mergeHead, staleMerge, tree) {
  if (mergeHead !== null && mergeHead !== undefined) {
    return true;
  }
  const source = nestedRecord(repository, ["pull_request"]);
  const sourceOid = strOrNull(source?.oid);
  if (tree === undefined || sourceOid === null || !Array.isArray(source?.entries)) {
    return false;
  }
  const staleOid = strOrNull(nestedRecord(repository, ["stale"])?.oid);
  return sourceOid === tree || (staleMerge !== null && staleMerge !== undefined && staleOid === sourceOid);
}

/**
 * @param {unknown} rawRulePages
 * @param {unknown} rawBranchPages
 * @returns {string[]}
 */
function extractRequiredCheckNames(rawRulePages, rawBranchPages) {
  /** @type {Set<string>} */
  const names = new Set();
  for (const page of Array.isArray(rawRulePages) ? rawRulePages : []) {
    for (const rule of recordArray(page)) {
      if (rule.type !== "required_status_checks") {
        continue;
      }
      for (const check of recordArray(nestedRecord(rule, ["parameters"])?.required_status_checks)) {
        if (typeof check.context === "string") {
          names.add(check.context);
        }
      }
    }
  }
  const classic = nestedRecord((Array.isArray(rawBranchPages) ? rawBranchPages : [])[0], [
    "protection",
    "required_status_checks",
  ]);
  if (classic && classic.enforcement_level !== "off" && Array.isArray(classic.contexts)) {
    for (const ctx of classic.contexts) {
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
function canReadPullRequestFiles(changedFilesCount, head, baseRef, baseHead) {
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
function asRawThreadNode(raw) {
  return isRecord(raw) ? raw : {};
}

/**
 * @param {unknown} raw
 * @returns {import("./threads.mjs").RawIssueCommentNode}
 */
function asRawIssueCommentNode(raw) {
  return isRecord(raw) ? raw : {};
}

/**
 * @param {unknown} raw
 * @returns {RawCheckRun[]}
 */
function parseCheckRuns(raw) {
  const pages = Array.isArray(raw) ? raw : [];
  /** @type {RawCheckRun[]} */
  const checks = [];
  for (const page of pages) {
    if (!isRecord(page)) {
      continue;
    }
    for (const item of recordArray(page.check_runs)) {
      if (typeof item.id === "number" && typeof item.name === "string" && typeof item.status === "string") {
        const suiteObj = isRecord(item.check_suite) ? item.check_suite : undefined;
        const appObj = isRecord(item.app) ? item.app : undefined;
        checks.push({
          id: item.id,
          name: item.name,
          details_url: strOrNull(item.details_url),
          conclusion: strOrNull(item.conclusion),
          status: item.status,
          ...(suiteObj !== undefined && typeof suiteObj.id === "number" ? { check_suite: { id: suiteObj.id } } : {}),
          ...(appObj !== undefined ? { app: { slug: strOrNull(appObj.slug) } } : {}),
          html_url: strOrNull(item.html_url),
          pull_requests: item.pull_requests,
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
function testMergeBase(commit, head) {
  const nodes = recordArray(nestedRecord(commit, ["parents"])?.nodes);
  const oid = isRecord(commit) ? strOrNull(commit.oid) : null;
  if (oid !== null && head.length > 0 && nodes.length === 2 && strOrNull(nodes[1]?.oid) === head) {
    return strOrNull(nodes[0]?.oid);
  }
  return null;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isUnavailableRunError(error) {
  if (!(error instanceof QueryError) || error.authError || error.sso !== undefined || error.rateLimit !== undefined) {
    return false;
  }
  return (
    error.status === 404 ||
    error.status === 410 ||
    (error.status !== undefined && error.status >= 500) ||
    (error.status === undefined && error.retryable)
  );
}

/**
 * @param {unknown} page
 * @param {PrTarget} pr
 * @returns {Record<string, unknown>}
 */
function pullRequestNode(page, pr) {
  const node = nestedRecord(page, ["data", "repository", "pullRequest"]);
  if (!node) {
    throw new QueryError(`GitHub returned no pull request for ${pr.owner}/${pr.repo}#${pr.number}`);
  }
  return node;
}

/**
 * @param {unknown} page
 * @param {PrTarget} pr
 * @param {boolean} workflowRefs
 * @returns {DiffIdentity}
 */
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
  const potentialOid = strOrNull(potential?.oid);
  const mergeHead = baseHead.length > 0 && testBase === baseHead ? potentialOid : null;
  const stale =
    identityState === "OPEN" &&
    mergeable === "MERGEABLE" &&
    node.mergeStateStatus === "CLEAN" &&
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
function extractRevisions(page, pr, workflowRefs) {
  const node = pullRequestNode(page, pr);
  const head = strOrNull(node.headRefOid) ?? "";
  const baseRef = strOrNull(node.baseRefName) ?? "";
  const baseSnapshot = strOrNull(node.baseRefOid);
  const baseHead = strOrNull(nestedRecord(node, ["baseRef", "target"])?.oid);
  /** @type {DiffIdentity} */
  const identity = {
    head,
    headRef: strOrNull(node.headRefName),
    headRepository: strOrNull(nestedRecord(node, ["headRepository"])?.nameWithOwner),
    baseRef,
    baseHead,
    baseSnapshot,
    state: strOrNull(node.state) ?? "",
    mergeable: strOrNull(node.mergeable) ?? "",
  };
  if (!workflowRefs) {
    return identity;
  }
  const defaultHead = strOrNull(nestedRecord(page, ["data", "repository", "defaultBranchRef", "target"])?.oid);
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
    id: strOrNull(raw.id),
    state: strOrNull(raw.state),
    position: numOrNull(raw.position),
    estimatedTimeToMerge: numOrNull(raw.estimatedTimeToMerge),
    headCommit: strOrNull(headCommit?.oid),
    rollupState: strOrNull(nestedRecord(headCommit, ["statusCheckRollup"])?.state),
  };
}

/**
 * @param {unknown} tree
 * @param {string} event
 * @param {boolean} [canInfer]
 * @returns {WorkflowFile[]}
 */
function workflowFilesFromTree(tree, event, canInfer = false) {
  return recordArray(isRecord(tree) ? tree.entries : undefined)
    .filter((entry) => entry.type === "blob" && typeof entry.name === "string" && /\.ya?ml$/.test(entry.name))
    .map((entry) => ({
      path: `.github/workflows/${String(entry.name)}`,
      text: strOrNull(nestedRecord(entry, ["object"])?.text),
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
 * @returns {CheckItem[]}
 */
function buildCheckItems(jobs, runs, bySuite, latestRun, unverified) {
  const newest = latestByKey(
    jobs,
    (check) => {
      const suiteId = check.check_suite?.id;
      const run = suiteId !== undefined ? bySuite.get(suiteId) : undefined;
      return `${run !== undefined ? workflowKey(run) : `suite ${String(suiteId)}`}\n${check.name}`;
    },
    (check) => check.check_suite?.id,
    unverified,
  );
  /** @type {CheckItem[]} */
  const checks = [...newest.values()]
    .filter((check) => {
      const suiteId = check.check_suite?.id;
      const run = suiteId !== undefined ? bySuite.get(suiteId) : undefined;
      if (!run) {
        return true;
      }
      const latest = latestRun.get(workflowKey(run));
      return latest === run || latest?.status === "completed";
    })
    .map((check) => {
      const suiteId = check.check_suite?.id;
      const run = suiteId !== undefined ? bySuite.get(suiteId) : undefined;
      /** @type {CheckItem} */
      const item = {
        id: check.id,
        name: check.name,
        workflow: run?.name ?? null,
        app: check.app?.slug ?? null,
        state: stateOf(check),
        detail: check.status !== "completed" ? check.status : check.conclusion,
        link: check.html_url ?? check.details_url ?? "",
        detailsUrl: check.details_url,
      };
      if (suiteId !== undefined) {
        item.suite = suiteId;
      }
      return item;
    });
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
    });
  }
  return checks;
}

/**
 * @param {unknown} raw
 * @returns {WorkflowRunItem[]}
 */
function parseWorkflowRuns(raw) {
  const pages = Array.isArray(raw) ? raw : [];
  /** @type {WorkflowRunItem[]} */
  const runs = [];
  for (const page of pages) {
    if (!isRecord(page)) {
      continue;
    }
    for (const run of recordArray(page.workflow_runs)) {
      if (
        typeof run.id === "number" &&
        typeof run.path === "string" &&
        typeof run.event === "string" &&
        typeof run.check_suite_id === "number" &&
        typeof run.status === "string"
      ) {
        runs.push({
          id: run.id,
          name: strOrNull(run.name),
          path: run.path,
          event: run.event,
          suite: run.check_suite_id,
          status: run.status,
          conclusion: strOrNull(run.conclusion),
          link: strOrNull(run.html_url) ?? "",
          pullRequests: pullRequests(run),
          headBranch: strOrNull(run.head_branch),
          headRepository: strOrNull(nestedRecord(run, ["head_repository"])?.full_name),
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
function parseCombinedStatuses(raw) {
  const pages = Array.isArray(raw) ? raw : [];
  /** @type {CheckItem[]} */
  const items = [];
  for (const page of pages) {
    if (!isRecord(page)) {
      continue;
    }
    for (const status of recordArray(page.statuses)) {
      if (typeof status.context !== "string" || typeof status.state !== "string") {
        continue;
      }
      /** @type {"passed" | "pending" | "failed"} */
      let state = "failed";
      if (status.state === "success") {
        state = "passed";
      } else if (status.state === "pending") {
        state = "pending";
      }
      items.push({
        name: status.context,
        workflow: null,
        app: null,
        state,
        detail: status.state,
        link: strOrNull(status.target_url) ?? "",
      });
    }
  }
  return items;
}

/**
 * @param {string | GhClient} executableOrClient
 * @param {{ env?: NodeJS.ProcessEnv | undefined }} [options]
 */
export function createGitHub(executableOrClient, options) {
  const client =
    typeof executableOrClient === "string" ? createGhClient(executableOrClient, options) : executableOrClient;

  /**
   * @param {RepoRef} target
   * @param {DiffIdentity} facts
   */
  async function resolveWorkflowRefs({ owner, repo }, facts, prNumber = 0) {
    const { mergeHead, head, baseHead, state, mergeable } = facts;
    if (
      (mergeHead !== null && mergeHead !== undefined) ||
      head.length === 0 ||
      baseHead === null ||
      state !== "OPEN" ||
      mergeable !== "MERGEABLE"
    ) {
      return;
    }
    const result = await client.graphql(MERGE_REF, { owner, repo, expression: `refs/pull/${prNumber}/merge` });
    const ref = nestedRecord(result, ["data", "repository", "object"]);
    const testBase = testMergeBase(ref, head);
    const refOid = strOrNull(ref?.oid);
    facts.mergeHead = testBase === baseHead ? refOid : null;
    if (ref && (testBase !== facts.staleBase || refOid !== facts.staleMerge)) {
      facts.staleMerge = null;
      facts.staleBase = null;
    }
  }

  /** @type {Map<string, { tip: string, tree: string, behind: number }>} */
  const verifiedWorkflowTips = new Map();

  /**
   * Equal endpoints alone miss a workflow edit followed by a revert. Follow
   * the base's first parents, not commits on branches merged along the way.
   * https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api
   *
   * @param {RepoRef} repoRef
   * @param {DiffIdentity} facts
   * @param {string} mergeBase
   * @param {number} behind
   * @returns {Promise<string | null>}
   */
  /**
   * @param {readonly Record<string, unknown>[]} nodes
   * @param {string} key
   * @param {string} baseHead
   * @param {number} behind
   * @param {{ tip: string, tree: string, behind: number } | undefined} previous
   * @param {Set<string>} missingBases
   * @param {{ tip: string, tree: string | undefined, remaining: number, mergeBase: string }} cursor
   * @returns {string | null | undefined}
   */
  /**
   * @param {readonly Record<string, unknown>[]} nodes
   * @param {string} key
   * @param {string} baseHead
   * @param {number} behind
   * @param {{ tip: string, tree: string, behind: number } | undefined} previous
   * @param {Set<string>} missingBases
   * @param {{ tip: string, tree: string | undefined, remaining: number, mergeBase: string }} cursor
   * @returns {string | null | undefined}
   */
  function advanceWorkflowHistoryPage(nodes, key, baseHead, behind, previous, missingBases, cursor) {
    for (const commit of nodes) {
      if (strOrNull(commit.oid) !== cursor.tip) {
        continue;
      }
      const fileOid = strOrNull(nestedRecord(commit, ["file"])?.oid);
      cursor.tree ??= fileOid ?? undefined;
      if (cursor.tree === undefined || fileOid !== cursor.tree) {
        return null;
      }
      missingBases.delete(cursor.tip);
      const step = stepWorkflowHistoryCommit(commit, cursor, previous, missingBases);
      if (step === "done") {
        verifiedWorkflowTips.set(key, { tip: baseHead, tree: cursor.tree, behind });
        return cursor.tree;
      }
      if (step === "abort") {
        return null;
      }
    }
    return;
  }

  /**
   * @param {Record<string, unknown>} commit
   * @param {{ tip: string, tree: string | undefined, remaining: number, mergeBase: string }} cursor
   * @param {{ tip: string, tree: string, behind: number } | undefined} previous
   * @param {Set<string>} missingBases
   * @returns {"done" | "abort" | "continue"}
   */
  function stepWorkflowHistoryCommit(commit, cursor, previous, missingBases) {
    if (cursor.tip === cursor.mergeBase && missingBases.size > 0) {
      return "abort";
    }
    const parent = strOrNull(recordArray(nestedRecord(commit, ["parents"])?.nodes)[0]?.oid);
    if (cursor.tip === cursor.mergeBase || parent === previous?.tip) {
      return "done";
    }
    if (parent === null) {
      return "abort";
    }
    cursor.tip = parent;
    cursor.remaining--;
    return "continue";
  }

  /**
   * @param {RepoRef} target
   * @param {DiffIdentity} facts
   * @param {string} mergeBase
   * @param {number} behind
   * @returns {Promise<string | null>}
   */
  async function unchangedWorkflowTree({ owner, repo }, { baseHead, baseSnapshot, staleBase }, mergeBase, behind) {
    if (baseHead === null) {
      return null;
    }
    /** @type {Set<string>} */
    const missingBases = new Set();
    if (staleBase !== null && staleBase !== undefined) {
      missingBases.add(staleBase);
    }
    if (baseSnapshot !== null) {
      missingBases.add(baseSnapshot);
    }
    missingBases.delete(baseHead);
    missingBases.delete(mergeBase);
    const key = [mergeBase, ...missingBases].join(":");
    const previous = verifiedWorkflowTips.get(key);
    if (previous?.tip === baseHead) {
      return previous.tree;
    }
    const cursor = { tip: baseHead, tree: previous?.tree, remaining: behind + 1, mergeBase };
    while (cursor.remaining > 0) {
      const added = previous !== undefined ? cursor.remaining - previous.behind - 1 : cursor.remaining;
      const count = Math.min(added > 0 ? added : cursor.remaining, 100);
      const page = await client.graphql(BASE_HISTORY, { owner, repo, tip: cursor.tip, count });
      const nodes = recordArray(nestedRecord(page, ["data", "repository", "object", "history"])?.nodes);
      if (strOrNull(nodes[0]?.oid) !== cursor.tip) {
        return null;
      }
      const result = advanceWorkflowHistoryPage(nodes, key, baseHead, behind, previous, missingBases, cursor);
      if (result !== undefined) {
        return result;
      }
    }
    return null;
  }

  /**
   * @param {RepoRef} target
   * @param {string} sha
   * @returns {Promise<RawCheckRun[]>}
   */
  async function commitCheckRuns({ owner, repo }, sha) {
    return parseCheckRuns(await client.rest(`repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`));
  }

  return {
    commitCheckRuns,
    /**
     * @param {PrTarget} pr
     * @param {DiffIdentity} facts
     */
    resolveWorkflowRefs: (pr, facts) => resolveWorkflowRefs(pr, facts, pr.number),

    /**
     * State of the pull request and its review threads, in one snapshot per page.
     * @param {PrTarget} pr
     * @param {{ workflowRefs?: boolean | undefined }} [options]
     * @returns {Promise<PrFacts>}
     */
    async pullRequest(pr, { workflowRefs = false } = {}) {
      const rawPages = await client.graphql(pullRequestQuery(workflowRefs), pr, { paginate: true });
      const pages = Array.isArray(rawPages) ? rawPages : [];
      const nodes = pages.map((page) => pullRequestNode(page, pr));
      const last = nodes.at(-1);
      /** @type {unknown} */
      const lastPage = pages.at(-1);
      if (!last) {
        throw new QueryError(`GitHub returned no pull request for ${pr.owner}/${pr.repo}#${pr.number}`);
      }
      const head = strOrNull(last.headRefOid) ?? "";
      const prAuthor = strOrNull(nestedRecord(last, ["author"])?.login);
      const allThreads = nodes
        .flatMap((node) => recordArray(nestedRecord(node, ["reviewThreads"])?.nodes))
        .map((thread) => normalizeThread(asRawThreadNode(thread), head, { prAuthor }));
      const commentsConn = nestedRecord(last, ["comments"]);
      let rawIssueComments = recordArray(commentsConn?.nodes);
      if (nestedRecord(commentsConn, ["pageInfo"])?.hasPreviousPage === true) {
        const rawCommentPages = await client.graphql(ISSUE_COMMENTS, pr, { paginate: true });
        const commentPages = Array.isArray(rawCommentPages) ? rawCommentPages : [];
        rawIssueComments = commentPages.flatMap((page) =>
          recordArray(nestedRecord(pullRequestNode(page, pr), ["comments"])?.nodes),
        );
      }
      const issueComments = rawIssueComments.map((comment) =>
        normalizeIssueComment(asRawIssueCommentNode(comment), head),
      );
      return {
        url: strOrNull(last.url) ?? "",
        isDraft: last.isDraft === true,
        mergedAt: strOrNull(last.mergedAt),
        mergeCommit: strOrNull(nestedRecord(last, ["mergeCommit"])?.oid),
        mergeQueue: parseMergeQueue(last.mergeQueueEntry),
        mergeState: strOrNull(last.mergeStateStatus) ?? "",
        reviewDecision: strOrNull(last.reviewDecision) ?? null,
        author: prAuthor,
        ...extractRevisions(lastPage, pr, workflowRefs),
        changedFilesCount: numOrNull(last.changedFiles),
        threads: allThreads.filter((thread) => !thread.isResolved),
        resurfacedThreads: allThreads.filter((thread) => thread.hasNewReply),
        allThreads,
        issueComments,
      };
    },

    /**
     * @param {PrTarget} pr
     * @param {{ workflowRefs?: boolean | undefined }} [options]
     * @returns {Promise<DiffIdentity>}
     */
    async diffIdentity(pr, { workflowRefs = false } = {}) {
      const current = extractRevisions(await client.graphql(diffIdentityQuery(workflowRefs), pr), pr, workflowRefs);
      if (workflowRefs) {
        await resolveWorkflowRefs(pr, current, pr.number);
      }
      return current;
    },

    /**
     * @param {RepoRef} target
     * @param {string} oid
     * @returns {Promise<boolean>}
     */
    async commitExists({ owner, repo }, oid) {
      const result = await client.graphql(COMMIT_EXISTS, { owner, repo, oid });
      const repository = nestedRecord(result, ["data", "repository"]);
      if (!repository || !Object.hasOwn(repository, "object")) {
        throw new QueryError(`GitHub returned no repository for ${owner}/${repo}`);
      }
      if (repository.object === null) {
        return false;
      }
      if (!isRecord(repository.object)) {
        throw new QueryError(`GitHub returned an unexpected object for ${owner}/${repo}@${oid}`);
      }
      return strOrNull(repository.object.oid)?.toLowerCase() === oid.toLowerCase();
    },

    /**
     * The immutable comparison's first page includes the full behind_by count.
     * https://docs.github.com/en/rest/commits/commits#compare-two-commits
     * @param {RepoRef} target
     * @param {DiffIdentity} facts
     * @returns {Promise<{ canInferPr: boolean, tree?: string } | null>}
     */
    async workflowComparison({ owner, repo }, facts) {
      const { baseHead, baseSnapshot, head } = facts;
      if (baseHead === null) {
        return null;
      }
      try {
        const result = await client.rest(`repos/${owner}/${repo}/compare/${baseHead}...${head}?per_page=1`, {
          paginate: false,
        });
        const parsed = parseComparisonResult(result, baseHead);
        if (!parsed) {
          return null;
        }
        if (parsed.behindBy === 0) {
          return { canInferPr: true };
        }
        if (parsed.mergeBase === null || baseSnapshot === null || parsed.behindBy === null || !(parsed.behindBy > 0)) {
          return null;
        }
        const tree = await unchangedWorkflowTree({ owner, repo }, facts, parsed.mergeBase, parsed.behindBy);
        return tree !== null ? { canInferPr: true, tree } : null;
      } catch (error) {
        if (isNotFoundError(error)) {
          return null;
        }
        throw error;
      }
    },

    /**
     * Complete changed file paths (including `previous_filename` on renames) for
     * a pull request bound to `(head, baseRef, baseHead)`, or `null` if the PR
     * exceeds GitHub's 3,000-file REST cap, the list is incomplete, or either
     * side of the PR diff moved during the paginated read.
     *
     * @param {PrTarget} pr
     * @param {Pick<PrFacts, "changedFilesCount" | "head" | "baseRef" | "baseHead" | "baseSnapshot" | "url">} facts
     * @returns {Promise<PullRequestFilesResult | null>}
     */
    async pullRequestFiles(pr, { changedFilesCount, head, baseRef, baseHead, baseSnapshot, url }) {
      if (!canReadPullRequestFiles(changedFilesCount, head, baseRef, baseHead)) {
        return null;
      }
      const rawPages = await client.rest(`repos/${pr.owner}/${pr.repo}/pulls/${pr.number}/files?per_page=100`);
      const items = (Array.isArray(rawPages) ? rawPages : []).flatMap(recordArray);
      const collected = items.length === changedFilesCount ? collectChangedFiles(items) : null;
      if (!collected) {
        return null;
      }
      const after = await this.diffIdentity(pr);
      const unchanged =
        after.head === head &&
        after.baseRef === baseRef &&
        after.baseHead === baseHead &&
        after.baseSnapshot === baseSnapshot;
      if (!unchanged) {
        return null;
      }
      return { ...collected, pathLimit: url.startsWith("https://github.com/") ? PR_FILE_LIMIT : undefined };
    },

    /**
     * Checks and workflow runs on one commit.
     *
     * Reads the commit, not the pull request: the pull request's check list
     * omits runs started by workflow_dispatch on the same commit.
     *
     * @param {PrTarget} pr
     * @param {string} sha
     * @param {DiffIdentity} [facts]
     * @returns {Promise<{ checks: CheckItem[], runs: WorkflowRunItem[] }>}
     */
    async commitChecks(pr, sha, facts) {
      const base = `repos/${pr.owner}/${pr.repo}`;
      const [checkRuns, statusPages, runPages] = await readTogether([
        commitCheckRuns(pr, sha),
        client.rest(`${base}/commits/${sha}/status?per_page=100`),
        client.rest(`${base}/actions/runs?head_sha=${sha}&per_page=100`),
      ]);
      const allRuns = parseWorkflowRuns(runPages);
      const scope =
        facts !== undefined
          ? await scopePrRuns(allRuns, checkRuns, { ...facts, prNumber: pr.number }, (id) =>
              client.rest(`${base}/actions/runs/${id}`, { paginate: false }),
            )
          : undefined;
      const runs = allRuns.filter((run) => scope?.excluded.has(run.suite) !== true);
      const bySuite = new Map(runs.map((run) => [run.suite, run]));
      const latestRun = latestByKey(runs, workflowKey, (run) => run.suite, scope?.unverified);
      const jobs = checkRuns.filter((check) => {
        const suiteId = check.check_suite?.id;
        return suiteId === undefined || scope?.excluded.has(suiteId) !== true;
      });
      const checks = buildCheckItems(jobs, runs, bySuite, latestRun, scope?.unverified);
      checks.push(...parseCombinedStatuses(statusPages));
      return { checks, runs };
    },

    /**
     * https://docs.github.com/en/rest/actions/workflows#list-repository-workflows
     * @param {RepoRef} target
     * @returns {Promise<Set<string>>}
     */
    async disabledWorkflowPaths({ owner, repo }) {
      const rawPages = await client.rest(`repos/${owner}/${repo}/actions/workflows?per_page=100`);
      const pages = Array.isArray(rawPages) ? rawPages : [];
      /** @type {Set<string>} */
      const disabled = new Set();
      for (const page of pages) {
        if (!isRecord(page)) {
          continue;
        }
        for (const workflow of recordArray(page.workflows)) {
          if (typeof workflow.state === "string" && DISABLED.has(workflow.state) && typeof workflow.path === "string") {
            disabled.add(workflow.path);
          }
        }
      }
      return disabled;
    },

    /**
     * Target workflows run from the default branch on GitHub.com, but older
     * Enterprise Server releases use the PR base. Inspect both candidates there.
     *
     * @param {PrTarget} pr
     * @param {DiffIdentity & { canInferPr: boolean, tree?: string | undefined, url: string }} options
     * @returns {Promise<WorkflowFile[] | null>}
     */
    async workflowFiles(pr, { head, mergeHead, staleMerge, defaultHead, baseHead, canInferPr, tree, url }) {
      const result = await client.graphql(WORKFLOWS, {
        owner: pr.owner,
        repo: pr.repo,
        head: `${head}:.github/workflows`,
        canInferPr,
        source: `${mergeHead ?? head}:.github/workflows`,
        target: `${defaultHead ?? ""}:.github/workflows`,
        stale: staleMerge !== null && staleMerge !== undefined ? `${staleMerge}:.github/workflows` : undefined,
        checkStale: staleMerge !== null && staleMerge !== undefined,
        base: `${baseHead ?? ""}:.github/workflows`,
        checkBase: baseHead !== defaultHead && !url.startsWith("https://github.com/"),
      });
      const repository = nestedRecord(result, ["data", "repository"]);
      if (!repository) {
        throw new QueryError(`GitHub returned no repository for ${pr.owner}/${pr.repo}`);
      }
      if (!isValidWorkflowSourceTree(repository, mergeHead, staleMerge, tree)) {
        return null;
      }
      return [
        ...workflowFilesFromTree(repository.pull_request, "pull_request", canInferPr),
        ...workflowFilesFromTree(repository.head, "pull_request"),
        ...workflowFilesFromTree(repository.pull_request_target, "pull_request_target"),
        ...workflowFilesFromTree(repository.base, "pull_request_target"),
      ];
    },

    /**
     * Names of the status checks GitHub requires before merging into `baseRef`,
     * from rulesets and from classic branch protection.
     *
     * @param {RepoRef} pr
     * @param {string} baseRef
     * @returns {Promise<string[]>}
     */
    async requiredChecks(pr, baseRef) {
      const base = `repos/${pr.owner}/${pr.repo}`;
      const [rawRulePages, rawBranchPages] = await readTogether([
        client.rest(`${base}/rules/branches/${segment(baseRef)}?per_page=100`).catch((/** @type {unknown} */ error) => {
          if (
            error instanceof QueryError &&
            error.status === 403 &&
            error.rateLimit === undefined &&
            error.sso === undefined &&
            RULESETS_PLAN_LIMIT.test(error.message)
          ) {
            return [];
          }
          throw error;
        }),
        client.rest(`${base}/branches/${segment(baseRef)}`),
      ]);
      return extractRequiredCheckNames(rawRulePages, rawBranchPages);
    },

    /**
     * Text that reviewers left on the pull request, newest first: issue comments
     * and review bodies. A review names its commit; a comment does not.
     *
     * @param {PrTarget} pr
     * @param {Pick<PrFacts, "issueComments">} facts
     * @returns {Promise<ReviewText[]>}
     */
    async reviewTexts(pr, { issueComments }) {
      const rawReviewPages = await client.rest(`repos/${pr.owner}/${pr.repo}/pulls/${pr.number}/reviews?per_page=100`);
      const reviewPages = Array.isArray(rawReviewPages) ? rawReviewPages : [];
      /** @type {ReviewText[]} */
      const texts = issueComments.map((comment) => ({
        author: login(comment.author),
        body: comment.body,
        at: comment.updatedAt ?? "",
        commit: null,
        link: comment.url,
      }));
      for (const page of reviewPages) {
        for (const review of recordArray(page)) {
          texts.push({
            author: login(strOrNull(nestedRecord(review, ["user"])?.login)),
            body: strOrNull(review.body) ?? "",
            at: strOrNull(review.submitted_at) ?? "",
            commit: strOrNull(review.commit_id),
            link: strOrNull(review.html_url),
          });
        }
      }
      return texts.sort((a, b) => {
        if (a.at === b.at) {
          return 0;
        }
        return a.at < b.at ? 1 : -1;
      });
    },
  };
}
