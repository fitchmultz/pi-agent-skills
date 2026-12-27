// Read-only GitHub queries for the watcher, built on the shared gh-client.
// Every REST read names the commit it is about, so one poll never mixes two heads.

import { basename } from "node:path";
import { QueryError, RULESETS_PLAN_LIMIT, createGhClient, login, readTogether, segment } from "./gh-client.mjs";
import { normalizeIssueComment, normalizeThread } from "./threads.mjs";

export { QueryError, login, readTogether };

const PR_FILE_LIMIT = 3000;

const MERGE_COMMIT = `oid parents(first:3){nodes{oid}}`;
// A PR's baseRefOid can lag behind the branch used to build its test merge.
const DIFF = `headRefOid headRefName headRepository{nameWithOwner} baseRefName baseRefOid baseRef{target{oid}}`;
const DEFAULT_BRANCH = `defaultBranchRef{target{oid}}`;
const POTENTIAL_MERGE = `potentialMergeCommit{${MERGE_COMMIT}}`;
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
/** State of a check run or workflow run from its `status` and `conclusion`. */
function stateOf({ status, conclusion }) {
  if (status !== "completed") return "pending";
  return PASSED.has(conclusion) ? "passed" : SKIPPED.has(conclusion) ? "skipped" : "failed";
}

function pullRequests(source) {
  if (!Array.isArray(source.pull_requests)) return undefined;
  return source.pull_requests
    .filter((item) => item?.number != null)
    .map((item) => ({ number: item.number, baseRef: item.base?.ref ?? null }));
}

export function runMatchesPrEvent(run, { prNumber, baseRef }) {
  return (
    prNumber != null &&
    run.pullRequests?.some(
      (item) => item.number === prNumber && (!baseRef || !item.baseRef || item.baseRef === baseRef),
    )
  );
}

const workflowKey = (run) => `${run.path} ${run.event}`;

// Both the workflow and its jobs can omit PR associations (notably for forks).
// A different source rules a PR out, but a matching source can target several
// bases. pull_request_target can report the base itself as the run's branch.
function foreignRun(run, { prNumber, baseRef, headRef, headRepository }) {
  if (run.pullRequests?.length) return !runMatchesPrEvent(run, { prNumber, baseRef });
  return (
    run.event === "pull_request" &&
    ((run.headBranch && headRef && run.headBranch !== headRef) ||
      (run.headRepository && headRepository && run.headRepository.toLowerCase() !== headRepository.toLowerCase()))
  );
}

async function scopePrRuns(runs, checkRuns, target, readRun) {
  const excluded = new Set();
  const unverified = new Set();
  const jobs = Map.groupBy(checkRuns, (check) => check.check_suite?.id);
  const ambiguous = [];
  for (const run of runs) {
    if (run.event !== "pull_request" && run.event !== "pull_request_target") continue;
    if (!run.pullRequests?.length) {
      const associations = jobs.get(run.suite)?.flatMap((job) => pullRequests(job) ?? []);
      if (associations?.length) run.pullRequests = associations;
    }
    if (foreignRun(run, target)) excluded.add(run.suite);
    else if (!run.pullRequests?.length) ambiguous.push(run);
  }

  // Even a lone green run could satisfy a required check or expected workflow
  // for the wrong PR. Ask once per unresolved run, not once per job.
  await readTogether(
    ambiguous.map(async (run) => {
      try {
        const detail = await readRun(run.id);
        run.pullRequests = pullRequests(detail) ?? run.pullRequests;
        run.headBranch = detail.head_branch ?? run.headBranch;
        run.headRepository = detail.head_repository?.full_name ?? run.headRepository;
      } catch (error) {
        // A supplementary read can disappear with the run. Keep the list
        // evidence, but leave authentication and rate-limit handling to the client.
        const unavailable =
          error instanceof QueryError &&
          (error.status === 404 ||
            error.status === 410 ||
            error.status >= 500 ||
            (error.status == null && error.retryable));
        if (!unavailable || error.authError || error.sso || error.rateLimit) throw error;
      }
      if (foreignRun(run, target)) excluded.add(run.suite);
      else if (!run.pullRequests?.length) unverified.add(run.suite);
    }),
  );
  return { excluded, unverified };
}

