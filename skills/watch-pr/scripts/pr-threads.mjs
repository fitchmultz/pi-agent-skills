#!/usr/bin/env node
// Lists, replies to, and resolves GitHub pull request review threads using the
// shared watch-pr repository config and gh-client routing.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { QueryError, createGhClient, formatRateLimit } from "./gh-client.mjs";
import { createGitHub } from "./github.mjs";
import {
  ConfigError,
  configPath,
  loadConfig,
  parsePrTarget,
  resolveGitHubCli,
  resolveRepo,
  settingsFor,
} from "./repo-config.mjs";
import {
  prepareSummary,
  summaryAnswer,
  summaryPlan,
  writeSummary,
  summaryDisposition,
  summaryThreadMatches,
} from "./review-summary.mjs";
import { actionableThreads, formatThreadList, nestedRecord, unaddressedIssueComments } from "./threads.mjs";
import { EXIT } from "./verdict.mjs";

/**
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {import("./repo-config.mjs").RepoRef} RepoRef
 * @typedef {import("./repo-config.mjs").RepoSettings} RepoSettings
 * @typedef {import("./review-summary.mjs").Answer} Answer
 * @typedef {import("./review-summary.mjs").SummaryPlan} SummaryPlan
 * @typedef {{
 *   id: string,
 *   inline: boolean,
 *   body: string | undefined,
 *   resolve: boolean | undefined,
 *   expectedLatestCommentId: string | undefined,
 * }} BatchItem
 * @typedef {{ oldText: string, newText: string, all: boolean | undefined }} BodyEdit
 * @typedef {{
 *   pr: PrTarget | null,
 *   repo: RepoRef,
 *   list: boolean,
 *   all: boolean,
 *   json: boolean,
 *   replyId: string | null,
 *   bodyFile: string | null,
 *   resolveId: string | null,
 *   batch: BatchItem[] | null,
 *   edits: BodyEdit[] | null,
 * }} ParsedOptions
 * @typedef {{
 *   item: number,
 *   id: string,
 *   status: string,
 *   reply?: { id: string | null, url: string | null },
 *   summary?: { id: string | null, url: string | null },
 *   resolved?: boolean,
 *   minimized?: boolean,
 *   uncertainAction?: string,
 *   error?: string,
 * }} BatchReceipt
 */

const USAGE = `Usage: pr-threads.mjs [<number|url>] [--repo OWNER/NAME] [--list] [--all] [--json]
       pr-threads.mjs [<number|url>] [--repo OWNER/NAME] --reply <threadId> --body-file <path>
       pr-threads.mjs [<number|url>] [--repo OWNER/NAME] --resolve <threadOrCommentId>
       pr-threads.mjs [<number|url>] [--repo OWNER/NAME] --batch <file|->
       pr-threads.mjs <number|url> [--repo OWNER/NAME] --patch-body <file|->

Lists unresolved PR review threads and unaddressed PR conversation comments, or
replies to / resolves them through the repository's configured GitHub CLI
(watch-pr.json / WATCH_PR_GH).

  <number|url>        pull request number or URL (required for --list; optional for --reply/--resolve
                      when --repo or the origin remote identifies the repository)
  --repo              OWNER/NAME; default: the origin remote (also --owner OWNER --repo NAME)
  --list              list unresolved review threads, resolved threads with new replies, and
                      unaddressed PR comments (default with a PR)
  --all               with --list, include resolved threads and all PR comments as well
  --json              with --list, print structured JSON
  --reply THREAD_ID   post a reply to this inline review thread (requires --body-file)
  --body-file PATH    UTF-8 file containing the reply body (use "-" to read stdin)
  --resolve ID        resolve an inline review thread (PRRT_...) or minimize a PR comment
                      (IC_...) as resolved

  --batch FILE        apply ordered { id, body?, bodyFile?, resolve?, expectedLatestCommentId? }
                      items and print a JSON receipt; use "-" for stdin
  --patch-body FILE   apply ordered { oldText, newText, all? } edits to the PR description;
                      use "-" for stdin

Exit: 0 success, 7 GitHub query failed or a batch item could not be completed,
64 usage, invalid patch, or configuration error.
`;

