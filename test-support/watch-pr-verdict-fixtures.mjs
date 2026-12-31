// The watch-pr skill's watcher, run as agents run it: the real script, a
// configuration file, and a GitHub CLI executable on PATH. The CLI is the
// offline fixture; every scenario below replays GitHub API bodies.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { advanceWatchClock, runWithHarness } from "./watch-pr-harness.mjs";
const { runWatchPr } = await import("../skills/watch-pr/scripts/watch-pr.mjs");
const { runPrThreads } = await import("../skills/watch-pr/scripts/pr-threads.mjs");

const script = fileURLToPath(new URL("../skills/watch-pr/scripts/watch-pr.mjs", import.meta.url));
const threadsScript = fileURLToPath(new URL("../skills/watch-pr/scripts/pr-threads.mjs", import.meta.url));
const fastClock = new URL("../test/fixtures/fast-clock.mjs", import.meta.url).href;
const fixture = readFileSync(new URL("../test/fixtures/watch-pr-verdict-gh.mjs", import.meta.url), "utf8");

export const HEAD = "abe04d463cbda8f7f34b2237de00fcea57cb4c45";
export const OLD = "11a9aa048330dd5d4ea528e1884db45fcc7054b1";
export const BASE = "000000000000000000000000000000000000base";
/**
 * @typedef {Record<string, unknown>} JsonObject
 * @typedef {Record<string, number | string>} Headers
 * @typedef {{
 *   stderr: string, status?: number, headers?: Headers, body?: JsonObject,
 *   endpoint?: string, query?: string, firstPage?: JsonObject, firstHeaders?: Headers
 * }} Failure
 * @typedef {{
 *   id?: string, databaseId?: number | string, author?: unknown, user?: {login?: string} | null,
 *   body: string, html_url?: string, url?: string, createdAt?: string, updatedAt?: string,
 *   updated_at?: string, isMinimized?: boolean
 * }} IssueComment
 * @typedef {JsonObject & {
 *   id?: string, headRefOid?: string, baseRefOid?: string, baseRef?: ReturnType<typeof ref> | null,
 *   mergeQueueEntry?: JsonObject & {headCommit?: {oid: string} | null} | null
 * }} PullRequest
 * @typedef {Record<string, string | null>} Workflows
 * @typedef {{
 *   pullRequest?: PullRequest, fail?: Failure, defaultHead?: string, missingHeadRef?: boolean,
 *   latency?: { endpoint: string, milliseconds: number },
 *   issueComments?: unknown[], allIssueComments?: unknown[], issueCommentsHasPreviousPage?: boolean,
 *   comments?: IssueComment[], threads?: unknown[], dispositions?: Record<string, unknown[]>,
 *   summary?: { viewer?: string, preflight?: JsonObject, comments?: IssueComment[], confirmed?: boolean, lost?: boolean, atResolve?: Record<string,IssueComment | null> },
 *   dispositionErrors?: Record<string, JsonObject>,
 *   workflowHistory?: Record<string, unknown[]>, workflowTrees?: Record<string, string | null>,
 *   workflows?: Workflows, workflowsByRevision?: Record<string, Workflows>, commitObjects?: JsonObject,
 *   mergeRef?: unknown, confirmMergeState?: string, confirmMerge?: unknown, confirmHead?: string,
 *   confirmState?: string, confirmIsDraft?: boolean, confirmReviewDecision?: string | null,
 *   confirmBaseRef?: string, confirmBaseHead?: string, confirmDefaultHead?: string,
 *   confirmPullRequest?: PullRequest,
 *   replyComment?: unknown, resolveConfirmed?: boolean, comparison?: unknown,
 *   runs?: (JsonObject & {id: number})[], runDetails?: Record<number, unknown>, workflowPages?: unknown[][],
 *   commits?: string[], forcePushes?: unknown[], checkRuns?: unknown[], checkRunsBySha?: Record<string, unknown[]>,
 *   checkRunPagesBySha?: Record<string, unknown[][]>,
 *   statusesBySha?: Record<string, unknown[]>, runsBySha?: Record<string, unknown[]>, restEtags?: Record<string, string>,
 *   statuses?: unknown[], queueHead?: string, queueCheckRuns?: unknown[],
 *   queueStatuses?: unknown[], queueRuns?: unknown[], rules?: unknown[], branch?: unknown,
 *   reviews?: unknown[], prFiles?: unknown[]
 * }} Poll
 * @typedef {Poll[] | Record<string, Poll[]>} PollScenario
 * @typedef {{
 *   args?: string[], config?: JsonObject | string | null, env?: NodeJS.ProcessEnv,
 *   fail?: Failure, subprocess?: boolean
 * }} CliOptions
 * @typedef {{
 *   program: string, argv: readonly string[], at: number, input: JsonObject | null,
 *   env: {hasGhToken: boolean, hasGithubToken: boolean}
 * }} CliCall
 */

