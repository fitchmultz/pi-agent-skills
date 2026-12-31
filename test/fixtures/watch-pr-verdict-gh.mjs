// Offline GitHub CLI for the watch-pr verdict tests. It answers the watcher's
// `gh api` reads from WATCH_PR_SCENARIO, with polls shared or keyed by CLI name.
// Each pull request query starts that client's next poll; the last state repeats.
// `{ fail: { stderr, body?, status?, headers? } }` makes calls exit 1 as `gh api` does.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

/** @typedef {Record<string, unknown>} JsonObject */

/** @param {unknown} value
 * @returns {value is JsonObject}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function record(value) {
  assert.ok(isRecord(value));
  return value;
}

/** @param {unknown} value
 * @returns {readonly unknown[]}
 */
function array(value) {
  assert.ok(Array.isArray(value));
  return value;
}

/** @param {unknown} value */
function string(value) {
  assert.ok(typeof value === "string");
  return value;
}

/** @param {unknown} value */
function shaText(value) {
  assert.ok(value === undefined || typeof value === "string");
  return String(value);
}

/** @param {string} path
 * @param {string} query
 * @param {JsonObject} failure
 */
function matchesFailure(path, query, { endpoint, query: expectedQuery }) {
  return (
    (endpoint === undefined || path.includes(string(endpoint))) &&
    (expectedQuery === undefined || query.includes(string(expectedQuery)))
  );
}

/** @param {JsonObject} state */
function readIssueComments(state) {
  const { issueComments, comments = [] } = state;
  return (
    issueComments ??
    array(comments).map((value, index) => {
      const { id, databaseId, author, user, body, html_url, url, createdAt, updatedAt, updated_at, isMinimized } =
        record(value);
      const { login } = record(user ?? {});
      return {
        id: id ?? `IC_fixture_${index}`,
        fullDatabaseId: databaseId,
        author:
          author ??
          (typeof login === "string" && login !== ""
            ? { __typename: /\[bot\]$/i.test(login) ? "Bot" : "User", login }
            : null),
        body,
        url: html_url ?? url ?? null,
        createdAt: createdAt ?? updated_at ?? null,
        updatedAt: updatedAt ?? updated_at ?? createdAt ?? null,
        isMinimized: Boolean(isMinimized),
      };
    })
  );
}

/** @param {JsonObject} pr */
function baseHead({ baseRef }) {
  const { target } = record(baseRef ?? {});
  return record(target ?? {})["oid"];
}

/** @param {JsonObject} state
 * @param {unknown} node
 * @param {unknown} [defaultHead]
 */
function pullRequest(state, node, defaultHead = state["defaultHead"] ?? baseHead(record(state["pullRequest"] ?? {}))) {
  return { data: { repository: { defaultBranchRef: { target: { oid: defaultHead } }, pullRequest: node } } };
}

/** @param {JsonObject} state
 * @param {string} query
 */
function withThreads(state, query) {
  const { pullRequest: pr = {}, missingHeadRef, issueCommentsHasPreviousPage, threads = [] } = state;
  const missing = Boolean(missingHeadRef) && query.includes("compare(");
  const response = pullRequest(state, {
    ...record(pr),
    commits: { nodes: array(state["commits"] ?? []).map((oid) => ({ commit: { oid } })) },
    timelineItems: { nodes: state["forcePushes"] ?? [] },
    ...(missing ? { baseRef: { compare: null } } : {}),
    comments: {
      pageInfo: { hasPreviousPage: Boolean(issueCommentsHasPreviousPage) },
      nodes: readIssueComments(state),
    },
    reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads },
  });
  return missing
    ? {
        ...response,
        errors: [
          {
            type: "NOT_FOUND",
            path: ["repository", "pullRequest", "baseRef", "compare"],
            message: "GitHub could not find the requested resource",
          },
        ],
      }
    : response;
}

/** @typedef {(name: string) => string} Field */

/** @param {JsonObject} state
 * @param {Field} field
 */
