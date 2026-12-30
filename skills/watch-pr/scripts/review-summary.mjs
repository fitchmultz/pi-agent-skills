// One PR-author conversation comment for answers to single-comment bot threads.
import { QueryError, login } from "./gh-client.mjs";
import { SUMMARY_MARKER, isReviewSummary, nestedRecord, normalizeIssueComment } from "./threads.mjs";

/**
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {import("./threads.mjs").IssueComment} IssueComment
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {{id: string, thread: import("./threads.mjs").ReviewThread, body: string, plan: SummaryPlan, changed?: boolean}} Answer
 * @typedef {ReturnType<typeof summaryPlan>} SummaryPlan
 */

const COMMENT = "id author{__typename login} body url isMinimized";
const SUMMARY_THREAD = `id
  pullRequest{number repository{nameWithOwner} headRefOid}
  root:comments(first:1){nodes{id url body author{__typename login}}}
  latest:comments(last:2){totalCount nodes{id}}`;
const CHECK_ANSWER = `query($id:ID!,$summaryId:ID!){
  node(id:$id){... on PullRequestReviewThread{${SUMMARY_THREAD}}}
  summary:node(id:$summaryId){... on IssueComment{${COMMENT}}}
}`;

/** @param {Answer[]} answers */
function summaryQuery(answers) {
  // Batch the pre-write thread checks with the CLI identity and comment read.
  const nodes = answers.map(({ id }, index) => `thread${index}:node(id:${JSON.stringify(id)}){...SummaryThread}`);
  return `query($owner:String!,$repo:String!,$number:Int!,$endCursor:String){
  viewer{login}
  ${nodes.join("\n")}
  repository(owner:$owner,name:$repo){pullRequest(number:$number){
    id headRefOid author{__typename login}
    comments(first:100,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{${COMMENT}}}
  }}
}${answers.length === 0 ? "" : `\nfragment SummaryThread on PullRequestReviewThread{${SUMMARY_THREAD}}`}`;
}

const CREATE = `mutation($id:ID!,$body:String!){
  addComment(input:{subjectId:$id,body:$body}){commentEdge{node{${COMMENT}}}}
}`;
const UPDATE = `mutation($id:ID!,$body:String!){
  updateIssueComment(input:{id:$id,body:$body}){issueComment{${COMMENT}}}
}`;

/**
 * @param {PrTarget} pr
 * @param {import("./github.mjs").PrFacts} facts
 * @param {string} bot
 */
export function summaryPlan(pr, facts, bot) {
  const roots = new Map(
    facts.allThreads
      .filter((thread) => {
        const root = thread.latestComment;
        return (
          thread.commentCount === 1 && root?.authorType === "Bot" && login(root.author) === login(bot.toLowerCase())
        );
      })
      .map((thread) => [thread.id, thread]),
  );
  return { pr, roots, head: facts.head, author: facts.author, comments: facts.issueComments, viewer: "" };
}

/**
 * @param {SummaryPlan} plan
 * @param {import("./pr-threads.mjs").BatchItem} item
 * @returns {Answer | undefined}
 */
export function summaryAnswer(plan, item) {
  const thread = plan.roots.get(item.id);
  if (
    !thread ||
    item.body === undefined ||
    item.resolve !== true ||
    (item.expectedLatestCommentId !== undefined && item.expectedLatestCommentId !== thread.commentId)
  ) {
    return;
  }
  return { id: item.id, thread, body: item.body, plan };
}

/**
 * The summary may be edited or hidden after publication, even between two
 * resolutions in one batch. Check it in the same read as the thread.
 * @param {GhClient} client
 * @param {Answer} answer
 */
export async function summaryDisposition(client, answer) {
  const { plan, id } = answer;
  const expected = ownedSummary(plan.comments, plan.author);
  if (!expected) {
    throw new QueryError("No verified review summary for this thread");
  }
  const result = await client.graphql(CHECK_ANSWER, { id, summaryId: expected.id });
  const actual = nestedRecord(result, ["data", "summary"]);
  const author = nestedRecord(actual, ["author"]);
  if (
    actual?.["id"] !== expected.id ||
    actual["body"] !== expected.body ||
    actual["isMinimized"] !== false ||
    author?.["__typename"] !== "User" ||
    author["login"] !== plan.author
  ) {
    throw new QueryError("Review summary changed or disappeared; inspect it before resolving");
  }
  return result;
}

/**
 * @param {Record<string, unknown> | undefined} target
 * @param {Answer} answer
 */
export function summaryThreadMatches(target, answer) {
  const pr = nestedRecord(target, ["pullRequest"]);
  const repo = nestedRecord(pr, ["repository"])?.["nameWithOwner"];
  return (
    target?.["id"] === answer.id &&
    pr?.["headRefOid"] === answer.plan.head &&
    pr["number"] === answer.plan.pr.number &&
    typeof repo === "string" &&
    repo.toLowerCase() === `${answer.plan.pr.owner}/${answer.plan.pr.repo}`.toLowerCase() &&
    sameRoot(target, answer.thread)
  );
}