/** @template T
 * @param {T | undefined} value
 * @returns {T}
 */
export function defined(value) {
  assert.ok(value !== undefined);
  return value;
}

/** @param {unknown} value
 * @returns {value is JsonObject}
 */
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
export function object(value) {
  assert.ok(isObject(value));
  return value;
}

/** @param {unknown} value */
export function objects(value) {
  assert.ok(Array.isArray(value));
  return value.map(object);
}

/** @param {unknown} value */
export function stringValue(value) {
  assert.ok(typeof value === "string");
  return value;
}

/** @param {string} text */
export function parseObject(text) {
  return object(JSON.parse(text));
}

/** @param {string} log
 * @returns {CliCall[]}
 */
function readCalls(log) {
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const { program, argv, at, input, env } = parseObject(line);
      assert.ok(Array.isArray(argv));
      assert.ok(typeof at === "number");
      const { hasGhToken, hasGithubToken } = object(env);
      assert.ok(typeof hasGhToken === "boolean" && typeof hasGithubToken === "boolean");
      return {
        program: stringValue(program),
        argv: argv.map(stringValue),
        at,
        input: input === null ? null : object(input),
        env: { hasGhToken, hasGithubToken },
      };
    });
}

/** @param {string[]} lines
 * @returns {[string, ...string[]]}
 */
function nonempty(lines) {
  const [first, ...rest] = lines;
  return [defined(first), ...rest];
}

/** @param {string} oid */
export const ref = (oid) => ({ target: { oid } });
/** @param {string} oid */
export const merge = (oid, base = BASE, head = HEAD) => ({ oid, parents: { nodes: [{ oid: base }, { oid: head }] } });
export const DURABLE = "Pi Durable Review";
export const CURSOR = "Cursor Automation: PR Bug Review - Maintained Repos";
const CONFIG = {
  "*": { gh: "gh-personal" },
  fitchmultz: {
    reviewers: [
      { name: DURABLE, check: DURABLE },
      { name: "Cursor automation", check: CURSOR },
    ],
  },
  acme: {
    gh: "gh-work",
    reviewers: [
      {
        name: "Greptile",
        author: "greptile-apps[bot]",
        verdict: "Confidence Score: (\\d+/\\d+)",
        pass: "5/5",
        commit: "/commit/([0-9a-f]{40})",
      },
    ],
  },
  "acme/app": { mergeWithoutApproval: true, reviewers: [{ name: "Review bot", check: "Review bot" }] },
};

// The `on:` sections of fitchmultz/pi's workflows on 2026-11-10 (paths shortened).
export const PI_WORKFLOWS = {
  "ci.yml":
    "name: CI\n\non:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n  workflow_dispatch:\n\njobs: {}\n",
  "nix.yml":
    "name: Nix\n\n# Release tags are built exactly as tagged.\non:\n  push:\n    tags:\n      - 'v*.*.*'\n  pull_request:\n    branches: [main]\n    paths:\n      - 'flake.nix'\n      - 'nix/**'\n  workflow_run:\n    workflows: [CI]\n\njobs: {}\n",
  "env.yml":
    'name: Environments\non:\n  push:\n    branches: [main, "durable-env-*"]\n    paths: ["packages/env/**"]\n  pull_request:\n    branches: [main]\n    paths: ["packages/env/**", ".github/workflows/env.yml"]\n  workflow_dispatch:\n\njobs: {}\n',
  "pr-gate.yml": "name: PR Gate\n\non:\n  pull_request_target:\n    types: [opened]\n\njobs: {}\n",
  "npm-audit.yml": "name: npm audit\n\non:\n  schedule:\n    - cron: '37 7 * * *'\n  workflow_dispatch:\n\njobs: {}\n",
};

let nextId = 1;
/**
 * @param {string} name
 * @param {string | null} conclusion
 * @param {number} [suite]
 * @param {string} [status]
 */
