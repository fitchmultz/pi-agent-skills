// Review thread normalization, severity tag parsing, and formatting shared by
// `github.mjs`, `verdict.mjs`, and `pr-threads.mjs`.

import { login } from "./gh-client.mjs";

/**
 * @typedef {import("./repo-config.mjs").TextReviewerRule} TextReviewerRule
 * @typedef {{
 *   __typename?: string | null | undefined,
 *   login?: string | null | undefined,
 * }} RawAuthor
 * @typedef {{
 *   oid?: string | null | undefined,
 * }} RawCommit
 * @typedef {{
 *   id?: string | null | undefined,
 *   fullDatabaseId?: string | number | null | undefined,
 *   databaseId?: string | number | null | undefined,
 *   commit?: RawCommit | null | undefined,
 *   originalCommit?: RawCommit | null | undefined,
 *   author?: RawAuthor | null | undefined,
 *   body?: string | null | undefined,
 *   url?: string | null | undefined,
 *   createdAt?: string | null | undefined,
 *   outdated?: boolean | null | undefined,
 *   isOutdated?: boolean | null | undefined,
 * }} RawThreadComment
 * @typedef {{
 *   id?: string | null | undefined,
 *   isResolved?: boolean | null | undefined,
 *   isOutdated?: boolean | null | undefined,
 *   path?: string | null | undefined,
 *   line?: number | null | undefined,
 *   originalLine?: number | null | undefined,
 *   rootComment?: { nodes?: ReadonlyArray<RawThreadComment | null | undefined> | null | undefined } | null | undefined,
 *   comments?: {
 *     totalCount?: number | null | undefined,
 *     nodes?: ReadonlyArray<RawThreadComment | null | undefined> | null | undefined,
 *   } | null | undefined,
 * }} RawThreadNode
 * @typedef {{
 *   id?: string | null | undefined,
 *   fullDatabaseId?: string | number | null | undefined,
 *   databaseId?: string | number | null | undefined,
 *   author?: RawAuthor | null | undefined,
 *   body?: string | null | undefined,
 *   url?: string | null | undefined,
 *   createdAt?: string | null | undefined,
 *   updatedAt?: string | null | undefined,
 *   isMinimized?: boolean | null | undefined,
 * }} RawIssueCommentNode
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
 * @typedef {{
 *   unresolved: ReviewThread[],
 *   resurfaced: ReviewThread[],
 *   all: ReviewThread[],
 * }} ThreadPartition
 */

export const SEVERITY_TAGS = Object.freeze([
  "blocks",
  "fix-if-cheap",
  "next-action",
  "critical",
  "high",
  "medium",
  "low",
  "nit",
  "p0",
  "p1",
  "p2",
  "p3",
]);

const TAG_ALT = SEVERITY_TAGS.join("|");
const EXPLICIT_LABEL = new RegExp(
  `(?:^|[\\s(\\[*_>])(?:severity|priority|level|class|verdict|category|tag)[*_\`\\s]{0,8}[:=][*_\`\\[\\]()\\s]{0,8}(${TAG_ALT})(?![a-z0-9-])`,
  "i",
);
const BRACKET_TAG = new RegExp(`\\[(${TAG_ALT})\\]`, "i");
const IMG_ALT_TAG = new RegExp(
  `<img\\b[^>]{0,1000}\\balt\\s*=\\s*(?:"\\s*(${TAG_ALT})(?![a-z0-9-])(?:\\s*[:—–\\-|·•][^"]{0,120})?\\s*"|'\\s*(${TAG_ALT})(?![a-z0-9-])(?:\\s*[:—–\\-|·•][^']{0,120})?\\s*')`,
  "i",
);
const LINE_START_MARKUP = new RegExp(
  `^[^\\w\\n]{0,24}(?:\\*\\*|__|\`)\\s*(${TAG_ALT})(?![a-z0-9-])\\s*(?:[:—–\\-|·•]|(?:\\*\\*|__|\`)(?:\\s*[:—–\\-|·•]|\\s|$))`,
  "im",
);
const LINE_START_COLON = new RegExp(`^[^\\w\\n]{0,24}(${TAG_ALT})\\s*(?::|[·•]\\s*(?:${TAG_ALT})(?![a-z0-9-]))`, "im");
const COMPOUND_TAG = /(?:`|\*\*|__)(fix-if-cheap|next-action)(?:`|\*\*|__)/i;
const CURSOR_SEVERITY_HEADING = new RegExp(
  `^[^\\w\\n]{0,24}(?:\\*\\*|__)\\s*(${TAG_ALT})\\s+severity\\s*(?:\\*\\*|__)\\s*(?:[:—–\\-|·•.]|$)`,
  "im",
);