/**
 * @param {Record<string, unknown>} target
 * @param {import("./threads.mjs").ReviewThread} thread
 */
function sameRoot(target, thread) {
  const roots = nestedRecord(target, ["root"])?.["nodes"];
  const root = Array.isArray(roots) ? nestedRecord(roots[0], []) : undefined;
  const author = nestedRecord(root, ["author"]);
  return (
    root?.["id"] === thread.commentId &&
    root["url"] === thread.url &&
    root["body"] === thread.body &&
    author?.["__typename"] === "Bot" &&
    author["login"] === thread.author &&
    singleLatest(target, thread.commentId)
  );
}

/**
 * @param {Record<string, unknown>} target
 * @param {string | null} id
 */
function singleLatest(target, id) {
  const latest = nestedRecord(target, ["latest"]);
  return (
    latest?.["totalCount"] === 1 &&
    Array.isArray(latest["nodes"]) &&
    latest["nodes"].length === 1 &&
    nestedRecord(latest["nodes"][0], [])?.["id"] === id
  );
}

/**
 * @param {IssueComment[]} comments
 * @param {string | null} author
 */
function ownedSummary(comments, author) {
  const owned = comments.filter((comment) => isReviewSummary(comment, author));
  const [summary] = owned;
  if (owned.length > 1 || (summary && !visibleComment(summary))) {
    throw new QueryError("Review summary is ambiguous, incomplete, or minimized; inspect the PR before retrying");
  }
  return summary;
}

/** @param {IssueComment} comment */
function visibleComment(comment) {
  return (
    typeof comment.id === "string" &&
    comment.id.length > 0 &&
    typeof comment.url === "string" &&
    comment.url.length > 0 &&
    !comment.isMinimized
  );
}

/**
 * Pin the CLI identity across pages, writes, readback, and subsequent groups.
 * @param {SummaryPlan} plan
 * @param {unknown} viewer
 * @param {Record<string, unknown> | undefined} author
 */
function checkViewer(plan, viewer, author) {
  if (typeof viewer !== "string" || !/^[\w-]+$/.test(viewer) || (plan.viewer !== "" && plan.viewer !== viewer)) {
    throw new QueryError("Missing or changed GitHub CLI viewer while checking the review summary");
  }
  if (
    plan.author === null ||
    plan.author === "" ||
    author?.["login"] !== plan.author ||
    (author["__typename"] !== "User" && !(author["__typename"] === "Bot" && viewer !== plan.author))
  ) {
    throw new QueryError("Could not confirm the PR author while checking the review summary");
  }
  plan.viewer = viewer;
}

/**
 * @param {unknown} page
 * @param {SummaryPlan} plan
 * @param {string} id
 */
function summaryPullRequest(page, plan, id) {
  const data = nestedRecord(page, ["data"]);
  const pr = nestedRecord(data, ["repository", "pullRequest"]);
  checkViewer(plan, nestedRecord(data, ["viewer"])?.["login"], nestedRecord(pr, ["author"]));
  if (
    plan.head === "" ||
    pr?.["headRefOid"] !== plan.head ||
    typeof pr["id"] !== "string" ||
    pr["id"] === "" ||
    (id !== "" && id !== pr["id"])
  ) {
    throw new QueryError("Pull request or head changed while preparing the review summary");
  }
  return { id: pr["id"], connection: nestedRecord(pr, ["comments"]) };
}

/**
 * @param {unknown} page
 * @param {Answer[]} answers
 */
function checkSummaryThreads(page, answers) {
  for (const [i, answer] of answers.entries()) {
    const target = nestedRecord(page, ["data", `thread${i}`]);
    const head = nestedRecord(target, ["pullRequest"])?.["headRefOid"];
    if (head !== undefined && head !== answer.plan.head) {
      throw new QueryError("Pull request head changed while preparing the review summary");
    }
    if (!summaryThreadMatches(target, answer)) {
      answer.changed = true;
    }
  }
}

/**
 * Read with the CLI that will perform the mutation. Never treat a missing or
 * truncated comment connection as evidence that we should create a new one.
 * @param {GhClient} client
 * @param {SummaryPlan} plan
 * @param {Answer[]} [answers]
 */
async function readSummary(client, plan, answers = []) {
  const pages = await client.graphql(summaryQuery(answers), plan.pr, { cliOnly: true, paginate: true });
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new QueryError("Missing review summary state");
  }
  let id = "";
  const comments = [];
  for (const [index, page] of pages.entries()) {
    const pr = summaryPullRequest(page, plan, id);
    id = pr.id;
    if (plan.viewer !== plan.author) {
      continue;
    }
    checkSummaryThreads(page, answers);
    const { connection } = pr;
    const more = index + 1 < pages.length;
    if (!Array.isArray(connection?.["nodes"]) || nestedRecord(connection, ["pageInfo"])?.["hasNextPage"] !== more) {
      throw new QueryError("Incomplete PR comments while checking the review summary");
    }
    for (const node of connection["nodes"]) {
      const comment = nestedRecord(node, []);
      if (typeof comment?.["body"] !== "string") {
        throw new QueryError("Incomplete PR comment while checking the review summary");
      }
      comments.push(normalizeIssueComment(comment));
    }
  }
  return { id, summary: ownedSummary(comments, plan.author) };
}