export const check = (name, conclusion, suite = nextId, status) => ({
  id: nextId++,
  name,
  status: status ?? (conclusion === null ? "in_progress" : "completed"),
  conclusion,
  details_url: `https://example.test/${encodeURIComponent(name)}`,
  check_suite: { id: suite },
  app: { slug: "app" },
});
/** @param {PullRequest} [overrides] */
export const open = (overrides = {}) => ({
  url: "https://github.com/fitchmultz/pi/pull/418",
  state: "OPEN",
  isDraft: false,
  mergedAt: null,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: null,
  headRefOid: HEAD,
  baseRefName: "main",
  baseRefOid: BASE,
  baseRef: ref(overrides.baseRefOid ?? BASE),
  potentialMergeCommit: merge("merge", overrides.baseRefOid, overrides.headRefOid),
  mergeCommit: null,
  ...overrides,
});
/**
 * @param {string} path
 * @param {number | null} line
 * @param {string} body
 */
export const thread = (path, line, body) => ({
  id: `PRRT_${nextId++}`,
  isResolved: false,
  path,
  line,
  originalLine: line,
  comments: { nodes: [{ id: `PRRC_${nextId++}`, author: { login: "cursor" }, body }] },
});
export const reviewersPassed = () => [check(DURABLE, "success"), check(CURSOR, "success")];
export const CI_SUITE = 116071010177;
/** @param {string | null} last */
export const ciJobs = (last) => [
  check("build-check", "success", CI_SUITE),
  check("test (coding-agent)", "success", CI_SUITE),
  check("macos-restart-background", last, CI_SUITE),
];
export const CI_RUN = "https://github.com/fitchmultz/pi/actions/runs/42858443183";
export const watchedPr = { number: 418, base: { ref: "main" }, head: { sha: HEAD } };
/**
 * @param {string} event
 * @param {string | null} [conclusion]
 * @param {{number: number, base: {ref: string}, head?: {sha: string}}[]} [pullRequests]
 */
export const ciRun = (event, conclusion = "success", pullRequests) => ({
  id: 42858443183,
  path: ".github/workflows/ci.yml",
  event,
  check_suite_id: CI_SUITE,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  html_url: CI_RUN,
  ...(pullRequests !== undefined ? { pull_requests: pullRequests } : {}),
  ...(pullRequests === undefined && (event === "pull_request" || event === "pull_request_target")
    ? { pull_requests: [watchedPr] }
    : {}),
});

/** @param {Poll} state */
function issueCommentsFor(state) {
  return (
    state.issueComments ??
    (state.comments ?? []).map((comment, index) => ({
      id: comment.id ?? `IC_fixture_${index}`,
      fullDatabaseId: comment.databaseId,
      author:
        comment.author ??
        (comment.user?.login !== undefined && comment.user.login !== ""
          ? { __typename: /\[bot\]$/i.test(comment.user.login) ? "Bot" : "User", login: comment.user.login }
          : null),
      body: comment.body,
      url: comment.html_url ?? comment.url ?? null,
      createdAt: comment.createdAt ?? comment.updated_at ?? null,
      updatedAt: comment.updatedAt ?? comment.updated_at ?? comment.createdAt ?? null,
      isMinimized: Boolean(comment.isMinimized),
    }))
  );
}

/** @param {Poll} state */
function defaultBranchHead(state) {
  return state.defaultHead ?? state.pullRequest?.baseRef?.target.oid;
}

/** @typedef {(name: string) => string} Field */

/** @param {Poll} state
 * @param {Field} field
 */
function workflowTrees(state, field) {
  /** @param {string} key */
  const tree = (key) => {
    const sha = defined(field(key).split(":")[0]);
    if (state.workflowTrees?.[sha] === null) {
      return null;
    }
    const workflows = state.workflowsByRevision?.[sha] ?? state.workflows ?? {};
    const entries = Object.entries(workflows)
      .sort(([left], [right]) => {
        if (left === right) {
          return 0;
        }
        return left < right ? -1 : 1;
      })
      .map(([name, text]) => ({ name, type: "blob", object: { text } }));
    return { oid: state.workflowTrees?.[sha], entries };
  };
  return {
    data: {
      repository: {
        ...(field("canInferPr") === "false" ? { head: tree("head") } : {}),
        ...(field("checkStale") === "true" ? { stale: { oid: tree("stale")?.oid } } : {}),
        pull_request: tree("source"),
        pull_request_target: tree("target"),
        ...(field("checkBase") === "true" ? { base: tree("base") } : {}),
      },
    },
  };
}

/** @param {Poll} state
 * @param {unknown} node
 */
function pullRequestResponse(state, node, defaultHead = defaultBranchHead(state)) {
  return { data: { repository: { defaultBranchRef: { target: { oid: defaultHead } }, pullRequest: node } } };
}