const REPLY_MUTATION = `mutation($threadId:ID!,$body:String!){
  addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body}){
    comment{id fullDatabaseId url createdAt author{login}}
  }
}`;

const RESOLVE_MUTATION = `mutation($threadId:ID!){
  resolveReviewThread(input:{threadId:$threadId}){
    thread{id isResolved}
  }
}`;

const MINIMIZE_MUTATION = `mutation($subjectId:ID!){
  minimizeComment(input:{subjectId:$subjectId,classifier:RESOLVED}){
    minimizedComment{isMinimized}
  }
}`;

const DISPOSITION_TARGET = `query($id:ID!){
  node(id:$id){
    __typename
    ... on PullRequestReviewThread{
      pullRequest{number repository{nameWithOwner}}
      root:comments(first:1){nodes{id}}
      latest:comments(last:2){nodes{id}}
    }
    ... on IssueComment{pullRequest{number repository{nameWithOwner}}}
  }
}`;
const PR_BODY = `query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){pullRequest(number:$number){id body url}}
}`;
const UPDATE_PR_BODY = `mutation($id:ID!,$body:String!){
  updatePullRequest(input:{pullRequestId:$id,body:$body}){pullRequest{id body}}
}`;

class UsageError extends Error {}
class DispositionRefusal extends Error {}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {string} path
 * @param {string} option
 * @returns {string}
 */
function readText(path, option) {
  try {
    return readFileSync(path === "-" ? 0 : path, "utf8");
  } catch (error) {
    throw new UsageError(`cannot read ${option} "${path}": ${errorMessage(error)}`);
  }
}

/**
 * @param {string} path
 * @returns {string}
 */
function readBodyFile(path) {
  const content = readText(path, "--body-file");
  if (content.trim().length === 0) {
    throw new UsageError("--body-file must not be empty");
  }
  return content;
}

/**
 * @param {string} path
 * @param {string} option
 * @param {string} key
 * @returns {unknown[]}
 */
function readItems(path, option, key) {
  const content = readText(path, option);
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    throw new UsageError(`${option} requires valid JSON: ${errorMessage(error)}`);
  }
  /** @type {unknown} */
  let items = null;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (isRecord(parsed)) {
    items = parsed[key];
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new UsageError(`${option} requires a non-empty array or an object with a "${key}" array`);
  }
  return items;
}

/**
 * @param {unknown} body
 * @param {unknown} bodyFile
 * @param {unknown} expectedLatestCommentId
 * @param {boolean} inline
 * @returns {boolean}
 */
function hasInvalidBatchPayload(body, bodyFile, expectedLatestCommentId, inline) {
  if (body !== undefined && (typeof body !== "string" || body.trim().length === 0 || bodyFile !== undefined)) {
    return true;
  }
  if (bodyFile !== undefined && (typeof bodyFile !== "string" || bodyFile.length === 0 || bodyFile === "-")) {
    return true;
  }
  return (
    expectedLatestCommentId !== undefined &&
    (!inline || typeof expectedLatestCommentId !== "string" || expectedLatestCommentId.length === 0)
  );
}

/**
 * @param {unknown} id
 * @param {unknown} body
 * @param {unknown} bodyFile
 * @param {unknown} resolve
 * @param {unknown} expectedLatestCommentId
 * @returns {boolean}
 */
function isValidBatchItem(id, body, bodyFile, resolve, expectedLatestCommentId) {
  const inline = typeof id === "string" && /^PRRT_[\w-]+$/.test(id);
  const validCommentId = typeof id === "string" && /^IC_[\w-]+$/.test(id);
  if (!inline && !validCommentId) {
    return false;
  }
  const reply = body !== undefined || bodyFile !== undefined;
  if ((!reply && resolve !== true) || (resolve !== undefined && typeof resolve !== "boolean")) {
    return false;
  }
  if (reply && !inline) {
    return false;
  }
  return !hasInvalidBatchPayload(body, bodyFile, expectedLatestCommentId, inline);
}