// Replay reruns in ID order, separately for each workflow and each job name.
// Unverified greens cannot erase failures or confirmed PR cancellations.
// Fork runs with no associations on either side can still restart after cancellation.
function latestByKey(items, key, suite, unverified) {
  const latest = new Map();
  for (const [name, group] of Map.groupBy(items, key)) {
    latest.set(
      name,
      group
        .sort((a, b) => a.id - b.id)
        .reduce((previous, next) => {
          if (!unverified?.has(suite(next)) || suite(previous) === suite(next) || stateOf(previous) !== "failed")
            return next;
          if (previous.conclusion !== "cancelled") return previous;
          if (unverified.has(suite(previous))) return next;
          return stateOf(next) === "failed" && next.conclusion !== "cancelled" ? next : previous;
        }),
    );
  }
  return latest;
}

/**
 * @param {string | ReturnType<typeof createGhClient>} executableOrClient
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 */
export function createGitHub(executableOrClient, options) {
  const client =
    typeof executableOrClient === "string" ? createGhClient(executableOrClient, options) : executableOrClient;

  function pullRequestNode(page, pr) {
    const node = page?.data?.repository?.pullRequest;
    if (!node) throw new QueryError(`GitHub returned no pull request for ${pr.owner}/${pr.repo}#${pr.number}`);
    return node;
  }

  function testMergeBase(commit, head) {
    const parents = commit?.parents?.nodes;
    return commit?.oid && head && parents?.length === 2 && parents[1]?.oid === head ? (parents[0]?.oid ?? null) : null;
  }

  function revisions(page, pr, workflowRefs) {
    const node = pullRequestNode(page, pr);
    const { headRefOid: head, baseRefName: baseRef, baseRefOid: baseSnapshot, state, mergeable } = node;
    const baseHead = node.baseRef?.target?.oid ?? null;
    const identity = {
      head,
      headRef: node.headRefName,
      headRepository: node.headRepository?.nameWithOwner,
      baseRef,
      baseHead,
      baseSnapshot,
      state,
      mergeable,
    };
    if (!workflowRefs) return identity;
    const defaultHead = page.data.repository.defaultBranchRef?.target?.oid ?? null;
    const testBase = testMergeBase(node.potentialMergeCommit, head);
    const mergeHead = baseHead && testBase === baseHead ? node.potentialMergeCommit.oid : null;
    // The test merge can be newer than baseRefOid but still trail the live
    // base. It identifies the race, never a source of workflow files.
    const staleBase =
      state === "OPEN" &&
      mergeable === "MERGEABLE" &&
      node.mergeStateStatus === "CLEAN" &&
      baseRef &&
      baseHead &&
      testBase !== baseHead
        ? testBase
        : null;
    const staleMerge = staleBase ? node.potentialMergeCommit.oid : null;
    return { ...identity, mergeHead, staleMerge, staleBase, defaultHead };
  }

  async function resolveWorkflowRefs({ owner, repo, number }, facts) {
    const { mergeHead, head, baseHead, state, mergeable } = facts;
    if (mergeHead || !head || !baseHead || state !== "OPEN" || mergeable !== "MERGEABLE") return;
    const result = await client.graphql(MERGE_REF, { owner, repo, expression: `refs/pull/${number}/merge` });
    const ref = result.data.repository?.object;
    const testBase = testMergeBase(ref, head);
    facts.mergeHead = testBase === baseHead ? ref.oid : null;
    if (ref && (testBase !== facts.staleBase || ref.oid !== facts.staleMerge)) {
      facts.staleMerge = null;
      facts.staleBase = null;
    }
  }

  const verifiedWorkflowTips = new Map();

  // Equal endpoints alone miss a workflow edit followed by a revert. Follow
  // the base's first parents, not commits on branches merged along the way.
  // https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api
  async function unchangedWorkflowTree({ owner, repo }, { baseHead, baseSnapshot, staleBase }, mergeBase, behind) {
    const missingBases = new Set(staleBase ? [staleBase, baseSnapshot] : [baseSnapshot]);
    // The walk proves both endpoints. Only intermediate snapshots need their own cache key.
    missingBases.delete(baseHead);
    missingBases.delete(mergeBase);
    const key = [mergeBase, ...missingBases].join(":");
    const previous = verifiedWorkflowTips.get(key);
    if (previous?.tip === baseHead) return previous.tree;
    let tip = baseHead;
    let tree = previous?.tree;
    for (let remaining = behind + 1; remaining > 0;) {
      // The distance only sizes the read. A rewritten branch still has to
      // reach the verified tip or the merge base by exact OID.
      const added = previous ? remaining - previous.behind - 1 : remaining;
      const count = Math.min(added > 0 ? added : remaining, 100);
      const page = await client.graphql(BASE_HISTORY, { owner, repo, tip, count });
      const nodes = page.data.repository?.object?.history?.nodes;
      if (nodes?.[0]?.oid !== tip) return null;
      for (const commit of nodes) {
        if (commit.oid !== tip) continue;
        tree ??= commit.file?.oid;
        if (!tree || commit.file?.oid !== tree) return null;
        missingBases.delete(tip);
        // Only joining the exact cached tip inherits proof of both bases.
        if (tip === mergeBase && missingBases.size) return null;
        const parent = commit.parents.nodes[0]?.oid;
        if (tip === mergeBase || (previous && parent === previous.tip)) {
          verifiedWorkflowTips.set(key, { tip: baseHead, tree, behind });
          return tree;
        }
        tip = parent;
        if (!tip) return null;
        remaining--;
      }
    }
    return null;
  }

  async function commitCheckRuns({ owner, repo }, sha) {
    const pages = await client.rest(`repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`);
    return pages.flatMap((page) => page.check_runs);
  }

  return {
    commitCheckRuns,
    resolveWorkflowRefs,
    /** State of the pull request and its review threads, in one snapshot per page. */
    async pullRequest(pr, { workflowRefs = false } = {}) {
      const pages = await client.graphql(pullRequestQuery(workflowRefs), pr, { paginate: true });
      const nodes = pages.map((page) => pullRequestNode(page, pr));
      const last = nodes.at(-1);
      const head = last.headRefOid;
      const prAuthor = last.author?.login ?? null;
      const allThreads = nodes
        .flatMap((node) => node.reviewThreads.nodes)
        .map((thread) => normalizeThread(thread, head, { prAuthor }));
      let rawIssueComments = last.comments?.nodes ?? [];
      if (last.comments?.pageInfo?.hasPreviousPage) {
        const commentPages = await client.graphql(ISSUE_COMMENTS, pr, { paginate: true });
        rawIssueComments = commentPages.flatMap((page) => pullRequestNode(page, pr).comments?.nodes ?? []);
      }
      const issueComments = rawIssueComments.map((comment) => normalizeIssueComment(comment, head));
      const mergeQueue = last.mergeQueueEntry
        ? {
            id: last.mergeQueueEntry.id ?? null,
            state: last.mergeQueueEntry.state ?? null,
            position: last.mergeQueueEntry.position ?? null,
            estimatedTimeToMerge: last.mergeQueueEntry.estimatedTimeToMerge ?? null,
            headCommit: last.mergeQueueEntry.headCommit?.oid ?? null,
            rollupState: last.mergeQueueEntry.headCommit?.statusCheckRollup?.state ?? null,
          }
        : null;
      return {
        url: last.url,
        isDraft: last.isDraft,
        mergedAt: last.mergedAt,
        mergeCommit: last.mergeCommit?.oid ?? null,
        mergeQueue,
        mergeState: last.mergeStateStatus,
        reviewDecision: last.reviewDecision || null,
        author: prAuthor,
        ...revisions(pages.at(-1), pr, workflowRefs),
        changedFilesCount: typeof last.changedFiles === "number" ? last.changedFiles : null,
        threads: allThreads.filter((thread) => !thread.isResolved),
        resurfacedThreads: allThreads.filter((thread) => thread.hasNewReply),
        allThreads,
        issueComments,
      };
    },

    async diffIdentity(pr, { workflowRefs = false } = {}) {
      const current = revisions(await client.graphql(diffIdentityQuery(workflowRefs), pr), pr, workflowRefs);
      if (workflowRefs) await resolveWorkflowRefs(pr, current);
      return current;
    },

    async commitExists({ owner, repo }, oid) {
      const result = await client.graphql(COMMIT_EXISTS, { owner, repo, oid });
      const repository = result?.data?.repository;
      if (!repository || !Object.hasOwn(repository, "object")) {
        throw new QueryError(`GitHub returned no repository for ${owner}/${repo}`);
      }
      if (repository.object === null) return false;
      if (typeof repository.object !== "object") {
        throw new QueryError(`GitHub returned an unexpected object for ${owner}/${repo}@${oid}`);
      }
      return repository.object.oid?.toLowerCase() === oid.toLowerCase();
    },

    // The immutable comparison's first page includes the full behind_by count.
    // https://docs.github.com/en/rest/commits/commits#compare-two-commits
    async workflowComparison({ owner, repo }, facts) {
      const { baseHead, baseSnapshot, head } = facts;
      try {
        const result = await client.rest(`repos/${owner}/${repo}/compare/${baseHead}...${head}?per_page=1`, {
          paginate: false,
        });
        if (result?.base_commit?.sha !== baseHead) return null;
        if (result.behind_by === 0) return { canInferPr: true };
        // The recorded base can be anywhere between the three-dot diff base
        // and the live tip if the branch advanced before and after opening.
        const mergeBase = result.merge_base_commit?.sha;
        if (!mergeBase || !baseSnapshot || !(result.behind_by > 0)) return null;
        const tree = await unchangedWorkflowTree({ owner, repo }, facts, mergeBase, result.behind_by);
        return tree ? { canInferPr: true, tree } : null;
      } catch (error) {
        if (error instanceof QueryError && error.status === 404 && !error.authError && !error.rateLimit && !error.sso)
          return null;
        throw error;
      }
    },

    /**
     * Complete changed file paths (including `previous_filename` on renames) for
     * a pull request bound to `(head, baseRef, baseHead)`, or `null` if the PR
     * exceeds GitHub's 3,000-file REST cap, the list is incomplete, or either
     * side of the PR diff moved during the paginated read.
     */
    async pullRequestFiles(pr, { changedFilesCount, head, baseRef, baseHead, baseSnapshot, url }) {
      if (!Number.isInteger(changedFilesCount) || changedFilesCount < 0 || changedFilesCount > PR_FILE_LIMIT)
        return null;
      if (!head || !baseRef || !baseHead) return null;
      const pages = await client.rest(`repos/${pr.owner}/${pr.repo}/pulls/${pr.number}/files?per_page=100`);
      const items = pages.flat();
      if (items.length !== changedFilesCount) return null;
      const changedFiles = new Set();
      const renamedFrom = new Map();
      for (const item of items) {
        const name = item?.filename;
        if (typeof name !== "string" || !name || changedFiles.has(name)) return null;
        changedFiles.add(name);
        if (item.status === "renamed" || item.previous_filename !== undefined) {
          if (typeof item.previous_filename !== "string" || !item.previous_filename) return null;
          renamedFrom.set(name, item.previous_filename);
        }
      }
      const after = await this.diffIdentity(pr);
      if (
        after.head !== head ||
        after.baseRef !== baseRef ||
        after.baseHead !== baseHead ||
        after.baseSnapshot !== baseSnapshot
      )
        return null;
      // GitHub.com evaluates up to 3,000 files; older Enterprise Server releases evaluate 300.
      // https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#git-diff-comparisons
      // https://docs.github.com/en/enterprise-server@3.18/actions/reference/workflows-and-actions/workflow-syntax#git-diff-comparisons
      const pathLimit = url?.startsWith("https://github.com/") ? PR_FILE_LIMIT : undefined;
      return { changedFiles: [...changedFiles], renamedFrom, pathLimit };
    },

    /**
     * Checks and workflow runs on one commit.
     *
     * Reads the commit, not the pull request: the pull request's check list
     * omits runs started by workflow_dispatch on the same commit.
     * https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference
     * https://docs.github.com/en/rest/commits/statuses#get-the-combined-status-for-a-specific-reference
     * https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository
     */
    async commitChecks(pr, sha, facts) {
      const base = `repos/${pr.owner}/${pr.repo}`;
      const [checkRuns, statusPages, runPages] = await readTogether([
        commitCheckRuns(pr, sha),
        client.rest(`${base}/commits/${sha}/status?per_page=100`),
        client.rest(`${base}/actions/runs?head_sha=${sha}&per_page=100`),
      ]);
      const allRuns = runPages
        .flatMap((page) => page.workflow_runs)
        .map((run) => ({
          id: run.id,
          name: run.name ?? null,
          path: run.path,
          event: run.event,
          suite: run.check_suite_id,
          status: run.status,
          conclusion: run.conclusion,
          link: run.html_url,
          pullRequests: pullRequests(run),
          headBranch: run.head_branch,
          headRepository: run.head_repository?.full_name,
        }));
      // A merge queue head is a separate commit shared by the whole group.
      const scope =
        facts &&
        (await scopePrRuns(allRuns, checkRuns, { ...facts, prNumber: pr.number }, (id) =>
          client.rest(`${base}/actions/runs/${id}`, { paginate: false }),
        ));
      const runs = allRuns.filter((run) => !scope?.excluded.has(run.suite));
      const bySuite = new Map(runs.map((run) => [run.suite, run]));
      const latestRun = latestByKey(runs, workflowKey, (run) => run.suite, scope?.unverified);
      // A workflow can run again on the same commit and event: a cancelled run,
      // a reopened pull request, a label. The runs can hold different jobs, so
      // every job name counts, with its newest check.
      const jobs = checkRuns.filter((check) => !scope?.excluded.has(check.check_suite?.id));
      const newest = latestByKey(
        jobs,
        (check) => {
          const run = bySuite.get(check.check_suite?.id);
          return `${run ? workflowKey(run) : `suite ${check.check_suite?.id}`}\n${check.name}`;
        },
        (check) => check.check_suite?.id,
        scope?.unverified,
      );
      const checks = [...newest.values()]
        // The check of an earlier run is not final while a later run of the same workflow is unfinished.
        .filter((check) => {
          const run = bySuite.get(check.check_suite?.id);
          return (
            !run || latestRun.get(workflowKey(run)) === run || latestRun.get(workflowKey(run)).status === "completed"
          );
        })
        .map((check) => {
          const run = bySuite.get(check.check_suite?.id);
          return {
            id: check.id,
            name: check.name,
            workflow: run?.name ?? null,
            app: check.app?.slug ?? null,
            state: stateOf(check),
            detail: check.status !== "completed" ? check.status : check.conclusion,
            link: check.html_url || check.details_url || "",
            detailsUrl: check.details_url,
            suite: check.check_suite?.id,
          };
        });
      // A workflow run exists before its jobs do. GitHub creates a job that
      // needs another job only when that job ends, and a run can end without
      // any job (approval required, invalid workflow file). So an unfinished
      // run, and a latest run that did not succeed, count even when no check says so.
      for (const run of runs) {
        const state = stateOf(run);
        const counts = state === "pending" || (state === "failed" && latestRun.get(workflowKey(run)) === run);
        if (!counts || checks.some((check) => check.suite === run.suite && check.state === state)) continue;
        checks.push({
          name: `workflow ${basename(run.path)}`,
          workflow: run.name ?? null,
          app: null,
          state,
          detail: run.status !== "completed" ? run.status : run.conclusion,
          link: run.link,
        });
      }
      for (const status of statusPages.flatMap((page) => page.statuses)) {
        checks.push({
          name: status.context,
          workflow: null,
          app: null,
          state: status.state === "success" ? "passed" : status.state === "pending" ? "pending" : "failed",
          detail: status.state,
          link: status.target_url || "",
        });
      }
      return { checks, runs };
    },

    // https://docs.github.com/en/rest/actions/workflows#list-repository-workflows
    async disabledWorkflowPaths({ owner, repo }) {
      const pages = await client.rest(`repos/${owner}/${repo}/actions/workflows?per_page=100`);
      return new Set(
        pages
          .flatMap((page) => page.workflows)
          .filter((workflow) => DISABLED.has(workflow.state))
          .map((workflow) => workflow.path),
      );
    },

    /** Target workflows run from the default branch on GitHub.com, but older
     * Enterprise Server releases use the PR base. Inspect both candidates there.
     * https://docs.github.com/en/enterprise-server@3.19/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_target
     */
    async workflowFiles(pr, { head, mergeHead, staleMerge, defaultHead, baseHead, canInferPr, tree, url }) {
      const result = await client.graphql(WORKFLOWS, {
        owner: pr.owner,
        repo: pr.repo,
        head: `${head}:.github/workflows`,
        canInferPr,
        source: `${mergeHead ?? head}:.github/workflows`,
        target: `${defaultHead}:.github/workflows`,
        stale: staleMerge ? `${staleMerge}:.github/workflows` : undefined,
        checkStale: Boolean(staleMerge),
        base: `${baseHead}:.github/workflows`,
        checkBase: baseHead !== defaultHead && !url?.startsWith("https://github.com/"),
      });
      const repository = result?.data?.repository;
      if (!repository) throw new QueryError(`GitHub returned no repository for ${pr.owner}/${pr.repo}`);
      // With unchanged base history, PR edits are safe to read from the head
      // only if the test merge on that history preserved its exact tree.
      if (!mergeHead) {
        const source = repository.pull_request;
        if (!tree || !source?.oid || !source.entries) return null;
        if (source.oid !== tree && (!staleMerge || repository.stale?.oid !== source.oid)) return null;
      }
      const files = (tree, event, canInfer = false) =>
        (tree?.entries ?? [])
          .filter((entry) => entry.type === "blob" && /\.ya?ml$/.test(entry.name))
          .map((entry) => ({
            path: `.github/workflows/${entry.name}`,
            text: entry.object?.text ?? null,
            event,
            canInfer,
          }));
      return [
        ...files(repository.pull_request, "pull_request", canInferPr),
        // If the base moved, a deleted workflow may only be visible on the head.
        // Neither tree can establish which triggers applied at dispatch.
        ...files(repository.head, "pull_request"),
        ...files(repository.pull_request_target, "pull_request_target"),
        ...files(repository.base, "pull_request_target"),
      ];
    },

    /**
     * Names of the status checks GitHub requires before merging into `baseRef`,
     * from rulesets and from classic branch protection.
     * https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch
     * https://docs.github.com/en/rest/branches/branches#get-a-branch
     */
    async requiredChecks(pr, baseRef) {
      const base = `repos/${pr.owner}/${pr.repo}`;
      const [rulePages, branchPages] = await readTogether([
        client.rest(`${base}/rules/branches/${segment(baseRef)}?per_page=100`).catch((error) => {
          if (
            error instanceof QueryError &&
            error.status === 403 &&
            !error.rateLimit &&
            !error.sso &&
            RULESETS_PLAN_LIMIT.test(error.message)
          )
            return [];
          throw error;
        }),
        client.rest(`${base}/branches/${segment(baseRef)}`),
      ]);
      const names = rulePages
        .flat()
        .filter((rule) => rule.type === "required_status_checks")
        .flatMap((rule) => rule.parameters.required_status_checks.map((check) => check.context));
      const classic = branchPages[0]?.protection?.required_status_checks;
      if (classic && classic.enforcement_level !== "off") names.push(...(classic.contexts ?? []));
      return [...new Set(names)];
    },

    /**
     * Text that reviewers left on the pull request, newest first: issue comments
     * and review bodies. A review names its commit; a comment does not.
     */
    async reviewTexts(pr, facts) {
      const base = `repos/${pr.owner}/${pr.repo}`;
      const reviewText = (review) => ({
        author: login(review.user?.login),
        body: review.body ?? "",
        at: review.submitted_at,
        commit: review.commit_id,
        link: review.html_url || null,
      });
      if (Array.isArray(facts?.issueComments)) {
        const reviewPages = await client.rest(`${base}/pulls/${pr.number}/reviews?per_page=100`);
        return [
          ...facts.issueComments.map((comment) => ({
            author: login(comment.author),
            body: comment.body ?? "",
            at: comment.updatedAt,
            commit: null,
            link: comment.url || null,
          })),
          ...reviewPages.flat().map(reviewText),
        ].sort((a, b) => (a.at < b.at ? 1 : -1));
      }
      const [commentPages, reviewPages] = await readTogether([
        client.rest(`${base}/issues/${pr.number}/comments?per_page=100`),
        client.rest(`${base}/pulls/${pr.number}/reviews?per_page=100`),
      ]);
      return [
        ...commentPages.flat().map((comment) => ({
          author: login(comment.user?.login),
          body: comment.body ?? "",
          at: comment.updated_at,
          commit: null,
          link: comment.html_url || null,
        })),
        ...reviewPages.flat().map(reviewText),
      ].sort((a, b) => (a.at < b.at ? 1 : -1));
    },
  };
}