function workflowTrees(state, field) {
  const { workflowTrees: trees = {}, workflowsByRevision = {}, workflows = {} } = state;
  const oids = record(trees);
  const revisions = record(workflowsByRevision);
  /** @param {string} key */
  const tree = (key) => {
    const sha = string(field(key).split(":")[0]);
    const oid = oids[sha];
    if (oid === null) {
      return null;
    }
    // GitHub lists tree entries in name order.
    const files = record(revisions[sha] ?? workflows);
    const entries = Object.keys(files)
      .sort()
      .map((name) => ({ name, type: "blob", object: { text: files[name] } }));
    return { oid, entries };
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

/** @param {JsonObject} state @param {string} query */
function confirmedPullRequest(state, query) {
  const {
    pullRequest: pr,
    confirmState,
    confirmIsDraft,
    confirmReviewDecision,
    confirmMergeState,
    confirmMerge,
    confirmHead,
    confirmBaseRef,
    confirmBaseHead,
    confirmDefaultHead,
  } = state;
  const {
    state: prState,
    isDraft,
    reviewDecision,
    mergeable,
    mergeStateStatus,
    potentialMergeCommit,
    headRefOid,
    headRefName,
    headRepository,
    baseRefName,
    baseRefOid,
    baseRef,
    mergeQueueEntry,
  } = record(pr);
  const { mergeQueueEntry: confirmedQueue, ...overrides } = record(state["confirmPullRequest"] ?? {});
  return pullRequest(
    state,
    {
      state: confirmState ?? prState,
      isDraft: confirmIsDraft ?? isDraft,
      reviewDecision: confirmReviewDecision === undefined ? reviewDecision : confirmReviewDecision,
      mergeable,
      mergeStateStatus: confirmMergeState ?? mergeStateStatus,
      potentialMergeCommit: confirmMerge ?? potentialMergeCommit,
      headRefOid: confirmHead ?? headRefOid,
      headRefName,
      headRepository,
      baseRefName: confirmBaseRef ?? baseRefName,
      baseRefOid,
      baseRef:
        typeof confirmBaseHead === "string" && confirmBaseHead !== "" ? { target: { oid: confirmBaseHead } } : baseRef,
      ...overrides,
      ...(query.includes("mergeQueueEntry")
        ? { mergeQueueEntry: confirmedQueue === undefined ? mergeQueueEntry : confirmedQueue }
        : {}),
    },
    confirmDefaultHead,
  );
}

/** @param {JsonObject} state
 * @param {string} query
 * @param {Field} field
 * @param {JsonObject | null} input
 * @param {string} log
 */
function threadResponse(state, query, field, input, log) {
  if (query.includes("node(id:$id)")) {
    const id = field("id");
    const priorLookups = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter((line) => {
        const { argv: args } = record(JSON.parse(line));
        const argv = array(args);
        return argv.includes(`id=${id}`) && argv.some((arg) => string(arg).includes("node(id:$id)"));
      }).length;
    const dispositions = record(state["dispositions"])[id];
    const node = dispositions === undefined ? null : (array(dispositions)[priorLookups - 1] ?? null);
    return { data: { node } };
  } else if (query.includes("updatePullRequest")) {
    const variables = record(input?.["variables"]);
    assert.equal(variables["id"], record(state["pullRequest"])["id"], "Expected the PR ID and updated body on stdin");
    return { data: { updatePullRequest: { pullRequest: variables } } };
  } else if (query.includes("{id body url}")) {
    return pullRequest(state, state["pullRequest"]);
  } else if (query.includes("addPullRequestReviewThreadReply")) {
    return {
      data: {
        addPullRequestReviewThreadReply: {
          comment: state["replyComment"] ?? {
            id: "PRRC_reply_1",
            fullDatabaseId: "999001",
            url: "https://github.com/example/repo/pull/418#discussion_r999001",
            createdAt: "2026-11-20T00:00:00Z",
            author: { login: "author" },
            threadId: field("threadId"),
            body: field("body"),
          },
        },
      },
    };
  } else if (query.includes("resolveReviewThread")) {
    return {
      data: {
        resolveReviewThread: {
          thread: { id: field("threadId"), isResolved: state["resolveConfirmed"] ?? true },
        },
      },
    };
  } else if (query.includes("minimizeComment")) {
    return { data: { minimizeComment: { minimizedComment: { isMinimized: state["resolveConfirmed"] ?? true } } } };
  }
  throw new Error("Unexpected GraphQL query");
}

/** @param {JsonObject} state
 * @param {string} query
 * @param {Field} field
 * @param {JsonObject | null} input
 * @param {string} log
 */
function graphqlResponse(state, query, field, input, log) {
  if (query.includes("commits(last:10)") && !query.includes("reviewThreads")) {
    return pullRequest(state, {
      ...record(state["pullRequest"]),
      commits: { nodes: array(state["commits"] ?? []).map((oid) => ({ commit: { oid } })) },
      timelineItems: { nodes: state["forcePushes"] ?? [] },
    });
  }
  if (query.includes("reviewThreads")) {
    return withThreads(state, query);
  } else if (query.includes("comments(first:100")) {
    return pullRequest(state, {
      comments: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: state["allIssueComments"] ?? readIssueComments(state),
      },
    });
  } else if (query.includes("history(first:")) {
    const history = record(state["workflowHistory"] ?? {})[field("tip")];
    const nodes = history === undefined ? undefined : array(history).slice(0, Number(field("count")));
    return { data: { repository: { object: { history: { nodes } } } } };
  } else if (query.includes("pull_request:object(expression")) {
    return workflowTrees(state, field);
  } else if (query.includes("object(expression")) {
    return { data: { repository: { object: state["mergeRef"] ?? null } } };
  } else if (query.includes("object(oid:$oid)")) {
    const commit = record(state["commitObjects"] ?? {})[field("oid")] ?? null;
    return { data: { repository: { object: commit } } };
  } else if (query.includes("headRefOid")) {
    return confirmedPullRequest(state, query);
  }
  return threadResponse(state, query, field, input, log);
}

/** @param {JsonObject} state
 * @param {string} path
 * @param {unknown} queueHead
 */
function otherRestResponse(state, path, queueHead) {
  const queueSha = state["queueHead"] ?? queueHead;
  if (typeof queueSha === "string" && queueSha !== "") {
    if (path.includes(`/commits/${queueSha}/check-runs`)) {
      return { check_runs: state["queueCheckRuns"] ?? [] };
    } else if (path.includes(`/commits/${queueSha}/status`)) {
      return { statuses: state["queueStatuses"] ?? [] };
    } else if (path.includes(`/actions/runs?head_sha=${queueSha}`)) {
      return { workflow_runs: state["queueRuns"] ?? [] };
    }
  }
  if (path.includes("/rules/branches/")) {
    return state["rules"] ?? [];
  } else if (path.includes("/branches/")) {
    return state["branch"] ?? { protection: { enabled: false } };
  } else if (/\/issues\/\d+\/comments/.test(path)) {
    return state["comments"] ?? [];
  } else if (/\/pulls\/\d+\/reviews/.test(path)) {
    return state["reviews"] ?? [];
  } else if (/\/pulls\/\d+\/files/.test(path)) {
    return state["prFiles"] ?? [];
  }
  throw new Error(`Unexpected REST path: ${path}`);
}

/** @param {JsonObject} state
 * @param {string} path
 * @param {boolean} paginate
 * @returns {unknown[]}
 */
function restPages(state, path, paginate) {
  const pr = record(state["pullRequest"]);
  const base = baseHead(pr);
  const sha = shaText(pr["headRefOid"]);
  const { headCommit } = record(pr["mergeQueueEntry"] ?? {});
  const queueSha = state["queueHead"] ?? record(headCommit ?? {})["oid"];
  const prior = priorEvidencePages(state, path, sha, queueSha);
  if (prior !== null) {
    return paginate ? prior : prior.slice(0, 1);
  }
  if (!paginate) {
    return [nonPaginatedRest(state, path, base, sha)];
  }
  if (path.includes(`/commits/${sha}/check-runs`)) {
    return [{ check_runs: state["checkRuns"] ?? [] }];
  } else if (path.includes(`/commits/${sha}/status`)) {
    return [{ statuses: state["statuses"] ?? [] }];
  } else if (path.includes(`/actions/runs?head_sha=${sha}`)) {
    return [{ workflow_runs: state["runs"] ?? [] }];
  } else if (path.endsWith("/actions/workflows?per_page=100")) {
    return array(state["workflowPages"] ?? [[]]).map((workflows) => ({ workflows }));
  }
  return [otherRestResponse(state, path, queueSha)];
}

/** @param {JsonObject} state @param {string} path @param {string} current @param {unknown} queueSha */
function priorEvidencePages(state, path, current, queueSha) {
  const commit = /\/commits\/([^/]+)\/(check-runs|status)\?/.exec(path);
  const run = /\/actions\/runs\?head_sha=([^&]+)/.exec(path);
  const sha = commit?.[1] ?? run?.[1];
  if (sha === undefined || sha === current || sha === queueSha) {
    return null;
  }
  if (run !== null) {
    return [{ workflow_runs: record(state["runsBySha"] ?? {})[sha] ?? [] }];
  }
  if (commit?.[2] === "status") {
    return [{ statuses: record(state["statusesBySha"] ?? {})[sha] ?? [] }];
  }
  const pages = record(state["checkRunPagesBySha"] ?? {})[sha];
  return array(pages ?? [record(state["checkRunsBySha"] ?? {})[sha] ?? []]).map((check_runs) => ({ check_runs }));
}

/** @param {JsonObject} state @param {string} path @param {unknown} base @param {string} sha */
function nonPaginatedRest(state, path, base, sha) {
  if (path.endsWith(`/compare/${shaText(base)}...${sha}?per_page=1`)) {
    return state["comparison"] ?? { base_commit: { sha: base }, behind_by: 0 };
  }
  if (/\/actions\/runs\/\d+$/.test(path)) {
    const id = Number(path.split("/").at(-1));
    return record(state["runDetails"] ?? {})[id] ?? array(state["runs"]).find((value) => record(value)["id"] === id);
  }
  assert.fail(`Unexpected REST read without --paginate: ${path}`);
}

const argv = process.argv.slice(2);
if (argv[0] === "auth" && argv[1] === "token") {
  // Keep the offline watcher on the CLI fallback path.
  process.exit(1);
}

/** @param {unknown} value
 * @param {number} [status]
 * @param {unknown} [headers]
 */
function print(value, status = 200, headers = {}) {
  if (argv.includes("--include")) {
    process.stdout.write(`HTTP/2.0 ${status} ${status === 200 ? "OK" : "Error"}\n`);
    for (const [name, header] of Object.entries(record(headers))) {
      assert.ok(typeof header === "string" || typeof header === "number");
      process.stdout.write(`${name}: ${header}\r\n`);
    }
    process.stdout.write("\r\n");
  }
  if (value !== undefined) {
    console.log(JSON.stringify(value));
  }
}

/** @param {JsonObject} failure */
function failWith({ stderr, body, status, headers }) {
  assert.ok(status === undefined || typeof status === "number");
  if ((status !== undefined && status !== 0) || Boolean(body)) {
    print(body, status, headers);
  }
  console.error(stderr);
  process.exit(1);
}

const { WATCH_PR_FIXTURE_LOG: log, WATCH_PR_SCENARIO: scenario } = process.env;
assert.ok(log !== undefined && scenario !== undefined);
const input = argv.includes("--input") ? record(JSON.parse(readFileSync(0, "utf8"))) : null;
appendFileSync(
  log,
  `${JSON.stringify({
    program: process.argv[1],
    argv,
    at: Date.now(),
    input,
    env: {
      hasGhToken: "GH_TOKEN" in process.env,
      hasGithubToken: "GITHUB_TOKEN" in process.env,
    },
  })}\n`,
);
assert.ok(
  argv.some((arg, index) => arg === "--jq" && argv[index + 1] === "."),
  "The fixture only supports gh api --jq . output.",
);
const { polls: states, fail } = record(JSON.parse(readFileSync(scenario, "utf8")));
if (fail !== undefined) {
  failWith(record(fail));
}

/** @type {Field} */
const field = (name) => argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
const query = string(input?.["query"] ?? field("query"));
const program = basename(string(process.argv[1]));
const shared = Array.isArray(states);
const counter = `${scenario}.poll${shared ? "" : `.${program}`}`;
let poll = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : -1;
if (query.includes("reviewThreads") || query.includes("commits(last:10)")) {
  poll += 1;
  writeFileSync(counter, String(poll));
}
const polls = shared ? array(states) : array(record(states)[program]);
const state = record(polls[Math.max(0, Math.min(poll, polls.length - 1))] ?? {});
const path = string(argv[1]);
const pollFailure = state["fail"];
if (pollFailure !== undefined) {
  const failure = record(pollFailure);
  if (matchesFailure(path, query, failure)) {
    const { firstPage, firstHeaders } = failure;
    if (firstPage !== undefined) {
      print(firstPage, 200, firstHeaders);
    }
    failWith(failure);
  }
}
assert.equal(argv[0], "api", `Unexpected fixture command: ${JSON.stringify(argv)}`);
if (path === "graphql") {
  print(graphqlResponse(state, query, field, input, log));
} else {
  for (const page of restPages(state, path, argv.includes("--paginate"))) {
    print(page);
  }
}