/**
 * @param {unknown} item
 * @param {number} index
 * @returns {BatchItem}
 */
function parseBatchItem(item, index) {
  const record = isRecord(item) ? item : {};
  const { id, body, bodyFile, resolve, expectedLatestCommentId } = record;
  if (typeof id !== "string" || !isValidBatchItem(id, body, bodyFile, resolve, expectedLatestCommentId)) {
    throw new UsageError(
      `invalid --batch item ${index + 1}: need a PRRT_ or IC_ id and a valid reply or resolve action`,
    );
  }
  let resolvedBody = typeof body === "string" ? body : undefined;
  if (typeof bodyFile === "string") {
    resolvedBody = readBodyFile(bodyFile);
  }
  return {
    id,
    inline: /^PRRT_[\w-]+$/.test(id),
    body: resolvedBody,
    resolve: typeof resolve === "boolean" ? resolve : undefined,
    expectedLatestCommentId: typeof expectedLatestCommentId === "string" ? expectedLatestCommentId : undefined,
  };
}

/**
 * @param {string} path
 * @returns {BatchItem[]}
 */
function readBatch(path) {
  return readItems(path, "--batch", "items").map((item, index) => parseBatchItem(item, index));
}

/**
 * @param {string} path
 * @returns {BodyEdit[]}
 */
