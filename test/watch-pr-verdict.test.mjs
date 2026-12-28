// The watch-pr skill's watcher, run as agents run it: the real script, a
// configuration file, and a GitHub CLI executable on PATH. The CLI is the
// offline fixture; every scenario below replays GitHub API bodies.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runWithHarness } from "../test-support/watch-pr-harness.mjs";
const { classifyWorkflow } = await import("../skills/watch-pr/scripts/triggers.mjs");
const { runWatchPr } = await import("../skills/watch-pr/scripts/watch-pr.mjs");
const { runPrThreads } = await import("../skills/watch-pr/scripts/pr-threads.mjs");

const script = fileURLToPath(new URL("../skills/watch-pr/scripts/watch-pr.mjs", import.meta.url));
const threadsScript = fileURLToPath(new URL("../skills/watch-pr/scripts/pr-threads.mjs", import.meta.url));
const fastClock = new URL("./fixtures/fast-clock.mjs", import.meta.url).href;
const fixture = readFileSync(new URL("./fixtures/watch-pr-verdict-gh.mjs.tmpl", import.meta.url), "utf8");

const HEAD = "abe04d463cbda8f7f34b2237de00fcea57cb4c45";
const OLD = "11a9aa048330dd5d4ea528e1884db45fcc7054b1";
const BASE = "000000000000000000000000000000000000base";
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
 *   issueComments?: unknown[], allIssueComments?: unknown[], issueCommentsHasPreviousPage?: boolean,
 *   comments?: IssueComment[], threads?: unknown[], dispositions?: Record<string, unknown[]>,
 *   summary?: { viewer?: string, preflight?: JsonObject, comments?: IssueComment[], confirmed?: boolean, lost?: boolean, atResolve?: Record<string,IssueComment | null> },
 *   dispositionErrors?: Record<string, JsonObject>,
 *   workflowHistory?: Record<string, unknown[]>, workflowTrees?: Record<string, string | null>,
 *   workflows?: Workflows, workflowsByRevision?: Record<string, Workflows>, commitObjects?: JsonObject,
 *   mergeRef?: unknown, confirmMergeState?: string, confirmMerge?: unknown, confirmHead?: string,
 *   confirmState?: string, confirmIsDraft?: boolean, confirmReviewDecision?: string | null,
 *   confirmBaseRef?: string, confirmBaseHead?: string, confirmDefaultHead?: string,
 *   replyComment?: unknown, resolveConfirmed?: boolean, comparison?: unknown,
 *   runs?: (JsonObject & {id: number})[], runDetails?: Record<number, unknown>, workflowPages?: unknown[][],
 *   checkRuns?: unknown[], statuses?: unknown[], queueHead?: string, queueCheckRuns?: unknown[],
 *   queueStatuses?: unknown[], queueRuns?: unknown[], rules?: unknown[], branch?: unknown,
 *   reviews?: unknown[], prFiles?: unknown[]
 * }} Poll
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
function defined(value) {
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
function object(value) {
  assert.ok(isObject(value));
  return value;
}

/** @param {unknown} value */
function objects(value) {
  assert.ok(Array.isArray(value));
  return value.map(object);
}

/** @param {unknown} value */
function stringValue(value) {
  assert.ok(typeof value === "string");
  return value;
}

/** @param {string} text */
function parseObject(text) {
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
const ref = (oid) => ({ target: { oid } });
/** @param {string} oid */
const merge = (oid, base = BASE, head = HEAD) => ({ oid, parents: { nodes: [{ oid: base }, { oid: head }] } });
/** @param {number} behind_by */
const comparison = (behind_by, sha = BASE) => ({ base_commit: { sha }, behind_by });
const DURABLE = "Pi Durable Review";
const CURSOR = "Cursor Automation: PR Bug Review - Maintained Repos";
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
const PI_WORKFLOWS = {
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
const check = (name, conclusion, suite = nextId, status) => ({
  id: nextId++,
  name,
  status: status ?? (conclusion === null ? "in_progress" : "completed"),
  conclusion,
  details_url: `https://example.test/${encodeURIComponent(name)}`,
  check_suite: { id: suite },
  app: { slug: "app" },
});
/** @param {PullRequest} [overrides] */
const open = (overrides = {}) => ({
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
const thread = (path, line, body) => ({
  id: `PRRT_${nextId++}`,
  isResolved: false,
  path,
  line,
  originalLine: line,
  comments: { nodes: [{ id: `PRRC_${nextId++}`, author: { login: "cursor" }, body }] },
});
/** @param {{id?: string, isResolved?: boolean, isOutdated?: boolean, path?: string, line?: number | null, originalLine?: number | null, comments?: unknown[]}} [options] */
const richThread = ({
  id = "PRRT_thread_1",
  isResolved = false,
  isOutdated = false,
  path = "src/app.ts",
  line = 42,
  originalLine = line,
  comments = [],
} = {}) => ({
  id,
  isResolved,
  isOutdated,
  path,
  line,
  originalLine,
  comments: { nodes: comments },
});
const reviewersPassed = () => [check(DURABLE, "success"), check(CURSOR, "success")];
const CI_SUITE = 116071010177;
/** @param {string | null} last */
const ciJobs = (last) => [
  check("build-check", "success", CI_SUITE),
  check("test (coding-agent)", "success", CI_SUITE),
  check("macos-restart-background", last, CI_SUITE),
];
const CI_RUN = "https://github.com/fitchmultz/pi/actions/runs/42858443183";
const watchedPr = { number: 418, base: { ref: "main" }, head: { sha: HEAD } };
/**
 * @param {string} event
 * @param {string | null} [conclusion]
 * @param {{number: number, base: {ref: string}, head?: {sha: string}}[]} [pullRequests]
 */
const ciRun = (event, conclusion = "success", pullRequests) => ({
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

/** @param {Poll} state */
function confirmedPullRequest(state) {
  const pr = defined(state.pullRequest);
  return pullRequestResponse(
    state,
    {
      state: state.confirmState ?? pr.state,
      isDraft: state.confirmIsDraft ?? pr.isDraft,
      mergeable: pr.mergeable,
      mergeStateStatus: state.confirmMergeState ?? pr.mergeStateStatus,
      reviewDecision: state.confirmReviewDecision !== undefined ? state.confirmReviewDecision : pr.reviewDecision,
      potentialMergeCommit: state.confirmMerge ?? pr.potentialMergeCommit,
      headRefOid: state.confirmHead ?? pr.headRefOid,
      baseRefName: state.confirmBaseRef ?? pr.baseRefName,
      baseRefOid: pr.baseRefOid,
      baseRef: state.confirmBaseHead !== undefined ? ref(state.confirmBaseHead) : pr.baseRef,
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
    const missing = state.missingHeadRef === true && query.includes("compare(");
    const response = pullRequestResponse(state, {
      ...state.pullRequest,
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
    return confirmedPullRequest(state);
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
  const variables = object(input?.variables);
  const id = create ? "IC_summary" : stringValue(variables.id);
  assert.equal(variables.id, create ? pr.id : "IC_summary");
  const node = {
    id,
    author: pr.author,
    url: `${String(pr.url)}#issuecomment-10`,
    body: stringValue(variables.body),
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
    if (!input || object(input.variables).id !== defined(state.pullRequest).id) {
      throw new Error("Expected the PR ID and updated body on stdin");
    }
    return { data: { updatePullRequest: { pullRequest: input.variables } } };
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
  const pr = defined(state.pullRequest);
  const base = pr.baseRef?.target.oid;
  const sha = defined(pr.headRefOid);
  if (path.endsWith(`/compare/${String(base)}...${sha}?per_page=1`)) {
    if (paginate) {
      throw new Error(`Paginated comparison: ${path}`);
    }
    print(state.comparison ?? { base_commit: { sha: base }, behind_by: 0 });
  } else if (/\/actions\/runs\/\d+$/.test(path)) {
    if (paginate) {
      throw new Error(`Paginated workflow run: ${path}`);
    }
    const id = Number(path.split("/").at(-1));
    print(state.runDetails?.[id] ?? defined(state.runs).find((run) => run.id === id));
  } else if (!paginate) {
    throw new Error(`REST read without --paginate: ${path}`);
  } else if (path.includes(`/commits/${sha}/check-runs`)) {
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

/** @param {Poll[]} polls
 * @param {Failure} [fail]
 * @returns {{calls: CliCall[], handler: import("../test-support/watch-pr-harness.mjs").MockCliHandler}}
 */
function createVerdictCliHandler(polls = [], fail) {
  /** @type {CliCall[]} */
  const calls = [];
  const allowedClis = new Set(["gh", "gh-personal", "gh-work", "gh-other"]);
  let poll = -1;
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
        const childEnv = isObject(options?.env) ? options.env : {};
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
        const query = input?.query === undefined ? field("query") : stringValue(input.query);
        if (query.includes("reviewThreads")) {
          poll += 1;
        }
        const state = polls[Math.max(0, Math.min(poll, polls.length - 1))] ?? {};
        const path = defined(argv[1]);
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
          printRest(state, path, argv.includes("--paginate"), print);
        }
        return { code: 0, stdout, stderr: "" };
      },
    },
  };
}

/** Runs the watcher against a scenario. `gh` records which executable ran each read.
 * @param {Poll[]} polls
 * @param {CliOptions & {repo?: string, fastClock?: boolean, cwd?: string}} [options]
 */
async function watch(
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
          PATH: `${temp}:${process.env.PATH ?? ""}`,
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
async function runThreads(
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
          PATH: `${temp}:${process.env.PATH ?? ""}`,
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
const verdict = (result) => nonempty(result.lines.filter((line) => !/^\d{4}-\d\d-\d\dT/.test(line)));

await test("--once reports each PR through its own GitHub CLI and returns the highest blocking code", async () => {
  const first = { pullRequest: open(), checkRuns: [...reviewersPassed(), ...ciJobs("failure")] };
  const secondUrl = "https://github.com/acme/app/pull/197";
  const second = { pullRequest: open({ url: secondUrl, state: "MERGED", mergedAt: "2026-12-03T18:00:00Z" }) };
  const thirdUrl = "https://github.com/acme/app/pull/198";
  const third = { pullRequest: open({ url: thirdUrl, state: "CLOSED" }) };
  const targets = ["--once", secondUrl, thirdUrl];
  const text = await watch([first, second, third], { args: targets, subprocess: true });
  assert.equal(text.code, 6);
  assert.deepEqual(text.gh, ["gh-personal", "gh-work"]);
  assert.equal(text.lines.length, 3);
  assert.match(text.lines[0], /\/pull\/418 +BLOCKED: 1 check failed/);
  assert.match(defined(text.lines[1]), /\/pull\/197 +MERGED/);
  const json = await watch([first, second, third], { args: [...targets, "--json"] });
  assert.equal(json.code, text.code, json.err);
  const [failed, merged, closed] = objects(JSON.parse(json.out));
  assert.ok(failed && merged && closed);
  assert.equal(failed.head, HEAD);
  assert.equal(defined(objects(object(failed.checks).failed)[0]).name, "macos-restart-background");
  assert.equal(defined(objects(failed.reviewers)[0]).name, DURABLE);
  assert.equal(object(failed.merge).mergeState, "CLEAN");
  assert.equal(merged.mergedAt, second.pullRequest.mergedAt);
  assert.equal(closed.exitCode, 6);
  const single = await watch([first], { args: ["--once", "--json"] });
  assert.equal(parseObject(single.out).verdict, (await watch([first])).lines[0]);
  const bothMerged = await watch([{ pullRequest: open({ state: "MERGED" }) }, second], { args: ["--once", secondUrl] });
  assert.equal(bothMerged.code, 0, bothMerged.err);
  assert.equal((await watch([], { args: [secondUrl] })).code, 64);
  assert.equal((await watch([], { args: ["--json"] })).code, 64);
});

await test("pr-threads --batch preserves order and refuses a reply that arrived during disposition", async () => {
  /** @param {string[]} ids */
  const target = (ids, repo = "acme/app") => ({
    pullRequest: { number: 418, repository: { nameWithOwner: repo } },
    root: { nodes: [{ id: "PRRC_root" }] },
    latest: { nodes: ids.map((id) => ({ id })) },
  });
  const poll = {
    pullRequest: open(),
    dispositions: {
      PRRT_fixed: [target(["PRRC_root"]), target(["PRRC_root", "PRRC_reply_1"])],
      PRRT_raced: [target(["PRRC_root"]), target(["PRRC_reviewer", "PRRC_reply_1"])],
      PRRT_stale: [target(["PRRC_root", "PRRC_new"])],
      PRRT_elsewhere: [target(["PRRC_root"], "acme/other")],
      IC_flag: [target([])],
    },
  };
  const body = "Fixed `foo` without expanding $(whoami).\n";
  const result = await runThreads([poll], {
    args: ["--pr", "418", "--repo", "acme/app", "--batch", "$INPUT_FILE"],
    inputFile: {
      items: [
        { id: "PRRT_fixed", bodyFile: "$BODY_FILE", resolve: true, expectedLatestCommentId: "PRRC_root" },
        { id: "PRRT_raced", body, resolve: true },
        { id: "PRRT_stale", resolve: true, expectedLatestCommentId: "PRRC_root" },
        { id: "PRRT_elsewhere", body },
        { id: "IC_flag", resolve: true },
      ],
    },
    bodyFileContent: body,
    env: { GH_TOKEN: "leaked", GITHUB_TOKEN: "leaked" },
  });
  assert.equal(result.code, 7, result.err);
  const items = objects(parseObject(result.out).items);
  assert.deepEqual(
    items.map(({ status }) => status),
    ["ok", "partial", "blocked", "blocked", "ok"],
  );
  assert.equal(defined(items[0]).resolved, true);
  assert.equal(object(defined(items[1]).reply).id, "PRRC_reply_1");
  assert.equal(defined(items[1]).resolved, false);
  assert.match(stringValue(defined(items[1]).error), /changed while replying/);
  assert.match(stringValue(defined(items[2]).error), /PRRC_new/);
  assert.match(stringValue(defined(items[3]).error), /not on the selected pull request/);
  assert.equal(defined(items[4]).minimized, true);
  assert.deepEqual(result.gh, ["gh-work"]);
  assert.ok(result.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
  const mutations = result.calls.filter(({ argv }) => argv.some((arg) => arg.startsWith("query=mutation")));
  assert.deepEqual(
    mutations.map(({ argv }) => argv.find((arg) => /^(?:thread|subject)Id=/.test(arg))),
    ["threadId=PRRT_fixed", "threadId=PRRT_fixed", "threadId=PRRT_raced", "subjectId=IC_flag"],
  );
  assert.ok(defined(mutations[0]).argv.includes(`body=${body}`));

  const uncertain = await runThreads([{ ...poll, resolveConfirmed: false }], {
    args: ["--repo", "acme/app", "--batch", "-"],
    input: [
      { id: "PRRT_fixed", resolve: true },
      { id: "IC_flag", resolve: true },
    ],
    subprocess: true,
  });
  assert.equal(uncertain.code, 7);
  assert.deepEqual(
    objects(parseObject(uncertain.out).items).map(({ status, uncertainAction }) => [status, uncertainAction]),
    [
      ["uncertain", "resolve"],
      ["notAttempted", undefined],
    ],
  );
  assert.equal(uncertain.calls.length, 2);
});

const summaryConfig = { acme: { gh: "gh-work", summaryBot: "Review-App[bot]" } };
const summaryArgs = ["418", "--repo", "acme/app", "--batch", "$INPUT_FILE"];
const summaryUrl = "https://github.com/acme/app/pull/418";
const human = { __typename: "User", login: "reviewer" };
const reviewBot = { __typename: "Bot", login: "review-app" };
const owner = { __typename: "User", login: "author" };
/** @param {string} key */
function summaryFinding(key, author = reviewBot, replies = false) {
  const id = `PRRT_${key}`;
  const root = { id: `PRRC_${key}`, url: `${summaryUrl}#discussion_r${key}`, author, body: `Finding ${key}` };
  const nodes = replies ? [root, { id: "PRRC_followup", author: human, body: "One more question" }] : [root];
  const target = {
    id,
    pullRequest: { number: 418, repository: { nameWithOwner: "acme/app" }, headRefOid: HEAD },
    root: { nodes: [root] },
    latest: { totalCount: nodes.length, nodes },
  };
  return {
    item: {
      id,
      body: `Fixed in abc1234.\n\n[Evidence](${summaryUrl}#issuecomment-4) for ${key}.\n`,
      resolve: true,
      expectedLatestCommentId: defined(nodes.at(-1)).id,
    },
    thread: { ...richThread({ id }), rootComment: target.root, comments: target.latest },
    root,
    target,
  };
}

/** @param {ReturnType<typeof summaryFinding>[]} findings
 * @returns {Poll}
 */
function summaryPoll(findings) {
  return {
    pullRequest: open({ url: summaryUrl, author: owner, id: "PR_example" }),
    threads: findings.map((finding) => finding.thread),
    dispositions: Object.fromEntries(
      findings.map(({ item, target }) => [
        item.id,
        [target, { ...target, latest: { nodes: [{ id: item.expectedLatestCommentId }, { id: "PRRC_reply_1" }] } }],
      ]),
    ),
    summary: {},
  };
}

/** @param {Poll} state
 * @param {JsonObject[]} inputFile
 */
async function summaryBatch(state, inputFile) {
  const result = await runThreads([state], { args: summaryArgs, config: summaryConfig, inputFile });
  const mutations = result.calls.flatMap(({ argv, input }) =>
    input ? [stringValue(input.query)] : argv.filter((arg) => arg.startsWith("query=mutation")),
  );
  return { ...result, mutations, receipts: objects(parseObject(result.out).items) };
}

await test("pr-threads --batch publishes linked bot answers once, appends across batches, and never clears unrelated comments", async () => {
  const a = summaryFinding("101");
  a.item.body = "Fixed in abc1234.\n\n```js\nconst x = 1;\n";
  const b = summaryFinding("102", { ...reviewBot, login: "review-app[bot]" });
  const c = summaryFinding("103");
  const poll = summaryPoll([a, b]);
  const first = await summaryBatch(poll, [a.item, b.item]);
  assert.equal(first.code, 0, first.out);
  assert.equal(first.mutations.length, 3);
  assert.match(defined(first.mutations[0]), /addComment/);
  for (const receipt of first.receipts) {
    assert.equal(object(receipt.summary).id, "IC_summary");
    assert.equal(receipt.resolved, true);
    assert.equal(receipt.reply, undefined);
  }
  const saved = defined(poll.summary?.comments?.[0]);
  assert.ok(
    saved.body.includes(
      `](${a.root.url})\n\n> Fixed in abc1234.\n> \n> \`\`\`js\n> const x = 1;\n> \n\n<!-- watch-pr:PRRT_101 -->\n\n[src/app.ts:42](${b.root.url})`,
    ),
  );
  assert.ok(
    saved.body.endsWith(
      `](${b.root.url})\n\n> Fixed in abc1234.\n> \n> [Evidence](${summaryUrl}#issuecomment-4) for 102.\n> \n\n<!-- watch-pr:PRRT_102 -->`,
    ),
  );
  const broken = { ...saved, body: saved.body.replace("[src/app.ts:42]", "]") };
  const refused = await summaryBatch({ ...summaryPoll([a]), comments: [broken] }, [a.item]);
  assert.equal(refused.code, 7);
  assert.equal(refused.mutations.length, 0);
  const next = summaryPoll([a, c]);
  const issue = {
    id: "IC_unrelated",
    author: human,
    url: `${summaryUrl}#issuecomment-4`,
    body: "Please also verify the rollback",
    createdAt: "2026-10-30T10:00:00Z",
  };
  next.comments = [issue, { ...saved, author: human, id: "IC_foreign" }, saved];
  a.thread.line = 48;
  const updated = await summaryBatch(next, [a.item, c.item]);
  assert.equal(updated.code, 0, updated.out);
  assert.match(defined(updated.mutations[0]), /updateIssueComment/);
  const edited = defined(next.summary?.comments?.at(-1));
  assert.ok(edited.body.startsWith(saved.body));
  assert.equal(edited.body.split(a.root.url).length, 2);
  assert.ok(
    edited.body.includes(
      `](${c.root.url})\n\n> Fixed in abc1234.\n> \n> [Evidence](${summaryUrl}#issuecomment-4) for 103.`,
    ),
  );
  const retry = await summaryBatch({ ...next, comments: [edited] }, [c.item]);
  assert.equal(retry.code, 0, retry.out);
  assert.equal(retry.mutations.length, 1);
  assert.match(defined(retry.mutations[0]), /resolveReviewThread/);
  const listed = await runThreads([{ ...next, comments: [issue, { ...edited, createdAt: "2026-10-30T11:00:00Z" }] }], {
    args: ["418", "--repo", "acme/app", "--list", "--json"],
    config: summaryConfig,
  });
  assert.deepEqual(
    objects(parseObject(listed.out).comments).map(({ id }) => id),
    ["IC_unrelated"],
  );
});

await test("pr-threads --batch leaves a thread open when the summary changes between resolutions", async () => {
  const a = summaryFinding("1");
  const b = summaryFinding("2");
  const poll = summaryPoll([a, b]);
  for (const replacement of [
    null,
    { id: "IC_summary", author: owner, body: "Edited concurrently", isMinimized: false },
  ]) {
    const result = await summaryBatch({ ...poll, summary: { atResolve: { PRRT_2: replacement } } }, [a.item, b.item]);
    assert.equal(result.code, 7);
    assert.deepEqual(
      result.receipts.map(({ status, resolved }) => [status, resolved]),
      [
        ["ok", true],
        ["partial", false],
      ],
    );
    assert.equal(result.mutations.length, 2);
  }
  const missing = await summaryBatch(
    {
      ...poll,
      dispositionErrors: { PRRT_1: { type: "NOT_FOUND", path: ["summary"], message: "Could not resolve IC_summary" } },
    },
    [a.item, b.item],
  );
  assert.match(stringValue(defined(missing.receipts[0]).error), /IC_summary/);
  assert.equal(missing.mutations.length, 1);
});

await test("pr-threads --batch uses inline replies for overflow without duplicating existing summary answers", async () => {
  const a = summaryFinding("1");
  const b = summaryFinding("2");
  const poll = summaryPoll([a]);
  const initial = await summaryBatch(poll, [a.item]);
  assert.equal(initial.code, 0, initial.out);
  const saved = defined(poll.summary?.comments?.[0]);
  const full = { ...saved, body: saved.body.padEnd(65_536, "x") };
  const next = { ...summaryPoll([b, a]), comments: [full] };
  const result = await summaryBatch(next, [b.item, a.item]);
  assert.equal(result.code, 0, result.out);
  assert.equal(result.mutations.length, 3);
  assert.match(defined(result.mutations[0]), /addPullRequestReviewThreadReply/);
  assert.equal(object(defined(result.receipts[0]).reply).id, "PRRC_reply_1");
  assert.equal(object(defined(result.receipts[1]).summary).id, full.id);
  assert.equal(next.summary?.comments, undefined);
  b.item.body = "🍎".repeat(60_000);
  const unicode = await summaryBatch(summaryPoll([b]), [b.item]);
  assert.equal(unicode.code, 0, unicode.out);
  assert.match(defined(unicode.mutations[0]), /addComment/);
  const write = defined(unicode.calls.find(({ input }) => input !== null));
  assert.deepEqual(write.argv.slice(0, 4), ["api", "graphql", "--input", "-"]);
  assert.ok(stringValue(object(write.input?.variables).body).includes(b.item.body));
});

await test("pr-threads --batch keeps human, mixed, other-bot, and ongoing dialogue inline", async () => {
  const findings = [
    summaryFinding("1", human),
    summaryFinding("2", { ...reviewBot, __typename: "User" }),
    summaryFinding("3", { ...reviewBot, login: "review-app-helper" }),
    summaryFinding("4", reviewBot, true),
    summaryFinding("5"),
  ];
  defined(findings.at(-1)).item.resolve = false;
  const result = await summaryBatch(
    summaryPoll(findings),
    findings.map(({ item }) => item),
  );
  assert.equal(result.code, 0, result.out);
  assert.equal(result.mutations.filter((query) => query.includes("addPullRequestReviewThreadReply")).length, 5);
  assert.ok(result.receipts.every(({ reply, summary }) => reply !== undefined && summary === undefined));
});

await test("pr-threads --batch keeps verified non-author replies inline for the whole batch", async () => {
  const findings = [summaryFinding("1"), summaryFinding("2")];
  const poll = summaryPoll(findings);
  const minimized = { author: owner, id: "IC_old", body: "<!-- watch-pr:review-summary -->", isMinimized: true };
  poll.comments = [minimized, { ...minimized, id: "IC_duplicate" }];
  const result = await summaryBatch(
    { ...poll, summary: { viewer: "another-contributor" } },
    findings.map(({ item }) => item),
  );
  assert.equal(result.code, 0, result.out);
  assert.equal(result.calls.filter(({ argv }) => argv.some((arg) => arg.includes("viewer{login}"))).length, 1);
  assert.ok(
    result.receipts.every(
      ({ reply, summary, resolved }) => reply !== undefined && summary === undefined && resolved === true,
    ),
  );
  assert.equal(result.mutations.length, 4);
});

await test("pr-threads --batch blocks only the root with a late preflight reply", async () => {
  const a = summaryFinding("1");
  const b = summaryFinding("2");
  const c = summaryFinding("3", human);
  const poll = summaryPoll([a, b, c]);
  const result = await summaryBatch(
    { ...poll, summary: { preflight: { PRRT_2: summaryFinding("2", reviewBot, true).target } } },
    [a.item, b.item, c.item],
  );
  assert.equal(result.code, 7);
  assert.deepEqual(
    result.receipts.map(({ status }) => status),
    ["ok", "blocked", "ok"],
  );
  assert.equal(object(defined(result.receipts[0]).summary).id, "IC_summary");
  assert.equal(object(defined(result.receipts[2]).reply).id, "PRRC_reply_1");
  const body = stringValue(object(defined(result.calls.find(({ input }) => input !== null)).input?.variables).body);
  assert.ok(body.includes(a.root.url));
  assert.ok(!body.includes(b.root.url));
  assert.equal(result.mutations.length, 4);
});

await test("pr-threads --batch refuses stale summaries and races, and accounts for every item after uncertain writes", async () => {
  const a = summaryFinding("1");
  const b = summaryFinding("2");
  const poll = summaryPoll([a, b]);
  const items = [a.item, b.item];
  const changed = summaryFinding("1", reviewBot, true).target;
  const stale = { ...a.target, pullRequest: { ...a.target.pullRequest, headRefOid: OLD } };
  for (const summary of [{ viewer: "" }, { preflight: { PRRT_1: stale } }]) {
    const blocked = await summaryBatch({ ...poll, summary }, items);
    assert.equal(blocked.code, 7);
    assert.equal(blocked.mutations.length, 0);
  }
  for (const summary of [{ confirmed: false }, { lost: true }]) {
    const failed = await summaryBatch({ ...poll, summary }, items);
    assert.equal(failed.code, 7);
    assert.equal(failed.mutations.length, 1);
    assert.ok(
      failed.receipts.every(({ status, uncertainAction }) => status === "uncertain" && uncertainAction === "summary"),
    );
  }
  const raced = await summaryBatch(
    {
      ...poll,
      dispositions: { PRRT_1: [changed], PRRT_2: [stale] },
      summary: { preflight: { PRRT_1: a.target, PRRT_2: b.target } },
    },
    items,
  );
  assert.equal(raced.code, 7);
  assert.equal(raced.mutations.length, 1);
  assert.ok(raced.receipts.every(({ status, resolved }) => status === "partial" && resolved === false));
  const partial = await summaryBatch({ ...poll, resolveConfirmed: false }, items);
  assert.equal(partial.code, 7);
  assert.deepEqual(
    partial.receipts.map(({ status, uncertainAction }) => [status, uncertainAction]),
    [
      ["partial", "resolve"],
      ["partial", undefined],
    ],
  );
  const saved = defined(poll.summary?.comments?.[0]);
  const conflict = await summaryBatch(
    { ...poll, comments: [saved], summary: { comments: [{ ...saved, body: saved.body + "newer edit" }] } },
    items,
  );
  assert.equal(conflict.code, 7);
  assert.equal(conflict.mutations.length, 0);
});

await test("pr-threads --batch reports a confirmed reply when resolution is unconfirmed", async () => {
  /** @param {string[]} ids */
  const target = (ids) => ({
    pullRequest: { number: 418, repository: { nameWithOwner: "acme/app" } },
    root: { nodes: [{ id: "PRRC_root" }] },
    latest: { nodes: ids.map((id) => ({ id })) },
  });
  const result = await runThreads(
    [
      {
        pullRequest: open(),
        dispositions: { PRRT_fixed: [target(["PRRC_root"]), target(["PRRC_root", "PRRC_reply_1"])] },
        resolveConfirmed: false,
      },
    ],
    {
      args: ["--repo", "acme/app", "--batch", "-"],
      input: [
        { id: "PRRT_fixed", body: "Fixed in the new commit.", resolve: true },
        { id: "IC_flag", resolve: true },
      ],
      subprocess: true,
    },
  );
  assert.equal(result.code, 7, result.err);
  const [partial, later] = objects(parseObject(result.out).items);
  assert.ok(partial && later);
  assert.equal(partial.status, "partial");
  assert.equal(object(partial.reply).id, "PRRC_reply_1");
  assert.equal(partial.resolved, false);
  assert.equal(partial.uncertainAction, "resolve");
  assert.match(stringValue(partial.error), /did not confirm resolution/);
  assert.equal(later.status, "notAttempted");
  const mutations = result.calls.flatMap(({ argv }) => argv.filter((arg) => arg.startsWith("query=mutation")));
  assert.equal(mutations.length, 2);
  assert.match(defined(mutations[0]), /addPullRequestReviewThreadReply/);
  assert.match(defined(mutations[1]), /resolveReviewThread/);
});

await test("pr-threads --batch records a GraphQL NOT_FOUND item as blocked and continues later items", async () => {
  /** @param {string} repo */
  const target = (repo = "acme/app") => ({
    pullRequest: { number: 418, repository: { nameWithOwner: repo } },
    root: { nodes: [{ id: "PRRC_root" }] },
    latest: { nodes: [{ id: "PRRC_root" }] },
  });
  const result = await runThreads(
    [
      {
        pullRequest: open(),
        dispositionErrors: {
          PRRT_missing: {
            type: "NOT_FOUND",
            message: "Could not resolve to a node with the global id of 'PRRT_missing'",
          },
        },
        dispositions: { PRRT_ok: [target()] },
      },
    ],
    {
      args: ["--pr", "418", "--repo", "acme/app", "--batch", "$INPUT_FILE"],
      inputFile: {
        items: [
          { id: "PRRT_missing", resolve: true },
          { id: "PRRT_ok", resolve: true },
        ],
      },
    },
  );
  assert.equal(result.code, 7, result.err);
  const items = objects(parseObject(result.out).items);
  assert.deepEqual(
    items.map(({ status }) => status),
    ["blocked", "ok"],
  );
  assert.match(stringValue(defined(items[0]).error), /PRRT_missing.*not found/i);
  assert.equal(defined(items[1]).resolved, true);
  const resolves = result.calls.filter(({ argv }) => argv.some((arg) => arg.includes("resolveReviewThread")));
  assert.equal(resolves.length, 1);
  assert.ok(defined(resolves[0]).argv.includes("threadId=PRRT_ok"));
});

await test("pr-threads --patch-body sends one literal ordered update only after every anchor validates", async () => {
  const body = "## Plan\r\n\r\nUse `old`.\r\nKeep keep.\r\nTail 😀\r\n";
  const pullRequest = open({
    id: "PR_example",
    body,
    url: "https://github.example.com/acme/app/pull/418",
  });
  const args = ["--pr", "418", "--repo", "acme/app", "--patch-body", "-"];
  const result = await runThreads([{ pullRequest }], {
    args,
    input: [
      { oldText: "`old`", newText: "`$(whoami)`" },
      { oldText: "Use ", newText: "Run " },
      { oldText: "keep", newText: "keep $&", all: true },
    ],
    subprocess: true,
  });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.gh, ["gh-work"]);
  assert.equal(result.calls.length, 2);
  assert.match(result.out, /^updated: https:\/\/github\.example\.com\/acme\/app\/pull\/418$/m);
  assert.deepEqual(object(defined(result.calls[1]).input).variables, {
    id: pullRequest.id,
    body: "## Plan\r\n\r\nRun `$(whoami)`.\r\nKeep keep $&.\r\nTail 😀\r\n",
  });
  for (const oldText of ["missing", "\r\n"]) {
    const refused = await runThreads([{ pullRequest }], {
      args,
      input: [
        { oldText: "`old`", newText: "`new`" },
        { oldText, newText: "" },
      ],
      subprocess: true,
    });
    assert.equal(refused.code, 64);
    assert.match(refused.err, /edit 2: oldText (was not found|matches more than once)/);
    assert.equal(refused.calls.length, 1);
  }
});

await test("pr-threads --patch-body treats null and empty PR descriptions as having no anchors", async () => {
  for (const body of [null, ""]) {
    const result = await runThreads([{ pullRequest: open({ id: "PR_example", body }) }], {
      args: ["https://github.com/acme/app/pull/418", "--patch-body", "-"],
      input: [{ oldText: "null", newText: "This must not be written." }],
      subprocess: true,
    });
    assert.equal(result.code, 64, result.err);
    assert.match(result.err, /edit 1: oldText was not found/);
    assert.equal(result.calls.length, 1);
  }
});

// fitchmultz/pi#418 on 2026-11-10: GitHub had not created the pull_request run
// of CI. The pull request showed two passed reviewer checks and merge state
// CLEAN for 14 minutes, and a hand-made watcher reported it green.
await test("a commit whose CI has not started is never READY", async () => {
  const unregistered = { pullRequest: open(), workflows: PI_WORKFLOWS, checkRuns: reviewersPassed() };
  const once = await watch([unregistered]);
  assert.equal(once.code, 5);
  assert.equal(once.lines[0], "BLOCKED: not ready; waiting for: no run of 1 workflow (ci.yml)");
  assert.ok(once.lines.includes(`checks on ${HEAD.slice(0, 7)}: 2 passed, 0 failed, 0 pending, 0 skipped`));
  assert.ok(once.lines.includes("expected checks: not registered: no run of 1 workflow (ci.yml)"));

  // An approval gate must not end the watch before CI registers and reports a failure.
  const needsApproval = {
    ...unregistered,
    pullRequest: open({ reviewDecision: "REVIEW_REQUIRED", mergeStateStatus: "BLOCKED" }),
  };
  const failed = await watch(
    [
      needsApproval,
      {
        ...needsApproval,
        runs: [ciRun("pull_request", "failure")],
        checkRuns: [...reviewersPassed(), check("build", "failure", CI_SUITE)],
      },
    ],
    { args: ["--timeout", "180"] },
  );
  assert.equal(failed.code, 4, failed.out);
  assert.match(failed.lines[0], /no run of 1 workflow \(ci.yml\)/);
  assert.equal(verdict(failed)[0], "BLOCKED: 1 check failed");

  // CI then ran through workflow_dispatch, which the pull request's own check list does not show.
  /** @param {string | null} last */
  const dispatched = (last) => ({
    ...unregistered,
    checkRuns: [...reviewersPassed(), ...ciJobs(last)],
    runs: [ciRun("workflow_dispatch", last)],
  });
  const running = await watch([dispatched(null)]);
  assert.equal(running.code, 5);
  assert.equal(running.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");
  assert.ok(running.lines.includes("  pending: macos-restart-background"));

  // No pull_request run exists, so nothing shows whether the path-filtered workflows were skipped.
  const watched = await watch([unregistered, dispatched(null), dispatched("success")], {
    args: ["--interval", "0.05"],
  });
  assert.equal(watched.code, 9);
  assert.deepEqual(
    watched.lines.slice(0, 2).map((line) => line.replace(/^\S+ /, "")),
    [
      `waiting on ${HEAD.slice(0, 7)}: no run of 1 workflow (ci.yml)`,
      `waiting on ${HEAD.slice(0, 7)}: 1 check pending`,
    ],
  );
  assert.equal(
    verdict(watched)[0],
    "UNKNOWN: cannot tell whether env.yml, nix.yml were skipped by filters or have not started",
  );

  // A pull_request run tied to a different PR cannot prove path-filtered workflows on this PR were skipped.
  const otherPrRun = await watch([
    {
      ...dispatched("success"),
      runs: [
        ciRun("workflow_dispatch"),
        {
          ...ciRun("pull_request", "success", [{ number: 419, base: { ref: "release" }, head: { sha: HEAD } }]),
          id: 42858443184,
          check_suite_id: CI_SUITE + 1,
        },
      ],
    },
  ]);
  assert.equal(otherPrRun.code, 9);
  assert.equal(
    otherPrRun.lines[0],
    "UNKNOWN: cannot tell whether env.yml, nix.yml were skipped by filters or have not started",
  );

  // A fork PR run with empty pull_requests: [] is ruled out cleanly when the complete changed-file list
  // proves path-filtered workflows did not match.
  const forkDocsOnly = await watch([
    {
      ...dispatched("success"),
      pullRequest: open({ changedFiles: 1 }),
      prFiles: [{ filename: "README.md" }],
      runs: [ciRun("pull_request", "success", [])],
    },
  ]);
  assert.equal(forkDocsOnly.code, 0, forkDocsOnly.out);
  assert.equal(forkDocsOnly.lines[0], "READY");

  // A matching path requires a workflow run. Without the file list, the missing PR association leaves it UNKNOWN.
  const forkMatchedPath = await watch([
    {
      ...dispatched("success"),
      pullRequest: open({ changedFiles: 1 }),
      prFiles: [{ filename: "flake.nix" }],
      runs: [ciRun("pull_request", "success", [])],
      branch: { protection: { enabled: true, required_status_checks: { contexts: ["build-check"] } } },
    },
  ]);
  assert.equal(forkMatchedPath.code, 5, forkMatchedPath.out);
  assert.equal(
    forkMatchedPath.lines[0],
    "BLOCKED: not ready; waiting for: no run of 1 workflow (nix.yml); 1 required check not reported (build-check)",
  );

  const unassociatedNoFiles = await watch([{ ...dispatched("success"), runs: [ciRun("pull_request", "success", [])] }]);
  assert.equal(unassociatedNoFiles.code, 9);
  assert.equal(
    unassociatedNoFiles.lines[0],
    "UNKNOWN: cannot tell whether env.yml, nix.yml were skipped by filters or have not started (workflow run lacks PR association)",
  );

  // A matching extension under `paths` proves the workflow should have run.
  const forkGlobWorkflow = await watch([
    {
      ...dispatched("success"),
      workflows: {
        "ci.yml": PI_WORKFLOWS["ci.yml"],
        "js.yml": "name: JS\non:\n  pull_request:\n    branches: [main]\n    paths:\n      - '**.js'\njobs: {}\n",
      },
      pullRequest: open({ changedFiles: 1 }),
      prFiles: [{ filename: "src/index.js" }],
      runs: [ciRun("pull_request", "success", [])],
    },
  ]);
  assert.equal(forkGlobWorkflow.code, 5, forkGlobWorkflow.out);
  assert.equal(forkGlobWorkflow.lines[0], "BLOCKED: not ready; waiting for: no run of 1 workflow (js.yml)");

  // Retargeting a PR without changing head invalidates the cached changed-file list and blocks false READY.
  const multiBranchWorkflows = {
    "ci.yml": "name: CI\non:\n  pull_request:\n    branches: [main, release]\njobs: {}\n",
    "nix.yml": "name: Nix\non:\n  pull_request:\n    branches: [main, release]\n    paths: ['flake.nix']\njobs: {}\n",
  };
  const forkRetargeted = await watch(
    [
      {
        ...dispatched("success"),
        workflows: multiBranchWorkflows,
        pullRequest: open({
          baseRefName: "main",
          baseRefOid: "1111111111111111111111111111111111111111",
          changedFiles: 1,
        }),
        confirmBaseRef: "release",
        confirmBaseHead: "2222222222222222222222222222222222222222",
        prFiles: [{ filename: "README.md" }],
        runs: [ciRun("pull_request", "success", [])],
      },
      {
        ...dispatched("success"),
        workflows: multiBranchWorkflows,
        pullRequest: open({
          baseRefName: "release",
          baseRefOid: "2222222222222222222222222222222222222222",
          changedFiles: 1,
        }),
        prFiles: [{ filename: "flake.nix" }],
        runs: [ciRun("pull_request", "success", [])],
      },
    ],
    { args: ["--interval", "0.05", "--timeout", "20"] },
  );
  assert.equal(forkRetargeted.code, 5, forkRetargeted.out);
  assert.equal(
    verdict(forkRetargeted)[0],
    "BLOCKED: timed out after 20 s; waiting for: no run of 1 workflow (nix.yml)",
  );

  // Under --once, a base move during READY confirmation exits 5 immediately instead of re-polling
  // (the second stable green poll ensures a retry regression fails fast with exit 0 instead of hanging).
  const stableGreenPoll = {
    ...dispatched("success"),
    workflows: multiBranchWorkflows,
    pullRequest: open({ baseRefName: "main", baseRefOid: "2222222222222222222222222222222222222222" }),
    runs: [ciRun("pull_request")],
  };
  const onceBaseMoved = await watch(
    [
      {
        ...dispatched("success"),
        workflows: multiBranchWorkflows,
        pullRequest: open({ baseRefName: "main", baseRefOid: "1111111111111111111111111111111111111111" }),
        confirmBaseHead: "2222222222222222222222222222222222222222",
        runs: [ciRun("pull_request")],
      },
      stableGreenPoll,
    ],
    { args: ["--once"] },
  );
  assert.equal(onceBaseMoved.code, 5, onceBaseMoved.out);
  assert.equal(onceBaseMoved.lines[0], "BLOCKED: not ready; waiting for: PR base changed during the read");

  // Under --once, a head push during READY confirmation reports the moved head without relabeling evaluated checks.
  const onceHeadMoved = await watch(
    [
      {
        ...dispatched("success"),
        workflows: multiBranchWorkflows,
        pullRequest: open(),
        confirmHead: OLD,
        runs: [ciRun("pull_request")],
      },
      stableGreenPoll,
    ],
    { args: ["--once"] },
  );
  assert.equal(onceHeadMoved.code, 5, onceHeadMoved.out);
  assert.equal(onceHeadMoved.lines[0], "BLOCKED: not ready; waiting for: PR head changed during the read");
  assert.equal(onceHeadMoved.lines[2], `commit: evaluated ${HEAD}; head moved to ${OLD}`);
  assert.match(defined(onceHeadMoved.lines[3]), new RegExp(`^checks on ${HEAD.slice(0, 7)}: `));

  // With the pull_request run, GitHub has evaluated every pull_request workflow for this commit.
  const registered = await watch([{ ...dispatched("success"), runs: [ciRun("pull_request")] }]);
  assert.equal(registered.code, 0);
  assert.deepEqual(registered.lines, [
    "READY",
    "pr: https://github.com/fitchmultz/pi/pull/418",
    `commit: ${HEAD} (head did not move during this watch)`,
    `checks on ${HEAD.slice(0, 7)}: 5 passed, 0 failed, 0 pending, 0 skipped`,
    "expected checks: all present (1 workflow that every push starts)",
    "reviewers:",
    `  ${DURABLE}: passed on ${HEAD.slice(0, 7)}`,
    `  Cursor automation: passed on ${HEAD.slice(0, 7)}`,
    "unresolved review threads: 0",
    "merge: MERGEABLE; GitHub merge state CLEAN; review decision none",
  ]);
});

const siblingPr = { ...watchedPr, number: 419 };

await test("a push or another PR's run of the same workflow cannot stand in for this PR's CI", async () => {
  const state = {
    pullRequest: open(),
    checkRuns: [...reviewersPassed(), check("lint", "success", CI_SUITE)],
    workflows: { "ci.yml": "on: [push, pull_request, workflow_dispatch]\n" },
  };
  const sibling = ciRun("pull_request", "success", [siblingPr]);
  /** @type {[ReturnType<typeof ciRun>, ReturnType<typeof ciRun>?][]} */
  const runs = [
    [ciRun("push")],
    [sibling],
    [ciRun("pull_request", "success", []), sibling],
    [ciRun("pull_request", "success", [{ ...watchedPr, base: { ref: "release" } }])],
  ];
  for (const [run, detail = run] of runs) {
    const missing = await watch([{ ...state, runs: [run], runDetails: { [run.id]: detail } }]);
    assert.equal(missing.code, 5, missing.out);
    assert.match(missing.lines[0], /no run of 1 workflow \(ci.yml\)/);
  }
});

/**
 * @param {ReturnType<typeof ciRun>} previous
 * @param {string | null} conclusion
 * @param {typeof watchedPr[]} pullRequests
 */
function nextCiRun(previous, conclusion, pullRequests) {
  const id = previous.id + 1;
  return {
    ...ciRun(previous.event, conclusion, pullRequests),
    id,
    check_suite_id: previous.check_suite_id + 1,
    html_url: `https://github.com/fitchmultz/pi/actions/runs/${id}`,
  };
}

/** @typedef {ReturnType<typeof ciRun> & {head_branch?: string}} SharedRun */
/**
 * @param {string | null} earlier
 * @param {string | null} later
 * @param {typeof watchedPr[]} [pullRequests]
 * @param {string} [event]
 * @returns {Poll & {
 *   runs: [SharedRun, SharedRun],
 *   checkRuns: (ReturnType<typeof check> & {pull_requests?: typeof watchedPr[]})[]
 * }}
 */
function sharedCommit(earlier, later, pullRequests = [siblingPr], event = "pull_request") {
  const first = ciRun(event, earlier, [watchedPr]);
  const newest = nextCiRun(first, later, pullRequests);
  const firstJob = check("build", earlier, first.check_suite_id);
  const newestJob = check("build", later, newest.check_suite_id);
  return {
    pullRequest: open({ headRefName: "feature", headRepository: { nameWithOwner: "fitchmultz/pi" } }),
    workflows: { "ci.yml": `on: ${event}\n` },
    runs: [newest, first],
    checkRuns: [newestJob, firstJob, ...reviewersPassed()],
  };
}

await test("shared commit: a newer sibling success cannot clear the watched PR's failure", async () => {
  const result = await watch([sharedCommit("failure", "success")]);
  assert.equal(result.code, 4, result.out);
  assert.match(result.out, /failed: build \(failure\)/);
});

for (const conclusion of ["failure", null]) {
  await test(`shared commit: a sibling's ${conclusion ?? "pending job"} cannot block a healthy PR`, async () => {
    const result = await watch([sharedCommit("success", conclusion)]);
    assert.equal(result.code, 0, result.out);
  });
}

await test("shared commit: only a rerun associated with this PR and base can replace its failure", async () => {
  /** @type {[typeof watchedPr[], number][]} */
  const reruns = [
    [[watchedPr], 0],
    [[siblingPr, watchedPr], 0],
    [[{ ...watchedPr, base: { ref: "release" } }], 4],
  ];
  for (const [associations, code] of reruns) {
    const result = await watch([sharedCommit("failure", "success", associations)]);
    assert.equal(result.code, code, result.out);
  }
});

await test("shared commit: pull_request_target runs without jobs still belong to their own PR", async () => {
  for (const conclusion of ["action_required", null]) {
    const state = sharedCommit("success", conclusion, [siblingPr], "pull_request_target");
    state.checkRuns.shift();
    const result = await watch([state]);
    assert.equal(result.code, 0, result.out);
  }
  const state = sharedCommit("action_required", "success", [siblingPr], "pull_request_target");
  state.checkRuns = reviewersPassed();
  const failed = await watch([state]);
  assert.equal(failed.code, 4, failed.out);
  assert.match(failed.out, /failed: workflow ci.yml \(action_required\)/);
});

/** @type {[string, string, number][]} */
const otherBranches = [
  ["failure", "success", 4],
  ["success", "failure", 0],
];
for (const [earlier, later, code] of otherBranches) {
  await test(`shared commit: another head branch's ${later} is excluded even with empty PR lists`, async () => {
    const state = sharedCommit(earlier, later, []);
    state.runs[1].pull_requests = [];
    state.runs[1].head_branch = "feature";
    state.runs[0].head_branch = "other-feature";
    const result = await watch([state]);
    assert.equal(result.code, code, result.out);
    assert.ok(result.calls.some(({ argv }) => argv.some((arg) => arg.includes("headRefName"))));
  });
}

await test("shared commit: a job's PR association identifies its run when the run list omits it", async () => {
  /** @type {[typeof watchedPr, number][]} */
  const jobs = [
    [siblingPr, 4],
    [watchedPr, 0],
  ];
  for (const [association, code] of jobs) {
    const state = sharedCommit("failure", "success", []);
    defined(state.checkRuns[0]).pull_requests = [association];
    const result = await watch([state]);
    assert.equal(result.code, code, result.out);
  }
});

/** @type {[string, string, typeof watchedPr | null, number][]} */
const runAssociations = [
  ["failure", "success", siblingPr, 4],
  ["failure", "success", watchedPr, 0],
  ["failure", "success", null, 4],
  ["success", "failure", siblingPr, 0],
];
for (const [earlier, later, association, code] of runAssociations) {
  await test(`shared commit: run details link a contested ${later} to ${association?.number ?? "no PR"}`, async () => {
    const state = sharedCommit(earlier, later, []);
    const [run] = state.runs;
    run.head_branch = "feature";
    state.runDetails = { [run.id]: { ...run, pull_requests: association ? [association] : [] } };
    const result = await watch([state], { subprocess: association === watchedPr });
    assert.equal(result.code, code, result.out);
    assert.ok(result.calls.some(({ argv }) => argv[1] === `repos/fitchmultz/pi/actions/runs/${run.id}`));
  });
}

await test("shared commit: only a verified success can clear the watched PR's cancellation", async () => {
  const state = sharedCommit("cancelled", "success", []);
  const [run, watched] = state.runs;
  const alone = await watch([{ ...state, runs: [watched], checkRuns: state.checkRuns.slice(1) }]);
  assert.equal(alone.code, 4, alone.out);

  /** @type {[typeof watchedPr[], number | null][]} */
  const reruns = [
    [[watchedPr], 0],
    [[siblingPr], alone.code],
    [[], alone.code],
  ];
  for (const [pull_requests, code] of reruns) {
    state.runDetails = { [run.id]: { ...run, pull_requests } };
    const result = await watch([state]);
    assert.equal(result.code, code, result.out);
    if (code === alone.code) {
      assert.match(result.out, /failed: build \(cancelled\)/);
    }
    assert.ok(result.calls.some(({ argv }) => argv[1] === `repos/fitchmultz/pi/actions/runs/${run.id}`));
  }
});

await test("shared commit: a failure on a separate workflow can belong to another PR", async () => {
  const state = sharedCommit("success", "failure", []);
  const [run] = state.runs;
  run.path = ".github/workflows/other.yml";
  defined(state.checkRuns[0]).name = "package";
  /** @type {[typeof watchedPr, number][]} */
  const associations = [
    [siblingPr, 0],
    [watchedPr, 4],
  ];
  for (const [association, code] of associations) {
    state.runDetails = { [run.id]: { ...run, pull_requests: [association] } };
    const result = await watch([state]);
    assert.equal(result.code, code, result.out);
  }
});

await test("shared commit: a verified rerun clears an older unlinked failure of the same job", async () => {
  const state = sharedCommit("failure", "success", [watchedPr]);
  state.runs[1].pull_requests = [];
  state.runs.reverse();
  state.checkRuns.reverse();
  const result = await watch([state]);
  assert.equal(result.code, 0, result.out);
});

await test("shared commit: a verified lint run cannot validate an earlier unlinked build", async () => {
  const state = sharedCommit("failure", "success", []);
  const lint = nextCiRun(state.runs[0], "success", [watchedPr]);
  state.runs.unshift(lint);
  state.checkRuns.unshift(check("lint", "success", lint.check_suite_id));
  const result = await watch([state]);
  assert.equal(result.code, 4, result.out);
  assert.match(result.out, /failed: build \(failure\)/);
});

await test("shared commit: an unlinked success cannot clear a workflow failure without jobs", async () => {
  const state = sharedCommit("action_required", "success", []);
  state.checkRuns.splice(1, 1);
  const result = await watch([state]);
  assert.equal(result.code, 4, result.out);
  assert.match(result.out, /failed: workflow ci.yml \(action_required\)/);
});

await test("shared commit: a sibling's job cannot satisfy a required check", async () => {
  for (const listed of [[siblingPr], []]) {
    const state = sharedCommit("success", "success", listed);
    const [run] = state.runs;
    state.runDetails = { [run.id]: { ...run, pull_requests: [siblingPr] } };
    defined(state.checkRuns[1]).name = "test";
    state.rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }];
    const result = await watch([state], { args: ["--once", "--required-checks-only"] });
    assert.equal(result.code, 5, result.out);
    assert.match(result.lines[0], /required check not reported \(build\)/);
  }
});

await test("shared commit: push and manual workflows still count regardless of PR associations", async () => {
  for (const event of ["push", "workflow_dispatch"]) {
    const state = sharedCommit("success", "failure");
    state.runs[0].event = event;
    const result = await watch([state]);
    assert.equal(result.code, 4, result.out);
    assert.match(result.out, /failed: build \(failure\)/);
  }
});

await test("draft, behind and approval gates are reported only after pending CI settles", async () => {
  /** @type {[PullRequest, string][]} */
  const gates = [
    [{ isDraft: true }, "pull request is a draft"],
    [{ mergeStateStatus: "BEHIND" }, "head branch is behind main"],
    [{ reviewDecision: "REVIEW_REQUIRED" }, "GitHub requires an approving review"],
  ];
  for (const [gate, reason] of gates) {
    const state = {
      pullRequest: open(gate),
      workflows: { "ci.yml": PI_WORKFLOWS["ci.yml"] },
      checkRuns: reviewersPassed(),
    };
    // A behind branch cannot prove a missing dispatch, but its registered jobs still count.
    const inferred = gate.mergeStateStatus === "BEHIND" ? [] : [state];
    const watched = await watch(
      [...inferred, { ...state, runs: [ciRun("pull_request", null)] }, { ...state, runs: [ciRun("pull_request")] }],
      { args: ["--timeout", "180"] },
    );
    assert.equal(watched.code, 6, watched.out);
    assert.equal(watched.sleeps.length, inferred.length + 1, watched.out);
    assert.match(watched.out, /1 check pending/);
    assert.equal(verdict(watched)[0], `BLOCKED: ${reason}`);
  }
});

// GitHub creates the check of a job that needs another job only when that job
// ends, and a run that needs approval or has an invalid file ends with no job.
await test("a workflow run counts while its jobs do not exist", async () => {
  /**
   * @param {ReturnType<typeof ciRun>} run
   * @param {string[]} jobs
   */
  const state = (run, jobs) => ({
    pullRequest: open(),
    workflows: PI_WORKFLOWS,
    runs: [run],
    checkRuns: [...reviewersPassed(), ...jobs.map((name) => check(name, "success", CI_SUITE))],
  });
  const between = await watch([state(ciRun("pull_request", null), ["build-check"])]);
  assert.equal(between.code, 5);
  assert.equal(between.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");
  assert.ok(between.lines.includes("checks on abe04d4: 3 passed, 0 failed, 1 pending, 0 skipped"));
  assert.ok(between.lines.includes("  pending: workflow ci.yml"));

  const unapproved = await watch([state(ciRun("pull_request", "action_required"), [])]);
  assert.equal(unapproved.code, 4);
  assert.equal(unapproved.lines[0], "BLOCKED: 1 check failed");
  assert.ok(unapproved.lines.includes(`  failed: workflow ci.yml (action_required) ${CI_RUN}`));
});

// 100 `gh pr checks --watch` jobs in 30 days ended on "no checks reported".
await test("a commit without checks is waited on, then reported as unknown, never as ready", async () => {
  const bare = { pullRequest: open() };
  const late = await watch([bare, { ...bare, checkRuns: [check("build", "success")] }], {
    args: ["--interval", "0.05"],
    config: null,
  });
  assert.equal(late.code, 0);
  assert.match(late.lines[0], /waiting on abe04d4: checks may not have registered yet$/);
  assert.equal(verdict(late)[0], "READY");
  assert.ok(
    late.lines.includes("expected checks: none known (no required status checks, no workflow that every push starts)"),
  );

  const never = await watch([bare], { args: ["--interval", "0.05"], config: null });
  assert.equal(never.code, 9);
  assert.equal(verdict(never)[0], "UNKNOWN: no checks on this commit, and nothing says whether any are expected");
});

// A private repository on 2026-11-10: 15 checks passed, but none of the nine
// required Depot CI checks had been reported 75 minutes after the push.
await test("required status checks that were never reported keep the pull request from READY", async () => {
  const rules = [
    { type: "pull_request", parameters: {} },
    {
      type: "required_status_checks",
      parameters: { required_status_checks: [{ context: "Depot CI / verify" }, { context: "Depot CI / checks" }] },
    },
  ];
  const state = {
    pullRequest: open({ mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" }),
    rules,
    checkRuns: [check("Review bot", "success")],
    statuses: [{ context: "app-verify", state: "success", target_url: "" }],
    comments: [
      {
        user: { login: "greptile-apps[bot]" },
        updated_at: "2026-11-10T16:30:56Z",
        body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
      },
    ],
  };
  const missing = await watch([state], { repo: "acme/app" });
  assert.equal(missing.code, 5);
  assert.equal(
    missing.lines[0],
    "BLOCKED: not ready; waiting for: 2 required checks not reported (Depot CI / verify, Depot CI / checks)",
  );

  const reported = await watch(
    [
      {
        ...state,
        checkRuns: [...state.checkRuns, check("Depot CI / verify", "success"), check("Depot CI / checks", "success")],
      },
    ],
    { repo: "acme/app" },
  );
  assert.equal(reported.code, 0);
  assert.deepEqual(reported.lines.slice(3), [
    "checks on abe04d4: 4 passed, 0 failed, 0 pending, 0 skipped",
    "expected checks: all present (2 required checks)",
    "reviewers:",
    "  Greptile: 5/5 on abe04d4",
    "  Review bot: passed on abe04d4",
    "unresolved review threads: 0",
    "merge: MERGEABLE; GitHub merge state BLOCKED; review decision REVIEW_REQUIRED (configuration allows a merge without approval)",
  ]);

  // Without that setting, the review that GitHub requires blocks.
  const comments = [{ ...state.comments[0], body: defined(state.comments[0]).body.replace("acme/app", "acme/other") }];
  const unapproved = await watch([{ ...state, rules: [], comments }], { repo: "acme/other" });
  assert.equal(unapproved.code, 6);
  assert.equal(unapproved.lines[0], "BLOCKED: GitHub requires an approving review");
  assert.equal(
    unapproved.lines.at(-1),
    "merge: MERGEABLE; GitHub merge state BLOCKED; review decision REVIEW_REQUIRED",
  );
});

await test("delayed PR workflows and unreported required checks keep waiting up to the watch timeout", async () => {
  const missingWorkflow = {
    pullRequest: open(),
    workflows: { "ci.yml": "on: pull_request\njobs: {}" },
    checkRuns: [check("lint", "success")],
  };
  const args = ["--interval", "400", "--timeout", "1200"];
  const missing = await watch([missingWorkflow], { config: null, args });
  assert.equal(missing.code, 5, missing.out);
  assert.equal(verdict(missing)[0], "BLOCKED: timed out after 1200 s; waiting for: no run of 1 workflow (ci.yml)");

  const required = {
    ...missingWorkflow,
    branch: { protection: { required_status_checks: { enforcement_level: "everyone", contexts: ["TARS review"] } } },
  };
  const waiting = await watch([required], { config: null, args });
  assert.equal(waiting.code, 5, waiting.out);
  assert.equal(
    verdict(waiting)[0],
    "BLOCKED: timed out after 1200 s; waiting for: no run of 1 workflow (ci.yml); 1 required check not reported (TARS review)",
  );
  const late = await watch(
    [
      required,
      required,
      {
        ...required,
        runs: [ciRun("pull_request")],
        checkRuns: [...required.checkRuns, check("TARS review", "success")],
      },
    ],
    { config: null, args },
  );
  assert.equal(late.code, 0, late.out);
  assert.deepEqual(late.sleeps, [400_000, 400_000]);
  const requiredOnly = await watch([{ ...required, checkRuns: [check("TARS review", "success")] }], {
    config: null,
    args: ["--once", "--required-checks-only"],
  });
  assert.equal(requiredOnly.code, 0, requiredOnly.out);
});

await test("watch-pr takes the repo timeout by default and lets --timeout override it, including zero", async () => {
  const pending = { pullRequest: open(), checkRuns: [check("CI", null)] };
  const complete = { ...pending, checkRuns: [check("CI", "success")] };
  const config = {
    "*": { timeoutSeconds: 75 },
    fitchmultz: { timeoutSeconds: 60 },
    "fitchmultz/pi": { timeoutSeconds: 40 },
  };
  const scoped = await watch([pending], { config, args: ["--interval", "60"] });
  assert.equal(scoped.code, 5, scoped.out);
  assert.match(verdict(scoped)[0], /timed out after 40 s/);
  const explicit = await watch([pending], { config, args: ["--timeout", "20"] });
  assert.equal(explicit.code, 5, explicit.out);
  assert.match(verdict(explicit)[0], /timed out after 20 s/);
  const unlimited = await watch([pending, complete], { config, args: ["--timeout", "0"] });
  assert.equal(unlimited.code, 0, unlimited.out);
  assert.deepEqual(unlimited.sleeps, [15_000]);
});

await test("a private repo's rulesets upgrade notice does not hide classic required checks or other 403s", async () => {
  const required = "classic CI";
  const state = {
    pullRequest: open(),
    checkRuns: [check("unrequired", "success")],
    branch: { protection: { required_status_checks: { enforcement_level: "everyone", contexts: [required] } } },
    fail: {
      endpoint: "/rules/branches/",
      status: 403,
      stderr: "gh: HTTP 403",
      body: { message: "Upgrade to GitHub Pro or make this repository public to enable this feature." },
    },
  };
  const waiting = await watch([state], { config: null });
  assert.equal(waiting.code, 5, waiting.out);
  assert.match(verdict(waiting)[0], /required check not reported \(classic CI\)/);
  const other403 = await watch([{ ...state, fail: { ...state.fail, body: { message: "Resource not accessible" } } }], {
    config: null,
  });
  assert.equal(other403.code, 7, other403.out);
  const classic403 = await watch([{ ...state, fail: { ...state.fail, endpoint: "pi/branches/" } }], { config: null });
  assert.equal(classic403.code, 7, classic403.out);
});

await test("the GitHub CLI comes from the owner's configuration, and WATCH_PR_GH overrides it", async () => {
  const state = { pullRequest: open(), checkRuns: reviewersPassed() };
  assert.deepEqual((await watch([state])).gh, ["gh-personal"]);
  assert.deepEqual((await watch([state], { repo: "acme/app" })).gh, ["gh-work"]);
  assert.deepEqual((await watch([state], { repo: "acme/app", env: { WATCH_PR_GH: "gh-other" } })).gh, ["gh-other"]);
  assert.deepEqual((await watch([state], { config: null })).gh, ["gh"]);
  const reads = (await watch([state])).calls;
  assert.ok(
    reads.length > 0 &&
      reads.every(({ argv }) => argv[0] === "api" && !argv.some((arg) => /^(-X|--method|--input)$/.test(arg))),
    "every GitHub call is a read",
  );
});

await test("a reviewer signs off only on the head commit", async () => {
  /**
   * @param {string} score
   * @param {string} sha
   */
  const greptile = (score, sha) => ({
    user: { login: "greptile-apps[bot]" },
    updated_at: "2026-11-10T16:30:56Z",
    body: `<h2>Confidence Score: ${score}</h2>\n<sub>Last reviewed commit: ["fix"](https://github.com/acme/app/commit/${sha})</sub>`,
  });
  /** @param {Poll} state */
  const run = (state) => watch([{ pullRequest: open(), ...state }], { repo: "acme/app" });
  const bot = [check("Review bot", "success")];

  const stale = await run({ checkRuns: bot, comments: [greptile("5/5", OLD)] });
  assert.equal(stale.code, 5);
  assert.equal(stale.lines[0], "BLOCKED: not ready; waiting for: Greptile: 5/5 on 11a9aa0, not on this commit");

  const low = await run({ checkRuns: bot, comments: [greptile("3/5", HEAD)] });
  assert.equal(low.code, 8);
  assert.equal(low.lines[0], "BLOCKED: Greptile did not sign off: 3/5 on abe04d4 (needs 5/5)");

  const notStarted = await run({ checkRuns: [check("build", "success")], comments: [greptile("5/5", HEAD)] });
  assert.equal(notStarted.code, 5);
  assert.equal(notStarted.lines[0], "BLOCKED: not ready; waiting for: Review bot: not started on abe04d4");

  // A rule that cannot be evaluated is not a sign-off.
  const noCommit = await run({
    checkRuns: bot,
    comments: [{ ...greptile("5/5", HEAD), body: "Confidence Score: 5/5" }],
  });
  assert.equal(noCommit.code, 9);
  assert.equal(noCommit.lines[0], "UNKNOWN: Greptile: 5/5, but its text does not name a commit");

  // The score can also be the body of a review, which GitHub ties to a commit.
  const review = await run({
    checkRuns: bot,
    reviews: [
      {
        user: { login: "greptile-apps[bot]" },
        submitted_at: "2026-11-10T16:30:56Z",
        commit_id: HEAD,
        body: "Confidence Score: 5/5",
      },
    ],
  });
  assert.equal(review.code, 0);
  assert.ok(review.lines.includes("  Greptile: 5/5 on abe04d4"));

  const misspelled = await watch([{ pullRequest: open() }], { config: { acme: { reviewer: [] } }, repo: "acme/app" });
  assert.equal(misspelled.code, 64);
  assert.match(misspelled.err, /"acme" has the unknown key "reviewer"/);
});

await test("blockers keep the packaged watcher's exit codes", async () => {
  const ok = reviewersPassed();
  /** @param {Poll} state */
  const exit = async (state) => {
    const result = await watch([{ checkRuns: ok, ...state }]);
    return [result.code, result.lines[0]];
  };
  assert.deepEqual(await exit({ pullRequest: open({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }) }), [
    2,
    "BLOCKED: merge conflicts with main",
  ]);
  assert.deepEqual(await exit({ pullRequest: open(), threads: [thread("a.ts", 3, "Fix this")] }), [
    3,
    "BLOCKED: 1 unresolved review thread",
  ]);
  assert.deepEqual(await exit({ pullRequest: open(), checkRuns: [...ok, check("build", "failure")] }), [
    4,
    "BLOCKED: 1 check failed",
  ]);
  assert.deepEqual(await exit({ pullRequest: open({ isDraft: true }) }), [6, "BLOCKED: pull request is a draft"]);
  assert.deepEqual(await exit({ pullRequest: open({ reviewDecision: "CHANGES_REQUESTED" }) }), [
    6,
    "BLOCKED: a reviewer requested changes",
  ]);
  assert.deepEqual(await exit({ pullRequest: open({ state: "CLOSED" }) }), [
    6,
    "BLOCKED: pull request is closed without a merge",
  ]);
  assert.deepEqual(await exit({ pullRequest: open({ mergeStateStatus: "BEHIND" }) }), [
    6,
    "BLOCKED: head branch is behind main",
  ]);
  assert.deepEqual(await exit({ pullRequest: open({ mergeStateStatus: "BLOCKED" }) }), [
    9,
    "UNKNOWN: GitHub blocks the merge and the watcher found no cause",
  ]);
  // A watch that is still waiting at its time limit ends and says what it waited for.
  const slow = await watch([{ pullRequest: open(), checkRuns: [check(DURABLE, null), check(CURSOR, "success")] }], {
    args: ["--timeout", "0.3", "--interval", "0.05"],
  });
  assert.equal(slow.code, 5);
  assert.equal(
    verdict(slow)[0],
    `BLOCKED: timed out after 0.3 s; waiting for: 1 check pending; ${DURABLE}: running on abe04d4`,
  );
  assert.deepEqual(
    (
      await watch([
        { pullRequest: open({ state: "MERGED", mergedAt: "2026-11-10T17:16:21Z", mergeCommit: { oid: "96ab2f855" } }) },
      ])
    ).lines,
    [
      "MERGED",
      "pr: https://github.com/fitchmultz/pi/pull/418",
      `commit: ${HEAD} merged at 2026-11-10T17:16:21Z as 96ab2f8`,
    ],
  );

  // A failed read is retried five times; the packaged watcher has the same budget.
  const failed = await watch([{ pullRequest: open() }], {
    args: ["--interval", "0.05"],
    fail: { stderr: "gh: HTTP 502: Bad Gateway" },
  });
  assert.equal(failed.code, 7);
  assert.equal(failed.calls.length, 5);
  assert.deepEqual(verdict(failed).slice(0, 2), [
    "BLOCKED: GitHub query failed 5 times in a row: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    "pr: https://github.com/fitchmultz/pi/pull/418",
  ]);
  assert.match(defined(verdict(failed)[2]), /^github cli: gh-personal \(.*watch-pr\.json\)$/);

  // The wrong account cannot see the repository. Repeating that read cannot help.
  const stderr = "gh: Could not resolve to a Repository with the name 'fitchmultz/pi'.";
  const hidden = await watch([{ pullRequest: open() }], {
    args: ["--interval", "0.05"],
    fail: {
      stderr,
      body: {
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", path: ["repository"], message: stderr.slice(4) }],
      },
    },
  });
  assert.equal(hidden.code, 7);
  assert.equal(hidden.calls.length, 1);
  assert.equal(hidden.lines[0], `BLOCKED: GitHub query failed: gh-personal api graphql exited 1: ${stderr}`);
  assert.equal((await watch([{ pullRequest: open() }], { args: ["--interval", "0"] })).code, 64);
});

/**
 * @param {Poll} state
 * @param {number} reset
 */
function primaryLimitOnLaterPage(state, reset) {
  const message = "API rate limit exceeded for user ID 1234.";
  return {
    ...state,
    fail: {
      endpoint: "/check-runs?",
      firstPage: { check_runs: state.checkRuns },
      firstHeaders: { "X-Ratelimit-Remaining": "1" },
      status: 403,
      body: { message },
      stderr: `gh: ${message} (HTTP 403)`,
      headers: { "X-Ratelimit-Resource": "core", "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": reset },
    },
  };
}

await test("a reset inside the watch timeout resumes before the next ordinary poll", async () => {
  const done = { pullRequest: open(), checkRuns: reviewersPassed() };
  const reset = Math.floor(Date.now() / 1000) + 2;
  const result = await watch([primaryLimitOnLaterPage(done, reset), done], { args: ["--timeout", "4"] });
  assert.equal(result.code, 0, result.out);
  assert.match(verdict(result)[0], /^READY/);
  const reads = result.calls.filter(({ argv }) => defined(argv[1]).includes("/check-runs?"));
  assert.equal(reads.length, 2);
  assert.ok(
    defined(reads[0]).at < reset * 1000 && defined(reads[1]).at >= reset * 1000,
    "the retry waited for the reset",
  );
});

await test("a REST primary rate limit on a later page waits without spending query retries", async () => {
  const done = { pullRequest: open(), checkRuns: reviewersPassed() };
  /** @param {number} reset */
  const limited = (reset) => primaryLimitOnLaterPage(done, reset);
  const reset = Math.floor(Date.now() / 1000) + 60;
  const timed = await watch([limited(reset)], { args: ["--timeout", "0.6", "--interval", "0.05"] });
  assert.equal(timed.code, 5);
  assert.match(verdict(timed)[0], /^BLOCKED: timed out after 0.6 s; GitHub primary rate limit/);
  assert.ok(timed.out.includes(new Date(reset * 1000).toISOString()));
  assert.equal(timed.calls.filter(({ argv }) => defined(argv[1]).includes("/check-runs?")).length, 1);

  const once = await watch([limited(reset)]);
  assert.equal(once.code, 7);
  assert.match(once.lines[0], /^BLOCKED: GitHub query failed: GitHub primary rate limit/);
  assert.equal(once.calls.filter(({ argv }) => defined(argv[1]).includes("/check-runs?")).length, 1);

  const expired = limited(Math.floor(Date.now() / 1000) - 1);
  const stale = await watch([expired, done], { args: ["--timeout", "0.6"] });
  assert.equal(stale.code, 5);
  assert.equal(stale.calls.filter(({ argv }) => defined(argv[1]).includes("/check-runs?")).length, 1);

  const recovered = await watch([...Array.from({ length: 5 }, () => expired), done], {
    args: ["--timeout", "0", "--interval", "0.05"],
  });
  assert.equal(recovered.code, 0);
  assert.match(verdict(recovered)[0], /^READY/);
  assert.doesNotMatch(recovered.out, /retry \d\/5/);
  assert.equal(recovered.calls.filter(({ argv }) => defined(argv[1]).includes("/check-runs?")).length, 6);
});

await test("GraphQL rate reports use their own reset or Retry-After, not a failed CI verdict", async () => {
  const deadline = Math.floor(Date.now() / 1000) + 90;
  /** @type {[string, string, Headers][]} */
  const limits = [
    ["primary", "API rate limit exceeded", { "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": deadline }],
    [
      "secondary",
      "You have exceeded a secondary rate limit.",
      {
        "Retry-After": "30",
        "X-Ratelimit-Remaining": "43",
        "X-Ratelimit-Reset": deadline,
      },
    ],
  ];
  for (const [kind, message, headers] of limits) {
    const result = await watch([], {
      args: ["--timeout", "0.3", "--interval", "0.05"],
      fail: { status: 200, headers, stderr: `gh: ${message}`, body: { errors: [{ type: "RATE_LIMITED", message }] } },
    });
    assert.equal(result.code, 5);
    assert.match(verdict(result)[0], new RegExp(`^BLOCKED: timed out after 0.3 s; GitHub ${kind} rate limit`));
    assert.equal(result.calls.length, 1);
    if (kind === "secondary") {
      assert.ok(!result.out.includes(new Date(deadline * 1000).toISOString()));
    }
  }

  const done = { pullRequest: open(), checkRuns: reviewersPassed() };
  const message = "You have exceeded a secondary rate limit.";
  const restricted = {
    fail: {
      endpoint: "graphql",
      status: 200,
      headers: { "Retry-After": "1" },
      stderr: `gh: ${message}`,
      body: { errors: [{ type: "RATE_LIMITED", message }] },
    },
  };
  const resumed = await watch([restricted, done], { args: ["--timeout", "4"] });
  assert.equal(resumed.code, 0, resumed.out);
  const reads = resumed.calls.filter(({ argv }) => argv.some((arg) => arg.includes("reviewThreads")));
  assert.equal(reads.length, 2);
  assert.ok(defined(reads[1]).at - defined(reads[0]).at >= 1000, "the retry waited for Retry-After");

  const forbidden = await watch([], {
    args: ["--interval", "0.05"],
    fail: {
      status: 403,
      headers: { "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": deadline },
      stderr: "gh: Resource not accessible by personal access token (HTTP 403)",
      body: { message: "Resource not accessible by personal access token" },
    },
  });
  assert.equal(forbidden.code, 7);
  assert.match(verdict(forbidden)[0], /Resource not accessible by personal access token/);
  assert.doesNotMatch(forbidden.out, /GitHub (primary|secondary) rate limit/);
});

/** @typedef {{id: number, path: string, event: string, check_suite_id: number, status: string, conclusion: string}} WorkflowRun */
// Seen on a real pull request: one cancelled and one successful run of verify.yml on the same commit.
await test("a workflow that ran again on the commit counts once for each job name", async () => {
  /** @type {[WorkflowRun, WorkflowRun]} */
  const runs = [
    {
      id: 42853700001,
      path: ".github/workflows/verify.yml",
      event: "pull_request",
      check_suite_id: 116058344570,
      status: "completed",
      conclusion: "cancelled",
    },
    {
      id: 42853900002,
      path: ".github/workflows/verify.yml",
      event: "pull_request",
      check_suite_id: 116058673261,
      status: "completed",
      conclusion: "success",
    },
  ];
  const result = await watch([
    {
      pullRequest: open(),
      runs,
      checkRuns: [
        ...reviewersPassed(),
        check("verify", "cancelled", 116058344570),
        check("verify", "success", 116058673261),
      ],
    },
  ]);
  assert.equal(result.code, 0);
  assert.ok(result.lines.includes("checks on abe04d4: 3 passed, 0 failed, 0 pending, 0 skipped"));

  // The cancelled run's check does not count as a failure while the new run has no job yet.
  const restarted = await watch([
    {
      pullRequest: open(),
      runs: [runs[0], { ...runs[1], status: "queued", conclusion: null }],
      checkRuns: [...reviewersPassed(), check("verify", "cancelled", 116058344570)],
    },
  ]);
  assert.equal(restarted.code, 5);
  assert.equal(restarted.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");
  assert.ok(restarted.lines.includes("  pending: workflow verify.yml"));

  // Seen on a real pull request: a later run of the same workflow and event held a different job. Both jobs count.
  const relabeled = await watch([
    {
      pullRequest: open(),
      runs: [{ ...runs[0], conclusion: "failure" }, runs[1]],
      checkRuns: [
        ...reviewersPassed(),
        check("Verification task", "failure", 116058344570),
        check("Verification unchanged", "success", 116058673261),
      ],
    },
  ]);
  assert.equal(relabeled.code, 4);
  assert.ok(relabeled.lines.includes("checks on abe04d4: 3 passed, 1 failed, 0 pending, 0 skipped"));
});

await test("the verdict names the commit it is about when the head moves", async () => {
  const before = {
    pullRequest: open({ headRefOid: OLD }),
    checkRuns: [check(DURABLE, null), check(CURSOR, "success")],
  };
  const after = { pullRequest: open(), checkRuns: reviewersPassed() };
  const moved = await watch([before, after], { args: ["--interval", "0.05"] });
  assert.equal(moved.code, 0);
  assert.deepEqual(verdict(moved).slice(0, 3), [
    "READY",
    "pr: https://github.com/fitchmultz/pi/pull/418",
    `commit: ${HEAD} (head moved during this watch; it started on 11a9aa0)`,
  ]);

  // A push that lands while the watcher reads is found before READY is printed.
  const racing = await watch([{ ...before, checkRuns: reviewersPassed(), confirmHead: HEAD }, after], {
    args: ["--interval", "0.05"],
  });
  assert.equal(racing.code, 0);
  assert.equal(verdict(racing)[2], `commit: ${HEAD} (head moved during this watch; it started on 11a9aa0)`);
});

// A failed job's completion notice carries the last 20 lines and 2048 bytes of its output.
await test("the verdict block fits a background_command completion notice", async () => {
  const long = "Résumé: this finding is long. ".repeat(40);
  const result = await watch([
    {
      pullRequest: open(),
      threads: Array.from({ length: 30 }, (_, index) =>
        thread(`packages/coding-agent/src/file-${index}.ts`, index + 1, `<b>P1</b> ${long}`),
      ),
      checkRuns: [
        ...reviewersPassed(),
        ...Array.from({ length: 40 }, (_, index) => check(`test (${index})`, "failure")),
      ],
    },
  ]);
  assert.equal(result.code, 3);
  assert.ok(result.lines.length <= 20, `${result.lines.length} lines`);
  assert.ok(Buffer.byteLength(result.out) <= 2048, `${Buffer.byteLength(result.out)} bytes`);
  assert.equal(result.lines[0], "BLOCKED: 30 unresolved review threads");
  assert.equal(result.lines.at(-1), "merge: MERGEABLE; GitHub merge state CLEAN; review decision none");
  assert.ok(result.lines.includes("checks on abe04d4: 2 passed, 40 failed, 0 pending, 0 skipped"));
  assert.ok(result.lines.includes("  failed: test (0) (failure) https://example.test/test%20(0)"));
  const firstThread = result.lines.find((line) =>
    line.startsWith("  packages/coding-agent/src/file-0.ts:1 @cursor [p1]: "),
  );
  assert.equal(defined(firstThread).split("@cursor [p1]: ")[1], `P1 ${long}`.slice(0, 199) + "\u2026");
  /** @param {string} prefix */
  const shown = (prefix) => result.lines.filter((line) => line.startsWith(prefix)).length;
  assert.ok(result.lines.includes(`  ... ${40 - shown("  failed: ")} more failed checks`));
  assert.ok(result.lines.includes(`  ... ${30 - shown("  packages/")} more threads`));
});

await test("PR workflows use the verified merge tree, target workflows use the default branch, never the stale head", async () => {
  const docsSkip = "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n";
  const state = {
    pullRequest: open({
      changedFiles: 1,
      baseRefName: "release",
      baseRefOid: OLD,
      baseRef: ref(BASE),
      potentialMergeCommit: merge("merge"),
    }),
    comparison: comparison(1),
    defaultHead: "default",
    checkRuns: reviewersPassed(),
    prFiles: [{ filename: "docs/readme.md" }],
    workflowsByRevision: {
      [HEAD]: { "ci.yml": docsSkip },
      merge: { "ci.yml": "on: pull_request", "wrong.yml": "on: pull_request_target" },
      default: { "target.yml": "on: pull_request_target", "wrong.yml": "on: pull_request" },
    },
  };
  const missing = await watch([state]);
  assert.equal(missing.code, 9, missing.out);
  assert.match(missing.lines[0], /cannot verify the workflow triggers at dispatch for ci.yml, target.yml/);
  const green = {
    ...state,
    runs: [
      ciRun("pull_request", "success", [{ number: 418, base: { ref: "release" } }]),
      {
        ...ciRun("pull_request_target", "success", [{ number: 418, base: { ref: "release" } }]),
        path: ".github/workflows/target.yml",
      },
    ],
  };
  const ready = await watch([green]);
  assert.equal(ready.code, 0, ready.out);
  assert.equal(
    ready.calls.some(({ argv }) => argv.includes("expression=refs/pull/418/merge")),
    false,
  );
  const movedBase = await watch([{ ...green, confirmBaseHead: "new-release" }]);
  assert.equal(movedBase.code, 5, movedBase.out);
  assert.match(movedBase.lines[0], /PR base changed during the read/);
  for (const moved of [{ confirmMerge: merge("new-merge") }, { confirmDefaultHead: "new-default" }]) {
    const changed = await watch([{ ...green, ...moved }]);
    assert.equal(changed.code, 5, changed.out);
    assert.match(changed.lines[0], /workflow revision changed/);
  }
});

await test("a target workflow or PR workflow added after dispatch cannot create a missing run on the same PR head", async () => {
  const ci = { "ci.yml": "on: pull_request" };
  const state = {
    pullRequest: open({ baseRefName: "release" }),
    defaultHead: "before",
    workflowsByRevision: {
      [HEAD]: ci,
      merge: ci,
      updated: { ...ci, "extra.yml": "on: pull_request" },
      after: { "target.yml": "on: pull_request_target" },
    },
    runs: [ciRun("pull_request", "success", [{ number: 418, base: { ref: "release" } }])],
    checkRuns: reviewersPassed(),
  };
  const newBase = open({
    baseRefName: "release",
    baseRefOid: OLD,
    potentialMergeCommit: merge("updated", OLD),
  });
  /** @type {[Poll, string][]} */
  const changes = [
    [{ defaultHead: "after" }, "target.yml"],
    [{ pullRequest: newBase, comparison: comparison(1, OLD) }, "extra.yml"],
  ];
  for (const [change, name] of changes) {
    const changed = await watch(
      [
        { ...state, checkRuns: [...reviewersPassed(), check("build", null)] },
        { ...state, ...change },
      ],
      { args: ["--timeout", "120"] },
    );
    assert.equal(changed.code, 9, changed.out);
    assert.ok(verdict(changed)[0].includes(`cannot verify the workflow triggers at dispatch for ${name}`), changed.out);
    assert.equal(changed.sleeps.length, 1);
    assert.equal(
      changed.calls.filter(({ argv }) => defined(argv[1]).includes("/compare/")).length,
      change.pullRequest ? 2 : 1,
    );
  }

  const registered = await watch([
    {
      ...state,
      pullRequest: newBase,
      comparison: comparison(1, OLD),
      runs: [...state.runs, { ...ciRun("workflow_dispatch"), path: ".github/workflows/extra.yml" }],
    },
  ]);
  assert.equal(registered.code, 0, registered.out);

  const forkRun = { ...ciRun("pull_request_target", "success", []), path: ".github/workflows/target.yml" };
  const fork = await watch([{ ...state, defaultHead: "after", runs: [...state.runs, forkRun] }]);
  assert.equal(fork.code, 0, fork.out);
});

await test("a base deletion and restoration can leave identical head and merge rules but no dispatch", async () => {
  const ci = { "ci.yml": "on: pull_request" };
  const restored = { ...ci, "extra.yml": "on: pull_request" };
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    comparison: comparison(2),
    workflowsByRevision: { [HEAD]: restored, merge: restored },
    checkRuns: reviewersPassed(),
    runs: [ciRun("pull_request")],
    prFiles: [{ filename: "docs/notes.md" }],
  };
  // The original dispatch only saw ci.yml. GitHub may still report CLEAN.
  const observed = await watch([state], { args: ["--timeout", "180"] });
  assert.equal(observed.code, 9, observed.out);
  assert.match(verdict(observed)[0], /cannot verify the workflow triggers at dispatch for extra.yml/);
  assert.equal(observed.sleeps.length, 1);

  // Neither a disappearance nor a newly matching ignore proves a historical skip.
  const ignores = { ...ci, "extra.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n" };
  for (const workflowsByRevision of [
    { [HEAD]: restored, merge: ci },
    { [HEAD]: ignores, merge: ignores },
  ]) {
    const unknown = await watch([{ ...state, workflowsByRevision }]);
    assert.equal(unknown.code, 9, unknown.out);
    assert.ok(!unknown.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
  }
  for (const result of [{}, comparison(0, OLD)]) {
    const unknown = await watch([{ ...state, comparison: result }]);
    assert.equal(unknown.code, 9, unknown.out);
  }
  const behind = await watch([{ ...state, pullRequest: open({ mergeStateStatus: "BEHIND" }) }]);
  assert.equal(behind.code, 6, behind.out);
});

await test("an Enterprise target workflow can come from the PR base instead of the default branch", async () => {
  const state = {
    pullRequest: open({
      baseRefName: "release",
      changedFiles: 1,
      url: "https://git.example.org/fitchmultz/pi/pull/418",
    }),
    defaultHead: "default",
    workflowsByRevision: {
      [BASE]: { "ci.yml": "on: pull_request_target", "release.yml": "on: pull_request_target" },
      default: { "ci.yml": "on:\n  pull_request_target:\n    paths-ignore: ['docs/**']\n" },
    },
    prFiles: [{ filename: "docs/readme.md" }],
    checkRuns: reviewersPassed(),
    runs: [ciRun("pull_request")],
  };
  const options = { env: { GH_HOST: "git.example.org" } };
  const unknown = await watch([state], options);
  assert.equal(unknown.code, 9, unknown.out);
  assert.match(unknown.lines[0], /cannot verify the workflow triggers at dispatch for ci.yml, release.yml/);
  assert.ok(!unknown.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
  const target = ciRun("pull_request_target", "success", [{ number: 418, base: { ref: "release" } }]);
  const ready = await watch(
    [{ ...state, runs: [target, { ...target, path: ".github/workflows/release.yml" }] }],
    options,
  );
  assert.equal(ready.code, 0, ready.out);
});

await test("merge verification follows the PR base branch when baseRefOid lags behind", async () => {
  const state = {
    pullRequest: open({ baseRefOid: OLD, baseRef: ref(BASE), potentialMergeCommit: merge("current") }),
    checkRuns: reviewersPassed(),
  };
  const ready = await watch([state]);
  assert.equal(ready.code, 0, ready.out);
  assert.ok(ready.calls.some(({ argv }) => defined(argv[1]).endsWith(`/compare/${BASE}...${HEAD}?per_page=1`)));
  const stale = merge("stale", OLD);
  for (const baseRef of [ref(BASE), null]) {
    const rejected = await watch([
      {
        ...state,
        pullRequest: { ...state.pullRequest, baseRef, potentialMergeCommit: stale },
        mergeRef: stale,
      },
    ]);
    assert.equal(rejected.code, 9, rejected.out);
    assert.match(rejected.lines[0], /cannot verify the merge/);
  }
});

/**
 * @param {string} oid
 * @param {string} parent
 * @param {string} tree
 */
const commit = (oid, parent, tree) => ({ oid, parents: { nodes: [{ oid: parent }] }, file: { oid: tree } });

function intermediateBase(snapshot = "mid", tip = BASE) {
  const pullRequest = open({ baseRefOid: snapshot, baseRef: ref(tip) });
  return {
    pullRequest,
    mergeRef: pullRequest.potentialMergeCommit,
    comparison: { ...comparison(2, tip), merge_base_commit: { sha: OLD } },
    workflowHistory: {
      [tip]: [commit(tip, "mid", "same"), commit("mid", OLD, "same"), commit(OLD, "earlier", "same")],
    },
    workflowTrees: { [HEAD]: "same" },
    workflows: { "ci.yml": "on: pull_request" },
    checkRuns: reviewersPassed(),
    runs: [ciRun("pull_request")],
  };
}

await test("a test merge on an intermediate base is valid only on the unchanged first-parent path", async () => {
  const state = intermediateBase();
  const ready = await watch([state]);
  assert.equal(ready.code, 0, ready.out);

  const [tip, mid, ancestor] = defined(state.workflowHistory[BASE]);
  for (const change of [
    intermediateBase("unrelated"),
    {
      ...intermediateBase("side"),
      comparison: { ...comparison(3), merge_base_commit: { sha: OLD } },
      workflowHistory: { [BASE]: [tip, commit("side", OLD, "same"), mid, ancestor] },
    },
    { workflowHistory: { [BASE]: [commit(BASE, "mid", "edited"), mid, ancestor] } },
    {
      comparison: { ...comparison(3), merge_base_commit: { sha: OLD } },
      workflowHistory: { [BASE]: [commit(BASE, "edit", "same"), commit("edit", "mid", "edited"), mid, ancestor] },
    },
    { workflowHistory: { [BASE]: [tip, mid, commit(OLD, "earlier", "edited")] } },
    { pullRequest: { ...state.pullRequest, potentialMergeCommit: merge("stale", "mid", "other") } },
  ]) {
    const unknown = await watch([{ ...state, ...change }]);
    assert.equal(unknown.code, 9, unknown.out);
    assert.match(unknown.lines[0], /cannot verify the merge/);
  }
});

function editedWorkflows() {
  const state = intermediateBase();
  const edited = { "ci.yml": "on: pull_request" };
  return {
    ...state,
    workflowTrees: { [HEAD]: "edited", merge: "edited", [BASE]: "same" },
    workflowsByRevision: { [HEAD]: edited, merge: edited, [BASE]: { "ci.yml": "on: push" } },
  };
}

await test("a matching stale test merge verifies the PR's edited workflow triggers", async () => {
  const state = editedWorkflows();
  const ready = await watch([state], { subprocess: true });
  assert.equal(ready.code, 0, ready.out);
  assert.match(ready.lines[0], /^READY/);

  const waiting = await watch([{ ...state, runs: [] }]);
  assert.equal(waiting.code, 5, waiting.out);
  assert.match(waiting.lines[0], /no run of 1 workflow \(ci.yml\)/);

  const added = { ...state.workflowsByRevision[HEAD], "extra.yml": "on: pull_request" };
  const withAddition = await watch([
    {
      ...state,
      workflowsByRevision: { ...state.workflowsByRevision, [HEAD]: added, merge: added },
    },
  ]);
  assert.equal(withAddition.code, 5, withAddition.out);
  assert.match(withAddition.lines[0], /no run of 1 workflow \(extra.yml\)/);
});

await test("edited workflows require an intact base history and a matching, readable test-merge tree", async () => {
  const state = editedWorkflows();
  const [, mid, ancestor] = defined(state.workflowHistory[BASE]);
  for (const change of [
    { workflowTrees: { ...state.workflowTrees, merge: "different" } },
    { workflowTrees: { ...state.workflowTrees, merge: null } },
    { workflowTrees: { ...state.workflowTrees, [HEAD]: null, merge: null } },
    { workflowHistory: { [BASE]: [commit(BASE, "mid", "changed"), mid, ancestor] } },
    { pullRequest: { ...state.pullRequest, potentialMergeCommit: null }, mergeRef: null },
  ]) {
    const unknown = await watch([{ ...state, ...change }]);
    assert.equal(unknown.code, 9, unknown.out);
    assert.match(unknown.lines[0], /^UNKNOWN: cannot verify the merge/);
  }
});

await test("a replaced stale test merge invalidates edited workflow proof during and between polls", async () => {
  const state = editedWorkflows();
  const replacement = merge("replacement", "mid");
  const moved = await watch([{ ...state, confirmMerge: replacement, mergeRef: null }]);
  assert.equal(moved.code, 5, moved.out);
  assert.match(moved.lines[0], /workflow revision changed during the read/);

  const pending = { ...state, checkRuns: [...reviewersPassed(), check("build", null)] };
  const changed = {
    ...state,
    pullRequest: { ...state.pullRequest, potentialMergeCommit: replacement },
    mergeRef: replacement,
    workflowTrees: { ...state.workflowTrees, replacement: "different" },
  };
  const unknown = await watch([pending, changed], { args: ["--timeout", "120"] });
  assert.equal(unknown.code, 9, unknown.out);
  assert.match(verdict(unknown)[0], /cannot verify the merge/);
});

await test("the test merge can lag the tip independently of the recorded PR base", async () => {
  const state = intermediateBase();
  const [tip, , ancestor] = defined(state.workflowHistory[BASE]);
  const mid = commit("mid", "snapshot", "same");
  const snapshot = commit("snapshot", OLD, "same");
  const pr = {
    ...state,
    pullRequest: { ...state.pullRequest, baseRefOid: "snapshot" },
    comparison: { ...comparison(3), merge_base_commit: { sha: OLD } },
    workflowHistory: { [BASE]: [tip, mid, snapshot, ancestor] },
  };
  for (const baseRefOid of ["snapshot", BASE]) {
    for (const mergeRef of [null, pr.mergeRef]) {
      const ready = await watch([{ ...pr, mergeRef, pullRequest: { ...pr.pullRequest, baseRefOid } }]);
      assert.equal(ready.code, 0, ready.out);
    }
  }

  const offChain = merge("off-chain", "side");
  const unrelated = { ...pr, pullRequest: { ...pr.pullRequest, potentialMergeCommit: offChain }, mergeRef: offChain };
  const wrongHead = merge("stale", "mid", "other");
  for (const change of [
    { mergeRef: merge("different", "mid") },
    { mergeRef: merge("merge", "snapshot") },
    { mergeRef: merge("merge", "mid", "other") },
    { pullRequest: { ...pr.pullRequest, potentialMergeCommit: wrongHead }, mergeRef: wrongHead },
    { pullRequest: { ...pr.pullRequest, baseRefOid: "unrelated" } },
    unrelated,
    {
      comparison: { ...comparison(4), merge_base_commit: { sha: OLD } },
      workflowHistory: {
        [BASE]: [commit(BASE, "edit", "same"), commit("edit", "mid", "edited"), mid, snapshot, ancestor],
      },
    },
  ]) {
    const unknown = await watch([{ ...pr, ...change }]);
    assert.equal(unknown.code, 9, unknown.out);
    assert.match(unknown.lines[0], /cannot verify the merge/);
  }

  const pending = { ...pr, checkRuns: [...reviewersPassed(), check("build", null)] };
  const changed = await watch([pending, unrelated], { args: ["--timeout", "120"] });
  assert.equal(changed.code, 9, changed.out);
  assert.match(verdict(changed)[0], /cannot verify the merge/);
});

await test("cached workflow history proves only the same recorded base on a connected tip", async () => {
  const pending = { ...intermediateBase(), checkRuns: [...reviewersPassed(), check("build", null)] };
  const advanced = {
    ...intermediateBase("mid", "next"),
    comparison: { ...comparison(3, "next"), merge_base_commit: { sha: OLD } },
    workflowHistory: { next: [commit("next", BASE, "same")] },
  };
  const options = { args: ["--timeout", "120"] };
  const ready = await watch([pending, advanced], options);
  assert.equal(ready.code, 0, ready.out);
  assert.ok(ready.calls.some(({ argv }) => argv.includes("tip=next") && argv.includes("count=1")));

  const rewritten = intermediateBase("mid", "rewritten");
  rewritten.workflowHistory.rewritten = [
    commit("rewritten", "other", "same"),
    commit("other", OLD, "same"),
    commit(OLD, "earlier", "same"),
  ];
  for (const next of [intermediateBase("unrelated"), rewritten]) {
    const unknown = await watch([pending, next], options);
    assert.equal(unknown.code, 9, unknown.out);
    assert.match(verdict(unknown)[0], /cannot verify the merge/);
  }
});

await test("a stale test merge cannot supply workflows, but identical trees on both sides can", async () => {
  const stale = merge("stale", OLD);
  const history = [commit(BASE, "mid", "same"), commit("mid", OLD, "same"), commit(OLD, "earlier", "same")];
  const state = {
    pullRequest: open({ baseRefOid: OLD, baseRef: ref(BASE), potentialMergeCommit: stale, changedFiles: 1 }),
    mergeRef: stale,
    comparison: { ...comparison(2), merge_base_commit: { sha: OLD } },
    workflowHistory: { [BASE]: history },
    workflowTrees: { [HEAD]: "same" },
    workflowsByRevision: {
      [HEAD]: { "ci.yml": "on: pull_request", "docs.yml": "on:\n  pull_request:\n    paths: ['docs/**']\n" },
      stale: { "obsolete.yml": "on: pull_request" },
    },
    prFiles: [{ filename: "src/main.ts" }],
    checkRuns: reviewersPassed(),
    runs: [ciRun("pull_request", "success", [])],
  };
  for (const mergeRef of [null, stale]) {
    const ready = await watch([{ ...state, mergeRef }], { subprocess: mergeRef === null });
    assert.equal(ready.code, 0, ready.out);
    assert.ok(ready.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
  }
  for (const change of [
    { workflowTrees: {} },
    { workflowTrees: { [HEAD]: "edited" } },
    { workflowHistory: { [BASE]: [history[0], commit("mid", OLD, "edited"), history[2]] } },
    { workflowHistory: { [BASE]: [history[0], history[2]] } },
    { comparison: comparison(0) },
    { comparison: { ...comparison(2), merge_base_commit: { sha: "other" } } },
    { pullRequest: { ...state.pullRequest, potentialMergeCommit: null } },
    { pullRequest: { ...state.pullRequest, potentialMergeCommit: merge("stale", OLD, "other") } },
    { mergeRef: merge("different", OLD, "other") },
  ]) {
    const unknown = await watch([{ ...state, ...change }]);
    assert.equal(unknown.code, 9, unknown.out);
    assert.match(unknown.lines[0], /cannot verify the merge/);
  }
  /** @type {[Poll, RegExp][]} */
  const changes = [
    [{ runs: [] }, /no run of 1 workflow \(ci.yml\)/],
    [{ prFiles: [{ filename: "docs/change.md" }] }, /no run of 1 workflow \(docs.yml\)/],
    [
      {
        defaultHead: "default",
        workflowsByRevision: {
          ...state.workflowsByRevision,
          default: { "target.yml": "on: pull_request_target" },
        },
      },
      /cannot verify the workflow triggers at dispatch for target.yml/,
    ],
  ];
  for (const [change, reason] of changes) {
    const blocked = await watch([{ ...state, ...change }]);
    assert.match(blocked.lines[0], reason, blocked.out);
  }
  for (const change of [
    { confirmHead: OLD },
    { confirmBaseRef: "release" },
    { confirmBaseHead: "next" },
    { confirmDefaultHead: "next" },
    { confirmMerge: merge("different", OLD) },
    { confirmMerge: merge("current") },
    { confirmMergeState: "UNKNOWN" },
    { confirmState: "MERGED" },
    { confirmIsDraft: true },
    { confirmReviewDecision: "CHANGES_REQUESTED" },
  ]) {
    const moved = await watch([{ ...state, runs: [ciRun("pull_request")], ...change }]);
    assert.equal(moved.code, 5, moved.out);
    assert.match(moved.lines[0], /changed during the read/);
  }
});

await test("an intermediate base preserves proven path skips, not missing workflow runs", async () => {
  const state = {
    ...intermediateBase(),
    pullRequest: open({
      baseRefOid: "mid",
      baseRef: ref(BASE),
      potentialMergeCommit: merge("current"),
      changedFiles: 1,
    }),
    workflows: {
      ...PI_WORKFLOWS,
      "firmware.yml":
        "on:\n  pull_request:\n    paths-ignore: &not-firmware\n      - '**.md'\n  push:\n    paths-ignore: *not-firmware\n",
    },
    prFiles: [{ filename: "README.md" }],
    runs: [ciRun("pull_request", "success", [])],
  };
  const ready = await watch([state]);
  assert.equal(ready.code, 0, ready.out);
  const missing = await watch([{ ...state, prFiles: [{ filename: "src/main.c" }] }]);
  assert.equal(missing.code, 5, missing.out);
  assert.match(missing.lines[0], /no run of 1 workflow \(firmware.yml\)/);
});

await test("an advancing base preserves path skips only across an unchanged workflow history and diff", async () => {
  const initial = commit(OLD, "earlier", "workflows");
  const state = {
    pullRequest: open({ baseRefOid: OLD, baseRef: ref(BASE), potentialMergeCommit: merge("current"), changedFiles: 1 }),
    comparison: { ...comparison(1), merge_base_commit: { sha: OLD } },
    workflowHistory: { [BASE]: [commit(BASE, OLD, "workflows")], [OLD]: [initial] },
    workflows: {
      "ci.yml": PI_WORKFLOWS["ci.yml"],
      "env.yml": "on:\n  pull_request:\n    paths: ['packages/durable/test/env-*']\n",
      "nix.yml": "on:\n  pull_request:\n    paths: ['packages/*/package.json']\n",
    },
    prFiles: [{ filename: "packages/coding-agent/nested/package.json" }],
    runs: [ciRun("pull_request", "success", [])],
    checkRuns: reviewersPassed(),
  };
  // The branch can advance before the PR opens (recorded base = tip)
  // or after it opens (recorded base = merge base).
  const openedBehind = { ...state, pullRequest: { ...state.pullRequest, baseRefOid: BASE } };
  for (const pr of [state, openedBehind]) {
    const ready = await watch([pr]);
    assert.equal(ready.code, 0, ready.out);
    assert.ok(ready.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
  }
  /** @type {[string, string][]} */
  const matchingFiles = [
    ["packages/coding-agent/package.json", "nix.yml"],
    ["packages/durable/test/env-linux.ts", "env.yml"],
  ];
  for (const [filename, workflow] of matchingFiles) {
    const matching = await watch([{ ...state, prFiles: [{ filename }] }]);
    assert.equal(matching.code, 5, matching.out);
    assert.match(matching.lines[0], new RegExp(`no run of 1 workflow \\(${workflow}\\)`));
  }
  const next = {
    ...state,
    pullRequest: open({
      baseRefOid: OLD,
      baseRef: ref("next"),
      potentialMergeCommit: merge("next-merge", "next"),
      changedFiles: 1,
    }),
    comparison: { ...comparison(2, "next"), merge_base_commit: { sha: OLD } },
    workflowHistory: { ...state.workflowHistory, next: [commit("next", BASE, "workflows")] },
  };
  const pending = { ...state, checkRuns: [...reviewersPassed(), check("build", null)] };
  const advanced = await watch([pending, next], { args: ["--timeout", "120"] });
  assert.equal(advanced.code, 0, advanced.out);
  const history = advanced.calls.filter(({ argv }) => argv.some((arg) => arg.startsWith("tip=")));
  assert.deepEqual(
    history.map(({ argv }) => argv.find((arg) => arg.startsWith("tip="))),
    [`tip=${BASE}`, `tip=${OLD}`, "tip=next"],
  );
  assert.ok(defined(history.at(-1)).argv.includes("count=1"));
  // A recorded snapshot tracking each new tip must also reuse the previous walk.
  const tracking = await watch(
    [
      { ...pending, pullRequest: openedBehind.pullRequest },
      { ...next, pullRequest: { ...next.pullRequest, baseRefOid: "next" } },
    ],
    { args: ["--timeout", "120"] },
  );
  assert.equal(tracking.code, 0, tracking.out);
  const read = tracking.calls.find(({ argv }) => argv.includes("tip=next"));
  assert.equal(
    defined(read).argv.find((arg) => arg.startsWith("count=")),
    "count=1",
  );
  const edited = await watch(
    [
      pending,
      {
        ...next,
        workflowHistory: { ...next.workflowHistory, next: [commit("next", BASE, "edited")] },
      },
    ],
    { args: ["--timeout", "120"] },
  );
  assert.equal(edited.code, 9, edited.out);
  for (const change of [
    { comparison: comparison(1) },
    { comparison: { ...comparison(1), merge_base_commit: { sha: "different" } } },
    { workflowHistory: { [BASE]: [commit(BASE, OLD, "changed"), initial] } },
    {
      comparison: { ...comparison(2), merge_base_commit: { sha: OLD } },
      workflowHistory: { [BASE]: [commit(BASE, "mid", "workflows"), commit("mid", OLD, "changed"), initial] },
    },
    { workflowHistory: { [BASE]: [commit(BASE, "missing", "workflows"), initial] } },
  ]) {
    for (const pr of [state, openedBehind]) {
      const result = await watch([{ ...pr, ...change }]);
      assert.equal(result.code, 9, result.out);
      assert.match(result.lines[0], /cannot verify the workflow triggers at dispatch/);
    }
  }
});

await test("a stale potential merge falls back only to a merge ref with the current parents", async () => {
  const stale = {
    pullRequest: open({ potentialMergeCommit: merge("stale", BASE, OLD), changedFiles: 1 }),
    workflowsByRevision: { current: { "ci.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n" } },
    checkRuns: reviewersPassed(),
    prFiles: [{ filename: "docs/readme.md" }],
  };
  const ready = await watch([{ ...stale, mergeRef: merge("current") }]);
  assert.equal(ready.code, 0, ready.out);
  assert.ok(ready.calls.some(({ argv }) => argv.includes("expression=refs/pull/418/merge")));
  const unverified = await watch([{ ...stale, mergeRef: merge("current", OLD, HEAD) }]);
  assert.equal(unverified.code, 9, unverified.out);
  assert.match(unverified.lines[0], /cannot verify the merge/);
});

await test("a missing PR head ref cannot poison the PR read; only a missing SHA comparison is optional", async () => {
  const state = {
    pullRequest: open(),
    missingHeadRef: true,
    workflows: { "ci.yml": "on: pull_request" },
    checkRuns: reviewersPassed(),
  };
  const missing = {
    endpoint: "/compare/",
    status: 404,
    body: { message: "Not Found" },
    stderr: "gh: Not Found (HTTP 404)",
  };
  const unknown = await watch([{ ...state, fail: missing }]);
  assert.equal(unknown.code, 9, unknown.out);
  assert.match(unknown.lines[0], /cannot verify the workflow triggers at dispatch for ci.yml/);
  assert.ok(unknown.calls.some(({ argv }) => defined(argv[1]).endsWith(`/compare/${BASE}...${HEAD}?per_page=1`)));
  const blocked = await watch([{ ...state, fail: missing, threads: [thread("src/main.ts", 1, "Please fix")] }]);
  assert.equal(blocked.code, 3, blocked.out);
  const failed = await watch([{ ...state, fail: missing, checkRuns: [check("lint", "failure")] }]);
  assert.equal(failed.code, 4, failed.out);
  for (const status of [401, 403, 429, 502]) {
    const error = await watch([{ ...state, fail: { endpoint: "/compare/", status, stderr: `gh: HTTP ${status}` } }]);
    assert.equal(error.code, 7, error.out);
  }
});

await test("known blockers win before any lookup for a different workflow's missing run", async () => {
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    prFiles: [{ filename: "src/main.c" }],
    workflows: {
      "ci.yml": "on: pull_request",
      "firmware.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n",
    },
    fail: { endpoint: "/actions/workflows?", status: 503, body: { message: "Unavailable" }, stderr: "gh: HTTP 503" },
  };
  const failed = await watch([
    {
      ...state,
      runs: [ciRun("pull_request", "failure")],
      checkRuns: [...reviewersPassed(), check("build", "failure", CI_SUITE)],
    },
  ]);
  assert.equal(failed.code, 4, failed.out);
  const review = await watch(
    [
      {
        ...state,
        pullRequest: open({ potentialMergeCommit: null }),
        checkRuns: reviewersPassed(),
        threads: [thread("src/main.c", 1, "Please fix")],
      },
    ],
    { args: ["--timeout", "120"] },
  );
  assert.equal(review.code, 3, review.out);
  const conflict = await watch([
    { ...state, pullRequest: open({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }) },
  ]);
  assert.equal(conflict.code, 2, conflict.out);
  const changes = await watch([{ ...state, pullRequest: open({ reviewDecision: "CHANGES_REQUESTED" }) }]);
  assert.equal(changes.code, 6, changes.out);
  for (const result of [failed, review, conflict, changes]) {
    assert.deepEqual(result.sleeps, []);
    assert.ok(
      !result.calls.some(({ argv }) =>
        argv.some((arg) => /object\(expression:|\/compare\/|\/pulls\/418\/files|\/actions\/workflows\?/.test(arg)),
      ),
    );
  }
});

await test("only explicitly disabled workflows stop waiting for an inferred run, never for a required check", async () => {
  const path = ".github/workflows/firmware.yml";
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    prFiles: [{ filename: "src/main.c" }],
    workflows: { "firmware.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n" },
    runs: [ciRun("pull_request")],
    checkRuns: reviewersPassed(),
    workflowPages: [
      [
        { path: "dynamic/firmware.yml", state: "disabled_manually" },
        { path, state: "active" },
      ],
    ],
  };
  const disabled = { ...state, workflowPages: [[], [{ path, state: "disabled_manually" }]] };
  const watched = await watch([state, disabled], { args: ["--timeout", "180"] });
  assert.equal(watched.code, 0, watched.out);
  assert.match(watched.lines[0], /no run of 1 workflow \(firmware.yml\)/);
  assert.equal(watched.calls.filter(({ argv }) => defined(argv[1]).includes("/actions/workflows?")).length, 2);

  const required = await watch([
    {
      ...disabled,
      branch: { protection: { required_status_checks: { contexts: ["Firmware"] } } },
    },
  ]);
  assert.equal(required.code, 5, required.out);
  assert.equal(required.lines[0], "BLOCKED: not ready; waiting for: 1 required check not reported (Firmware)");
  const failed = await watch([
    {
      ...disabled,
      runs: [{ ...ciRun("pull_request", "failure"), path }],
      checkRuns: [...reviewersPassed(), check("Firmware", "failure", CI_SUITE)],
    },
  ]);
  assert.equal(failed.code, 4, failed.out);
  assert.ok(!failed.calls.some(({ argv }) => defined(argv[1]).includes("/actions/workflows?")));
  const unavailable = await watch([
    {
      ...state,
      fail: { endpoint: "/actions/workflows?", status: 404, body: { message: "Not Found" }, stderr: "gh: HTTP 404" },
    },
  ]);
  assert.equal(unavailable.code, 7, unavailable.out);
});

await test("an anchored paths-ignore list proves a skip only when every changed file is covered", async () => {
  const firmware = `on:
  pull_request:
    paths-ignore: &not-firmware
      - '**.md'
      - 'companion/**'
      - package.json
  push:
    paths-ignore: *not-firmware
`;
  const files = ["companion/native.test.ts", "package.json", "README.md", "docs/setup.md"];
  const state = {
    pullRequest: open({ changedFiles: files.length }),
    prFiles: files.map((filename) => ({ filename })),
    checkRuns: reviewersPassed(),
    workflows: { "firmware.yml": firmware, "ci.yml": "on:\n  pull_request:\n    types: [labeled]\n" },
    runs: [ciRun("pull_request")],
  };
  for (const run of [ciRun("pull_request", "success", []), ciRun("pull_request")]) {
    const covered = await watch([{ ...state, runs: [run] }]);
    assert.equal(covered.code, 0, covered.out);
    assert.ok(!covered.calls.some(({ argv }) => defined(argv[1]).includes("/actions/workflows?")));
  }
  // A label run on this PR cannot substitute for a firmware run. A source change
  // must keep waiting beyond the first poll, until the firmware run registers.
  const source = { ...state, pullRequest: open({ changedFiles: 1 }), prFiles: [{ filename: "src/main.c" }] };
  const pending = await watch([source]);
  assert.equal(pending.code, 5, pending.out);
  assert.match(pending.lines[0], /no run of 1 workflow \(firmware.yml\)/);
  const launched = { ...source, runs: [{ ...ciRun("pull_request"), path: ".github/workflows/firmware.yml" }] };
  const watched = await watch([source, source, launched], { args: ["--timeout", "180"] });
  assert.equal(watched.code, 0, watched.out);
  assert.equal(watched.calls.filter(({ argv }) => defined(argv[1]).includes("/pulls/418/files")).length, 1);

  for (const prFiles of [
    [],
    [{}],
    [{ filename: "README.md", status: "renamed" }],
    [{ filename: "README.md", previous_filename: "src/main.c" }],
  ]) {
    const result = await watch([{ ...source, prFiles }]);
    assert.equal(result.code, 9, result.out);
    assert.match(result.lines[0], /cannot tell whether firmware.yml was skipped/);
  }
  const plain = firmware.replace("&not-firmware", "");
  /** @param {string} text */
  const classify = (text, changedFiles = files) =>
    classifyWorkflow({ event: "pull_request", text }, "main", { changedFiles });
  assert.equal(classify(firmware), "never");
  assert.equal(classify(firmware, [...files, "src/main.c"]), "always");
  assert.equal(classify(plain, ["src/main.c"]), "always");
  assert.equal(
    classifyWorkflow({ event: "pull_request", text: plain }, "main", { changedFiles: null }),
    "undetermined",
  );
  assert.equal(classify(firmware.replace("**.md", "**.m?")), "undetermined");
  assert.equal(classify(firmware.replace("**.md", "**.m?"), ["package.json"]), "never");
  assert.equal(classify(firmware.replace("**.md", "!package.json"), ["package.json"]), "undetermined");
  assert.equal(classify(firmware.replace("&not-firmware", "*not-firmware")), "unreadable");
  assert.equal(classify("on:\n  pull_request:\n    paths-ignore: &empty\n"), "unreadable");
});

await test("a paths-only workflow with no run fetches PR files to prove whether it was skipped", async () => {
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    workflows: { "front.yml": "on:\n  pull_request:\n    paths: ['src/**']\n" },
    checkRuns: reviewersPassed(),
    runs: [],
  };
  const skipped = await watch([{ ...state, prFiles: [{ filename: "README.md" }] }]);
  assert.equal(skipped.code, 0, skipped.out);
  assert.ok(skipped.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
  const needed = await watch([{ ...state, prFiles: [{ filename: "src/app.ts" }] }]);
  assert.equal(needed.code, 5, needed.out);
  assert.match(needed.lines[0], /no run of 1 workflow \(front\.yml\)/);
});

await test("a green PR run does not prove that a missing paths workflow was skipped", async () => {
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    workflows: {
      "ci.yml": "on: pull_request\n",
      "frontend.yml": "on:\n  pull_request:\n    paths: ['src/**']\n",
    },
    checkRuns: [...reviewersPassed(), check("build", "success", CI_SUITE)],
    runs: [ciRun("pull_request")],
  };
  const needed = await watch([{ ...state, prFiles: [{ filename: "src/button.tsx" }] }]);
  assert.equal(needed.code, 5, needed.out);
  assert.match(needed.lines[0], /no run of 1 workflow \(frontend\.yml\)/);
  const skipped = await watch([{ ...state, prFiles: [{ filename: "README.md" }] }]);
  assert.equal(skipped.lines[0], "READY", skipped.out);
  const unavailable = await watch([
    { ...state, fail: { endpoint: "/pulls/418/files", status: 404, stderr: "gh: HTTP 404: Not Found" } },
  ]);
  assert.ok(unavailable.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
  assert.equal(unavailable.lines[0], "READY", unavailable.out);
});

await test("a transient pullRequestFiles failure propagates instead of proving a path skip", async () => {
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    workflows: { "front.yml": "on:\n  pull_request:\n    paths: ['src/**']\n" },
    checkRuns: reviewersPassed(),
    runs: [],
  };
  for (const status of [401, 502]) {
    const result = await watch(
      [
        {
          ...state,
          fail: {
            endpoint: "/pulls/418/files",
            status,
            body: { message: status === 401 ? "Bad credentials" : "Bad Gateway" },
            stderr: `gh: HTTP ${status}`,
          },
        },
      ],
      { args: ["--once"] },
    );
    assert.equal(result.code, 7, result.out);
    assert.match(result.lines[0], /^BLOCKED: GitHub query failed/);
    assert.equal(result.calls.filter(({ argv }) => defined(argv[1]).includes("/pulls/418/files")).length, 1);
  }
});

await test("flow collections below on identify pull request events and filters", () => {
  /** @param {string} events */
  const classify = (events) =>
    classifyWorkflow({ event: "pull_request", text: `on:\n  ${events}\n` }, "main", { changedFiles: ["README.md"] });
  assert.equal(classify("{pull_request: {paths: ['src/**']}}"), "never");
  assert.equal(classify("[push, workflow_dispatch]"), "never");
  assert.equal(classify("[push, pull_request]"), "always");
});

await test("flow collections below trigger keys preserve branch and path filters", () => {
  const text = `on:
  pull_request:
    branches: [main]
    paths:
      ["src/**", "tools/*.js"]
  workflow_dispatch:
`;
  /**
   * @param {string} base
   * @param {string} file
   */
  const classify = (base, file) => classifyWorkflow({ event: "pull_request", text }, base, { changedFiles: [file] });
  assert.equal(classify("main", "README.md"), "never");
  assert.equal(classify("main", "tools/build.js"), "always");
  assert.equal(classify("release", "src/index.js"), "never");
  const mapping = "on:\n  pull_request:\n    {branches: [main],\n     paths: ['src/**']}\n";
  assert.equal(classifyWorkflow({ event: "pull_request", text: mapping }, "release"), "never");
});

await test("a non-ignored file requires a run only when the base branch is known to match", async () => {
  /** @param {string} branch */
  const classify = (branch) =>
    classifyWorkflow(
      { event: "pull_request", text: `on:\n  pull_request:\n    ${branch}\n    paths-ignore: ['docs/**']\n` },
      "main",
      { changedFiles: ["src/main.c"] },
    );
  assert.equal(classify("branches: [main]"), "always");
  assert.equal(classify("branches-ignore: [release]"), "always");
  assert.equal(classify("branches: [release]"), "never");
  assert.equal(classify("branches-ignore: [main]"), "never");
  assert.equal(classify("branches: [main, '!ma*']"), "undetermined");
  assert.equal(classify("branches-ignore: ['ma*']"), "undetermined");
});

await test("Actions limits count files, not names; an old rename path alone cannot require a run", async () => {
  /**
   * @param {number} count
   * @param {{filename: string, previous_filename: string}} change
   */
  const checkFileLimit = async (count, change, host = "github.com") => {
    const result = await watch([
      {
        pullRequest: open({ changedFiles: count, url: `https://${host}/fitchmultz/pi/pull/418` }),
        workflows: { "ci.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n" },
        checkRuns: reviewersPassed(),
        prFiles: [...Array.from({ length: count - 1 }, (_, i) => ({ filename: `docs/${i}` })), change],
      },
    ]);
    return result.code;
  };
  const source = { filename: "src/new.c", previous_filename: "src/old.c" };
  const docs = { filename: "docs/new", previous_filename: "docs/old" };
  assert.equal(await checkFileLimit(3000, source), 5);
  assert.equal(await checkFileLimit(3001, source), 9);
  assert.equal(await checkFileLimit(300, source, "github.example.com"), 5);
  assert.equal(await checkFileLimit(301, source, "github.example.com"), 9);
  assert.equal(await checkFileLimit(301, docs, "github.example.com"), 0);
});

await test("a positive path match requires a run only within the Actions file limit", () => {
  const workflow = { event: "pull_request", text: "on:\n  pull_request:\n    paths: ['src/**']\n" };
  const changedFiles = [...Array.from({ length: 300 }, (_, i) => `docs/${i}`), "src/app.ts"];
  assert.equal(classifyWorkflow(workflow, "main", { changedFiles }), "filtered");
  assert.equal(classifyWorkflow(workflow, "main", { changedFiles, pathLimit: 300 }), "filtered");
  assert.equal(classifyWorkflow(workflow, "main", { changedFiles, pathLimit: 3000 }), "always");
});

await test("workflow triggers decide whether a push must start a run", async () => {
  /**
   * @param {string} text
   * @param {string} base
   */
  const classify = (text, base) => classifyWorkflow({ event: "pull_request", text }, base);
  /** @param {string} base */
  const kinds = (base) =>
    Object.fromEntries(Object.entries(PI_WORKFLOWS).map(([name, text]) => [name, classify(text, base)]));
  assert.deepEqual(kinds("main"), {
    "ci.yml": "always",
    "nix.yml": "filtered",
    "env.yml": "filtered",
    "pr-gate.yml": "never",
    "npm-audit.yml": "never",
  });
  // A stacked pull request targets a feature branch, which `branches: [main]` excludes.
  assert.deepEqual(kinds("feature"), {
    "ci.yml": "never",
    "nix.yml": "never",
    "env.yml": "never",
    "pr-gate.yml": "never",
    "npm-audit.yml": "never",
  });
  /** @type {[string, string][]} */
  const triggers = [
    ["on: pull_request\n", "always"],
    ["'on': [push, pull_request_target] # every change\n", "never"],
    ["on:\n- push\n- pull_request\njobs: {}\n", "always"],
    ["on:\n  pull_request:\n    types: [opened, reopened, synchronize, edited]\n", "always"],
    ["on:\n  pull_request:\n    branches:\n    - main\n    paths-ignore:\n    - 'docs/**'\n", "undetermined"],
    ["on:\n  pull_request:\n    branches: ['release/**']\n", "filtered"],
    ["on: {pull_request: {types: [labeled]}, push: {branches: [main]}}\n", "never"],
    [
      "on:\n  workflow_dispatch:\n    inputs:\n      pr:\n        description: |\n          Number: of the pull_request\n",
      "never",
    ],
    ["on:\n  pull_request: &filters\n    branches: [main]\n", "unreadable"],
    ["name: no triggers\njobs: {}\n", "unreadable"],
    // A tab counts only inside the `on:` section, not in a job's script.
    ["on:\n\tpull_request:\n", "unreadable"],
    [
      "on:\n  schedule:\n  - cron: '0 3 * * *'\njobs:\n  build:\n    steps:\n    - run: |\n        cat > Makefile <<'EOF'\n        all:\n        \tmake it\n        EOF\n",
      "never",
    ],
    ["on: pull_request\njobs:\n  build:\n    steps:\n    - run: |\n        \techo tab\n", "always"],
  ];
  for (const [text, kind] of triggers) {
    assert.equal(classify(text, "main"), kind, text);
  }

  /** @param {string} text @param {string[] | null} changedFiles */
  const classifyFiles = (text, changedFiles) =>
    classifyWorkflow({ event: "pull_request", text }, "main", { changedFiles });
  const pathsOnly = "on:\n  pull_request:\n    paths:\n      - 'src/**'\n";
  assert.equal(classifyFiles(pathsOnly, ["src/index.ts"]), "always");
  assert.equal(classifyFiles(pathsOnly, ["README.md"]), "never");
  assert.equal(
    classifyFiles("on:\n  pull_request:\n    paths:\n      - 'src/**'\n      - '!src/ignored.ts'\n", [
      "src/ignored.ts",
    ]),
    "filtered",
  );
  assert.equal(classify("on:\n  pull_request:\n    branches: [main]\n", "main"), "always");
  assert.equal(classify("on:\n  pull_request:\n    branches-ignore: [release]\n", "main"), "always");

  const unreadable = await watch([
    {
      pullRequest: open(),
      checkRuns: reviewersPassed(),
      workflows: { "ci.yml": "on:\n  pull_request: &filters\n    branches: [main]\n" },
    },
  ]);
  assert.equal(unreadable.code, 9);
  assert.equal(unreadable.lines[0], "UNKNOWN: cannot read the triggers of ci.yml");
});

// A watcher started right after a push can read GitHub before the pull request
// reports the new head, and would judge the previous commit's checks.
await test("--sha distinguishes matching short IDs while a push is still propagating", async () => {
  const previous = `${HEAD.slice(0, -1)}0`;
  const stale = { pullRequest: open({ headRefOid: previous }) };
  const landed = { pullRequest: open(), checkRuns: reviewersPassed() };
  const reason = `the head to reach ${HEAD}: now ${previous}`;
  const waited = await watch([stale, landed], { args: ["--sha", HEAD] });
  assert.equal(waited.code, 0);
  assert.equal(waited.lines[0].replace(/^\S+ /, ""), `waiting for ${reason}`);
  const glance = await watch([stale], { args: ["--sha", HEAD, "--once"] });
  assert.equal(glance.code, 5);
  assert.equal(glance.lines[0], `BLOCKED: not ready; waiting for: ${reason}`);
});

await test("--sha waits for the pushed commit before evaluating anything", async () => {
  const stale = {
    pullRequest: open({ headRefOid: OLD }),
    checkRuns: [check(DURABLE, "failure"), check(CURSOR, "success")],
  };
  const landed = { pullRequest: open(), checkRuns: reviewersPassed() };

  // The previous head's failed check is never judged; the verdict is about the requested commit.
  const waited = await watch([stale, landed], { args: ["--sha", HEAD.slice(0, 7), "--interval", "0.05"] });
  assert.equal(waited.code, 0);
  assert.deepEqual(
    waited.lines.slice(0, 1).map((line) => line.replace(/^\S+ /, "")),
    [`waiting for the head to reach ${HEAD.slice(0, 7)}: now ${OLD.slice(0, 7)}`],
  );
  assert.deepEqual(verdict(waited).slice(0, 3), [
    "READY",
    "pr: https://github.com/fitchmultz/pi/pull/418",
    `commit: ${HEAD} (head did not move during this watch)`,
  ]);

  // A head that does not reach the commit is waited for under the watch's own timeout.
  const stuck = await watch([stale], { args: ["--sha", HEAD, "--interval", "0.05", "--timeout", "0.3"] });
  assert.equal(stuck.code, 5);
  assert.equal(
    verdict(stuck)[0],
    `BLOCKED: timed out after 0.3 s; waiting for: the head to reach ${HEAD.slice(0, 7)}: now ${OLD.slice(0, 7)}`,
  );

  // --once takes one look: the head simply has not reached the commit yet.
  const glance = await watch([stale], { args: ["--sha", HEAD, "--once"] });
  assert.equal(glance.code, 5);
  assert.equal(
    glance.lines[0],
    `BLOCKED: not ready; waiting for: the head to reach ${HEAD.slice(0, 7)}: now ${OLD.slice(0, 7)}`,
  );

  // A successful wait between failed reads resets the retry budget, so the failures are not "in a row".
  const fail502 = { fail: { stderr: "gh: HTTP 502: Bad Gateway" } };
  const recovered = await watch([fail502, fail502, fail502, fail502, stale, fail502, landed], {
    args: ["--sha", HEAD.slice(0, 7), "--interval", "0.05"],
  });
  assert.equal(recovered.code, 0);
  assert.deepEqual(recovered.lines.map((line) => line.replace(/^\S+ /, "")).slice(0, 6), [
    "retry 1/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    "retry 2/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    "retry 3/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    "retry 4/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    `waiting for the head to reach ${HEAD.slice(0, 7)}: now ${OLD.slice(0, 7)}`,
    "retry 1/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
  ]);

  assert.equal((await watch([{ pullRequest: open() }], { args: ["--sha", "zzzzzzz"] })).code, 64);
});

await test("watch-pr stops at the deadline before another poll and reports GraphQL details on the right host", async () => {
  const pending = { pullRequest: open(), checkRuns: [...reviewersPassed(), check("CI", null)] };
  const ready = { pullRequest: open(), checkRuns: [...reviewersPassed(), check("CI", "success")] };
  const timed = await watch([pending, ready], { args: ["--timeout", "10"] });
  assert.equal(timed.code, 5, timed.out);
  assert.equal(verdict(timed)[0], "BLOCKED: timed out after 10 s; waiting for: 1 check pending");
  assert.equal(timed.calls.filter(({ argv }) => argv.some((arg) => arg.includes("reviewThreads"))).length, 1);

  const missing = await watch([{ pullRequest: open() }], {
    args: ["--interval", "0.05"],
    fail: {
      stderr: "",
      status: 200,
      body: {
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node with the global id of 'PRRT_missing'" }],
      },
    },
  });
  assert.equal(missing.code, 7, missing.out);
  assert.match(verdict(missing)[0], /Could not resolve to a node with the global id of 'PRRT_missing'/);

  const mixed = await watch([{ pullRequest: open() }], {
    args: ["--interval", "0.05"],
    fail: {
      stderr: "gh: HTTP 200 with GraphQL errors",
      status: 200,
      body: {
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node with the global id of 'PRRT_mixed'" }],
      },
    },
  });
  assert.equal(mixed.code, 7, mixed.out);
  assert.match(
    verdict(mixed)[0],
    /gh: HTTP 200 with GraphQL errors \(Could not resolve to a node with the global id of 'PRRT_mixed'\)/,
  );
  const overlapping = await watch([{ pullRequest: open() }], {
    args: ["--interval", "0.05"],
    fail: {
      stderr: "gh: Could not resolve to a node with the global id of 'PRRT_same'",
      status: 200,
      body: {
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node with the global id of 'PRRT_same'" }],
      },
    },
  });
  assert.equal(overlapping.code, 7, overlapping.out);
  assert.doesNotMatch(verdict(overlapping)[0], /\(Could not resolve/);

  const hostFailed = await watch([{ pullRequest: open() }], {
    args: ["--once"],
    env: { GH_HOST: "github.example.com" },
    fail: { status: 502, stderr: "gh: HTTP 502: Bad Gateway", body: { message: "Bad Gateway" } },
  });
  assert.equal(hostFailed.code, 7, hostFailed.out);
  assert.ok(verdict(hostFailed).includes("pr: https://github.example.com/fitchmultz/pi/pull/418"), hostFailed.out);

  const help = await watch([], { args: ["--help"] });
  assert.equal(help.code, 0, help.err);
  assert.match(help.out, /-h, --help/);
});

await test("a transient run-detail failure retries instead of treating the suite as unverified", async () => {
  const ambiguous = ciRun("pull_request", "success", []);
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    workflows: { "ci.yml": "on:\n  pull_request:\n" },
    checkRuns: [...reviewersPassed(), check("build", "success", CI_SUITE)],
    runs: [ambiguous],
    runDetails: { [ambiguous.id]: { ...ambiguous, pull_requests: [watchedPr] } },
  };
  const failed = {
    ...state,
    fail: {
      endpoint: `actions/runs/${ambiguous.id}`,
      status: 502,
      stderr: "gh: HTTP 502: Bad Gateway",
      body: { message: "Bad Gateway" },
    },
  };
  const recovered = await watch([failed, state], { args: ["--interval", "0.05", "--timeout", "120"] });
  assert.equal(recovered.code, 0, recovered.out);
  assert.ok(recovered.lines.some((line) => /retry 1\/5: .*HTTP 502: Bad Gateway/.test(line)));
  assert.equal(
    recovered.calls.filter(({ argv }) => defined(argv[1]) === `repos/fitchmultz/pi/actions/runs/${ambiguous.id}`)
      .length,
    2,
  );
});

await test("a newer unverified success cannot displace the PR's passing required check", async () => {
  const state = sharedCommit("success", "success", []);
  state.rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }];
  const result = await watch([state]);
  assert.equal(result.lines[0], "READY", result.out);
});

await test("a required check from an unverified workflow run does not satisfy the requirement", async () => {
  const state = {
    pullRequest: open(),
    workflows: { "ci.yml": "on:\n  pull_request:\n" },
    runs: [ciRun("pull_request", "success", [])],
    checkRuns: [...reviewersPassed(), check("build", "success", CI_SUITE)],
    rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }],
  };
  const result = await watch([state]);
  assert.equal(result.code, 5, result.out);
  assert.match(result.lines[0], /1 required check not reported \(build\)/);
});

await test("an immediate head-move retry after READY confirmation resets the query failure backoff", async () => {
  const ready = { pullRequest: open(), checkRuns: reviewersPassed() };
  const moving = { ...ready, confirmHead: OLD };
  const failed = { fail: { stderr: "gh: HTTP 502: Bad Gateway" } };
  const result = await watch([failed, moving, failed, ready], {
    args: ["--interval", "0.05", "--timeout", "120"],
  });
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(
    result.lines.filter((line) => /retry \d\/5/.test(line)).map((line) => line.replace(/^\S+ /, "")),
    [
      "retry 1/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
      "retry 1/5: gh-personal api graphql exited 1: gh: HTTP 502: Bad Gateway",
    ],
  );
});

await test("GH_TOKEN and GITHUB_TOKEN are stripped before invoking the configured GitHub CLI", async () => {
  const state = { pullRequest: open(), checkRuns: reviewersPassed() };
  const result = await watch([state], {
    repo: "acme/app",
    config: { "*": { gh: "gh-personal" }, acme: { gh: "gh-work" } },
    env: { GH_TOKEN: "ghp_should_be_stripped", GITHUB_TOKEN: "ghp_also_stripped" },
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.gh, ["gh-work"]);
  assert.ok(result.calls.length > 0);
  for (const { env } of result.calls) {
    assert.equal(env.hasGhToken, false);
    assert.equal(env.hasGithubToken, false);
  }
});

await test("--required-checks-only settles non-required pending/cancelled checks and fails closed without required checks", async () => {
  const rules = [
    { type: "required_status_checks", parameters: { required_status_checks: [{ context: "Depot CI / verify" }] } },
  ];
  const greptilePass = {
    user: { login: "greptile-apps[bot]" },
    updated_at: "2026-11-10T16:30:56Z",
    body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
  };
  const state = {
    pullRequest: open({ mergeStateStatus: "CLEAN" }),
    rules,
    workflows: PI_WORKFLOWS,
    checkRuns: [
      check("Review bot", "success"),
      check("Depot CI / verify", "success"),
      check("Optional Deploy", null, 9100, "waiting"),
      check("Cancelled Bench", "cancelled", 9101),
    ],
    comments: [greptilePass],
  };
  // Only the PR head and base matter here. An unrelated default-branch push
  // and an unavailable test merge must not trigger workflow discovery.
  const release = {
    ...state,
    pullRequest: open({ baseRefName: "release", potentialMergeCommit: null, changedFiles: 1 }),
    defaultHead: "before",
    confirmDefaultHead: "after",
    confirmMerge: merge("new"),
    workflows: { "ci.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n" },
  };
  const options = { repo: "acme/app", args: ["--once", "--required-checks-only"] };
  const ready = await watch([release], options);
  assert.equal(ready.code, 0, ready.out);
  assert.ok(
    !ready.calls.some(({ argv }) =>
      argv.some((arg) =>
        /defaultBranchRef|potentialMergeCommit|object\(expression:|\/compare\/|\/pulls\/418\/files/.test(arg),
      ),
    ),
  );
  assert.equal(ready.lines[0], "READY");
  assert.ok(
    ready.lines.includes(`checks on ${HEAD.slice(0, 7)}: 2 passed, 0 failed, 0 pending, 0 skipped, 2 optional`),
  );
  assert.ok(ready.lines.includes("  optional (ignored): Optional Deploy (waiting), Cancelled Bench (cancelled)"));
  assert.ok(ready.lines.includes("expected checks: all required present (1 required check; --required-checks-only)"));
  for (const move of [{ confirmHead: OLD }, { confirmBaseHead: OLD }, { confirmBaseRef: "main" }]) {
    const stale = await watch([{ ...release, ...move }], options);
    assert.equal(stale.code, 5, stale.out);
    assert.match(stale.lines[0], /PR (head|base) changed during the read/);
  }

  // Settles on poll transition as soon as the required check passes, while a manual-approval deploy job stays waiting.
  const poll1 = {
    ...state,
    checkRuns: [
      check("Review bot", "success"),
      check("Depot CI / verify", null, 9105, "in_progress"),
      check("Optional Deploy", null, 9100, "waiting"),
    ],
  };
  const settled = await watch([poll1, state], {
    repo: "acme/app",
    args: ["--required-checks-only", "--interval", "0.05"],
  });
  assert.equal(settled.code, 0, settled.out);
  assert.match(settled.lines[0], /waiting on abe04d4: 1 check pending$/);
  assert.equal(verdict(settled)[0], "READY");

  // Non-required explicit failure or timed_out STILL blocks even with --required-checks-only.
  for (const conclusion of ["failure", "timed_out"]) {
    const failedOptional = await watch(
      [
        {
          ...state,
          checkRuns: [...state.checkRuns, check("Optional Lint", conclusion, 9102)],
        },
      ],
      { repo: "acme/app", args: ["--once", "--required-checks-only"] },
    );
    assert.equal(failedOptional.code, 4, `expected exit 4 for ${conclusion}: ${failedOptional.out}`);
    assert.equal(failedOptional.lines[0], "BLOCKED: 1 check failed");
  }

  // Fail-closed: required checks declared by branch protection/rulesets are NEVER ignored.
  const reqPending = await watch(
    [
      {
        ...state,
        checkRuns: [check("Review bot", "success"), check("Depot CI / verify", null, 9103, "in_progress")],
      },
    ],
    { repo: "acme/app", args: ["--once", "--required-checks-only"] },
  );
  assert.equal(reqPending.code, 5, reqPending.out);
  assert.equal(reqPending.lines[0], "BLOCKED: not ready; waiting for: 1 check pending");

  const reqCancelled = await watch(
    [
      {
        ...state,
        checkRuns: [check("Review bot", "success"), check("Depot CI / verify", "cancelled", 9104)],
      },
    ],
    { repo: "acme/app", args: ["--once", "--required-checks-only"] },
  );
  assert.equal(reqCancelled.code, 4, reqCancelled.out);
  assert.equal(reqCancelled.lines[0], "BLOCKED: 1 check failed");

  // Fail-closed: configured reviewer checks are NEVER ignored even if not listed in GitHub rules.
  const revPending = await watch(
    [
      {
        ...state,
        checkRuns: [check("Review bot", null, 9106, "in_progress"), check("Depot CI / verify", "success")],
      },
    ],
    { repo: "acme/app", args: ["--once", "--required-checks-only"] },
  );
  assert.equal(revPending.code, 5, revPending.out);
  assert.match(revPending.lines[0], /Review bot: running/);

  const revCancelled = await watch(
    [
      {
        ...state,
        checkRuns: [check("Review bot", "cancelled", 9107), check("Depot CI / verify", "success")],
      },
    ],
    { repo: "acme/app", args: ["--once", "--required-checks-only"] },
  );
  assert.equal(revCancelled.code, 4, revCancelled.out);
  assert.equal(revCancelled.lines[0], "BLOCKED: 1 check failed");

  // Missing required check STILL waits under --required-checks-only.
  const missingReq = await watch(
    [
      {
        ...state,
        checkRuns: [check("Review bot", "success"), check("Optional Deploy", null, 9100, "waiting")],
      },
    ],
    { repo: "acme/app", args: ["--once", "--required-checks-only"] },
  );
  assert.equal(missingReq.code, 5, missingReq.out);
  assert.equal(
    missingReq.lines[0],
    "BLOCKED: not ready; waiting for: 1 required check not reported (Depot CI / verify)",
  );

  // Fail-closed: if GitHub declares no required status checks, --required-checks-only returns UNKNOWN (exit 9).
  const noRules = await watch(
    [
      {
        pullRequest: open(),
        checkRuns: [...reviewersPassed(), check("build", "success")],
      },
    ],
    { args: ["--once", "--required-checks-only"] },
  );
  assert.equal(noRules.code, 9, noRules.out);
  assert.equal(
    noRules.lines[0],
    "UNKNOWN: --required-checks-only requested, but GitHub declares no required status checks for main",
  );

  // Must fail closed immediately even when pending checks or an always-on workflow are still waiting.
  const noRulesPending = await watch(
    [
      {
        pullRequest: open(),
        workflows: PI_WORKFLOWS,
        checkRuns: [...reviewersPassed(), check("build", null)],
      },
    ],
    { args: ["--once", "--required-checks-only"] },
  );
  assert.equal(noRulesPending.code, 9, noRulesPending.out);
  assert.equal(
    noRulesPending.lines[0],
    "UNKNOWN: --required-checks-only requested, but GitHub declares no required status checks for main",
  );
  assert.ok(noRulesPending.lines.includes("expected checks: none declared (required by --required-checks-only)"));
});

await test("unresolved review threads show commit SHA (head vs older) and parsed severity in watch-pr without extra API calls", async () => {
  const headThread = richThread({
    id: "PRRT_head",
    path: "app/auth.ts",
    line: 88,
    comments: [
      {
        id: "PRRC_1",
        fullDatabaseId: "1001",
        commit: { oid: HEAD },
        originalCommit: { oid: HEAD },
        author: { login: "tars-reviewer" },
        body: "[blocks] Missing tenant check before lookup",
        url: "https://github.com/fitchmultz/pi/pull/418#discussion_r1001",
        createdAt: "2026-11-20T01:00:00Z",
        outdated: false,
      },
    ],
  });
  const olderThread = richThread({
    id: "PRRT_older",
    isOutdated: true,
    path: "app/rate.ts",
    line: null,
    originalLine: 210,
    comments: [
      {
        id: "PRRC_2",
        fullDatabaseId: "1002",
        // Even if GitHub slid commit.oid to HEAD, originalCommit reflects where it was authored.
        commit: { oid: HEAD },
        originalCommit: { oid: OLD },
        author: { login: "cursor" },
        body: "<!-- CURSOR_AUTOMATION_ID: abc -->\n**Medium: Rate-limit wait floors on interval**",
        url: "https://github.com/fitchmultz/pi/pull/418#discussion_r1002",
        createdAt: "2026-11-19T23:00:00Z",
        outdated: true,
      },
    ],
  });
  const result = await watch([
    {
      pullRequest: open(),
      checkRuns: reviewersPassed(),
      threads: [headThread, olderThread],
    },
  ]);
  assert.equal(result.code, 3, result.out);
  assert.ok(result.lines.length <= 20);
  assert.ok(Buffer.byteLength(result.out) <= 2048);
  assert.ok(
    result.lines.includes(
      `  app/auth.ts:88 @tars-reviewer [${HEAD.slice(0, 7)} head, blocks]: [blocks] Missing tenant check before lookup`,
    ),
    result.out,
  );
  assert.ok(
    result.lines.includes(
      `  app/rate.ts:210 @cursor [${OLD.slice(0, 7)} older, outdated, medium]: **Medium: Rate-limit wait floors on interval**`,
    ),
    result.out,
  );
  // Verify only ONE reviewThreads GraphQL query was made (no extra API call).
  const threadQueries = result.calls.filter(({ argv }) => argv.some((arg) => arg.includes("reviewThreads")));
  assert.equal(threadQueries.length, 1);
  const queryArg = defined(threadQueries[0]).argv.find((arg) => arg.startsWith("query="));
  assert.ok(queryArg !== undefined);
  assert.match(queryArg, /rootComment:comments\(first:1\)/);
  assert.match(queryArg, /comments\(last:20\)/);
  assert.match(queryArg, /totalCount/);
  assert.match(queryArg, /originalCommit\{oid\}/);
  assert.match(queryArg, /isOutdated/);
});

await test("pr-threads.mjs lists, replies to, and resolves threads using shared repo routing and env sanitization", async () => {
  const threads = [
    richThread({
      id: "PRRT_open_1",
      path: "src/server.ts",
      line: 54,
      comments: [
        {
          id: "PRRC_10",
          fullDatabaseId: "2010",
          commit: { oid: HEAD },
          originalCommit: { oid: HEAD },
          author: { login: "tars-reviewer" },
          body: "`fix-if-cheap`: extract repeated header parser",
          url: "https://github.com/acme/app/pull/418#discussion_r2010",
          createdAt: "2026-11-20T02:00:00Z",
          outdated: false,
        },
        {
          id: "PRRC_11",
          fullDatabaseId: "2011",
          commit: { oid: HEAD },
          originalCommit: { oid: HEAD },
          author: { login: "dev" },
          body: "Will clean up in next push.",
          url: "https://github.com/acme/app/pull/418#discussion_r2011",
          createdAt: "2026-11-20T02:05:00Z",
          outdated: false,
        },
      ],
    }),
    richThread({
      id: "PRRT_resolved_1",
      isResolved: true,
      isOutdated: true,
      path: "src/old.ts",
      line: 12,
      comments: [
        {
          id: "PRRC_12",
          fullDatabaseId: "2012",
          commit: { oid: OLD },
          originalCommit: { oid: OLD },
          author: { login: "cursor" },
          body: "Nit: typo in log message",
          url: "https://github.com/acme/app/pull/418#discussion_r2012",
          createdAt: "2026-11-19T22:00:00Z",
          outdated: true,
        },
      ],
    }),
  ];
  const pollState = {
    pullRequest: open({ url: "https://github.com/acme/app/pull/418" }),
    threads,
  };

  // --list routes acme/app through gh-work, strips GH_TOKEN/GITHUB_TOKEN, and omits resolved threads.
  const listed = await runThreads([pollState], {
    args: ["https://github.com/acme/app/pull/418", "--list"],
    env: { GH_TOKEN: "leaked", GITHUB_TOKEN: "leaked2" },
  });
  assert.equal(listed.code, 0, listed.err);
  assert.deepEqual(listed.gh, ["gh-work"]);
  assert.ok(listed.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
  assert.match(listed.out, /^pr: https:\/\/github\.com\/acme\/app\/pull\/418$/m);
  assert.match(listed.out, /^unresolved threads: 1$/m);
  assert.match(
    listed.out,
    /PRRT_open_1\s+src\/server\.ts:54\s+@tars-reviewer\s+abe04d4 \(head\)\s+\[fix-if-cheap\]\s+\(2 comments\)/,
  );
  assert.match(listed.out, /url: https:\/\/github\.com\/acme\/app\/pull\/418#discussion_r2010/);
  assert.doesNotMatch(listed.out, /PRRT_resolved_1/);

  // --list --all --json includes resolved threads and structured metadata.
  const listedJson = await runThreads([pollState], {
    args: ["418", "--repo", "acme/app", "--list", "--all", "--json"],
  });
  assert.equal(listedJson.code, 0, listedJson.err);
  const payload = parseObject(listedJson.out);
  const listedThreads = objects(payload.threads);
  assert.equal(payload.unresolvedCount, 1);
  assert.equal(listedThreads.length, 2);
  assert.equal(defined(listedThreads[0]).id, "PRRT_open_1");
  assert.equal(defined(listedThreads[0]).severity, "fix-if-cheap");
  assert.equal(defined(listedThreads[0]).databaseId, "2010");
  assert.equal(defined(listedThreads[1]).isResolved, true);
  assert.equal(defined(listedThreads[1]).severity, "nit");

  // --reply + --resolve works without a PR number, preserves special shell characters in body-file,
  // and routes through gh-work.
  const pullRequest = { number: 418, repository: { nameWithOwner: "acme/app" } };
  const inline = { __typename: "PullRequestReviewThread", pullRequest };
  const legacyThread = "MDIzOlB1bGxSZXF1ZXN0UmV2aWV3VGhyZWFkMQ==";
  const legacyComment = "MDEyOklzc3VlQ29tbWVudDE=";
  const ownedPollState = {
    ...pollState,
    dispositions: {
      PRRT_open_1: [inline],
      [legacyThread]: [inline],
      [legacyComment]: [{ __typename: "IssueComment", pullRequest }],
      PRRT_other_pr: [{ pullRequest: { number: 419, repository: { nameWithOwner: "acme/app" } } }],
      PRRT_other_repo: [{ pullRequest: { number: 418, repository: { nameWithOwner: "other/repo" } } }],
    },
  };
  const replyText = 'Fixed in `abc1234` — safe against $(whoami) and "$HOME".\n\nSecond line.';
  const replied = await runThreads([ownedPollState], {
    args: ["--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "$BODY_FILE", "--resolve", "PRRT_open_1"],
    bodyFileContent: replyText,
    env: { GH_TOKEN: "leaked", GITHUB_TOKEN: "leaked2" },
  });
  assert.equal(replied.code, 0, replied.err);
  assert.deepEqual(replied.gh, ["gh-work"]);
  assert.ok(replied.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
  assert.equal(replied.calls.length, 3);
  assert.ok(defined(replied.calls[0]).argv.some((arg) => arg.includes("node(id:$id)")));
  assert.ok(defined(replied.calls[1]).argv.includes("threadId=PRRT_open_1"));
  assert.ok(defined(replied.calls[1]).argv.includes(`body=${replyText}`));
  assert.ok(defined(replied.calls[2]).argv.some((arg) => arg.includes("resolveReviewThread")));
  assert.match(
    replied.out,
    /^replied: PRRT_open_1 -> https:\/\/github\.com\/example\/repo\/pull\/418#discussion_r999001$/m,
  );
  assert.match(replied.out, /^resolved: PRRT_open_1$/m);

  const repliedJson = await runThreads([ownedPollState], {
    args: ["418", "--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "$BODY_FILE", "--list", "--json"],
    bodyFileContent: replyText,
  });
  assert.equal(repliedJson.code, 0, repliedJson.err);
  assert.equal(parseObject(repliedJson.out).unresolvedCount, 1);
  assert.match(repliedJson.err, /^replied: PRRT_open_1 -> /m);

  const stdinReply = await runThreads([ownedPollState], {
    args: ["--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "-"],
    input: "Reply from stdin\n",
    subprocess: true,
  });
  assert.equal(stdinReply.code, 0, stdinReply.err);
  assert.ok(defined(stdinReply.calls[1]).argv.includes("body=Reply from stdin\n"));

  // Single-action --reply/--resolve refuses a target on a different PR or repository before mutating.
  const wrongPr = await runThreads([ownedPollState], {
    args: [
      "418",
      "--repo",
      "acme/app",
      "--reply",
      "PRRT_other_pr",
      "--body-file",
      "$BODY_FILE",
      "--resolve",
      "PRRT_other_pr",
    ],
    bodyFileContent: replyText,
  });
  assert.equal(wrongPr.code, 7);
  assert.match(wrongPr.err, /PRRT_other_pr is not on the selected pull request/);
  assert.equal(wrongPr.calls.length, 1, "must not send any mutation after ownership refusal");

  const wrongSecondTarget = await runThreads([ownedPollState], {
    args: [
      "418",
      "--repo",
      "acme/app",
      "--reply",
      "PRRT_open_1",
      "--body-file",
      "$BODY_FILE",
      "--resolve",
      "PRRT_other_pr",
    ],
    bodyFileContent: replyText,
  });
  assert.equal(wrongSecondTarget.code, 7);
  assert.match(wrongSecondTarget.err, /PRRT_other_pr is not on the selected pull request/);
  assert.equal(wrongSecondTarget.calls.length, 2, "must preflight both IDs before sending either mutation");

  const wrongRepo = await runThreads([ownedPollState], {
    args: ["--repo", "acme/app", "--resolve", "PRRT_other_repo"],
  });
  assert.equal(wrongRepo.code, 7);
  assert.match(wrongRepo.err, /PRRT_other_repo is not on the selected repository/);
  assert.equal(wrongRepo.calls.length, 1);

  // If --resolve returns isResolved: false, exit 7.
  const unconfirmed = await runThreads([{ ...ownedPollState, resolveConfirmed: false }], {
    args: ["--repo", "acme/app", "--resolve", "PRRT_open_1"],
  });
  assert.equal(unconfirmed.code, 7);
  assert.match(unconfirmed.err, /did not confirm resolution/);

  const legacy = await runThreads([ownedPollState], {
    args: ["--repo", "acme/app", "--reply", legacyThread, "--body-file", "$BODY_FILE", "--resolve", legacyComment],
    bodyFileContent: "Fixed",
  });
  assert.equal(legacy.code, 0, legacy.err);
  assert.ok(defined(legacy.calls[0]).argv.some((arg) => arg.includes("__typename")));
  assert.ok(defined(legacy.calls[2]).argv.includes(`threadId=${legacyThread}`));
  assert.ok(defined(legacy.calls[3]).argv.includes(`subjectId=${legacyComment}`));
  const invalidReply = await runThreads([ownedPollState], {
    args: ["--repo", "acme/app", "--reply", legacyComment, "--body-file", "$BODY_FILE"],
    bodyFileContent: "hi",
  });
  assert.equal(invalidReply.code, 7, invalidReply.err);
  assert.equal(invalidReply.calls.length, 1, "must not reply to an issue comment");

  // Usage validation exits 64 without calling GitHub.
  assert.equal((await runThreads([], { args: ["--repo", "acme/app", "--resolve", " "] })).code, 64);
  assert.equal((await runThreads([], { args: ["--repo", "acme/app", "--reply", "PRRT_open_1"] })).code, 64);
  assert.equal(
    (await runThreads([], { args: ["--repo", "acme/app", "--body-file", "$BODY_FILE"], bodyFileContent: "hi" })).code,
    64,
  );
  assert.equal(
    (
      await runThreads([], {
        args: ["--repo", "acme/app", "--reply", "PRRT_open_1", "--body-file", "$BODY_FILE"],
        bodyFileContent: "   \n",
      })
    ).code,
    64,
  );
  assert.equal((await runThreads([], { args: ["--repo", "acme/app", "--list"] })).code, 64);
});

await test("unaddressed PR conversation comments (Grok Bot flags and human reviewers) block watch-pr until replied to", async () => {
  const baseState = {
    pullRequest: open({ author: { login: "fitchmultz" } }),
    checkRuns: [...ciJobs("success"), ...reviewersPassed()],
    runs: [ciRun("pull_request")],
    workflows: { "ci.yml": PI_WORKFLOWS["ci.yml"] },
  };

  // 1. Grok Bot review flag posted under the PR author's own login blocks READY with exit 3.
  const grokComment = {
    id: "IC_grok_1",
    fullDatabaseId: "7055945936",
    author: { login: "fitchmultz" },
    body: `Review flag on head ${HEAD.slice(0, 8)} (branch feat/agy): use mise instead.\n\n— Attributed to Grok Bot (PR Review)\n`,
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055945936",
    createdAt: "2026-11-21T02:29:47Z",
    updatedAt: "2026-11-21T02:29:47Z",
    isMinimized: false,
  };
  const blockedGrok = await watch([{ ...baseState, issueComments: [grokComment] }]);
  assert.equal(blockedGrok.code, 3, blockedGrok.out);
  assert.equal(blockedGrok.lines[0], "BLOCKED: 1 unaddressed PR comment");
  assert.match(blockedGrok.out, /unaddressed PR comments: 1/);
  assert.match(
    blockedGrok.out,
    new RegExp(
      `PR comment @fitchmultz \\(Grok Bot \\(PR Review\\)\\) \\[${HEAD.slice(0, 7)} head\\]: Review flag on head`,
    ),
  );

  // pr-threads.mjs --list surfaces the unaddressed PR comment in text and JSON.
  const listed = await runThreads([{ ...baseState, issueComments: [grokComment] }], {
    args: ["418", "--repo", "fitchmultz/pi", "--list"],
  });
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.out, /unaddressed PR comments: 1/);
  assert.match(listed.out, /IC_grok_1\s+PR comment\s+@fitchmultz \(Grok Bot \(PR Review\)\)/);
  assert.match(listed.out, /url: https:\/\/github\.com\/fitchmultz\/pi\/pull\/418#issuecomment-7055945936/);

  const listedJson = await runThreads([{ ...baseState, issueComments: [grokComment] }], {
    args: ["418", "--repo", "fitchmultz/pi", "--list", "--json"],
  });
  assert.equal(listedJson.code, 0, listedJson.err);
  const jsonPayload = parseObject(listedJson.out);
  assert.equal(jsonPayload.unaddressedCommentCount, 1);
  assert.equal(defined(objects(jsonPayload.comments)[0]).attribution, "Grok Bot (PR Review)");

  // 2. An unrelated author reply (even quoting the flag) does NOT clear an attributed review flag
  //    or become a second flag itself; minimizing the flag (`pr-threads.mjs --resolve IC_...`) clears it.
  const quotedReply = {
    id: "IC_reply_1",
    fullDatabaseId: "7055946000",
    author: { __typename: "User", login: "fitchmultz" },
    body: `> Review flag on head ${HEAD.slice(0, 8)} (branch feat/agy): use mise instead.\n> — Attributed to Grok Bot (PR Review)\n\nAddressed the Grok Bot review flag: switched to mise \`antigravity-cli = "latest"\`.`,
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946000",
    createdAt: "2026-11-21T02:32:00Z",
    updatedAt: "2026-11-21T02:32:00Z",
    isMinimized: false,
  };
  const stillBlockedByFlag = await watch([{ ...baseState, issueComments: [grokComment, quotedReply] }]);
  assert.equal(stillBlockedByFlag.code, 3, stillBlockedByFlag.out);
  assert.equal(stillBlockedByFlag.lines[0], "BLOCKED: 1 unaddressed PR comment");

  const resolvedFlag = await runThreads(
    [
      {
        ...baseState,
        dispositions: {
          IC_grok_1: [
            {
              __typename: "IssueComment",
              pullRequest: { number: 418, repository: { nameWithOwner: "fitchmultz/pi" } },
            },
          ],
        },
      },
    ],
    {
      args: ["--repo", "fitchmultz/pi", "--resolve", "IC_grok_1"],
    },
  );
  assert.equal(resolvedFlag.code, 0, resolvedFlag.err);
  assert.match(resolvedFlag.out, /^resolved: IC_grok_1$/m);
  assert.ok(defined(resolvedFlag.calls[1]).argv.some((arg) => arg.includes("minimizeComment")));

  const cleared = await watch([{ ...baseState, issueComments: [{ ...grokComment, isMinimized: true }, quotedReply] }]);
  assert.equal(cleared.code, 0, cleared.out);
  assert.equal(cleared.lines[0], "READY");

  // 3. Human reviewer comments and severity-tagged bot comments are NOT cleared by a generic
  //    author comment (like "thanks, looking") or a reply referencing a different comment;
  //    they clear only when minimized or explicitly linked/quoted by a later PR-author reply.
  const humanComment = {
    id: "IC_human_1",
    fullDatabaseId: "7055946100",
    author: { __typename: "User", login: "teammate" },
    body: "Please also update the README before merging.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946100",
    createdAt: "2026-11-21T02:33:00Z",
    updatedAt: "2026-11-21T02:33:00Z",
    isMinimized: false,
  };
  const taggedBotFinding = {
    id: "IC_bot_sev_1",
    fullDatabaseId: "7055946150",
    author: { __typename: "Bot", login: "security-scanner" },
    body: "[high] Avoid shell interpolation in build script.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946150",
    createdAt: "2026-11-21T02:33:30Z",
    updatedAt: "2026-11-21T02:33:30Z",
    isMinimized: false,
  };
  const genericAuthorReply = {
    id: "IC_generic_1",
    fullDatabaseId: "7055946160",
    author: { __typename: "User", login: "fitchmultz" },
    body: "Thanks, looking into these now.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946160",
    createdAt: "2026-11-21T02:34:00Z",
    updatedAt: "2026-11-21T02:34:00Z",
    isMinimized: false,
  };
  const stillBlockedAfterGeneric = await watch([
    {
      ...baseState,
      issueComments: [{ ...grokComment, isMinimized: true }, humanComment, taggedBotFinding, genericAuthorReply],
    },
  ]);
  assert.equal(stillBlockedAfterGeneric.code, 3, stillBlockedAfterGeneric.out);
  assert.equal(stillBlockedAfterGeneric.lines[0], "BLOCKED: 2 unaddressed PR comments");

  // Quoting only the human comment clears it while leaving the tagged bot finding blocking.
  const quoteHumanReply = {
    id: "IC_quote_human_1",
    fullDatabaseId: "7055946170",
    author: { __typename: "User", login: "fitchmultz" },
    body: "> Please also update the README before merging.\nUpdated README in the latest push.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946170",
    createdAt: "2026-11-21T02:35:00Z",
    updatedAt: "2026-11-21T02:35:00Z",
    isMinimized: false,
  };
  const botStillBlocked = await watch([
    {
      ...baseState,
      issueComments: [humanComment, taggedBotFinding, quoteHumanReply],
    },
  ]);
  assert.equal(botStillBlocked.code, 3, botStillBlocked.out);
  assert.equal(botStillBlocked.lines[0], "BLOCKED: 1 unaddressed PR comment");
  assert.match(botStillBlocked.out, /PR comment @security-scanner \[high\]:/);

  // Linking the bot finding by #issuecomment-<id> clears it too.
  const linkBotReply = {
    id: "IC_link_bot_1",
    fullDatabaseId: "7055946180",
    author: { __typename: "User", login: "fitchmultz" },
    body: "Fixed #issuecomment-7055946150 by passing arguments as an array.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946180",
    createdAt: "2026-11-21T02:36:00Z",
    updatedAt: "2026-11-21T02:36:00Z",
    isMinimized: false,
  };
  const clearedHumanAndBot = await watch([
    {
      ...baseState,
      issueComments: [humanComment, taggedBotFinding, quoteHumanReply, linkBotReply],
    },
  ]);
  assert.equal(clearedHumanAndBot.code, 0, clearedHumanAndBot.out);
  assert.equal(clearedHumanAndBot.lines[0], "READY");

  // An ambiguous quote matching a shared substring of two earlier comments clears neither.
  const sharedA = {
    id: "IC_shared_a",
    fullDatabaseId: "7055946191",
    author: { __typename: "User", login: "bob" },
    body: "Please fix the race in the watcher sleep path before merging.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946191",
    createdAt: "2026-11-21T02:37:00Z",
    updatedAt: "2026-11-21T02:37:00Z",
    isMinimized: false,
  };
  const sharedB = {
    id: "IC_shared_b",
    fullDatabaseId: "7055946192",
    author: { __typename: "User", login: "carol" },
    body: "Please fix the flaky exact-hosts job; it timed out twice.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946192",
    createdAt: "2026-11-21T02:37:10Z",
    updatedAt: "2026-11-21T02:37:10Z",
    isMinimized: false,
  };
  const ambiguousQuoteReply = {
    id: "IC_ambiguous_reply",
    fullDatabaseId: "7055946193",
    author: { __typename: "User", login: "fitchmultz" },
    body: "> Please fix the\nPatched the watcher sleep path.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946193",
    createdAt: "2026-11-21T02:37:20Z",
    updatedAt: "2026-11-21T02:37:20Z",
    isMinimized: false,
  };
  const ambiguousStillBlocked = await watch([
    {
      ...baseState,
      issueComments: [sharedA, sharedB, ambiguousQuoteReply],
    },
  ]);
  assert.equal(ambiguousStillBlocked.code, 3, ambiguousStillBlocked.out);
  assert.equal(ambiguousStillBlocked.lines[0], "BLOCKED: 2 unaddressed PR comments");

  // One reply quoting two distinct findings in separate blocks clears both.
  const multiFindingReply = {
    id: "IC_multi_reply",
    fullDatabaseId: "7055946194",
    author: { __typename: "User", login: "fitchmultz" },
    body: "> Please fix the race in the watcher sleep path before merging.\nFixed sleep race.\n\n> Please fix the flaky exact-hosts job; it timed out twice.\nStabilized exact-hosts.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946194",
    createdAt: "2026-11-21T02:37:30Z",
    updatedAt: "2026-11-21T02:37:30Z",
    isMinimized: false,
  };
  const multiCleared = await watch([
    {
      ...baseState,
      issueComments: [sharedA, sharedB, multiFindingReply],
    },
  ]);
  assert.equal(multiCleared.code, 0, multiCleared.out);
  assert.equal(multiCleared.lines[0], "READY");

  // A full-comment quote containing a shared boilerplate header line still uniquely clears its target.
  const boilerBot1 = {
    id: "IC_boiler_1",
    fullDatabaseId: "7055946195",
    author: { __typename: "Bot", login: "scanner" },
    body: "**Severity:** high\nFix path traversal in upload handler.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946195",
    createdAt: "2026-11-21T02:38:00Z",
    updatedAt: "2026-11-21T02:38:00Z",
    isMinimized: false,
  };
  const boilerBot2 = {
    id: "IC_boiler_2",
    fullDatabaseId: "7055946196",
    author: { __typename: "Bot", login: "scanner" },
    body: "**Severity:** high\nValidate redirect host before following.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946196",
    createdAt: "2026-11-21T02:38:10Z",
    updatedAt: "2026-11-21T02:38:10Z",
    isMinimized: false,
  };
  const fullQuoteBoiler1 = {
    id: "IC_boiler_reply_1",
    fullDatabaseId: "7055946197",
    author: { __typename: "User", login: "fitchmultz" },
    body: "> **Severity:** high\n> Fix path traversal in upload handler.\nFixed upload path normalization.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946197",
    createdAt: "2026-11-21T02:38:20Z",
    updatedAt: "2026-11-21T02:38:20Z",
    isMinimized: false,
  };
  const onlySecondRemains = await watch([
    {
      ...baseState,
      issueComments: [boilerBot1, boilerBot2, fullQuoteBoiler1],
    },
  ]);
  assert.equal(onlySecondRemains.code, 3, onlySecondRemains.out);
  assert.equal(onlySecondRemains.lines[0], "BLOCKED: 1 unaddressed PR comment");
  assert.match(onlySecondRemains.out, /Validate redirect host/);

  const deployBot = {
    id: "IC_deploy_1",
    fullDatabaseId: "7055946200",
    author: { __typename: "Bot", login: "cloudflare-workers-and-pages" },
    body: "Preview deployed to https://preview.example.com",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946200",
    createdAt: "2026-11-21T02:34:00Z",
    updatedAt: "2026-11-21T02:34:00Z",
    isMinimized: false,
  };
  const linearLinkbackBot = {
    id: "IC_linear_linkback_1",
    fullDatabaseId: "7055946201",
    author: { __typename: "Bot", login: "linear-code" },
    body: "<!-- linear-linkback -->\nIssue description mentioning `fix-if-cheap` cleanup.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946201",
    createdAt: "2026-11-21T02:34:10Z",
    updatedAt: "2026-11-21T02:34:10Z",
    isMinimized: false,
  };
  const tarsSummaryBot = {
    id: "IC_tars_summary_1",
    fullDatabaseId: "7055946202",
    author: { __typename: "Bot", login: "workos-tars" },
    body: "<!-- tars-review -->\n**blocks · medium**\nSee inline threads for details.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946202",
    createdAt: "2026-11-21T02:34:20Z",
    updatedAt: "2026-11-21T02:34:20Z",
    isMinimized: false,
  };
  const piTarsSummaryBot = {
    id: "IC_pi_tars_summary_1",
    fullDatabaseId: "7055946203",
    author: { __typename: "Bot", login: "workos-tars" },
    body: "<!-- pi-tars -->\n**blocks · medium**\nSummary updated.",
    url: "https://github.com/fitchmultz/pi/pull/418#issuecomment-7055946203",
    createdAt: "2026-11-21T02:34:30Z",
    updatedAt: "2026-11-21T02:34:30Z",
    isMinimized: false,
  };
  const ignored = await watch([
    {
      ...baseState,
      issueComments: [
        { ...grokComment, isMinimized: true },
        deployBot,
        linearLinkbackBot,
        tarsSummaryBot,
        piTarsSummaryBot,
      ],
    },
  ]);
  assert.equal(ignored.code, 0, ignored.out);
  assert.equal(ignored.lines[0], "READY");

  // 4. Configured text reviewer verdicts in GraphQL (no `[bot]` suffix) are handled by reviewerStates,
  //    not flagged as unaddressed comments.
  const greptileState = {
    pullRequest: open({ author: { __typename: "User", login: "fitchmultz" }, reviewDecision: "REVIEW_REQUIRED" }),
    checkRuns: [check("Review bot", "success")],
    comments: [
      {
        user: { login: "greptile-apps[bot]" },
        updated_at: "2026-11-10T16:30:56Z",
        body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
      },
    ],
    issueComments: [
      {
        id: "IC_greptile_1",
        fullDatabaseId: "7055946300",
        author: { __typename: "Bot", login: "greptile-apps" },
        body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
        url: "https://github.com/acme/app/pull/418#issuecomment-7055946300",
        createdAt: "2026-11-10T16:30:56Z",
        updatedAt: "2026-11-10T16:30:56Z",
        isMinimized: false,
      },
    ],
    rules: [],
  };
  const greptileReady = await watch([greptileState], { repo: "acme/app" });
  assert.equal(greptileReady.code, 0, greptileReady.out);
  assert.equal(greptileReady.lines[0], "READY");

  // 5. When a PR has >100 conversation comments (`hasPreviousPage: true`), watch-pr paginates all comments
  //    so an older unaddressed comment is still caught.
  const paginated = await watch([
    {
      ...baseState,
      issueCommentsHasPreviousPage: true,
      issueComments: [deployBot],
      allIssueComments: [grokComment, deployBot],
    },
  ]);
  assert.equal(paginated.code, 3, paginated.out);
  assert.equal(paginated.lines[0], "BLOCKED: 1 unaddressed PR comment");
  assert.match(paginated.out, /Grok Bot \(PR Review\)/);
});

await test("watch-pr starts at 15s by default and clamps explicit intervals to at least 10s", async () => {
  const pending = { pullRequest: open(), checkRuns: [check(DURABLE, null), check(CURSOR, "success")] };
  const ready = { pullRequest: open(), checkRuns: reviewersPassed() };

  const clamped = await watch([pending, ready], { args: ["--interval", "5"] });
  assert.equal(clamped.code, 0, clamped.out + clamped.err);
  assert.equal(clamped.err, "");
  assert.deepEqual(clamped.sleeps, [10_000]);

  const defaultInterval = await watch([pending, ready], { args: [] });
  assert.equal(defaultInterval.code, 0, defaultInterval.out + defaultInterval.err);
  assert.deepEqual(defaultInterval.sleeps, [15_000]);

  const custom = await watch([pending, ready], { args: ["--interval", "45"] });
  assert.equal(custom.code, 0, custom.out + custom.err);
  assert.deepEqual(custom.sleeps, [45_000]);
});

await test("resolved review threads with newer non-author severity or human replies surface and clear on PR-author reply", async () => {
  const baseState = {
    pullRequest: open({ author: { __typename: "User", login: "fitchmultz" } }),
    checkRuns: [...ciJobs("success"), ...reviewersPassed()],
    runs: [ciRun("pull_request")],
    workflows: { "ci.yml": PI_WORKFLOWS["ci.yml"] },
  };
  const rootGreptile = {
    id: "PRRC_root_1",
    fullDatabaseId: "3001",
    commit: { oid: OLD },
    originalCommit: { oid: OLD },
    author: { __typename: "Bot", login: "greptile-apps" },
    body: '<img alt="P1" src="https://img.shields.io/badge/P1-red" /> Stale root finding on older commit.',
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3001",
    createdAt: "2026-11-20T01:00:00Z",
    outdated: true,
  };
  const authorEarlyResolveReply = {
    id: "PRRC_author_1",
    fullDatabaseId: "3002",
    commit: { oid: OLD },
    originalCommit: { oid: OLD },
    author: { __typename: "User", login: "fitchmultz" },
    body: "Fixed in 11a9aa0.",
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3002",
    createdAt: "2026-11-20T01:05:00Z",
    outdated: true,
  };
  const tarsBlocksReply = {
    id: "PRRC_tars_1",
    fullDatabaseId: "3003",
    commit: { oid: HEAD },
    originalCommit: { oid: HEAD },
    author: { __typename: "Bot", login: "tars-reviewer" },
    body: "**blocks · high**\nStill missing authorization check on workspace lookup.",
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3003",
    createdAt: "2026-11-20T01:15:00Z",
    outdated: false,
  };
  const greptileP1Reply = {
    id: "PRRC_greptile_2",
    fullDatabaseId: "3004",
    commit: { oid: HEAD },
    originalCommit: { oid: HEAD },
    author: { __typename: "Bot", login: "greptile-apps" },
    body: '<img alt="P1" src="https://img.shields.io/badge/P1-red" /> Same bug remains on line 88.',
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3004",
    createdAt: "2026-11-20T01:16:00Z",
    outdated: false,
  };
  /**
   * @param {string} id
   * @param {string} path
   * @param {number} line
   * @param {unknown[]} comments
   * @param {{rootComment?: unknown, totalCount?: number}} [options]
   */
  const makeResolved = (
    id,
    path,
    line,
    comments,
    { rootComment = comments[0], totalCount = comments.length } = {},
  ) => ({
    id,
    isResolved: true,
    isOutdated: false,
    path,
    line,
    originalLine: line,
    rootComment: { nodes: [rootComment] },
    comments: { totalCount, nodes: comments },
  });

  // 1. Resolved thread with newer TARS `blocks · high` reply surfaces in watch-pr and pr-threads --list.
  const tarsThread = makeResolved("PRRT_tars_resurfaced", "app/auth.ts", 88, [
    rootGreptile,
    authorEarlyResolveReply,
    tarsBlocksReply,
  ]);
  const blockedTars = await watch([{ ...baseState, threads: [tarsThread] }]);
  assert.equal(blockedTars.code, 3, blockedTars.out);
  assert.equal(blockedTars.lines[0], "BLOCKED: 1 resolved review thread with a new reply");
  assert.ok(blockedTars.lines.includes("unresolved review threads: 0 (+1 resolved with new reply)"), blockedTars.out);
  assert.ok(
    blockedTars.lines.includes(
      `  app/auth.ts:88 @tars-reviewer [resolved, new reply] [${HEAD.slice(0, 7)} head, 2026-11-20T01:15:00Z, blocks]: **blocks · high** Still missing authorization check on workspace lookup.`,
    ),
    blockedTars.out,
  );
  assert.doesNotMatch(blockedTars.out, /Stale root finding/);

  const listedTars = await runThreads([{ ...baseState, threads: [tarsThread] }], {
    args: ["418", "--repo", "fitchmultz/pi", "--list"],
  });
  assert.equal(listedTars.code, 0, listedTars.err);
  assert.match(listedTars.out, /^unresolved threads: 0 \(\+1 resolved with new reply\)$/m);
  assert.match(
    listedTars.out,
    /PRRT_tars_resurfaced\s+app\/auth\.ts:88\s+@tars-reviewer\s+abe04d4 \(head\)\s+2026-11-20T01:15:00Z\s+\[blocks\]\s+\[resolved, new reply\]\s+\(3 comments\)/,
  );
  assert.match(listedTars.out, /url: https:\/\/github\.com\/fitchmultz\/pi\/pull\/418#discussion_r3003/);
  assert.match(listedTars.out, /snippet: \*\*blocks · high\*\* Still missing authorization check/);
  assert.doesNotMatch(listedTars.out, /Stale root finding/);

  const listedTarsJson = await runThreads([{ ...baseState, threads: [tarsThread] }], {
    args: ["418", "--repo", "fitchmultz/pi", "--list", "--json"],
  });
  assert.equal(listedTarsJson.code, 0, listedTarsJson.err);
  const tarsJson = parseObject(listedTarsJson.out);
  const listedThreads = objects(tarsJson.threads);
  assert.equal(tarsJson.unresolvedCount, 0);
  assert.equal(tarsJson.resurfacedCount, 1);
  assert.equal(listedThreads.length, 1);
  assert.equal(defined(listedThreads[0]).hasNewReply, true);
  assert.equal(object(defined(listedThreads[0]).latestComment).id, "PRRC_tars_1");

  // Greptile P1 badge reply on a resolved thread also surfaces.
  const greptileThread = makeResolved("PRRT_greptile_resurfaced", "app/auth.ts", 88, [
    rootGreptile,
    authorEarlyResolveReply,
    greptileP1Reply,
  ]);
  const blockedGreptile = await watch([{ ...baseState, threads: [greptileThread] }]);
  assert.equal(blockedGreptile.code, 3, blockedGreptile.out);
  assert.match(
    blockedGreptile.out,
    /app\/auth\.ts:88 @greptile-apps \[resolved, new reply\] \[abe04d4 head, 2026-11-20T01:16:00Z, p1\]: Same bug remains on line 88\./,
  );

  // 2. A later PR-author reply on the resolved thread clears the re-surfaced status automatically.
  const authorClearedReply = {
    id: "PRRC_author_2",
    fullDatabaseId: "3005",
    commit: { oid: HEAD },
    originalCommit: { oid: HEAD },
    author: { __typename: "User", login: "fitchmultz" },
    body: "Added the workspace authorization check in abe04d4.",
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3005",
    createdAt: "2026-11-20T01:20:00Z",
    outdated: false,
  };
  const clearedThread = makeResolved("PRRT_tars_resurfaced", "app/auth.ts", 88, [
    rootGreptile,
    authorEarlyResolveReply,
    tarsBlocksReply,
    authorClearedReply,
  ]);
  const clearedWatch = await watch([{ ...baseState, threads: [clearedThread] }]);
  assert.equal(clearedWatch.code, 0, clearedWatch.out);
  assert.equal(clearedWatch.lines[0], "READY");

  const clearedList = await runThreads([{ ...baseState, threads: [clearedThread] }], {
    args: ["418", "--repo", "fitchmultz/pi", "--list"],
  });
  assert.equal(clearedList.code, 0, clearedList.err);
  assert.match(clearedList.out, /^unresolved threads: 0$/m);
  assert.doesNotMatch(clearedList.out, /PRRT_tars_resurfaced/);

  // 3. Polite bot confirmation without a severity tag (even quoting the old severity) does NOT block.
  const politeBotReply = {
    id: "PRRC_bot_ok",
    fullDatabaseId: "3006",
    commit: { oid: HEAD },
    originalCommit: { oid: HEAD },
    author: { __typename: "Bot", login: "greptile-apps" },
    body: "> **blocks · high** Still missing authorization check.\n\nLooks good now — verified fixed!",
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3006",
    createdAt: "2026-11-20T01:25:00Z",
    outdated: false,
  };
  const politeThread = makeResolved("PRRT_bot_ok", "app/auth.ts", 88, [
    rootGreptile,
    authorEarlyResolveReply,
    politeBotReply,
  ]);
  const politeWatch = await watch([{ ...baseState, threads: [politeThread] }]);
  assert.equal(politeWatch.code, 0, politeWatch.out);
  assert.equal(politeWatch.lines[0], "READY");

  // 4. Newer human reviewer reply on a resolved thread surfaces even without a severity tag.
  const humanReply = {
    id: "PRRC_human_1",
    fullDatabaseId: "3007",
    commit: { oid: HEAD },
    originalCommit: { oid: HEAD },
    author: { __typename: "User", login: "teammate" },
    body: "Hold on — what if workspaceId is undefined for personal accounts?",
    url: "https://github.com/fitchmultz/pi/pull/418#discussion_r3007",
    createdAt: "2026-11-20T01:30:00Z",
    outdated: false,
  };
  const humanThread = makeResolved("PRRT_human_resurfaced", "app/auth.ts", 88, [
    rootGreptile,
    authorEarlyResolveReply,
    humanReply,
  ]);
  const blockedHuman = await watch([{ ...baseState, threads: [humanThread] }]);
  assert.equal(blockedHuman.code, 3, blockedHuman.out);
  assert.equal(blockedHuman.lines[0], "BLOCKED: 1 resolved review thread with a new reply");
  assert.ok(
    blockedHuman.lines.includes(
      `  app/auth.ts:88 @teammate [resolved, new reply] [${HEAD.slice(0, 7)} head, 2026-11-20T01:30:00Z]: Hold on — what if workspaceId is undefined for personal accounts?`,
    ),
    blockedHuman.out,
  );
});

await test("EXIT.reviewerRejected surfaces the failing or skipped reviewer check run URL", async () => {
  const greptilePass = {
    user: { login: "greptile-apps[bot]" },
    updated_at: "2026-11-10T16:30:56Z",
    body: `Confidence Score: 5/5 (https://github.com/acme/app/commit/${HEAD})`,
  };
  const neutralReviewerCheck = {
    ...check("Review bot", "neutral"),
    details_url: "https://workos.com",
    html_url: "https://github.com/acme/app/runs/987654321",
  };
  const rejected = await watch(
    [
      {
        pullRequest: open(),
        checkRuns: [check("build", "success"), neutralReviewerCheck],
        comments: [greptilePass],
      },
    ],
    { repo: "acme/app" },
  );
  assert.equal(rejected.code, 8, rejected.out);
  assert.equal(
    rejected.lines[0],
    `BLOCKED: Review bot did not sign off: neutral on ${HEAD.slice(0, 7)}, not a sign-off`,
  );
  assert.ok(
    rejected.lines.includes(
      `  Review bot: neutral on ${HEAD.slice(0, 7)}, not a sign-off https://github.com/acme/app/runs/987654321`,
    ),
    rejected.out,
  );
});

await test("--sha follows a newly observed commit when head moves from pre-push A to amended/new commit C", async () => {
  const REQUESTED_SHA = "13cdff5888888888888888888888888888888888";
  const AMENDED_HEAD = "288112b999999999999999999999999999999999";
  const prePush = {
    pullRequest: open({ headRefOid: OLD }),
    checkRuns: [check(DURABLE, "failure"), check(CURSOR, "success")],
  };
  const amendedBlocked = {
    pullRequest: open({ headRefOid: AMENDED_HEAD }),
    checkRuns: reviewersPassed(),
    threads: [thread("src/worker.ts", 55, "**blocks · high** Unchecked null on amended head.")],
  };

  // Poll 1 sees stale pre-push OLD; poll 2 sees AMENDED_HEAD (!== REQUESTED_SHA).
  // Must log the move and evaluate AMENDED_HEAD immediately instead of spinning to --timeout.
  const blockedOnAmended = await watch([prePush, amendedBlocked], {
    args: ["--sha", REQUESTED_SHA.slice(0, 7), "--interval", "60", "--timeout", "3600"],
  });
  assert.equal(blockedOnAmended.code, 3, blockedOnAmended.out);
  assert.equal(blockedOnAmended.sleeps.length, 1);
  assert.deepEqual(
    blockedOnAmended.lines.slice(0, 2).map((line) => line.replace(/^\S+ /, "")),
    [
      `waiting for the head to reach ${REQUESTED_SHA.slice(0, 7)}: now ${OLD.slice(0, 7)}`,
      `head moved from ${OLD.slice(0, 7)} to ${AMENDED_HEAD.slice(0, 7)} while waiting for ${REQUESTED_SHA.slice(0, 7)}; following ${AMENDED_HEAD.slice(0, 7)}`,
    ],
  );
  assert.equal(verdict(blockedOnAmended)[0], "BLOCKED: 1 unresolved review thread");
  assert.equal(
    verdict(blockedOnAmended)[2],
    `commit: ${AMENDED_HEAD} (head moved during this watch; it started on ${OLD.slice(0, 7)})`,
  );

  // Same supersede path when C is green -> READY on C without hanging.
  const amendedReady = {
    pullRequest: open({ headRefOid: AMENDED_HEAD }),
    checkRuns: reviewersPassed(),
  };
  const readyOnAmended = await watch([prePush, amendedReady], {
    args: ["--sha", REQUESTED_SHA, "--interval", "60", "--timeout", "3600"],
  });
  assert.equal(readyOnAmended.code, 0, readyOnAmended.out);
  assert.equal(verdict(readyOnAmended)[0], "READY");
  assert.equal(
    verdict(readyOnAmended)[2],
    `commit: ${AMENDED_HEAD} (head moved during this watch; it started on ${OLD.slice(0, 7)})`,
  );

  // --once remains deterministic and honest whenever current head !== --sha.
  const onceOnAmended = await watch([amendedReady], { args: ["--sha", REQUESTED_SHA, "--once"] });
  assert.equal(onceOnAmended.code, 5);
  assert.equal(
    onceOnAmended.lines[0],
    `BLOCKED: not ready; waiting for: the head to reach ${REQUESTED_SHA.slice(0, 7)}: now ${AMENDED_HEAD.slice(0, 7)}`,
  );
});

await test("check-based TARS review matches `TARS review (<baseRef>)` on stacked PRs and stays protected under --required-checks-only", async () => {
  const stackedBase = "readonly-main-followup";
  const SUFFIXED = `TARS review (${stackedBase})`;
  const stackedConfig = {
    "*": { gh: "gh-work" },
    "workos/alto": {
      mergeWithoutApproval: true,
      reviewers: [{ name: "TARS review", check: "TARS review" }],
    },
  };
  const rules = [
    { type: "required_status_checks", parameters: { required_status_checks: [{ context: "Depot CI / verify" }] } },
  ];
  const pr = open({ url: "https://github.com/workos/alto/pull/3488", baseRefName: stackedBase });

  // 1. Passed on suffixed check -> READY.
  const passed = await watch(
    [
      {
        pullRequest: pr,
        rules,
        checkRuns: [check("Depot CI / verify", "success"), check(SUFFIXED, "success")],
      },
    ],
    { repo: "workos/alto", config: stackedConfig, args: ["--once", "--required-checks-only"] },
  );
  assert.equal(passed.code, 0, passed.out);
  assert.equal(passed.lines[0], "READY");
  assert.ok(passed.lines.includes(`  TARS review: passed on ${HEAD.slice(0, 7)}`));

  // 2. Pending on suffixed check -> protected even under --required-checks-only (waits, exit 5).
  const pending = await watch(
    [
      {
        pullRequest: pr,
        rules,
        checkRuns: [
          check("Depot CI / verify", "success"),
          check(SUFFIXED, null, 4401, "in_progress"),
          check("Optional Bench", null, 4402, "in_progress"),
        ],
      },
    ],
    { repo: "workos/alto", config: stackedConfig, args: ["--once", "--required-checks-only"] },
  );
  assert.equal(pending.code, 5, pending.out);
  assert.match(pending.lines[0], /TARS review: running on abe04d4/);
  assert.ok(pending.lines.includes("  optional (ignored): Optional Bench (in_progress)"));

  // 3. Failed or cancelled on suffixed check -> fail-closed even under --required-checks-only.
  const failedCheck = {
    ...check(SUFFIXED, "failure", 4403),
    html_url: "https://github.com/workos/alto/runs/777001",
  };
  const failed = await watch(
    [
      {
        pullRequest: pr,
        rules,
        checkRuns: [check("Depot CI / verify", "success"), failedCheck],
      },
    ],
    { repo: "workos/alto", config: stackedConfig, args: ["--once", "--required-checks-only"] },
  );
  assert.equal(failed.code, 4, failed.out);
  assert.ok(
    failed.lines.includes(`  TARS review: failure on ${HEAD.slice(0, 7)} https://github.com/workos/alto/runs/777001`),
  );

  const cancelled = await watch(
    [
      {
        pullRequest: pr,
        rules,
        checkRuns: [check("Depot CI / verify", "success"), check(SUFFIXED, "cancelled", 4404)],
      },
    ],
    { repo: "workos/alto", config: stackedConfig, args: ["--once", "--required-checks-only"] },
  );
  assert.equal(cancelled.code, 4, cancelled.out);

  // 4. Skipped/neutral on suffixed check -> rejected (exit 8) with check run link.
  const skippedCheck = {
    ...check(SUFFIXED, "skipped", 4405),
    html_url: "https://github.com/workos/alto/runs/777002",
  };
  const skipped = await watch(
    [
      {
        pullRequest: pr,
        rules,
        checkRuns: [check("Depot CI / verify", "success"), skippedCheck],
      },
    ],
    { repo: "workos/alto", config: stackedConfig, args: ["--once"] },
  );
  assert.equal(skipped.code, 8, skipped.out);
  assert.equal(
    skipped.lines[0],
    `BLOCKED: TARS review did not sign off: skipped on ${HEAD.slice(0, 7)}, not a sign-off`,
  );
  assert.ok(
    skipped.lines.includes(
      `  TARS review: skipped on ${HEAD.slice(0, 7)}, not a sign-off https://github.com/workos/alto/runs/777002`,
    ),
  );

  // 5. A suffix for a DIFFERENT branch does NOT satisfy the reviewer rule.
  const wrongBase = await watch(
    [
      {
        pullRequest: pr,
        checkRuns: [check("Depot CI / verify", "success"), check("TARS review (unrelated-branch)", "success")],
      },
    ],
    { repo: "workos/alto", config: stackedConfig, args: ["--once"] },
  );
  assert.equal(wrongBase.code, 5, wrongBase.out);
  assert.match(wrongBase.lines[0], /TARS review: not started on abe04d4/);
});

await test("retargeting ignores only an old-base cancellation backed by an active-base reviewer check", async () => {
  const rule = { name: "TARS review", check: "TARS review" };
  const config = { "*": { reviewers: [rule] } };
  const oldName = "TARS review (feature)";
  const before = { pullRequest: open({ baseRefName: "feature" }), checkRuns: [check(oldName, null)] };
  const stale = check(oldName, "cancelled");
  const fresh = check("TARS review", "success");
  const after = { pullRequest: open(), checkRuns: [stale, fresh] };
  const retargeted = await watch([before, after], { config, args: ["--timeout", "120"] });
  assert.equal(retargeted.code, 0, retargeted.out);
  assert.ok(retargeted.lines.includes(`  optional (ignored): ${oldName} (cancelled)`));
  const matrix = { ...stale, name: "TARS review (linux)" };
  const oldRun = { ...ciRun("pull_request"), name: "Review", check_suite_id: matrix.check_suite.id };
  const newRun = { ...oldRun, id: oldRun.id + 1, check_suite_id: fresh.check_suite.id };
  const rerun = await watch([{ ...after, checkRuns: [stale, fresh], runs: [oldRun, newRun] }], { config });
  assert.equal(rerun.code, 0, rerun.out);
  for (const stillBlocking of [
    { ...after, checkRuns: [stale] },
    { ...after, checkRuns: [stale, { ...fresh, id: stale.id - 1 }] },
    { ...after, checkRuns: [check(oldName, "failure"), fresh] },
    { ...after, branch: { protection: { required_status_checks: { contexts: [oldName] } } } },
    { ...after, checkRuns: [{ ...matrix, app: { slug: "unrelated" } }, fresh] },
    {
      ...after,
      checkRuns: [matrix, fresh],
      runs: [oldRun, { ...newRun, name: "Other", path: ".github/workflows/other.yml" }],
    },
    { ...after, checkRuns: [matrix, { ...fresh, check_suite: matrix.check_suite }], runs: [oldRun] },
  ]) {
    const blocked = await watch([stillBlocking], { config });
    assert.equal(blocked.code, 4, blocked.out);
  }
});

await test("check reviewers cap a missing or stuck check without waiving GitHub-required checks", async () => {
  const name = "TARS review";
  const rule = { name, check: name, timeoutSeconds: 45 };
  const config = { "*": { reviewers: [rule] } };
  /** @param {string[]} contexts */
  const branchRequiring = (...contexts) => ({ protection: { required_status_checks: { contexts } } });
  const absent = { pullRequest: open(), branch: branchRequiring(name), checkRuns: [check("lint", "success")] };
  const running = { ...absent, checkRuns: [...absent.checkRuns, check(name, null)] };
  const args = ["--interval", "400", "--timeout", "800"];
  /** @type {[string, typeof absent][]} */
  const snapshots = [
    ["not started", absent],
    ["running", running],
  ];
  for (const [pendingReason, snapshot] of snapshots) {
    const watched = await watch([snapshot], { config, args });
    assert.equal(watched.code, 9, watched.out);
    assert.match(
      verdict(watched)[0],
      new RegExp(
        `^UNKNOWN: TARS review: no review on abe04d4 after 45 s \\(timeout 45 s; ${pendingReason} on abe04d4\\)$`,
      ),
    );
    assert.equal(watched.sleeps.length, 1);
    assert.ok(
      defined(watched.sleeps[0]) > 44_000 && defined(watched.sleeps[0]) <= 45_000,
      JSON.stringify(watched.sleeps),
    );
    if (pendingReason === "not started") {
      assert.ok(watched.lines.includes(`expected checks: not registered: 1 required check not reported (${name})`));
    }

    const buildWaiting = {
      ...snapshot,
      branch: branchRequiring(name, "build"),
      checkRuns: [...snapshot.checkRuns, ...(pendingReason === "running" ? [check("build", null)] : [])],
    };
    const buildDone = { ...buildWaiting, checkRuns: [...snapshot.checkRuns, check("build", "success")] };
    const waitedForBuild = await watch([buildWaiting, buildDone], { config, args });
    assert.equal(waitedForBuild.code, 9, waitedForBuild.out);
    assert.match(verdict(waitedForBuild)[0], /after 400 s \(timeout 45 s;/);
    assert.deepEqual(waitedForBuild.sleeps, [400_000]);
  }

  const withoutProtection = { ...absent, branch: undefined };
  const draft = await watch([{ ...withoutProtection, pullRequest: open({ isDraft: true }) }], { config, args });
  assert.equal(draft.code, 6, draft.out);
  assert.deepEqual(draft.sleeps, []);
  const untimed = await watch([withoutProtection], {
    config: { "*": { reviewers: [{ name, check: name }] } },
    args: ["--timeout", "60"],
  });
  assert.equal(untimed.code, 5, untimed.out);
  assert.match(verdict(untimed)[0], /timed out after 60 s; waiting for: TARS review: not started/);
});

await test("Greptile's excluded-author notice satisfies review and does not block pr-threads", async () => {
  const author = { __typename: "Bot", login: "greptile-apps[bot]" };
  const exclude = "<!-- greptile-status -->\nPR author is in the excluded authors list.";
  const state = {
    pullRequest: open({ author: { __typename: "Bot", login: "dependabot[bot]" } }),
    checkRuns: [check("Review bot", "success")],
    comments: [{ user: { login: author.login }, updated_at: "2026-11-24T12:00:00Z", body: exclude }],
    issueComments: [
      { id: "IC_notice", author, body: exclude, updatedAt: "2026-11-24T12:00:00Z" },
      {
        id: "IC_status",
        author,
        body: "<!-- greptile-status -->\n**medium**: Review status summary",
        updatedAt: "2026-11-24T11:59:00Z",
      },
    ],
  };
  const skipped = await watch([state], { repo: "acme/app", args: ["--once", "--json"] });
  assert.equal(skipped.code, 0, skipped.out);
  const payload = parseObject(skipped.out);
  assert.deepEqual(objects(payload.reviewers)[0], {
    name: "Greptile",
    state: "passed",
    text: "skipped (excluded author)",
  });
  assert.deepEqual(payload.unaddressedComments, []);
  const listed = await runThreads([state], { args: ["418", "--repo", "acme/app", "--json"] });
  assert.equal(listed.code, 0, listed.err);
  assert.equal(parseObject(listed.out).unaddressedCommentCount, 0);

  const wrongAuthor = await watch(
    [
      {
        ...state,
        comments: [{ ...defined(state.comments[0]), user: { login: "another[bot]" } }],
        issueComments: [
          {
            ...defined(state.issueComments[0]),
            author: { ...defined(state.issueComments[0]).author, login: "another[bot]" },
          },
        ],
      },
    ],
    { repo: "acme/app" },
  );
  assert.equal(wrongAuthor.code, 5, wrongAuthor.out);
  assert.match(verdict(wrongAuthor)[0], /Greptile: no review found$/);
});

await test("a newer Greptile status supersedes the old score, but quoted status markers do not hide findings", async () => {
  const author = { __typename: "Bot", login: "greptile-apps[bot]" };
  const state = {
    pullRequest: open({ author: { login: "contributor" } }),
    checkRuns: [check("Review bot", "success")],
    comments: [
      {
        user: { login: author.login },
        updated_at: "2026-11-24T12:00:00Z",
        body: `Confidence Score: 5/5\n/commit/${HEAD}`,
      },
      {
        user: { login: author.login },
        updated_at: "2026-11-24T12:01:00Z",
        body: " \n<!-- GREPTILE-status-->\nReview in progress.",
      },
    ],
  };
  const waiting = await watch([state], { repo: "acme/app" });
  assert.equal(waiting.code, 5, waiting.out);
  assert.match(verdict(waiting)[0], /Greptile: review in progress$/);

  /** @type {[typeof author, string][]} */
  const findings = [
    [
      { __typename: "Bot", login: "another[bot]" },
      "<!-- greptile-status -->\n**blocks · high**: The status marker is quoted above.",
    ],
    [author, "**blocks · high**: This finding quotes `<!-- greptile-status -->`."],
  ];
  for (const [findingAuthor, body] of findings) {
    const blocked = await watch([{ ...state, issueComments: [{ id: "IC_finding", author: findingAuthor, body }] }], {
      repo: "acme/app",
    });
    assert.equal(blocked.code, 3, blocked.out);
    assert.match(verdict(blocked)[0], /unaddressed PR comment/);
  }
});

await test("silent text-based reviewers (Greptile) enforce the 600s per-head stall cap without aborting CI early or breaking --once", async () => {
  /** @param {string} sha */
  const greptileOn = (sha, score = "5/5") => ({
    user: { login: "greptile-apps[bot]" },
    updated_at: "2026-11-10T16:30:56Z",
    body: `Confidence Score: ${score} (https://github.com/acme/app/commit/${sha})`,
  });
  const ciPending = {
    pullRequest: open({ url: "https://github.com/acme/app/pull/3481" }),
    checkRuns: [check("Review bot", "success"), check("Depot CI / verify", null, 5001, "in_progress")],
  };
  const ciGreenNoGreptile = {
    pullRequest: open({ url: "https://github.com/acme/app/pull/3481" }),
    checkRuns: [check("Review bot", "success"), check("Depot CI / verify", "success")],
    comments: [],
  };
  const ciGreenStaleGreptile = {
    ...ciGreenNoGreptile,
    comments: [greptileOn(OLD, "5/5")],
  };
  const ciGreenSignedGreptile = {
    ...ciGreenNoGreptile,
    comments: [greptileOn(HEAD, "5/5")],
  };

  // Test 8: --once (and --once --json) on a brand-new commit (elapsedOnHead === 0) stays pending (exit 5), never UNKNOWN.
  const onceFresh = await watch([ciGreenNoGreptile], { repo: "acme/app", args: ["--once"] });
  assert.equal(onceFresh.code, 5, onceFresh.out);
  assert.equal(onceFresh.lines[0], "BLOCKED: not ready; waiting for: Greptile: no review found");

  const onceFreshJson = parseObject(
    (await watch([ciGreenStaleGreptile], { repo: "acme/app", args: ["--once", "--json"] })).out,
  );
  assert.equal(onceFreshJson.exitCode, 5);
  assert.equal(onceFreshJson.kind, "blocked");
  const greptile = defined(objects(onceFreshJson.reviewers).find((r) => r.name === "Greptile"));
  assert.equal(greptile.state, "pending");
  assert.equal(greptile.timeoutSeconds, 600);

  // Test 3: Greptile signing off within 600s (at poll 5 = 240s) -> READY (exit 0).
  const signedWithinCap = await watch(
    [ciPending, ciGreenNoGreptile, ciGreenNoGreptile, ciGreenNoGreptile, ciGreenSignedGreptile],
    { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
  );
  assert.equal(signedWithinCap.code, 0, signedWithinCap.out);
  assert.equal(verdict(signedWithinCap)[0], "READY");
  assert.equal(signedWithinCap.sleeps.length, 4);

  // Test 4 & Test 7a: CI green at 3 min (poll 4 = 180s) + Greptile stall ("5/5 on <olderSha>, not on this commit")
  // -> exits at 600s (not 3600s!) with UNKNOWN (exit 9), and logs a 300s heartbeat while waiting unchanged.
  const wallStart = performance.now();
  const ciGreenAt3MinStale = await watch(
    [
      { ...ciPending, comments: [greptileOn(OLD, "5/5")] }, // 0s
      { ...ciPending, comments: [greptileOn(OLD, "5/5")] }, // 60s
      { ...ciPending, comments: [greptileOn(OLD, "5/5")] }, // 120s
      ciGreenStaleGreptile, // 180s onward (repeats)
    ],
    { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
  );
  const wallSeconds = (performance.now() - wallStart) / 1000;
  assert.equal(ciGreenAt3MinStale.code, 9, ciGreenAt3MinStale.out);
  const totalSimulatedSeconds = ciGreenAt3MinStale.sleeps.reduce((sum, ms) => sum + ms, 0) / 1000;
  assert.ok(
    totalSimulatedSeconds + wallSeconds >= 600 && totalSimulatedSeconds <= 601,
    `expected ~600s wait (sleeps=${totalSimulatedSeconds}s, wall=${wallSeconds}s)`,
  );
  assert.match(
    verdict(ciGreenAt3MinStale)[0],
    /^UNKNOWN: Greptile: no review on abe04d4 after 60\d s \(timeout 600 s; 5\/5 on 11a9aa0, not on this commit\)$/,
  );
  // Waiting text stopped changing at 180s; 300s later (480s) a heartbeat pulse was logged.
  assert.ok(
    ciGreenAt3MinStale.lines.some((line) =>
      /waiting on abe04d4: Greptile: 5\/5 on 11a9aa0, not on this commit \(\d+ s elapsed\)$/.test(line),
    ),
    `expected 300s heartbeat line in:\n${ciGreenAt3MinStale.out}`,
  );

  // Test 7b: "no review found" stall state also exits 9 at 600s with UNKNOWN.
  const noReviewStall = await watch([ciGreenNoGreptile], {
    repo: "acme/app",
    args: ["--interval", "60", "--timeout", "3600"],
  });
  assert.equal(noReviewStall.code, 9, noReviewStall.out);
  assert.match(
    verdict(noReviewStall)[0],
    /^UNKNOWN: Greptile: no review on abe04d4 after 60\d s \(timeout 600 s; no review found\)$/,
  );

  // Test 5: CI green at 12 min (poll 13 = 720s) + Greptile stall -> does NOT abort at 10 min while CI is pending;
  // exits immediately on poll 13 (12 sleeps = ~720s) with 0s extra delay once CI settles.
  const ciGreenAt12Min = await watch([...Array.from({ length: 12 }, () => ciPending), ciGreenNoGreptile], {
    repo: "acme/app",
    args: ["--interval", "60", "--timeout", "3600"],
  });
  assert.equal(ciGreenAt12Min.code, 9, ciGreenAt12Min.out);
  assert.equal(ciGreenAt12Min.sleeps.length, 12);
  assert.match(
    verdict(ciGreenAt12Min)[0],
    /^UNKNOWN: Greptile: no review on abe04d4 after 72\d s \(timeout 600 s; no review found\)$/,
  );

  // Test 6: Head SHA advancing mid-watch (at 8 min = poll 9, OLD -> HEAD) resets headFirstSeenAt,
  // giving the new head a full fresh 600s window instead of expiring 2 min later at 600s total.
  const oldNoGreptile = {
    pullRequest: open({ url: "https://github.com/acme/app/pull/3481", headRefOid: OLD }),
    checkRuns: [check("Review bot", "success"), check("Depot CI / verify", "success")],
    comments: [],
  };
  const headResetThenPass = await watch(
    [
      ...Array.from({ length: 8 }, () => oldNoGreptile), // 0s..420s on OLD (8 polls = 480s before poll 9)
      ...Array.from({ length: 4 }, () => ciGreenNoGreptile), // 480s..660s on HEAD (only 0s..180s on HEAD!)
      ciGreenSignedGreptile, // 720s total (240s on HEAD < 600s cap) -> READY!
    ],
    { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
  );
  assert.equal(headResetThenPass.code, 0, headResetThenPass.out);
  assert.equal(verdict(headResetThenPass)[0], "READY");
  assert.equal(
    verdict(headResetThenPass)[2],
    `commit: ${HEAD} (head moved during this watch; it started on ${OLD.slice(0, 7)})`,
  );

  // Actionable blockers (threads, failing checks, conflicts) still take precedence over a timed-out text reviewer.
  const threadAfterStall = await watch(
    [
      ...Array.from({ length: 10 }, () => ciPending),
      { ...ciGreenNoGreptile, threads: [thread("src/a.ts", 10, "Fix leak")] },
    ],
    { repo: "acme/app", args: ["--interval", "60", "--timeout", "3600"] },
  );
  assert.equal(threadAfterStall.code, 3, threadAfterStall.out);
  assert.equal(verdict(threadAfterStall)[0], "BLOCKED: 1 unresolved review thread");
});

await test("optionalChecks settles named advisory checks on stacked branches and mergeQueueEntry tracks merge-queue outcomes", async () => {
  const QUEUE_SHA = "4bb79d38ac92ef62b2d35f24b8a1ec284941db97";
  const altoConfig = {
    "*": { gh: "gh-work" },
    "workos/alto": {
      mergeWithoutApproval: true,
      optionalChecks: ["TARS verification task"],
      reviewers: [{ name: "TARS review", check: "TARS review" }],
    },
  };
  const stackedPr = open({ url: "https://github.com/workos/alto/pull/3482", baseRefName: "stacked-feature" });

  // 1. optionalChecks ignores pending "TARS verification task" even when GitHub declares 0 required checks on stacked branch.
  const stackedReady = await watch(
    [
      {
        pullRequest: stackedPr,
        rules: [],
        checkRuns: [
          check("Depot CI / verify", "success"),
          check("TARS review (stacked-feature)", "success"),
          check("TARS verification task", null, 7001, "in_progress"),
        ],
      },
    ],
    { repo: "workos/alto", config: altoConfig, args: ["--once"] },
  );
  assert.equal(stackedReady.code, 0, stackedReady.out);
  assert.ok(stackedReady.lines.includes("  optional (ignored): TARS verification task (in_progress)"));

  // Explicit failure of an optionalCheck still blocks with exit 4.
  const stackedOptFailed = await watch(
    [
      {
        pullRequest: stackedPr,
        rules: [],
        checkRuns: [
          check("Depot CI / verify", "success"),
          check("TARS review (stacked-feature)", "success"),
          check("TARS verification task", "failure", 7002),
        ],
      },
    ],
    { repo: "workos/alto", config: altoConfig, args: ["--once"] },
  );
  assert.equal(stackedOptFailed.code, 4, stackedOptFailed.out);

  // 2. Merge queue: waits while AWAITING_CHECKS, then exits 0 (MERGED) when GitHub merges it.
  const inQueue = {
    pullRequest: open({
      url: "https://github.com/workos/alto/pull/3482",
      mergeQueueEntry: { id: "MQE_1", state: "AWAITING_CHECKS", position: 1, headCommit: { oid: QUEUE_SHA } },
    }),
    checkRuns: [check("Depot CI / verify", "success"), check("TARS review", "success")],
  };
  const merged = {
    pullRequest: open({
      url: "https://github.com/workos/alto/pull/3482",
      state: "MERGED",
      mergedAt: "2026-12-03T20:45:00Z",
      mergeCommit: { oid: QUEUE_SHA },
    }),
  };
  const queueLanded = await watch([inQueue, merged], {
    repo: "workos/alto",
    config: altoConfig,
    args: ["--interval", "60"],
  });
  assert.equal(queueLanded.code, 0, queueLanded.out);
  assert.match(queueLanded.lines[0], /waiting on abe04d4: merge queue \(#1, AWAITING_CHECKS on 4bb79d3\)$/);
  assert.equal(verdict(queueLanded)[0], "MERGED");

  // 3. Merge queue ejection on same head surfaces failed queue-commit checks instead of falsely returning READY.
  const ejectedWithQueueFailure = {
    pullRequest: open({ url: "https://github.com/workos/alto/pull/3482", mergeQueueEntry: null }),
    queueHead: QUEUE_SHA,
    checkRuns: [check("Depot CI / verify", "success"), check("TARS review", "success")],
    queueCheckRuns: [check("Depot CI / local-stack", "failure", 7010)],
  };
  const ejected = await watch([inQueue, ejectedWithQueueFailure], {
    repo: "workos/alto",
    config: altoConfig,
    args: ["--interval", "60"],
  });
  assert.equal(ejected.code, 4, ejected.out);
  assert.equal(verdict(ejected)[0], "BLOCKED: ejected from merge queue: 1 check failed on queue commit 4bb79d3");
  assert.ok(verdict(ejected).some((line) => line.includes("failed: [merge queue] Depot CI / local-stack (failure)")));

  // 4. Transient 502 reading the queue commit retries instead of silently collapsing exit 4 into exit 6;
  //    an explicit 404 (GC'd queue commit) still settles cleanly as exit 6.
  const transientQueue502 = {
    ...ejectedWithQueueFailure,
    fail: { endpoint: `/commits/${QUEUE_SHA}/check-runs`, status: 502, stderr: "gh: HTTP 502: Bad Gateway" },
  };
  const retriedEjection = await watch([inQueue, transientQueue502, ejectedWithQueueFailure], {
    repo: "workos/alto",
    config: altoConfig,
    args: ["--interval", "60"],
  });
  assert.equal(retriedEjection.code, 4, retriedEjection.out);
  assert.match(retriedEjection.out, /retry 1\/5:.*HTTP 502/);
  assert.equal(
    verdict(retriedEjection)[0],
    "BLOCKED: ejected from merge queue: 1 check failed on queue commit 4bb79d3",
  );

  const missingQueueCommit = {
    ...ejectedWithQueueFailure,
    fail: {
      endpoint: `/commits/${QUEUE_SHA}/check-runs`,
      status: 404,
      body: { message: "No commit found" },
      stderr: "gh: HTTP 404",
    },
  };
  const missingEjection = await watch([inQueue, missingQueueCommit], {
    repo: "workos/alto",
    config: altoConfig,
    args: ["--interval", "60"],
  });
  assert.equal(missingEjection.code, 6, missingEjection.out);
  assert.equal(verdict(missingEjection)[0], "BLOCKED: ejected from merge queue before merging (queue commit 4bb79d3)");
});

await test("--sha HEAD resolves once from the invoking git worktree and preserves remote-only usage", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-sha-head-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  /**
   * @param {string} cwd
   * @param {string[]} args
   */
  const git = (cwd, args) => {
    const res = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", `core.hooksPath=${devNull}`, ...args], {
      cwd,
      encoding: "utf8",
      env: gitEnv,
    });
    assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
    return res.stdout.trim();
  };

  const repoDir = join(temp, "repo");
  const nonGitDir = join(temp, "no-git");
  mkdirSync(nonGitDir);
  git(temp, ["init", repoDir]);
  git(repoDir, ["commit", "--allow-empty", "--no-gpg-sign", "--no-verify", "-m", "init"]);
  const localHead = git(repoDir, ["rev-parse", "HEAD"]);

  const stale = { pullRequest: open({ headRefOid: OLD }) };
  const landed = { pullRequest: open({ headRefOid: localHead }), checkRuns: reviewersPassed() };
  const watched = await watch([stale, landed], { args: ["--sha", "HEAD"], subprocess: true, cwd: repoDir });
  assert.equal(watched.code, 0, watched.out + watched.err);
  assert.equal(verdict(watched)[0], "READY");
  assert.equal(verdict(watched)[2], `commit: ${localHead} (head did not move during this watch)`);

  const onceJson = await watch([stale], {
    args: ["--sha", "HEAD", "--once", "--json"],
    subprocess: true,
    cwd: repoDir,
  });
  assert.equal(onceJson.code, 5, onceJson.out + onceJson.err);
  assert.equal(parseObject(onceJson.out).expectedHead, localHead);

  const outside = await watch([landed], { args: ["--sha", "HEAD", "--once"], subprocess: true, cwd: nonGitDir });
  assert.equal(outside.code, 64, outside.out + outside.err);
  assert.match(outside.err, /cannot resolve --sha HEAD/);

  assert.equal((await watch([landed], { args: ["--sha", "head", "--once"], subprocess: true, cwd: repoDir })).code, 64);
  assert.equal(
    (await watch([landed], { args: ["--sha", localHead.slice(0, 7), "--once"], subprocess: true, cwd: nonGitDir }))
      .code,
    0,
  );
  assert.equal((await watch([landed], { args: ["--once"], subprocess: true, cwd: nonGitDir })).code, 0);
});

await test("legacy full --sha sharing short prefix with unchanged head fails fast on poll 2 when absent on GitHub", async () => {
  const synthetic = `${HEAD.slice(0, 10)}${"0".repeat(30)}`;
  const actual = { pullRequest: open(), checkRuns: reviewersPassed() };
  /** @param {{calls: CliCall[]}} res */
  const objectCalls = (res) =>
    res.calls.filter((c) => c.argv[1] === "graphql" && c.argv.some((a) => a.includes("object(oid:$oid)")));

  // Absent commit on poll 2 -> immediate exit 5 with actionable IDs (never waits 3600s).
  const absent = await watch([actual, actual], { args: ["--sha", synthetic, "--timeout", "3600"] });
  assert.equal(absent.code, 5, absent.out);
  assert.equal(absent.sleeps.length, 1);
  assert.equal(objectCalls(absent).length, 1);
  assert.equal(
    verdict(absent)[0],
    `BLOCKED: --sha ${synthetic} does not exist on GitHub; PR head is ${HEAD} (pass --sha HEAD or a git-provided commit ID)`,
  );

  // --once preserves normal waiting verdict with zero object(oid) queries.
  const onceRes = await watch([actual], { args: ["--sha", synthetic, "--once"] });
  assert.equal(onceRes.code, 5, onceRes.out);
  assert.equal(objectCalls(onceRes).length, 0);
  assert.equal(onceRes.lines[0], `BLOCKED: not ready; waiting for: the head to reach ${synthetic}: now ${HEAD}`);

  // Real collision where commit exists on GitHub keeps waiting and checks existence at most once.
  const collision = {
    pullRequest: open({ headRefOid: `${HEAD.slice(0, -1)}0` }),
    commitObjects: { [HEAD]: { oid: HEAD } },
  };
  const realCollision = await watch([collision, collision, collision, actual], {
    args: ["--sha", HEAD, "--timeout", "3600"],
  });
  assert.equal(realCollision.code, 0, realCollision.out);
  assert.equal(objectCalls(realCollision).length, 1);

  // Unrelated mismatch and superseded head make zero object(oid) queries.
  const unrelated = await watch([{ pullRequest: open({ headRefOid: OLD }) }], {
    args: ["--sha", HEAD, "--interval", "0.05", "--timeout", "0.3"],
  });
  assert.equal(unrelated.code, 5);
  assert.equal(objectCalls(unrelated).length, 0);
  const superseded = await watch(
    [
      actual,
      { pullRequest: open({ headRefOid: "288112b999999999999999999999999999999999" }), checkRuns: reviewersPassed() },
    ],
    {
      args: ["--sha", synthetic, "--timeout", "3600"],
    },
  );
  assert.equal(superseded.code, 0, superseded.out);
  assert.equal(objectCalls(superseded).length, 0);

  // Error handling preserved: transient 502 retries; non-retryable GraphQL error exits 7.
  const retried = await watch(
    [actual, { ...actual, fail: { query: "object(oid:$oid)", status: 502, stderr: "gh: HTTP 502" } }, actual],
    {
      args: ["--sha", synthetic, "--timeout", "3600"],
    },
  );
  assert.equal(retried.code, 5, retried.out);
  assert.equal(objectCalls(retried).length, 2);
  const forbidden = await watch(
    [
      actual,
      {
        ...actual,
        fail: {
          query: "object(oid:$oid)",
          status: 200,
          body: { errors: [{ type: "FORBIDDEN", message: "Forbidden" }] },
          stderr: "gh: Forbidden",
        },
      },
    ],
    { args: ["--sha", synthetic, "--timeout", "3600"] },
  );
  assert.equal(forbidden.code, 7, forbidden.out);
});