/**
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} obj
 * @param {readonly string[]} keys
 * @returns {Record<string, unknown> | undefined}
 */
export function nestedRecord(obj, keys) {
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
 * @param {readonly RegExp[]} patterns
 * @param {string} plain
 * @returns {string | null}
 */
function firstMatchTag(patterns, plain) {
  for (const pattern of patterns) {
    const match = pattern.exec(plain);
    if (match?.[1] !== undefined && match[1].length > 0) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

/**
 * Extracts a TARS, Greptile, or Cursor severity tag from comment markdown/HTML.
 * Matches structured labels/prefixes rather than arbitrary prose words.
 *
 * @param {string | null | undefined} body
 * @returns {string | null}
 */
export function parseSeverity(body) {
  if (body === null || body === undefined || body.length === 0) {
    return null;
  }
  const withoutComments = body.replace(/<!--[\s\S]*?-->/g, "");
  const plain = withoutComments.replace(/<\/?(?:b|strong)\b[^>]*>/gi, "**").replace(/<[^>]*>/g, "");
  const primary = firstMatchTag([EXPLICIT_LABEL, BRACKET_TAG], plain);
  if (primary !== null) {
    return primary;
  }
  const badge = IMG_ALT_TAG.exec(withoutComments);
  const badgeTag = badge?.[1] ?? badge?.[2];
  if (badgeTag !== undefined && badgeTag.length > 0) {
    return badgeTag.toLowerCase();
  }
  return firstMatchTag([CURSOR_SEVERITY_HEADING, LINE_START_MARKUP, LINE_START_COLON, COMPOUND_TAG], plain);
}

/**
 * @param {string | null | undefined} a
 * @param {string | null | undefined} b
 * @returns {boolean}
 */
function sameCommit(a, b) {
  if (a === null || a === undefined || a.length === 0 || b === null || b === undefined || b.length === 0) {
    return false;
  }
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left.startsWith(right) || right.startsWith(left);
}

/**
 * @param {string | null} author
 * @param {string | null} authorType
 * @returns {boolean}
 */
function isBotAuthor(author, authorType) {
  return authorType === "Bot" || (author !== null && /\[bot\]$/i.test(author));
}

/**
 * @param {RawThreadNode} node
 * @returns {RawThreadComment[]}
 */
function mergeThreadComments(node) {
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {RawThreadComment[]} */
  const merged = [];
  for (const raw of [...(node.rootComment?.nodes ?? []), ...(node.comments?.nodes ?? [])]) {
    if (!raw) {
      continue;
    }
    if (raw.id !== null && raw.id !== undefined && raw.id.length > 0) {
      if (seen.has(raw.id)) {
        continue;
      }
      seen.add(raw.id);
    }
    merged.push(raw);
  }
  return merged;
}

/**
 * Returns true when a resolved review thread has a newer reply (after the root
 * comment) from someone other than the PR author that is either a human
 * reviewer reply or a bot comment carrying a structured severity tag.
 * A later PR-author reply makes the newest comment the PR author's, clearing it.
 *
 * @param {ReviewThread | null | undefined} thread
 * @param {string | null} [prAuthor]
 * @returns {boolean}
 */
export function hasResurfacedReply(thread, prAuthor = null) {
  if (thread?.isResolved !== true) {
    return false;
  }
  const comments = thread.comments;
  if (comments.length <= 1) {
    return false;
  }
  const latest = comments.at(-1);
  if (!latest || latest.author === null || latest.author.length === 0 || latest.body.trim().length === 0) {
    return false;
  }
  if (prAuthor !== null && prAuthor.length > 0 && login(latest.author) === login(prAuthor)) {
    return false;
  }
  if (latest.isBot) {
    return latest.severity !== null;
  }
  return prAuthor !== null && prAuthor.length > 0;
}

/**
 * Partitions all review threads into unresolved threads and re-surfaced
 * resolved threads (resolved threads with a newer substantive/severity reply).
 *
 * @param {readonly ReviewThread[] | null | undefined} allThreads
 * @param {{ prAuthor?: string | null }} [options]
 * @returns {ThreadPartition}
 */
export function actionableThreads(allThreads, { prAuthor = null } = {}) {
  /** @type {ReviewThread[]} */
  const unresolved = [];
  /** @type {ReviewThread[]} */
  const resurfaced = [];
  for (const thread of allThreads ?? []) {
    if (!thread.isResolved) {
      unresolved.push(thread);
    } else if (hasResurfacedReply(thread, prAuthor)) {
      resurfaced.push(thread.hasNewReply ? thread : { ...thread, hasNewReply: true });
    }
  }
  return { unresolved, resurfaced, all: [...unresolved, ...resurfaced] };
}

/**
 * @param {RawThreadComment} comment
 * @returns {string | null}
 */
const commentAuthor = (comment) => comment.author?.login ?? null;

/**
 * @param {RawThreadComment} comment
 * @param {string | null} headSha
 */
function commentCommitFields(comment, headSha) {
  const commit = comment.commit?.oid ?? null;
  const originalCommit = comment.originalCommit?.oid ?? null;
  const commitOid = originalCommit ?? commit;
  return {
    commit,
    originalCommit,
    commitOid,
    shortCommit: commitOid?.slice(0, 7) ?? null,
    onHead: sameCommit(commitOid, headSha),
  };
}

/**
 * @param {RawThreadComment} comment
 * @param {string | null} headSha
 * @returns {ThreadComment}
 */
function normalizeThreadComment(comment, headSha) {
  const author = commentAuthor(comment);
  const authorType = comment.author?.__typename ?? null;
  const body = comment.body ?? "";
  return {
    id: comment.id ?? null,
    databaseId: comment.fullDatabaseId ?? comment.databaseId ?? null,
    ...commentCommitFields(comment, headSha),
    author,
    authorType,
    isBot: isBotAuthor(author, authorType),
    body,
    url: comment.url ?? null,
    createdAt: comment.createdAt ?? null,
    isOutdated: Boolean(comment.outdated ?? comment.isOutdated),
    severity: parseSeverity(stripBlockquotes(body)),
  };
}

/**
 * @param {ThreadComment | undefined} first
 * @param {readonly ThreadComment[]} comments
 */
function firstThreadMetadata(first, comments) {
  const severity = comments.find((comment) => comment.severity !== null)?.severity ?? null;
  if (!first) {
    return {
      author: null,
      body: "",
      url: null,
      createdAt: null,
      commentId: null,
      databaseId: null,
      commit: null,
      originalCommit: null,
      commitOid: null,
      severity,
    };
  }
  return {
    author: first.author,
    body: first.body,
    url: first.url,
    createdAt: first.createdAt,
    commentId: first.id,
    databaseId: first.databaseId,
    commit: first.commit,
    originalCommit: first.originalCommit,
    commitOid: first.originalCommit ?? first.commit,
    severity,
  };
}

/**
 * @param {RawThreadNode} node
 * @param {ThreadComment | undefined} first
 * @param {readonly ThreadComment[]} comments
 * @param {string | null} headSha
 * @returns {Omit<ReviewThread, "hasNewReply" | "latestComment">}
 */
function buildThreadBase(node, first, comments, headSha) {
  const meta = firstThreadMetadata(first, comments);
  return {
    id: node.id ?? null,
    isResolved: node.isResolved === true,
    isOutdated: node.isOutdated ?? first?.isOutdated ?? false,
    path: node.path ?? null,
    line: node.line ?? node.originalLine ?? null,
    ...meta,
    shortCommit: meta.commitOid?.slice(0, 7) ?? null,
    onHead: sameCommit(meta.commitOid, headSha),
    commentCount: Math.max(node.comments?.totalCount ?? 0, comments.length),
    comments: [...comments],
  };
}

/**
 * Normalizes a GraphQL `PullRequestReviewThread` node into a flat record with
 * commit SHA, head comparison, parsed severity, and comment metadata.
 *
 * @param {RawThreadNode} node
 * @param {string | null} [headSha]
 * @param {{ prAuthor?: string | null }} [options]
 * @returns {ReviewThread}
 */
export function normalizeThread(node, headSha = null, { prAuthor = null } = {}) {
  const comments = mergeThreadComments(node).map((comment) => normalizeThreadComment(comment, headSha));
  const first = comments[0];
  const latest = comments.at(-1) ?? null;
  /** @type {ReviewThread} */
  const normalized = {
    ...buildThreadBase(node, first, comments, headSha),
    latestComment: latest,
    hasNewReply: false,
  };
  normalized.hasNewReply = hasResurfacedReply(normalized, prAuthor);
  return normalized;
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

const ATTRIBUTION_LINE = /^\s*(?:—|–|--)\s*Attributed to\s+([^\n]+?)\s*$/m;
const REVIEW_FLAG_LEADING = /^\s*Review flag\b(?:\s+on\s+head\s+([0-9a-f]{7,40}))?/i;

/**
 * Removes Markdown blockquote lines (`> ...`) so quoted text is not misread as a new flag.
 * @param {string | null | undefined} body
 * @returns {string}
 */
function stripBlockquotes(body) {
  return (body ?? "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*>/.test(line))
    .join("\n")
    .trim();
}

/**
 * @param {string} unquoted
 * @returns {{ attribution: string | null, commitOid: string | null, isReviewFlag: boolean }}
 */
function parseIssueCommentFlag(unquoted) {
  const attribution = ATTRIBUTION_LINE.exec(unquoted)?.[1]?.trim() ?? null;
  const flagMatch = REVIEW_FLAG_LEADING.exec(unquoted);
  const commitOid = flagMatch?.[1]?.toLowerCase() ?? null;
  return {
    attribution,
    commitOid,
    isReviewFlag: (attribution !== null && attribution.length > 0) || flagMatch !== null,
  };
}

/**
 * Normalizes a GraphQL PR conversation (`IssueComment`) node.
 * @param {RawIssueCommentNode} node
 * @param {string | null} [headSha]
 * @returns {IssueComment}
 */
export function normalizeIssueComment(node, headSha = null) {
  const body = node.body ?? "";
  const unquoted = stripBlockquotes(body);
  const { attribution, commitOid, isReviewFlag } = parseIssueCommentFlag(unquoted);
  const author = node.author?.login ?? null;
  const authorType = node.author?.__typename ?? null;
  const createdAt = node.createdAt ?? null;
  return {
    id: node.id ?? null,
    databaseId: node.fullDatabaseId ?? node.databaseId ?? null,
    author,
    authorType,
    isBot: isBotAuthor(author, authorType),
    body,
    url: node.url ?? null,
    createdAt,
    updatedAt: node.updatedAt ?? createdAt,
    isMinimized: node.isMinimized === true,
    attribution,
    isReviewFlag,
    commitOid,
    shortCommit: commitOid?.slice(0, 7) ?? null,
    onHead: sameCommit(commitOid, headSha),
    severity: parseSeverity(unquoted),
  };
}

const IGNORED_BOT_COMMENT_MARKER = /<!--\s*(?:linear-linkback|tars-review|pi-tars)(?![a-z0-9])/i;
export const GREPTILE_STATUS_MARKER = /^\s*<!--\s*greptile-status\s*-->/i;

/**
 * @param {IssueComment} comment
 * @param {readonly TextReviewerRule[]} textReviewerRules
 * @returns {boolean}
 */
function isConfiguredTextReviewerComment(comment, textReviewerRules) {
  const author = login(comment.author);
  return textReviewerRules.some((rule) => login(rule.author) === author && rule.verdict.test(comment.body));
}

/**
 * @param {IssueComment} comment
 * @returns {boolean}
 */
function isIgnoredBotStatusComment(comment) {
  return (
    comment.isBot &&
    (IGNORED_BOT_COMMENT_MARKER.test(comment.body) ||
      (login(comment.author) === "greptile-apps" && GREPTILE_STATUS_MARKER.test(comment.body)))
  );
}

/**
 * @param {IssueComment} comment
 * @param {string | null} prAuthor
 * @param {readonly TextReviewerRule[]} textReviewerRules
 * @returns {boolean}
 */
function isActionableIssueComment(comment, prAuthor, textReviewerRules) {
  if (comment.isMinimized || comment.body.trim().length === 0) {
    return false;
  }
  if (isConfiguredTextReviewerComment(comment, textReviewerRules) || isIgnoredBotStatusComment(comment)) {
    return false;
  }
  if (comment.isReviewFlag) {
    return true;
  }
  if (comment.author === null || comment.author.length === 0) {
    return false;
  }
  if (comment.isBot) {
    return comment.severity !== null;
  }
  return prAuthor !== null && prAuthor.length > 0 && login(comment.author) !== login(prAuthor);
}

export const SUMMARY_MARKER = "<!-- watch-pr:review-summary -->";

/**
 * @param {IssueComment} comment
 * @param {string | null} author
 */
export function isReviewSummary(comment, author) {
  return (
    comment.authorType === "User" &&
    author !== null &&
    comment.author?.toLowerCase() === author.toLowerCase() &&
    comment.body.startsWith(SUMMARY_MARKER)
  );
}

/**
 * @param {IssueComment} comment
 * @param {string | null} prAuthor
 * @param {readonly TextReviewerRule[]} textReviewerRules
 * @returns {boolean}
 */
function isReplyComment(comment, prAuthor, textReviewerRules) {
  if (comment.isMinimized || stripBlockquotes(comment.body).length === 0) {
    return false;
  }
  if (comment.isReviewFlag || isConfiguredTextReviewerComment(comment, textReviewerRules) || comment.isBot) {
    return false;
  }
  if (comment.author === null || comment.author.length === 0) {
    return false;
  }
  return prAuthor !== null && prAuthor.length > 0 && login(comment.author) === login(prAuthor);
}

/**
 * @param {string | null | undefined} text
 * @returns {string}
 */
const normalizeMatchText = (text) => (text ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * @param {IssueComment} reply
 * @param {IssueComment} target
 * @returns {boolean}
 */
function replyLinksComment(reply, target) {
  const body = reply.body;
  if (target.url !== null && target.url.length > 0 && body.includes(target.url)) {
    return true;
  }
  if (target.databaseId !== null && target.databaseId !== "") {
    const escapedId = String(target.databaseId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`#issuecomment-${escapedId}(?!\\d)`, "i").test(body)) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string} body
 * @returns {string[]}
 */
function quoteCandidates(body) {
  /** @type {string[]} */
  const lines = [];
  /** @type {string[]} */
  const blocks = [];
  /** @type {string[]} */
  let current = [];
  for (const raw of body.split(/\r?\n/)) {
    const match = /^\s*>\s?(.*)$/.exec(raw);
    if (match) {
      const normalized = normalizeMatchText(match[1]);
      if (normalized.length > 0) {
        lines.push(normalized);
        current.push(normalized);
      }
    } else if (current.length > 0) {
      blocks.push(current.join(" "));
      current = [];
    }
  }
  if (current.length > 0) {
    blocks.push(current.join(" "));
  }
  return [...new Set([...blocks, ...lines])];
}

/**
 * @param {string} candidate
 * @param {string} targetText
 * @returns {boolean}
 */
function candidateMatchesComment(candidate, targetText) {
  if (targetText.length === 0) {
    return false;
  }
  const minLength = Math.min(targetText.length, 12);
  return candidate.length >= minLength && targetText.includes(candidate);
}

/**
 * @typedef {{
 *   comment: IssueComment,
 *   actionable: boolean,
 *   reply: boolean,
 *   matchText: string,
 *   quotedTargets: Set<IssueComment> | undefined,
 * }} CommentEntry
 */

/**
 * Returns the earlier actionable comments that a reply's quote uniquely
 * matches. A quote matching more than one distinct earlier comment clears none.
 * @param {IssueComment} reply
 * @param {readonly CommentEntry[]} earlierEntries
 * @returns {Set<IssueComment>}
 */
function uniquelyQuotedTargets(reply, earlierEntries) {
  /** @type {Set<IssueComment>} */
  const targets = new Set();
  const candidates = quoteCandidates(reply.body);
  if (candidates.length === 0 || earlierEntries.length === 0) {
    return targets;
  }
  for (const candidate of candidates) {
    /** @type {IssueComment | null} */
    let matched = null;
    for (const entry of earlierEntries) {
      const target = entry.comment;
      if (target === matched || !candidateMatchesComment(candidate, entry.matchText)) {
        continue;
      }
      if (matched !== null) {
        matched = null;
        break;
      }
      matched = target;
    }
    if (matched !== null) {
      targets.add(matched);
    }
  }
  return targets;
}

/**
 * @param {readonly IssueComment[]} comments
 * @returns {IssueComment[]}
 */
function sortIssueComments(comments) {
  return comments
    .map((comment, index) => ({ comment, index }))
    .sort((a, b) => {
      const ta = a.comment.createdAt ?? "";
      const tb = b.comment.createdAt ?? "";
      if (ta === tb) {
        return a.index - b.index;
      }
      return ta < tb ? -1 : 1;
    })
    .map(({ comment }) => comment);
}

/**
 * @param {readonly CommentEntry[]} entries
 * @param {number} index
 * @param {IssueComment} target
 * @param {(idx: number) => Set<IssueComment>} quotedTargetsAt
 * @returns {boolean}
 */
function hasLaterReply(entries, index, target, quotedTargetsAt) {
  for (let j = index + 1; j < entries.length; j++) {
    const later = entries[j];
    if (later?.reply !== true) {
      continue;
    }
    if (replyLinksComment(later.comment, target) || quotedTargetsAt(j).has(target)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns PR conversation comments that still need attention:
 * - Attributed review flags (such as Grok Bot) remain unaddressed until
 *   minimized (`isMinimized: true`, e.g. via `pr-threads.mjs --resolve IC_...`),
 *   so an unrelated reply comment cannot silently clear earlier flags.
 * - Human reviewer comments (from someone other than the PR author) and bot
 *   findings carrying a severity tag remain unaddressed until either minimized
 *   or explicitly referenced (linked or uniquely quoted) by a later non-flag
 *   PR-author reply. A general reply like "thanks, looking" does not clear them.
 *
 * @param {readonly IssueComment[] | null | undefined} comments
 * @param {{ prAuthor?: string | null, textReviewerRules?: readonly TextReviewerRule[] }} [options]
 * @returns {IssueComment[]}
 */
export function unaddressedIssueComments(comments, { prAuthor = null, textReviewerRules = [] } = {}) {
  if (!Array.isArray(comments) || comments.length === 0) {
    return [];
  }
  const ordered = sortIssueComments(comments).filter((comment) => !isReviewSummary(comment, prAuthor));
  /** @type {CommentEntry[]} */
  const entries = ordered.map((comment) => ({
    comment,
    actionable: isActionableIssueComment(comment, prAuthor, textReviewerRules),
    reply: isReplyComment(comment, prAuthor, textReviewerRules),
    matchText: normalizeMatchText(stripBlockquotes(comment.body)),
    quotedTargets: undefined,
  }));
  /** @param {number} index */
  const quotedTargetsAt = (index) => {
    const entry = entries[index];
    if (!entry) {
      return new Set();
    }
    if (entry.quotedTargets === undefined) {
      const earlier = entries.slice(0, index).filter((item) => item.actionable && !item.comment.isReviewFlag);
      entry.quotedTargets = uniquelyQuotedTargets(entry.comment, earlier);
    }
    return entry.quotedTargets;
  };
  /** @type {IssueComment[]} */
  const unaddressed = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry?.actionable !== true) {
      continue;
    }
    if (entry.comment.isReviewFlag || !hasLaterReply(entries, i, entry.comment, quotedTargetsAt)) {
      unaddressed.push(entry.comment);
    }
  }
  return unaddressed;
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
