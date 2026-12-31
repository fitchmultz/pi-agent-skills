// Read-only GitHub queries for the watcher, built on the shared gh-client.
// Every REST read names the commit it is about, so one poll never mixes two heads.

import { QueryError, RULESETS_PLAN_LIMIT, createGhClient, login, readTogether, segment } from "./gh-client.mjs";
import {
  DISABLED,
  PR_FILE_LIMIT,
  asRawIssueCommentNode,
  asRawThreadNode,
  buildCheckItems,
  canReadPullRequestFiles,
  collectChangedFiles,
  extractRequiredCheckNames,
  extractRevisions,
  isNotFoundError,
  isRecord,
  isValidWorkflowSourceTree,
  latestByKey,
  numOrNull,
  parseCheckRuns,
  parseCombinedStatuses,
  parseComparisonResult,
  parseForcePushes,
  parseMergeQueue,
  parseRecentCommits,
  parseWorkflowRuns,
  pullRequestNode,
  recordArray,
  runMatchesPrEvent,
  scopePrRuns,
  strOrNull,
  testMergeBase,
  workflowFilesFromTree,
  workflowKey,
} from "./github-parse.mjs";
import { nestedRecord, normalizeIssueComment, normalizeThread } from "./threads.mjs";

export { runMatchesPrEvent };

/**
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {import("./repo-config.mjs").RepoRef} RepoRef
 * @typedef {import("./threads.mjs").IssueComment} IssueComment
 * @typedef {import("./threads.mjs").ReviewThread} ReviewThread
 * @typedef {import("./github-parse.mjs").RunPrRef} RunPrRef
 * @typedef {import("./github-parse.mjs").WorkflowRunItem} WorkflowRunItem
 * @typedef {import("./github-parse.mjs").CheckItem} CheckItem
 * @typedef {import("./github-parse.mjs").MergeQueueInfo} MergeQueueInfo
 * @typedef {import("./github-parse.mjs").DiffIdentity} DiffIdentity
 * @typedef {import("./github-parse.mjs").WorkflowFile} WorkflowFile
 * @typedef {import("./github-parse.mjs").RawCheckRun} RawCheckRun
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
 *   recentCommits: readonly string[],
 *   forcePushes: ReturnType<typeof parseForcePushes>,
 *   threads: ReviewThread[],
 *   resurfacedThreads: ReviewThread[],
 *   allThreads: ReviewThread[],
 *   issueComments: IssueComment[],
 * }} PrFacts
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
 */

const MERGE_COMMIT = `oid parents(first:3){nodes{oid}}`;
// A PR's baseRefOid can lag behind the branch used to build its test merge.
const DIFF = `headRefOid headRefName headRepository{nameWithOwner} baseRefName baseRefOid baseRef{target{oid}}`;
const DEFAULT_BRANCH = `defaultBranchRef{target{oid}}`;
const POTENTIAL_MERGE = `potentialMergeCommit{${MERGE_COMMIT}}`;
const HEAD_HISTORY = `commits(last:10){nodes{commit{oid}}}
    timelineItems(last:10,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){
      nodes{...on HeadRefForcePushedEvent{createdAt beforeCommit{oid} afterCommit{oid}}}
    }`;