/** @param {Poll} state @param {string} query */
function threadedPullRequest(state, query) {
  const missing = state.missingHeadRef === true && query.includes("compare(");
  const response = pullRequestResponse(state, {
    ...pullRequestWithCommits(state),
    ...(missing ? { baseRef: { compare: null } } : {}),
    comments: {
      pageInfo: { hasPreviousPage: Boolean(state.issueCommentsHasPreviousPage) },
      nodes: issueCommentsFor(state),
    },
    reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: state.threads ?? [] },
  });
  if (!missing) {
    return response;
  }
  return {
    ...response,
    errors: [
      {
        type: "NOT_FOUND",
        path: ["repository", "pullRequest", "baseRef", "compare"],
        message: "GitHub could not find the requested resource",
      },
    ],
  };
}

/** @param {Poll} state */
function pullRequestWithCommits(state) {
  return {
    ...state.pullRequest,
    commits: { nodes: (state.commits ?? []).map((oid) => ({ commit: { oid } })) },
    timelineItems: { nodes: state.forcePushes ?? [] },
  };
}

/** @param {Poll} state @param {string} query */
function confirmedPullRequest(state, query) {
  const pr = defined(state.pullRequest);
  const { mergeQueueEntry, ...overrides } = state.confirmPullRequest ?? {};
  return pullRequestResponse(
    state,
    {
      state: state.confirmState ?? pr["state"],
      isDraft: state.confirmIsDraft ?? pr["isDraft"],
      mergeable: pr["mergeable"],
      mergeStateStatus: state.confirmMergeState ?? pr["mergeStateStatus"],
      reviewDecision: state.confirmReviewDecision !== undefined ? state.confirmReviewDecision : pr["reviewDecision"],
      potentialMergeCommit: state.confirmMerge ?? pr["potentialMergeCommit"],
      headRefOid: state.confirmHead ?? pr.headRefOid,
      headRefName: pr["headRefName"],
      headRepository: pr["headRepository"],
      baseRefName: state.confirmBaseRef ?? pr["baseRefName"],
      baseRefOid: pr.baseRefOid,
      baseRef: state.confirmBaseHead !== undefined ? ref(state.confirmBaseHead) : pr.baseRef,
      ...overrides,
      ...(query.includes("mergeQueueEntry")
        ? { mergeQueueEntry: mergeQueueEntry === undefined ? pr.mergeQueueEntry : mergeQueueEntry }
        : {}),
    },
    state.confirmDefaultHead,
  );
}

/** @param {Poll} state
 * @param {string} query
 * @param {Field} field
 * @param {CliCall[]} calls
 * @param {JsonObject | null} input
 */
