// Offline GitHub scenario replay, shared by the in-process harness and the
// fake gh executable. A PR snapshot advances its poll; the last poll repeats.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { isRecord, parseJson } from "../../test-support/source-files.mjs";

/** @import {CliCall, Failure, Headers, IssueComment, JsonObject, Poll, PollScenario} from "../../test-support/watch-pr-verdict-fixtures.mjs" */
/** @typedef {{poll: number, summaryComments?: Record<number, IssueComment[]>}} ReplayProgress */

/** @template T
 * @param {T | undefined} value
 * @returns {T}
 */
export function defined(value) {
  assert.ok(value !== undefined);
  return value;
}

/** @param {unknown} value */
export function object(value) {
  assert.ok(isRecord(value));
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
  return object(parseJson(text));
}

/** @param {string} log
 * @returns {CliCall[]}
 */
export function readCalls(log) {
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
      baseRef: state.confirmBaseHead !== undefined ? { target: { oid: state.confirmBaseHead } } : pr.baseRef,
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
 * @param {() => readonly CliCall[]} getCalls
 * @param {JsonObject | null} input
 * @param {ReplayProgress} progress
 * @param {number} index
 */
function graphqlResponse(state, query, field, getCalls, input, progress, index) {
  if (/viewer\{login\}|addComment\(|updateIssueComment\(/.test(query)) {
    return summaryResponse(state, query, input, progress, index);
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
  return threadResponse(state, query, field, getCalls, input, progress.summaryComments?.[index]);
}

/** @param {Poll} state
 * @param {string} query
 * @param {JsonObject | null} input
 * @param {ReplayProgress} progress
 * @param {number} index
 */
function summaryResponse(state, query, input, progress, index) {
  const summary = defined(state.summary);
  const pr = defined(state.pullRequest);
  const comments = progress.summaryComments?.[index] ?? summary.comments ?? state.comments ?? [];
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
    const savedComments = [...comments.filter((old) => old.id !== id), node];
    // In-process cases inspect the fixture's saved comment to seed a later run.
    summary.comments = savedComments;
    (progress.summaryComments ??= {})[index] = savedComments;
  }
  const saved = summary.confirmed === false ? null : node;
  return {
    data: create ? { addComment: { commentEdge: { node: saved } } } : { updateIssueComment: { issueComment: saved } },
  };
}

/** @param {Poll} state
 * @param {Field} field
 * @param {IssueComment[] | undefined} savedComments
 */
function summaryAtResolve(state, field, savedComments) {
  const replacement = state.summary?.atResolve?.[field("id")];
  if (replacement !== undefined) {
    return replacement;
  }
  return (savedComments ?? state.summary?.comments ?? state.comments)?.find(
    (comment) => comment.id === field("summaryId"),
  );
}

/** @param {Poll} state
 * @param {string} query
 * @param {Field} field
 * @param {() => readonly CliCall[]} getCalls
 * @param {JsonObject | null} input
 * @param {IssueComment[] | undefined} savedComments
 */
function threadResponse(state, query, field, getCalls, input, savedComments) {
  if (query.includes("node(id:$id)")) {
    const id = field("id");
    if (state.dispositionErrors?.[id] !== undefined) {
      return { data: { node: null }, errors: [state.dispositionErrors[id]] };
    }
    const priorLookups = getCalls().filter(
      (call) => call.argv.includes(`id=${id}`) && call.argv.some((arg) => arg.includes("node(id:$id)")),
    ).length;
    const node = state.dispositions?.[id]?.[priorLookups - 1] ?? null;
    if (query.includes("summary:node(id:$summaryId)")) {
      return { data: { node, summary: summaryAtResolve(state, field, savedComments) } };
    }
    return { data: { node } };
  } else if (query.includes("updatePullRequest")) {
    const variables = object(input?.["variables"]);
    assert.equal(variables["id"], state.pullRequest?.id, "Expected the PR ID and updated body on stdin");
    return { data: { updatePullRequest: { pullRequest: variables } } };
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
    return state.runDetails?.[id] ?? state.runs?.find((run) => run.id === id);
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

export const ghExecutables = ["gh", "gh-personal", "gh-work", "gh-other"];

/** @param {PollScenario} polls @param {string} program */
export function pollClient(polls, program) {
  return Array.isArray(polls) ? "" : basename(program);
}

/** @typedef {{
 *   recordCall: (call: CliCall) => void,
 *   getCalls: () => readonly CliCall[],
 *   advanceClock?: (milliseconds: number) => void
 * }} ReplayHooks
 */

/** @param {readonly string[]} argv */
function createResponseWriter(argv) {
  let stdout = "";
  const includeHeaders = argv.includes("--include");
  /** @type {Print} */
  const print = (value, status = 200, headers = {}) => {
    if (includeHeaders) {
      stdout += `HTTP/2.0 ${status} ${status === 200 ? "OK" : "Error"}\n`;
      for (const [name, header] of Object.entries(headers)) {
        stdout += `${name}: ${header}\r\n`;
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
  return { print, failure, finish: () => ({ code: 0, stdout, stderr: "" }) };
}

/** @param {PollScenario} polls
 * @param {string} program
 * @param {string} query
 * @param {ReplayProgress} progress
 */
function selectPollState(polls, program, query, progress) {
  if (query.includes("reviewThreads") || query.includes("commits(last:10)")) {
    progress.poll += 1;
  }
  const states = Array.isArray(polls) ? polls : (polls[basename(program)] ?? []);
  const index = Math.max(0, Math.min(progress.poll, states.length - 1));
  return { index, state: states[index] ?? {} };
}

/** @param {Poll} state
 * @param {string} path
 * @param {readonly string[]} argv
 * @param {Print} print
 */
function respondRest(state, path, argv, print) {
  const etag = state.restEtags?.[path];
  if (etag !== undefined && argv.includes(`If-None-Match: ${etag}`)) {
    print(undefined, 304, { ETag: etag });
    return;
  }
  printRest(state, path, argv.includes("--paginate"), (body, status, headers) =>
    print(body, status, etag === undefined ? headers : { ...headers, ETag: etag }),
  );
}

/**
 * @param {{polls: PollScenario, fail?: Failure}} scenario
 * @param {ReplayProgress} progress
 * @param {ReplayHooks} hooks
 * @param {string} program
 * @param {readonly string[]} argv
 * @param {JsonObject} env
 * @param {string} [stdinText]
 */
export function replayGh(
  { polls, fail },
  progress,
  { recordCall, getCalls, advanceClock },
  program,
  argv,
  env,
  stdinText,
) {
  if (argv[0] === "auth" && argv[1] === "token") {
    return { code: 1, stdout: "", stderr: "" };
  }
  const input = argv.includes("--input") && stdinText !== undefined && stdinText !== "" ? parseObject(stdinText) : null;
  recordCall({
    program,
    argv,
    at: Date.now(),
    input,
    env: { hasGhToken: "GH_TOKEN" in env, hasGithubToken: "GITHUB_TOKEN" in env },
  });
  assert.ok(
    argv.some((arg, index) => arg === "--jq" && argv[index + 1] === "."),
    "The fixture only supports gh api --jq . output.",
  );

  const { print, failure, finish } = createResponseWriter(argv);
  if (fail !== undefined) {
    return failure(fail);
  }
  /** @type {Field} */
  const field = (name) => argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
  const query = stringValue(input?.["query"] ?? field("query"));
  const path = defined(argv[1]);
  const { index, state } = selectPollState(polls, program, query, progress);
  if (state.latency !== undefined && path.includes(state.latency.endpoint)) {
    advanceClock?.(state.latency.milliseconds);
  }
  if (state.fail && shouldFail(path, query, state.fail)) {
    if (state.fail.firstPage !== undefined) {
      print(state.fail.firstPage, 200, state.fail.firstHeaders);
    }
    return failure(state.fail);
  }
  assert.equal(argv[0], "api", `Unexpected fixture command: ${JSON.stringify(argv)}`);
  if (path === "graphql") {
    print(graphqlResponse(state, query, field, getCalls, input, progress, index));
  } else {
    respondRest(state, path, argv, print);
  }
  return finish();
}

/** @param {unknown} value
 * @returns {value is Poll}
 */
function isPoll(value) {
  return isRecord(value);
}

/** @param {unknown} value
 * @returns {value is Failure}
 */
function isFailure(value) {
  return isRecord(value) && typeof value["stderr"] === "string";
}

/** @param {unknown} value
 * @returns {value is IssueComment}
 */
function isIssueComment(value) {
  return isRecord(value) && typeof value["body"] === "string";
}

/** @param {unknown} value
 * @returns {Poll[]}
 */
function parsePollList(value) {
  assert.ok(Array.isArray(value));
  return value.map((item) => {
    assert.ok(isPoll(item));
    return item;
  });
}

/** @param {string} text
 * @returns {{polls: PollScenario, fail?: Failure}}
 */
function parseScenario(text) {
  const data = parseObject(text);
  const rawPolls = data["polls"];
  /** @type {PollScenario} */
  let polls;
  if (Array.isArray(rawPolls)) {
    polls = parsePollList(rawPolls);
  } else {
    /** @type {Record<string, Poll[]>} */
    const byClient = {};
    for (const [client, list] of Object.entries(object(rawPolls))) {
      byClient[client] = parsePollList(list);
    }
    polls = byClient;
  }
  const rawFail = data["fail"];
  if (rawFail === undefined) {
    return { polls };
  }
  assert.ok(isFailure(rawFail));
  return { polls, fail: rawFail };
}

/** @param {string} text
 * @returns {ReplayProgress}
 */
function parseProgress(text) {
  const data = parseObject(text);
  const poll = data["poll"];
  assert.ok(typeof poll === "number");
  const rawComments = data["summaryComments"];
  if (rawComments === undefined) {
    return { poll };
  }
  /** @type {Record<number, IssueComment[]>} */
  const summaryComments = {};
  for (const [key, list] of Object.entries(object(rawComments))) {
    assert.ok(Array.isArray(list));
    summaryComments[Number(key)] = list.map((item) => {
      assert.ok(isIssueComment(item));
      return item;
    });
  }
  return { poll, summaryComments };
}

export function runGhFixture() {
  const argv = process.argv.slice(2);
  if (argv[0] === "auth" && argv[1] === "token") {
    // No real GitHub token lookup in the subprocess.
    process.exitCode = 1;
    return;
  }
  const { WATCH_PR_FIXTURE_LOG: log, WATCH_PR_SCENARIO: scenarioPath } = process.env;
  assert.ok(log !== undefined && scenarioPath !== undefined);
  const scenario = parseScenario(readFileSync(scenarioPath, "utf8"));
  const program = defined(process.argv[1]);
  const progressPath = `${scenarioPath}.poll-${pollClient(scenario.polls, program)}`;
  const previous = existsSync(progressPath) ? readFileSync(progressPath, "utf8") : '{"poll":-1}';
  const progress = parseProgress(previous);
  const result = replayGh(
    scenario,
    progress,
    {
      recordCall: (call) => appendFileSync(log, `${JSON.stringify(call)}\n`),
      getCalls: () => readCalls(log),
    },
    program,
    argv,
    process.env,
    argv.includes("--input") ? readFileSync(0, "utf8") : undefined,
  );
  const next = JSON.stringify(progress);
  if (next !== previous) {
    // Parallel gh reads must see either the previous poll state or the full next one.
    const pending = `${progressPath}.${process.pid}`;
    writeFileSync(pending, next);
    renameSync(pending, progressPath);
  }
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}

if (import.meta.main) {
  runGhFixture();
}
