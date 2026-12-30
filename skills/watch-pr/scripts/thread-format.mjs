// Pure display formatting for normalized review threads and PR comments
// shared by `threads.mjs`, `verdict.mjs`, and `pr-threads.mjs`.

/**
 * @typedef {{
 *   id: string | null,
 *   databaseId: string | number | null,
 *   commit: string | null,
 *   originalCommit: string | null,
 *   commitOid: string | null,
 *   shortCommit: string | null,
 *   onHead: boolean,
 *   author: string | null,
 *   authorType: string | null,
 *   isBot: boolean,
 *   body: string,
 *   url: string | null,
 *   createdAt: string | null,
 *   isOutdated: boolean,
 *   severity: string | null,
 * }} ThreadComment
 * @typedef {{
 *   id: string | null,
 *   isResolved: boolean,
 *   isOutdated: boolean,
 *   path: string | null,
 *   line: number | null,
 *   author: string | null,
 *   body: string,
 *   url: string | null,
 *   createdAt: string | null,
 *   commentId: string | null,
 *   databaseId: string | number | null,
 *   commit: string | null,
 *   originalCommit: string | null,
 *   commitOid: string | null,
 *   shortCommit: string | null,
 *   onHead: boolean,
 *   severity: string | null,
 *   commentCount: number,
 *   latestComment: ThreadComment | null,
 *   hasNewReply: boolean,
 *   comments: ThreadComment[],
 * }} ReviewThread
 * @typedef {{
 *   id: string | null,
 *   databaseId: string | number | null,
 *   author: string | null,
 *   authorType: string | null,
 *   isBot: boolean,
 *   body: string,
 *   url: string | null,
 *   createdAt: string | null,
 *   updatedAt: string | null,
 *   isMinimized: boolean,
 *   attribution: string | null,
 *   isReviewFlag: boolean,
 *   commitOid: string | null,
 *   shortCommit: string | null,
 *   onHead: boolean,
 *   severity: string | null,
 * }} IssueComment
 */

/**
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * Strips HTML comments and tags and collapses whitespace for single-line display.
 * @param {string | null | undefined} body
 * @param {number} [maxLength]
 * @returns {string}
 */