function readEdits(path) {
  return readItems(path, "--patch-body", "edits").map((edit, index) => {
    const record = isRecord(edit) ? edit : {};
    const { oldText, newText, all } = record;
    if (
      typeof oldText !== "string" ||
      oldText.length === 0 ||
      typeof newText !== "string" ||
      (all !== undefined && typeof all !== "boolean")
    ) {
      throw new UsageError(
        `invalid --patch-body edit ${index + 1}: need non-empty oldText, string newText, and optional boolean all`,
      );
    }
    return { oldText, newText, all: typeof all === "boolean" ? all : undefined };
  });
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function trimmedString(value) {
  return typeof value === "string" ? value.trim() : undefined;
}

/**
 * @param {string | boolean | undefined} raw
 * @param {string} flag
 * @returns {string | null}
 */
function validateOptionalId(raw, flag) {
  if (raw === undefined) {
    return null;
  }
  const trimmed = trimmedString(raw);
  if (trimmed === undefined || trimmed.length === 0) {
    throw new UsageError(`${flag} requires a non-empty thread ID`);
  }
  return trimmed;
}

/**
 * @param {Record<string, string | boolean | undefined>} values
 * @param {readonly string[]} positionals
 */
function validateParseFlags(values, positionals) {
  if (positionals.length > 1) {
    throw new UsageError("name at most one pull request");
  }
  if (positionals.length > 0 && values["pr"] !== undefined) {
    throw new UsageError("name the pull request once");
  }
  const replyId = validateOptionalId(values["reply"], "--reply");
  const resolveId = validateOptionalId(values["resolve"], "--resolve");
  const bodyFile = values["body-file"];
  if (replyId !== null && (typeof bodyFile !== "string" || bodyFile.length === 0)) {
    throw new UsageError("--reply requires --body-file <path>");
  }
  if (replyId === null && bodyFile !== undefined) {
    throw new UsageError("--body-file can only be used with --reply");
  }
  return { replyId, resolveId };
}

/**
 * @param {readonly string[]} argv
 */
function parseThreadArgs(argv) {
  try {
    return parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        repo: { type: "string" },
        owner: { type: "string" },
        pr: { type: "string" },
        list: { type: "boolean", default: false },
        all: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        reply: { type: "string" },
        "body-file": { type: "string" },
        resolve: { type: "string" },
        batch: { type: "string" },
        "patch-body": { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
}

/**
 * @param {number} groupCount
 * @param {number} singleCount
 * @param {boolean} hasPatch
 * @param {boolean} hasTarget
 */
function assertValidGroupFlags(groupCount, singleCount, hasPatch, hasTarget) {
  if (groupCount > 1 || (groupCount > 0 && singleCount > 0)) {
    throw new UsageError("use --batch or --patch-body on its own");
  }
  if (hasPatch && !hasTarget) {
    throw new UsageError("--patch-body requires a pull request number or URL");
  }
}

/**
 * @param {Record<string, string | boolean | undefined>} values
 * @param {string | null} replyId
 * @param {string | null} resolveId
 * @param {string | undefined} target
 * @returns {boolean}
 */
function validateActionCombo(values, replyId, resolveId, target) {
  const hasBatch = values["batch"] !== undefined;
  const hasPatch = values["patch-body"] !== undefined;
  const hasGroup = hasBatch || hasPatch;
  const hasSingle = replyId !== null || resolveId !== null || values["list"] === true || values["all"] === true;
  assertValidGroupFlags(Number(hasBatch) + Number(hasPatch), Number(hasSingle), hasPatch, target !== undefined);
  const hasMutation = replyId !== null || resolveId !== null || hasGroup;
  const doList = values["list"] === true || (!hasMutation && target !== undefined);
  if (!doList && !hasMutation) {
    throw new UsageError("specify a pull request or an action: --reply, --resolve, --batch, or --patch-body");
  }
  if (doList && target === undefined) {
    throw new UsageError("--list requires a pull request number or URL");
  }
  return doList;
}

/**
 * @param {readonly string[]} argv
 * @returns {Promise<ParsedOptions | null>}
 */
async function parse(argv) {
  const { values, positionals } = parseThreadArgs(argv);
  if (values.help) {
    return null;
  }
  const { replyId, resolveId } = validateParseFlags(values, positionals);
  const target = positionals[0] ?? values.pr;
  const doList = validateActionCombo(values, replyId, resolveId, target);
  const resolved =
    target !== undefined ? await parsePrTarget(target, { owner: values.owner, repo: values.repo }) : null;
  if (resolved?.error !== undefined) {
    throw new UsageError(resolved.error);
  }
  const pr = resolved?.pr ?? null;
  const repoTarget = pr ?? (await resolveRepo({ owner: values.owner, repo: values.repo }));
  if (!repoTarget) {
    throw new UsageError("name the repository: --repo OWNER/NAME");
  }
  return {
    pr,
    repo: { owner: repoTarget.owner, repo: repoTarget.repo },
    list: doList,
    all: values.all,
    json: values.json,
    replyId,
    bodyFile: values["body-file"] ?? null,
    resolveId,
    batch: values.batch === undefined ? null : readBatch(values.batch),
    edits: values["patch-body"] === undefined ? null : readEdits(values["patch-body"]),
  };
}

/**
 * Posts a reply to one review thread via GraphQL.
 * @param {GhClient} client
 * @param {string} threadId
 * @param {string} body
 * @returns {Promise<{ id: string | null, url: string | null }>}
 */
async function replyToThread(client, threadId, body) {
  const result = await client.graphql(REPLY_MUTATION, { threadId, body }, { cliOnly: true });
  const comment = nestedRecord(result, ["data", "addPullRequestReviewThreadReply", "comment"]);
  if (!comment) {
    throw new QueryError(`GitHub returned no comment when replying to thread ${threadId}`);
  }
  return {
    id: typeof comment["id"] === "string" ? comment["id"] : null,
    url: typeof comment["url"] === "string" ? comment["url"] : null,
  };
}

/**
 * Marks one review thread resolved or minimizes a PR comment as RESOLVED.
 * @param {GhClient} client
 * @param {string} targetId
 * @param {boolean} inline
 * @returns {Promise<Record<string, unknown>>}
 */
async function resolveThread(client, targetId, inline) {
  if (!inline) {
    const result = await client.graphql(MINIMIZE_MUTATION, { subjectId: targetId }, { cliOnly: true });
    const comment = nestedRecord(result, ["data", "minimizeComment", "minimizedComment"]);
    if (comment?.["isMinimized"] !== true) {
      throw new QueryError(`GitHub did not confirm minimizing comment ${targetId}`);
    }
    return comment;
  }
  const result = await client.graphql(RESOLVE_MUTATION, { threadId: targetId }, { cliOnly: true });
  const thread = nestedRecord(result, ["data", "resolveReviewThread", "thread"]);
  if (thread?.["id"] !== targetId || thread["isResolved"] !== true) {
    throw new QueryError(`GitHub did not confirm resolution of thread ${targetId}`);
  }
  return thread;
}

/**
 * @param {string} original
 * @param {readonly BodyEdit[]} edits
 * @returns {string}
 */
function applyBodyEdits(original, edits) {
  let body = original;
  for (const [index, { oldText, newText, all }] of edits.entries()) {
    const first = body.indexOf(oldText);
    if (first < 0) {
      throw new UsageError(`--patch-body edit ${index + 1}: oldText was not found`);
    }
    if (all !== true && first !== body.lastIndexOf(oldText)) {
      throw new UsageError(
        `--patch-body edit ${index + 1}: oldText matches more than once; use a unique anchor or set all: true`,
      );
    }
    body = body.replaceAll(oldText, () => newText);
  }
  return body;
}

/**
 * @param {GhClient} client
 * @param {PrTarget} pr
 * @param {readonly BodyEdit[]} edits
 * @returns {Promise<{ changed: boolean, url: string | null }>}
 */
async function patchBody(client, pr, edits) {
  const result = await client.graphql(PR_BODY, pr);
  const current = nestedRecord(result, ["data", "repository", "pullRequest"]);
  if (
    typeof current?.["id"] !== "string" ||
    current["id"].length === 0 ||
    (current["body"] !== null && typeof current["body"] !== "string")
  ) {
    throw new QueryError("GitHub returned no pull request description");
  }
  const url = typeof current["url"] === "string" && current["url"].length > 0 ? current["url"] : null;
  const original = current["body"] ?? "";
  const body = applyBodyEdits(original, edits);
  if (body === original) {
    return { changed: false, url };
  }
  const updated = await client.json(["api", "graphql", "--input", "-"], {
    input: JSON.stringify({ query: UPDATE_PR_BODY, variables: { id: current["id"], body } }),
    allowAuthRetry: false,
  });
  if (nestedRecord(updated, ["data", "updatePullRequest", "pullRequest"])?.["body"] !== body) {
    throw new QueryError("GitHub did not confirm the new PR description; inspect it before retrying");
  }
  return { changed: true, url };
}

/**
 * @param {unknown} raw
 * @returns {Array<{ id?: string }>}
 */
function nodeIdList(raw) {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(isRecord).map((entry) => (typeof entry["id"] === "string" ? { id: entry["id"] } : {}));
}

/**
 * @param {GhClient} client
 * @param {string} id
 * @param {ParsedOptions} options
 * @param {Answer} [answer]
 * @returns {Promise<Record<string, unknown>>}
 */
async function dispositionTarget(client, id, options, answer) {
  let result;
  try {
    result = answer ? await summaryDisposition(client, answer) : await client.graphql(DISPOSITION_TARGET, { id });
  } catch (error) {
    if (!answer && error instanceof QueryError && error.notFound) {
      throw new DispositionRefusal(`${id} was not found`);
    }
    throw error;
  }
  const target = nestedRecord(result, ["data", "node"]);
  const pullRequest = nestedRecord(target, ["pullRequest"]);
  const nameWithOwner = nestedRecord(pullRequest, ["repository"])?.["nameWithOwner"];
  const repo = `${options.repo.owner}/${options.repo.repo}`.toLowerCase();
  if (
    typeof nameWithOwner !== "string" ||
    nameWithOwner.toLowerCase() !== repo ||
    (options.pr !== null && pullRequest?.["number"] !== options.pr.number) ||
    !target
  ) {
    throw new DispositionRefusal(`${id} is not on the selected ${options.pr !== null ? "pull request" : "repository"}`);
  }
  return target;
}

/**
 * @param {GhClient} client
 * @param {BatchItem} item
 * @param {ParsedOptions} options
 * @param {Answer | undefined} answer
 * @returns {Promise<string | undefined>}
 */
async function checkBatchPrecondition(client, item, options, answer) {
  const { id, expectedLatestCommentId, inline } = item;
  const resolvingThread = inline && item.resolve === true;
  const target = await dispositionTarget(client, id, options, answer);
  const latestId = nodeIdList(nestedRecord(target, ["latest"])?.["nodes"]).at(-1)?.id;
  const rootId = nodeIdList(nestedRecord(target, ["root"])?.["nodes"])[0]?.id;
  if (answer && !summaryThreadMatches(target, answer)) {
    throw new DispositionRefusal("PR head or thread changed while summarizing; inspect it before resolving");
  }
  const expected = expectedLatestCommentId ?? (resolvingThread ? rootId : undefined);
  if ((resolvingThread && expected === undefined) || (expected !== undefined && latestId !== expected)) {
    throw new DispositionRefusal(
      `latest comment is ${latestId ?? "unknown"}; inspect the thread and supply expectedLatestCommentId`,
    );
  }
  return latestId;
}

/**
 * @param {BatchReceipt} receipt
 * @param {string | null} inFlight
 * @param {QueryError | DispositionRefusal} error
 */
function recordBatchError(receipt, inFlight, error) {
  if (receipt.reply !== undefined || receipt.summary !== undefined) {
    receipt.status = "partial";
    receipt.resolved = false;
  } else {
    receipt.status = inFlight !== null ? "uncertain" : "blocked";
  }
  if (inFlight !== null) {
    receipt.uncertainAction = inFlight;
  }
  receipt.error =
    error instanceof QueryError && error.rateLimit !== undefined ? formatRateLimit(error.rateLimit) : error.message;
}

/**
 * @param {GhClient} client
 * @param {BatchItem} item
 * @param {ParsedOptions} options
 * @param {BatchReceipt} receipt
 * @param {Answer | undefined} answer
 * @returns {Promise<void>}
 */
async function executeBatchItem(client, item, options, receipt, answer) {
  const { id, body, resolve, inline } = item;
  const shouldResolve = resolve === true;
  /** @type {string | null} */
  let inFlight = null;
  try {
    const latestId = await checkBatchPrecondition(client, item, options, answer);
    if (body !== undefined && answer === undefined) {
      inFlight = "reply";
      const comment = await replyToThread(client, id, body);
      receipt.reply = comment;
      inFlight = null;
      if (shouldResolve) {
        checkReply(await dispositionTarget(client, id, options), latestId, comment.id);
      }
    }
    if (shouldResolve) {
      inFlight = inline ? "resolve" : "minimize";
      await resolveThread(client, id, inline);
      receipt[inline ? "resolved" : "minimized"] = true;
    }
  } catch (error) {
    if (!(error instanceof QueryError || error instanceof DispositionRefusal)) {
      throw error;
    }
    recordBatchError(receipt, inFlight, error);
    throw error;
  }
}

/**
 * @param {Record<string, unknown>} target
 * @param {string | undefined} previous
 * @param {string | null} reply
 */
function checkReply(target, previous, reply) {
  const nodes = nodeIdList(nestedRecord(target, ["latest"])?.["nodes"]);
  if (reply === null || nodes.at(-2)?.id !== previous || nodes.at(-1)?.id !== reply) {
    throw new DispositionRefusal("thread changed while replying; inspect it before resolving");
  }
}

/**
 * @param {GhClient} client
 * @param {SummaryPlan} plan
 * @param {BatchItem[]} items
 * @param {number} index
 * @param {Answer} first
 * @param {BatchReceipt[]} receipts
 */
async function summarizeGroup(client, plan, items, index, first, receipts) {
  const answers = [first];
  for (const next of items.slice(index + 1)) {
    const candidate = summaryAnswer(plan, next);
    if (!candidate) {
      break;
    }
    answers.push(candidate);
  }
  let group = receipts.slice(index, index + answers.length);
  let writing = false;
  try {
    const change = await prepareSummary(client, plan, answers);
    group = group.filter((receipt, i) => {
      if (answers[i]?.changed !== true) {
        return true;
      }
      recordBatchError(
        receipt,
        null,
        new DispositionRefusal(`${receipt.id} changed before summarizing; inspect the thread before retrying`),
      );
      return false;
    });
    if (!change) {
      return;
    }
    let summary = change.summary;
    if (summary?.body !== change.body) {
      writing = true;
      summary = await writeSummary(client, plan, change);
    }
    for (const receipt of group) {
      if (!plan.roots.has(receipt.id)) {
        continue;
      }
      receipt.summary = { id: summary.id, url: summary.url };
      // A later resolution may never run if an earlier mutation fails.
      receipt.status = "partial";
      receipt.resolved = false;
    }
    return plan.roots.has(first.id) ? first : undefined;
  } catch (error) {
    if (!(error instanceof QueryError)) {
      throw error;
    }
    for (const receipt of group) {
      recordBatchError(receipt, writing ? "summary" : null, error);
    }
    throw error;
  }
}

/**
 * @param {ReturnType<typeof createGitHub>} github
 * @param {PrTarget | null} pr
 * @param {string | null} bot
 */
function batchSummary(github, pr, bot) {
  /** @type {SummaryPlan | undefined} */
  let plan;
  /** @param {BatchItem} item */
  return async (item) => {
    if (pr && bot !== null && item.body !== undefined && item.resolve === true) {
      plan ??= summaryPlan(pr, await github.pullRequest(pr), bot);
    }
    return plan;
  };
}

/**
 * @param {GhClient} client
 * @param {ReturnType<typeof createGitHub>} github
 * @param {ParsedOptions} options
 * @param {string | null} bot
 */
async function runBatch(client, github, options, bot) {
  const items = options.batch ?? [];
  /** @type {BatchReceipt[]} */
  const receipts = items.map(({ id }, index) => ({ item: index + 1, id, status: "notAttempted" }));
  const planFor = batchSummary(github, options.pr, bot);
  for (const [index, item] of items.entries()) {
    const receipt = receipts[index];
    if (!receipt) {
      continue;
    }
    try {
      const plan = await planFor(item);
      let answer = plan && summaryAnswer(plan, item);
      if (plan && answer && receipt.status === "notAttempted") {
        answer = await summarizeGroup(client, plan, items, index, answer, receipts);
      }
      if (receipt.status === "blocked") {
        continue;
      }
      await executeBatchItem(client, item, options, receipt, answer);
      receipt.status = "ok";
    } catch (error) {
      if (error instanceof QueryError) {
        if (receipt.status === "notAttempted") {
          recordBatchError(receipt, null, error);
        }
        break;
      } else if (!(error instanceof DispositionRefusal)) {
        throw error;
      }
    }
  }
  process.stdout.write(`${JSON.stringify({ items: receipts }, null, 2)}\n`);
  return receipts.every((receipt) => receipt.status === "ok") ? 0 : EXIT.queryFailed;
}

/**
 * @param {ReturnType<typeof createGitHub>} github
 * @param {PrTarget} pr
 * @param {import("./repo-config.mjs").RepoSettings} settings
 * @param {ParsedOptions} options
 */
async function listPrThreads(github, pr, settings, options) {
  const facts = await github.pullRequest(pr);
  const textReviewerRules = settings.reviewers.filter((rule) => rule.check === undefined);
  const threadState = actionableThreads(facts.allThreads, { prAuthor: facts.author });
  const unaddressedComments = unaddressedIssueComments(facts.issueComments, {
    prAuthor: facts.author,
    textReviewerRules,
  });
  const threads = options.all ? facts.allThreads : threadState.all;
  const comments = options.all ? facts.issueComments : unaddressedComments;
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          pr: facts.url,
          head: facts.head,
          unresolvedCount: threadState.unresolved.length,
          resurfacedCount: threadState.resurfaced.length,
          unaddressedCommentCount: unaddressedComments.length,
          threads,
          comments,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  process.stdout.write(
    formatThreadList({
      url: facts.url,
      head: facts.head,
      threads,
      comments,
      includeResolved: options.all,
      unresolvedCount: threadState.unresolved.length,
      resurfacedCount: threadState.resurfaced.length,
    }),
  );
}

/**
 * @param {GhClient} client
 * @param {ReturnType<typeof createGitHub>} github
 * @param {RepoSettings} settings
 * @param {ParsedOptions} options
 * @param {string | null} body
 * @returns {Promise<number>}
 */
async function executePrThreadsAction(client, github, settings, options, body) {
  if (options.batch !== null) {
    return runBatch(client, github, options, settings.summaryBot);
  }
  if (options.edits !== null && options.pr !== null) {
    const { changed, url } = await patchBody(client, options.pr, options.edits);
    printPatchOutcome(options.pr, changed, url);
  }
  const confirmation = options.json ? process.stderr : process.stdout;
  await applyThreadActions(client, options, body, confirmation);
  if (options.list && options.pr !== null) {
    await listPrThreads(github, options.pr, settings, options);
  }
  return 0;
}

/**
 * @param {PrTarget} pr
 * @param {boolean} changed
 * @param {string | null} url
 */
function printPatchOutcome(pr, changed, url) {
  const fallback = `https://${pr.host ?? "github.com"}/${pr.owner}/${pr.repo}/pull/${pr.number}`;
  process.stdout.write(`${changed ? "updated" : "unchanged"}: ${url ?? fallback}\n`);
}

/**
 * @param {GhClient} client
 * @param {ParsedOptions} options
 * @param {string | null} body
 * @param {Pick<NodeJS.WriteStream, "write">} confirmation
 */
async function applyThreadActions(client, options, body, confirmation) {
  let resolveInline = false;
  for (const id of new Set([options.replyId, options.resolveId].filter((value) => value !== null))) {
    const target = await dispositionTarget(client, id, options);
    const inline = target["__typename"] === "PullRequestReviewThread";
    if (id === options.replyId && !inline) {
      throw new DispositionRefusal(`${id} is not a review thread`);
    }
    if (id === options.resolveId) {
      if (!inline && target["__typename"] !== "IssueComment") {
        throw new DispositionRefusal(`${id} is not a review thread or PR comment`);
      }
      resolveInline = inline;
    }
  }
  if (options.replyId !== null && body !== null) {
    const comment = await replyToThread(client, options.replyId, body);
    confirmation.write(`replied: ${options.replyId} -> ${comment.url ?? comment.id ?? ""}\n`);
  }
  if (options.resolveId !== null) {
    await resolveThread(client, options.resolveId, resolveInline);
    confirmation.write(`resolved: ${options.resolveId}\n`);
  }
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<number>}
 */
async function main(argv, env) {
  const options = await parse(argv);
  if (options === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  const body = options.replyId !== null && options.bodyFile !== null ? readBodyFile(options.bodyFile) : null;
  const settingsPath = configPath(env);
  const settings = settingsFor(loadConfig(settingsPath), options.repo.owner, options.repo.repo);
  const { executable, source } = resolveGitHubCli(settings, { env, settingsPath });
  const client = createGhClient(executable, { env, host: options.pr?.host });
  const github = createGitHub(client);
  try {
    return await executePrThreadsAction(client, github, settings, options, body);
  } catch (error) {
    if (error instanceof DispositionRefusal) {
      process.stderr.write(`pr-threads: ${error.message}\n`);
      return EXIT.queryFailed;
    }
    if (!(error instanceof QueryError)) {
      throw error;
    }
    const reason = error.rateLimit !== undefined ? formatRateLimit(error.rateLimit) : error.message;
    process.stderr.write(`pr-threads: GitHub query failed: ${reason}\ngithub cli: ${executable} (${source})\n`);
    return EXIT.queryFailed;
  } finally {
    client.close();
  }
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>}
 */
export async function runPrThreads(argv, env = process.env) {
  try {
    return await main(argv, env);
  } catch (error) {
    if (!(error instanceof UsageError) && !(error instanceof ConfigError)) {
      throw error;
    }
    process.stderr.write(`pr-threads: ${error.message}\n${error instanceof UsageError ? USAGE : ""}`);
    return EXIT.usage;
  }
}

if (import.meta.main) {
  process.exitCode = await runPrThreads(process.argv.slice(2), process.env);
}