/** @param {boolean} workflowRefs */
const pullRequestQuery = (workflowRefs) => `query($owner:String!,$repo:String!,$number:Int!,$endCursor:String){
  repository(owner:$owner,name:$repo){${workflowRefs ? DEFAULT_BRANCH : ""} pullRequest(number:$number){
    ${DIFF} ${workflowRefs ? `${POTENTIAL_MERGE} changedFiles` : ""}
    url state mergeable isDraft mergedAt mergeStateStatus reviewDecision
    author{__typename login}
    mergeCommit{oid}
    ${HEAD_HISTORY}
    mergeQueueEntry{id state position estimatedTimeToMerge headCommit{oid statusCheckRollup{state}}}
    comments(last:100){
      pageInfo{hasPreviousPage}
      nodes{
        id fullDatabaseId author{__typename login} body url createdAt lastEditedAt isMinimized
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
        id fullDatabaseId author{__typename login} body url createdAt lastEditedAt isMinimized
      }
    }
  }}
}`;
const CHECK_WATCH_PR = `query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){pullRequest(number:$number){
    ${DIFF} url state mergedAt mergeCommit{oid}
    ${HEAD_HISTORY}
  }}
}`;
const COMMIT_EXISTS = `query($owner:String!,$repo:String!,$oid:GitObjectID!){
  repository(owner:$owner,name:$repo){object(oid:$oid){... on Commit{oid}}}
}`;
/** @param {boolean} workflowRefs */
const diffIdentityQuery = (workflowRefs) => `query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){${workflowRefs ? DEFAULT_BRANCH : ""} pullRequest(number:$number){
    ${DIFF} state mergeable isDraft mergeStateStatus reviewDecision ${workflowRefs ? POTENTIAL_MERGE : ""}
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

/** @type {WeakMap<GhClient, Map<string, Promise<unknown>>>} */
const inFlightCheckReads = new WeakMap();

/**
 * Share only raw responses. PR-specific association and rerun selection run
 * independently even when two watches read the same commit.
 * @param {GhClient} client
 * @param {string} path
 * @param {boolean} [paginate]
 */
function readCheckEndpoint(client, path, paginate = true) {
  let reads = inFlightCheckReads.get(client);
  if (reads === undefined) {
    reads = new Map();
    inFlightCheckReads.set(client, reads);
  }
  const key = `${paginate ? "P" : "S"}:${path}`;
  const previous = reads.get(key);
  if (previous !== undefined) {
    return previous;
  }
  const request = client.rest(path, { paginate }).finally(() => reads.delete(key));
  reads.set(key, request);
  return request;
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
    const refOid = strOrNull(ref?.["oid"]);
    facts.mergeHead = testBase === baseHead ? refOid : null;
    if (ref && (testBase !== facts.staleBase || refOid !== facts.staleMerge)) {
      facts.staleMerge = null;
      facts.staleBase = null;
    }
  }

  /** @type {Map<string, { tip: string, tree: string, behind: number }>} */
  const verifiedWorkflowTips = new Map();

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
      if (strOrNull(commit["oid"]) !== cursor.tip) {
        continue;
      }
      const fileOid = strOrNull(nestedRecord(commit, ["file"])?.["oid"]);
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
    const parent = strOrNull(recordArray(nestedRecord(commit, ["parents"])?.["nodes"])[0]?.["oid"]);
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
      const nodes = recordArray(nestedRecord(page, ["data", "repository", "object", "history"])?.["nodes"]);
      if (strOrNull(nodes[0]?.["oid"]) !== cursor.tip) {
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
    return parseCheckRuns(
      await readCheckEndpoint(client, `repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`),
    );
  }

  /** @param {PrTarget} pr @param {Record<string, unknown>} node @param {string} head */
  async function loadIssueComments(pr, node, head) {
    const connection = nestedRecord(node, ["comments"]);
    let comments = recordArray(connection?.["nodes"]);
    if (nestedRecord(connection, ["pageInfo"])?.["hasPreviousPage"] === true) {
      const raw = await client.graphql(ISSUE_COMMENTS, pr, { paginate: true });
      const pages = Array.isArray(raw) ? raw : [];
      comments = pages.flatMap((page) => recordArray(nestedRecord(pullRequestNode(page, pr), ["comments"])?.["nodes"]));
    }
    return comments.map((comment) => normalizeIssueComment(asRawIssueCommentNode(comment), head));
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
     * @param {{ workflowRefs?: boolean | undefined, checkOnly?: boolean }} [options]
     * @returns {Promise<PrFacts>}
     */
    async pullRequest(pr, { workflowRefs = false, checkOnly = false } = {}) {
      const rawPages = await client.graphql(checkOnly ? CHECK_WATCH_PR : pullRequestQuery(workflowRefs), pr, {
        paginate: !checkOnly,
      });
      const paginated = Array.isArray(rawPages) ? rawPages : [];
      const pages = checkOnly ? [rawPages] : paginated;
      const nodes = pages.map((page) => pullRequestNode(page, pr));
      const last = nodes.at(-1);
      /** @type {unknown} */
      const lastPage = pages.at(-1);
      if (!last) {
        throw new QueryError(`GitHub returned no pull request for ${pr.owner}/${pr.repo}#${pr.number}`);
      }
      const head = strOrNull(last["headRefOid"]) ?? "";
      const prAuthor = strOrNull(nestedRecord(last, ["author"])?.["login"]);
      const allThreads = nodes
        .flatMap((node) => recordArray(nestedRecord(node, ["reviewThreads"])?.["nodes"]))
        .map((thread) => normalizeThread(asRawThreadNode(thread), head, { prAuthor }));
      const issueComments = checkOnly ? [] : await loadIssueComments(pr, last, head);
      return {
        ...extractRevisions(lastPage, pr, workflowRefs),
        url: strOrNull(last["url"]) ?? "",
        isDraft: last["isDraft"] === true,
        mergedAt: strOrNull(last["mergedAt"]),
        mergeCommit: strOrNull(nestedRecord(last, ["mergeCommit"])?.["oid"]),
        mergeQueue: parseMergeQueue(last["mergeQueueEntry"]),
        mergeState: strOrNull(last["mergeStateStatus"]) ?? "",
        reviewDecision: strOrNull(last["reviewDecision"]) ?? null,
        author: prAuthor,
        changedFilesCount: numOrNull(last["changedFiles"]),
        recentCommits: parseRecentCommits(last["commits"], head),
        forcePushes: parseForcePushes(last["timelineItems"]),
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
      if (repository["object"] === null) {
        return false;
      }
      if (!isRecord(repository["object"])) {
        throw new QueryError(`GitHub returned an unexpected object for ${owner}/${repo}@${oid}`);
      }
      return strOrNull(repository["object"]["oid"])?.toLowerCase() === oid.toLowerCase();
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
     * @returns {Promise<{ checks: CheckItem[], scopedChecks: CheckItem[], runs: WorkflowRunItem[] }>}
     */
    async commitChecks(pr, sha, facts) {
      const base = `repos/${pr.owner}/${pr.repo}`;
      const [checkRuns, statusPages, runPages] = await readTogether([
        commitCheckRuns(pr, sha),
        readCheckEndpoint(client, `${base}/commits/${sha}/status?per_page=100`),
        readCheckEndpoint(client, `${base}/actions/runs?head_sha=${sha}&per_page=100`),
      ]);
      const allRuns = parseWorkflowRuns(runPages);
      const scope =
        facts !== undefined
          ? await scopePrRuns(allRuns, checkRuns, { ...facts, prNumber: pr.number }, (id) =>
              readCheckEndpoint(client, `${base}/actions/runs/${id}`, false),
            )
          : undefined;
      const runs = allRuns.filter((run) => scope?.excluded.has(run.suite) !== true);
      const bySuite = new Map(runs.map((run) => [run.suite, run]));
      const latestRun = latestByKey(runs, workflowKey, (run) => run.suite, scope?.unverified);
      const jobs = checkRuns.filter((check) => scope?.excludedChecks.has(check) !== true);
      const { checks, retained } = buildCheckItems(jobs, runs, bySuite, latestRun, scope?.unverified);
      checks.push(...parseCombinedStatuses(statusPages));
      const scopedChecks = retained.length > 0 ? [...checks, ...retained] : checks;
      return { checks, scopedChecks, runs };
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
        for (const workflow of recordArray(page["workflows"])) {
          if (
            typeof workflow["state"] === "string" &&
            DISABLED.has(workflow["state"]) &&
            typeof workflow["path"] === "string"
          ) {
            disabled.add(workflow["path"]);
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
        ...workflowFilesFromTree(repository["pull_request"], "pull_request", canInferPr),
        ...workflowFilesFromTree(repository["head"], "pull_request"),
        ...workflowFilesFromTree(repository["pull_request_target"], "pull_request_target"),
        ...workflowFilesFromTree(repository["base"], "pull_request_target"),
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
          if (review["state"] === "DISMISSED") {
            continue;
          }
          texts.push({
            author: login(strOrNull(nestedRecord(review, ["user"])?.["login"])),
            body: strOrNull(review["body"]) ?? "",
            at: strOrNull(review["submitted_at"]) ?? "",
            commit: strOrNull(review["commit_id"]),
            link: strOrNull(review["html_url"]),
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