function cleanSnippet(body, maxLength = 200) {
  const cleaned = (body ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clip(cleaned, maxLength);
}

/**
 * @param {string | null} shortCommit
 * @param {boolean} onHead
 * @param {string | null} severity
 * @param {string | null} [createdAt]
 * @param {boolean} [isOutdated]
 * @returns {string}
 */
function formatThreadMeta(shortCommit, onHead, severity, createdAt = null, isOutdated = false) {
  /** @type {string[]} */
  const tags = [];
  if (shortCommit !== null) {
    tags.push(`${shortCommit} ${onHead ? "head" : "older"}`);
  }
  if (isOutdated) {
    tags.push("outdated");
  }
  if (createdAt !== null) {
    tags.push(createdAt);
  }
  if (severity !== null) {
    tags.push(severity);
  }
  return tags.length > 0 ? ` [${tags.join(", ")}]` : "";
}

/**
 * Formats one review thread line for `watch-pr`'s compact 20-line verdict block.
 * Keeps metadata concise: `[<sha> head|older, <severity>]` when present.
 * Re-surfaced resolved threads display the latest reply's context instead of the stale root.
 *
 * @param {ReviewThread} thread
 * @param {number} [maxExcerpt]
 * @returns {string}
 */
export function formatVerdictThread(thread, maxExcerpt = 200) {
  const prefix = `  ${thread.path ?? "(no file)"}:${String(thread.line ?? "?")}`;
  if (thread.hasNewReply && thread.latestComment !== null) {
    const latest = thread.latestComment;
    const meta = formatThreadMeta(
      latest.shortCommit,
      latest.onHead,
      latest.severity,
      latest.createdAt,
      latest.isOutdated,
    );
    return `${prefix} @${latest.author ?? "unknown"} [resolved, new reply]${meta}: ${cleanSnippet(latest.body, maxExcerpt)}`;
  }
  const meta = formatThreadMeta(thread.shortCommit, thread.onHead, thread.severity, null, thread.isOutdated);
  return `${prefix} @${thread.author ?? "unknown"}${meta}: ${cleanSnippet(thread.body, maxExcerpt)}`;
}

/**
 * Formats one unaddressed PR conversation comment for `watch-pr`'s verdict block.
 * @param {IssueComment} comment
 * @param {number} [maxExcerpt]
 * @returns {string}
 */
export function formatVerdictComment(comment, maxExcerpt = 200) {
  const who =
    comment.attribution !== null && comment.attribution.length > 0
      ? `@${comment.author ?? "unknown"} (${comment.attribution})`
      : `@${comment.author ?? "unknown"}`;
  /** @type {string[]} */
  const tags = [];
  if (comment.shortCommit !== null) {
    tags.push(`${comment.shortCommit} ${comment.onHead ? "head" : "older"}`);
  }
  if (comment.severity !== null) {
    tags.push(comment.severity);
  }
  const meta = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
  return `  PR comment ${who}${meta}: ${cleanSnippet(comment.body, maxExcerpt)}`;
}

/**
 * @param {string | null} shortCommit
 * @param {boolean} onHead
 * @param {boolean} isOutdated
 * @returns {string}
 */
function formatCommitLabel(shortCommit, onHead, isOutdated) {
  if (shortCommit !== null) {
    return `${shortCommit} (${onHead ? "head" : "older"}${isOutdated ? ", outdated" : ""})`;
  }
  return isOutdated ? "(outdated)" : "(no commit)";
}

/**
 * @param {ReviewThread} thread
 * @param {ThreadComment | ReviewThread} display
 * @param {boolean} isResurfaced
 * @param {boolean} includeResolved
 * @returns {string}
 */
function threadHeaderLine(thread, display, isResurfaced, includeResolved) {
  const location = `${thread.path ?? "(no file)"}:${String(thread.line ?? "?")}`;
  const isOutdated = isResurfaced ? display.isOutdated : thread.isOutdated;
  const parts = [
    thread.id ?? "(no id)",
    location,
    `@${display.author ?? "unknown"}`,
    formatCommitLabel(display.shortCommit, display.onHead, isOutdated),
  ];
  if (isResurfaced && display.createdAt !== null) {
    parts.push(display.createdAt);
  }
  if (display.severity !== null) {
    parts.push(`[${display.severity}]`);
  }
  if (isResurfaced) {
    parts.push("[resolved, new reply]");
  } else if (includeResolved && thread.isResolved) {
    parts.push("[resolved]");
  }
  if (thread.commentCount > 1) {
    parts.push(`(${thread.commentCount} comments)`);
  }
  return parts.join("  ");
}

/**
 * @param {ReviewThread} thread
 * @param {boolean} includeResolved
 * @returns {string[]}
 */
function formatThreadLines(thread, includeResolved) {
  const isResurfaced = thread.hasNewReply && thread.latestComment !== null;
  const display = isResurfaced && thread.latestComment !== null ? thread.latestComment : thread;
  const lines = ["", threadHeaderLine(thread, display, isResurfaced, includeResolved)];
  const displayUrl = display.url ?? thread.url;
  if (displayUrl !== null) {
    lines.push(`  url: ${displayUrl}`);
  }
  lines.push(`  snippet: ${cleanSnippet(display.body, 240)}`);
  return lines;
}

/**
 * @param {IssueComment} comment
 * @returns {string[]}
 */
function formatCommentLines(comment) {
  const who =
    comment.attribution !== null && comment.attribution.length > 0
      ? `@${comment.author ?? "unknown"} (${comment.attribution})`
      : `@${comment.author ?? "unknown"}`;
  const parts = [comment.id ?? "(no id)", "PR comment", who];
  if (comment.shortCommit !== null) {
    parts.push(`${comment.shortCommit} (${comment.onHead ? "head" : "older"})`);
  }
  if (comment.severity !== null) {
    parts.push(`[${comment.severity}]`);
  }
  const lines = ["", parts.join("  ")];
  if (comment.url !== null) {
    lines.push(`  url: ${comment.url}`);
  }
  lines.push(`  snippet: ${cleanSnippet(comment.body, 240)}`);
  return lines;
}

/**
 * Formats the detailed thread (and unaddressed PR comment) list for `pr-threads.mjs --list`.
 * @param {{
 *   url: string,
 *   head: string,
 *   threads: readonly ReviewThread[],
 *   comments?: readonly IssueComment[],
 *   includeResolved?: boolean,
 *   unresolvedCount?: number,
 *   resurfacedCount?: number,
 * }} options
 * @returns {string}
 */
export function formatThreadList({
  url,
  head,
  threads,
  comments = [],
  includeResolved = false,
  unresolvedCount,
  resurfacedCount,
}) {
  const resolvedWithReplies = resurfacedCount ?? threads.filter((thread) => thread.hasNewReply).length;
  const openCount = unresolvedCount ?? threads.filter((thread) => !thread.isResolved).length;
  let threadHeader;
  if (includeResolved) {
    threadHeader = `threads: ${threads.length}`;
  } else if (resolvedWithReplies > 0) {
    threadHeader = `unresolved threads: ${openCount} (+${resolvedWithReplies} resolved with new ${resolvedWithReplies === 1 ? "reply" : "replies"})`;
  } else {
    threadHeader = `unresolved threads: ${threads.length}`;
  }
  const lines = [`pr: ${url}`, `head: ${head}`, threadHeader];
  if (comments.length > 0) {
    lines.push(`${includeResolved ? "PR comments" : "unaddressed PR comments"}: ${comments.length}`);
  }
  for (const thread of threads) {
    lines.push(...formatThreadLines(thread, includeResolved));
  }
  for (const comment of comments) {
    lines.push(...formatCommentLines(comment));
  }
  return `${lines.join("\n")}\n`;
}