function graphqlResponse(state, query, field, calls, input) {
  if (/viewer\{login\}|addComment\(|updateIssueComment\(/.test(query)) {
    return summaryResponse(state, query, input);
  } else if (query.includes("reviewThreads")) {
    return threadedPullRequest(state, query);
  } else if (query.includes("commits(last:10)")) {
    return pullRequestResponse(state, pullRequestWithCommits(state));
  } else if (query.includes("comments(first:100")) {
    return pullRequestResponse(state, {
      comments: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: state.allIssueComments ?? issueCommentsFor(state),
      },
    });
  } else if (query.includes("history(first:")) {
    const nodes = state.workflowHistory?.[field("tip")]?.slice(0, Number(field("count")));
    return { data: { repository: { object: { history: { nodes } } } } };
  } else if (query.includes("pull_request:object(expression")) {
    return workflowTrees(state, field);
  } else if (query.includes("object(expression")) {
    return { data: { repository: { object: state.mergeRef ?? null } } };
  } else if (query.includes("object(oid:$oid)")) {
    const oid = field("oid");
    const commit = state.commitObjects?.[oid] ?? null;
    return { data: { repository: { object: commit } } };
  } else if (query.includes("headRefOid") && !query.includes("node(id:$id)")) {
    return confirmedPullRequest(state, query);
  }
  return threadResponse(state, query, field, calls, input);
}

/** @param {Poll} state
 * @param {string} query
 * @param {JsonObject | null} input
 */
function summaryResponse(state, query, input) {
  const summary = defined(state.summary);
  const pr = defined(state.pullRequest);
  const comments = summary.comments ?? state.comments ?? [];
  if (query.includes("viewer{login}")) {
    const data = pullRequestResponse(state, {
      ...pr,
      comments: { nodes: comments, pageInfo: { hasNextPage: false, endCursor: null } },
    }).data;
    /** @type {JsonObject} */
    const targets = {};
    for (const match of query.matchAll(/(thread\d+):node\(id:"([^"]+)"\)/g)) {
      const id = defined(match[2]);
      targets[defined(match[1])] = summary.preflight?.[id] ?? state.dispositions?.[id]?.[0];
    }
    return { data: { ...data, ...targets, viewer: { login: summary.viewer ?? "author" } } };
  }
  const create = query.includes("addComment(");
  const variables = object(input?.["variables"]);
  const id = create ? "IC_summary" : stringValue(variables["id"]);
  assert.equal(variables["id"], create ? pr.id : "IC_summary");
  const node = {
    id,
    author: pr["author"],
    url: `${String(pr["url"])}#issuecomment-10`,
    body: stringValue(variables["body"]),
    isMinimized: false,
  };
  if (summary.lost !== true) {
    summary.comments = [...comments.filter((old) => old.id !== id), node];
  }
  const saved = summary.confirmed === false ? null : node;
  return {
    data: create ? { addComment: { commentEdge: { node: saved } } } : { updateIssueComment: { issueComment: saved } },
  };
}

/** @param {Poll} state
 * @param {Field} field
 */
function summaryAtResolve(state, field) {
  const replacement = state.summary?.atResolve?.[field("id")];
  if (replacement !== undefined) {
    return replacement;
  }
  return (state.summary?.comments ?? state.comments)?.find((comment) => comment.id === field("summaryId"));
}

/** @param {Poll} state
 * @param {string} query
 * @param {Field} field
 * @param {CliCall[]} calls
 * @param {JsonObject | null} input
 */
function threadResponse(state, query, field, calls, input) {
  if (query.includes("node(id:$id)")) {
    const id = field("id");
    if (state.dispositionErrors?.[id] !== undefined) {
      return { data: { node: null }, errors: [state.dispositionErrors[id]] };
    }
    const priorLookups = calls.filter(
      (call) => call.argv.includes(`id=${id}`) && call.argv.some((arg) => arg.includes("node(id:$id)")),
    ).length;
    const node = defined(state.dispositions)[id]?.[priorLookups - 1] ?? null;
    if (query.includes("summary:node(id:$summaryId)")) {
      return { data: { node, summary: summaryAtResolve(state, field) } };
    }
    return { data: { node } };
  } else if (query.includes("updatePullRequest")) {
    if (!input || object(input["variables"])["id"] !== defined(state.pullRequest).id) {
      throw new Error("Expected the PR ID and updated body on stdin");
    }
    return { data: { updatePullRequest: { pullRequest: input["variables"] } } };
  } else if (query.includes("{id body url}")) {
    return pullRequestResponse(state, state.pullRequest);
  } else if (query.includes("addPullRequestReviewThreadReply")) {
    const threadId = field("threadId");
    const body = field("body");
    return {
      data: {
        addPullRequestReviewThreadReply: {
          comment: state.replyComment ?? {
            id: "PRRC_reply_1",
            fullDatabaseId: "999001",
            url: "https://github.com/example/repo/pull/418#discussion_r999001",
            createdAt: "2026-11-20T00:00:00Z",
            author: { login: "author" },
            threadId,
            body,
          },
        },
      },
    };
  } else if (query.includes("resolveReviewThread")) {
    const threadId = field("threadId");
    return {
      data: {
        resolveReviewThread: {
          thread: { id: threadId, isResolved: state.resolveConfirmed ?? true },
        },
      },
    };
  } else if (query.includes("minimizeComment")) {
    return {
      data: {
        minimizeComment: {
          minimizedComment: { isMinimized: state.resolveConfirmed ?? true },
        },
      },
    };
  }
  throw new Error("Unexpected GraphQL query");
}

/** @typedef {(value: unknown, status?: number, headers?: Headers) => void} Print */

/** @param {Poll} state
 * @param {string} path
 * @param {boolean} paginate
 * @param {Print} print
 */
function printRest(state, path, paginate, print) {
  const prior = priorEvidencePages(state, path);
  if (prior !== null) {
    for (const page of paginate ? prior : prior.slice(0, 1)) {
      print(page);
    }
    return;
  }
  if (!paginate) {
    print(nonPaginatedRest(state, path));
    return;
  }
  const sha = defined(defined(state.pullRequest).headRefOid);
  if (path.includes(`/commits/${sha}/check-runs`)) {
    print({ check_runs: state.checkRuns ?? [] });
  } else if (path.includes(`/commits/${sha}/status`)) {
    print({ statuses: state.statuses ?? [] });
  } else if (path.includes(`/actions/runs?head_sha=${sha}`)) {
    print({ workflow_runs: state.runs ?? [] });
  } else if (path.endsWith("/actions/workflows?per_page=100")) {
    for (const workflows of state.workflowPages ?? [[]]) {
      print({ workflows });
    }
  } else {
    printOtherRest(state, path, print);
  }
}

/** @param {Poll} state @param {string} path @returns {unknown[] | null} */
function priorEvidencePages(state, path) {
  const commit = /\/commits\/([^/]+)\/(check-runs|status)\?/.exec(path);
  const run = /\/actions\/runs\?head_sha=([^&]+)/.exec(path);
  const sha = commit?.[1] ?? run?.[1];
  const pr = defined(state.pullRequest);
  const queueSha = state.queueHead ?? pr.mergeQueueEntry?.headCommit?.oid;
  if (sha === undefined || [pr.headRefOid, queueSha].includes(sha)) {
    return null;
  }
  if (run !== null) {
    return [{ workflow_runs: state.runsBySha?.[sha] ?? [] }];
  }
  if (commit?.[2] === "status") {
    return [{ statuses: state.statusesBySha?.[sha] ?? [] }];
  }
  return (state.checkRunPagesBySha?.[sha] ?? [state.checkRunsBySha?.[sha] ?? []]).map((check_runs) => ({ check_runs }));
}

/** @param {Poll} state @param {string} path */
function nonPaginatedRest(state, path) {
  const pr = defined(state.pullRequest);
  const base = pr.baseRef?.target.oid;
  const sha = defined(pr.headRefOid);
  if (path.endsWith(`/compare/${String(base)}...${sha}?per_page=1`)) {
    return state.comparison ?? { base_commit: { sha: base }, behind_by: 0 };
  }
  if (/\/actions\/runs\/\d+$/.test(path)) {
    const id = Number(path.split("/").at(-1));
    return state.runDetails?.[id] ?? defined(state.runs).find((run) => run.id === id);
  }
  throw new Error(`REST read without --paginate: ${path}`);
}

/** @param {Poll} state
 * @param {string} path
 * @param {Print} print
 */
function printOtherRest(state, path, print) {
  const queueSha = state.queueHead ?? state.pullRequest?.mergeQueueEntry?.headCommit?.oid;
  if (queueSha !== undefined && path.includes(`/commits/${queueSha}/check-runs`)) {
    print({ check_runs: state.queueCheckRuns ?? [] });
  } else if (queueSha !== undefined && path.includes(`/commits/${queueSha}/status`)) {
    print({ statuses: state.queueStatuses ?? [] });
  } else if (queueSha !== undefined && path.includes(`/actions/runs?head_sha=${queueSha}`)) {
    print({ workflow_runs: state.queueRuns ?? [] });
  } else {
    printRepository(state, path, print);
  }
}

/** @param {Poll} state
 * @param {string} path
 * @param {Print} print
 */
function printRepository(state, path, print) {
  if (path.includes("/rules/branches/")) {
    print(state.rules ?? []);
  } else if (path.includes("/branches/")) {
    print(state.branch ?? { protection: { enabled: false } });
  } else if (/\/issues\/\d+\/comments/.test(path)) {
    print(state.comments ?? []);
  } else if (/\/pulls\/\d+\/reviews/.test(path)) {
    print(state.reviews ?? []);
  } else if (/\/pulls\/\d+\/files/.test(path)) {
    print(state.prFiles ?? []);
  } else {
    throw new Error(`Unexpected REST path: ${path}`);
  }
}

/** @param {string} path
 * @param {string} query
 * @param {Failure} fail
 */
function shouldFail(path, query, fail) {
  return (
    (fail.endpoint === undefined || path.includes(fail.endpoint)) &&
    (fail.query === undefined || query.includes(fail.query))
  );
}

/** @param {PollScenario} polls */
function createPollReader(polls) {
  /** @type {Map<string, number>} */
  const pollByClient = new Map();
  /** @param {string} program @param {string} query @param {string} path @returns {Poll} */
  return (program, query, path) => {
    const key = Array.isArray(polls) ? "" : program;
    let poll = pollByClient.get(key) ?? -1;
    if (query.includes("reviewThreads") || query.includes("commits(last:10)")) {
      poll += 1;
      pollByClient.set(key, poll);
    }
    const states = Array.isArray(polls) ? polls : (polls[program] ?? []);
    const state = states[Math.max(0, Math.min(poll, states.length - 1))] ?? {};
    if (state.latency !== undefined && path.includes(state.latency.endpoint)) {
      advanceWatchClock(state.latency.milliseconds);
    }
    return state;
  };
}

/** @param {PollScenario} polls
 * @param {Failure} [fail]
 * @returns {{calls: CliCall[], handler: import("./watch-pr-harness.mjs").MockCliHandler}}
 */
function createVerdictCliHandler(polls = [], fail) {
  /** @type {CliCall[]} */
  const calls = [];
  const allowedClis = new Set(["gh", "gh-personal", "gh-work", "gh-other"]);
  const readPoll = createPollReader(polls);
  return {
    calls,
    handler: {
      accept(command) {
        return allowedClis.has(basename(command));
      },
      invoke(command, argv, options, stdinText) {
        const program = basename(command);
        if (argv[0] === "auth" && argv[1] === "token") {
          return { code: 1, stdout: "", stderr: "" };
        }
        const input =
          argv.includes("--input") && stdinText !== undefined && stdinText !== "" ? parseObject(stdinText) : null;
        const childEnv = isObject(options?.["env"]) ? options["env"] : {};
        calls.push({
          program,
          argv,
          at: Date.now(),
          input,
          env: {
            hasGhToken: "GH_TOKEN" in childEnv,
            hasGithubToken: "GITHUB_TOKEN" in childEnv,
          },
        });
        if (!argv.some((arg, index) => arg === "--jq" && argv[index + 1] === ".")) {
          throw new Error("The fixture only supports gh api --jq . output.");
        }
        let stdout = "";
        /** @type {Print} */
        const print = (value, status = 200, headers = {}) => {
          if (argv.includes("--include")) {
            stdout += `HTTP/2.0 ${status} ${status === 200 ? "OK" : "Error"}\n`;
            for (const [name, headerVal] of Object.entries(headers)) {
              stdout += `${name}: ${headerVal}\r\n`;
            }
            stdout += "\r\n";
          }
          if (value !== undefined) {
            stdout += `${JSON.stringify(value)}\n`;
          }
        };
        /** @param {Failure} error */
        const failure = ({ stderr, body, status, headers }) => {
          if (status !== undefined || body !== undefined) {
            print(body, status, headers);
          }
          return { code: 1, stdout, stderr: `${stderr}\n` };
        };
        if (fail) {
          return failure(fail);
        }
        /** @type {Field} */
        const field = (name) => argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
        const query = input?.["query"] === undefined ? field("query") : stringValue(input["query"]);
        const path = defined(argv[1]);
        const state = readPoll(program, query, path);
        if (state.fail && shouldFail(path, query, state.fail)) {
          if (state.fail.firstPage) {
            print(state.fail.firstPage, 200, state.fail.firstHeaders);
          }
          return failure(state.fail);
        }
        if (argv[0] !== "api") {
          throw new Error(`Unexpected fixture command: ${JSON.stringify(argv)}`);
        }
        if (path === "graphql") {
          print(graphqlResponse(state, query, field, calls, input));
        } else {
          const etag = state.restEtags?.[path];
          if (etag !== undefined && argv.includes(`If-None-Match: ${etag}`)) {
            print(undefined, 304, { ETag: etag });
          } else {
            printRest(state, path, argv.includes("--paginate"), (body, status, headers) =>
              print(body, status, etag === undefined ? headers : { ...headers, ETag: etag }),
            );
          }
        }
        return { code: 0, stdout, stderr: "" };
      },
    },
  };
}

/** Runs the watcher against a scenario. `gh` records which executable ran each read.
 * @param {PollScenario} polls
 * @param {CliOptions & {repo?: string, fastClock?: boolean, cwd?: string}} [options]
 */
export async function watch(
  polls,
  {
    args = ["--once"],
    repo = "fitchmultz/pi",
    config = CONFIG,
    env = {},
    fail,
    fastClock: useFastClock = true,
    subprocess = false,
    cwd,
  } = {},
) {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-verdict-"));
  try {
    const configFile = join(temp, "watch-pr.json");
    if (config !== null) {
      writeFileSync(configFile, typeof config === "string" ? config : JSON.stringify(config));
    }

    if (subprocess) {
      for (const name of ["gh", "gh-personal", "gh-work", "gh-other"]) {
        writeFileSync(join(temp, name), `#!${process.execPath}\n${fixture}`, { mode: 0o755 });
      }
      const scenario = join(temp, "scenario.json");
      const log = join(temp, "calls.ndjson");
      const sleepLog = join(temp, "sleeps.txt");
      writeFileSync(scenario, JSON.stringify({ polls, fail }));
      writeFileSync(log, "");
      writeFileSync(sleepLog, "");
      const nodeArgs = useFastClock
        ? ["--import", fastClock, script, "418", "--repo", repo, ...args]
        : [script, "418", "--repo", repo, ...args];
      const result = spawnSync(process.execPath, nodeArgs, {
        encoding: "utf8",
        ...(cwd !== undefined ? { cwd } : {}),
        env: {
          PATH: `${temp}:${process.env["PATH"] ?? ""}`,
          WATCH_PR_CONFIG: configFile,
          WATCH_PR_SCENARIO: scenario,
          WATCH_PR_FIXTURE_LOG: log,
          ...(useFastClock ? { WATCH_PR_SLEEP_LOG: sleepLog } : {}),
          ...env,
        },
      });
      const calls = readCalls(log);
      const sleeps = readFileSync(sleepLog, "utf8").trim().split("\n").filter(Boolean).map(Number);
      return {
        code: result.status,
        out: result.stdout,
        err: result.stderr,
        lines: nonempty(result.stdout.trimEnd().split("\n")),
        gh: [...new Set(calls.map((call) => basename(call.program)))],
        calls,
        sleeps,
      };
    }

    const { calls, handler } = createVerdictCliHandler(polls, fail);
    const runEnv = {
      ...process.env,
      WATCH_PR_CONFIG: configFile,
      ...env,
    };
    const { code, stdout, stderr, sleeps } = await runWithHarness(
      () => runWatchPr(["418", "--repo", repo, ...args], runEnv),
      { fastClock: useFastClock, cliHandler: handler },
    );
    return {
      code,
      out: stdout,
      err: stderr,
      lines: nonempty(stdout.trimEnd().split("\n")),
      gh: [...new Set(calls.map((call) => basename(call.program)))],
      calls,
      sleeps,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Runs `pr-threads.mjs` against the offline GitHub CLI fixture.
 * @param {Poll[]} polls
 * @param {CliOptions & {bodyFileContent?: string, input?: unknown, inputFile?: unknown}} [options]
 */
export async function runThreads(
  polls,
  { args = [], config = CONFIG, env = {}, fail, bodyFileContent, input, inputFile, subprocess = false } = {},
) {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-threads-"));
  try {
    const configFile = join(temp, "watch-pr.json");
    if (config !== null) {
      writeFileSync(configFile, typeof config === "string" ? config : JSON.stringify(config));
    }
    let resolvedArgs = args;
    if (bodyFileContent !== undefined) {
      const bodyFile = join(temp, "reply.md");
      writeFileSync(bodyFile, bodyFileContent);
      resolvedArgs = args.map((arg) => (arg === "$BODY_FILE" ? bodyFile : arg));
    }
    if (inputFile !== undefined) {
      const file = join(temp, "input.json");
      writeFileSync(file, JSON.stringify(inputFile).replaceAll("$BODY_FILE", join(temp, "reply.md")));
      resolvedArgs = resolvedArgs.map((arg) => (arg === "$INPUT_FILE" ? file : arg));
    }

    if (subprocess) {
      for (const name of ["gh", "gh-personal", "gh-work", "gh-other"]) {
        writeFileSync(join(temp, name), `#!${process.execPath}\n${fixture}`, { mode: 0o755 });
      }
      const scenario = join(temp, "scenario.json");
      const log = join(temp, "calls.ndjson");
      writeFileSync(scenario, JSON.stringify({ polls, fail }));
      writeFileSync(log, "");
      let stdin;
      if (input !== undefined) {
        stdin = typeof input === "string" ? input : JSON.stringify(input);
      }
      const result = spawnSync(process.execPath, [threadsScript, ...resolvedArgs], {
        encoding: "utf8",
        input: stdin,
        env: {
          PATH: `${temp}:${process.env["PATH"] ?? ""}`,
          WATCH_PR_CONFIG: configFile,
          WATCH_PR_SCENARIO: scenario,
          WATCH_PR_FIXTURE_LOG: log,
          ...env,
        },
      });
      const calls = readCalls(log);
      return {
        code: result.status,
        out: result.stdout,
        err: result.stderr,
        lines: nonempty(result.stdout.trimEnd().split("\n")),
        gh: [...new Set(calls.map((call) => basename(call.program)))],
        calls,
      };
    }

    const { calls, handler } = createVerdictCliHandler(polls, fail);
    const runEnv = {
      ...process.env,
      WATCH_PR_CONFIG: configFile,
      ...env,
    };
    const { code, stdout, stderr } = await runWithHarness(() => runPrThreads(resolvedArgs, runEnv), {
      fastClock: true,
      cliHandler: handler,
    });
    return {
      code,
      out: stdout,
      err: stderr,
      lines: nonempty(stdout.trimEnd().split("\n")),
      gh: [...new Set(calls.map((call) => basename(call.program)))],
      calls,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
/** The verdict block: everything after the timestamped progress lines.
 * @param {{lines: string[]}} result
 */
export const verdict = (result) => nonempty(result.lines.filter((line) => !/^\d{4}-\d\d-\d\dT/.test(line)));