/**
 * A rebase may move the linked line. Require a complete link without
 * requiring the old label to match the thread's current path and line.
 * @param {string} body
 * @param {string} entry
 */
function hasLinkedAnswer(body, entry) {
  const end = body.indexOf(entry);
  return end >= 0 && /^\[(?:\\.|[^[\]\\\r\n])+$/.test(body.slice(body.lastIndexOf("\n", end) + 1, end));
}

/**
 * @param {string} previous
 * @param {Answer[]} answers
 */
function appendAnswers(previous, answers) {
  let body = previous;
  const added = [];
  for (const answer of answers) {
    const { thread } = answer;
    if (thread.commentId === null || thread.url === null || thread.url === "") {
      throw new QueryError(`Missing root comment or link for ${answer.id}`);
    }
    const marker = `\n\n<!-- watch-pr:${answer.id} -->`;
    // Keep an unterminated fence or other block inside its own answer.
    const entry = `](${thread.url})\n\n> ${answer.body.replaceAll(/\r\n?|\n/g, "$&> ")}${marker}`;
    if (body.includes(marker)) {
      if (!hasLinkedAnswer(body, entry)) {
        throw new QueryError(`Review summary already contains a different answer for ${answer.id}`);
      }
    } else {
      added.push(answer.id);
      const location = thread.line === null ? "" : `:${thread.line}`;
      const label = (thread.path ?? "Finding").replaceAll(/[\\[\]]/g, "\\$&").replaceAll(/[\r\n]/g, " ");
      body += `\n\n[${label}${location}${entry}`;
    }
  }
  return { body, added };
}

/**
 * GitHub's updateIssueComment has no expected version. Compare the initial
 * snapshot immediately before writing, then verify the saved body and owner.
 * @param {GhClient} client
 * @param {SummaryPlan} plan
 * @param {Answer[]} answers
 */
export async function prepareSummary(client, plan, answers) {
  const { id, summary } = await readSummary(client, plan, answers);
  if (plan.viewer !== plan.author) {
    plan.roots.clear();
    return;
  }
  const previous = ownedSummary(plan.comments, plan.author);
  if (summary?.id !== previous?.id || summary?.body !== previous?.body) {
    throw new QueryError("Review summary changed; inspect it before retrying");
  }
  const fresh = answers.filter((answer) => answer.changed !== true);
  if (fresh.length === 0) {
    return;
  }
  const { body, added } = appendAnswers(previous?.body ?? `${SUMMARY_MARKER}\n## Review responses`, fresh);
  // GitHub rejects longer comments: https://github.com/peter-evans/create-or-update-comment/issues/181
  if (Array.from(body).length > 65_536) {
    for (const threadId of added) {
      plan.roots.delete(threadId);
    }
    return summary && { id, summary, body: summary.body };
  }
  return { id, summary, body };
}

/**
 * @param {GhClient} client
 * @param {SummaryPlan} plan
 * @param {NonNullable<Awaited<ReturnType<typeof prepareSummary>>>} change
 */
export async function writeSummary(client, plan, { id, summary, body }) {
  const query = summary ? UPDATE : CREATE;
  const result = await client.json(["api", "graphql", "--input", "-"], {
    input: JSON.stringify({ query, variables: { id: summary?.id ?? id, body } }),
    allowAuthRetry: false,
  });
  const saved = nestedRecord(
    result,
    summary ? ["data", "updateIssueComment", "issueComment"] : ["data", "addComment", "commentEdge", "node"],
  );
  const confirmedId = summaryReceipt(saved, summary, body, plan.author);
  const verified = await readSummary(client, plan);
  if (verified.id !== id || verified.summary?.id !== confirmedId || verified.summary.body !== body) {
    throw new QueryError("Could not verify the saved review summary; inspect it before retrying");
  }
  plan.comments = [verified.summary];
  return verified.summary;
}

/**
 * @param {Record<string, unknown> | undefined} saved
 * @param {IssueComment | undefined} prior
 * @param {string} body
 * @param {string | null} author
 */
function summaryReceipt(saved, prior, body, author) {
  const comment = saved?.["body"] === body ? normalizeIssueComment(saved) : undefined;
  if (
    !comment ||
    !visibleComment(comment) ||
    saved?.["isMinimized"] !== false ||
    (prior && comment.id !== prior.id) ||
    !isReviewSummary(comment, author)
  ) {
    throw new QueryError("GitHub did not confirm the review summary; inspect it before retrying");
  }
  return comment.id;
}
