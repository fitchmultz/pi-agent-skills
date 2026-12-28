// Shared zero-dependency GitHub API client, environment sanitizer, and
// rate-limit backoff helpers for watch-pr tools (`watch-pr.mjs`, `pr-threads.mjs`,
// and `watch-run.mjs`).
//
// For github.com reads, resolves the configured GitHub CLI's token once via
// `<cli> auth token --hostname github.com` (with ambient GH_TOKEN/GITHUB_TOKEN
// stripped) and talks to api.github.com over keep-alive `node:https`.
// Falls back cleanly to `<cli> api` for non-github.com hosts (`GH_HOST`),
// custom wrappers where token lookup fails, and all GraphQL mutations.
// Plain `gh` handles REST itself so a wrapper can route by repository.

import { spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { bodyMessage, formatRateLimit, rateLimitOf, samlSsoOf } from "./gh-rate-limit.mjs";

export { formatRateLimit, rateLimitOf, samlSsoOf };

/**
 * @typedef {{ kind: "primary" | "secondary" | null, notBefore: number }} RateLimitInfo
 * @typedef {{ url: string | null, header: string | null, message: string | null }} SamlSsoInfo
 * @typedef {{ status: number | undefined, headers: Map<string, string>, body: unknown, rawBody?: string }} ResponseLike
 * @typedef {{ status: number, headers: Map<string, string>, body: unknown, rawBody: string }} HttpsResponse
 * @typedef {{ code: number | null, stdout: string, stderr: string }} CliRunResult
 * @typedef {{ message?: unknown, type?: unknown }} GraphqlErrorLike
 * @typedef {{
 *   executable: string,
 *   run: (args: readonly string[], options?: { input?: string | undefined, retryable?: boolean | undefined }) => Promise<CliRunResult>,
 *   json: (args: readonly string[], options?: { cacheKey?: string | undefined, allowAuthRetry?: boolean | undefined, input?: string | undefined }) => Promise<unknown>,
 *   rest: (path: string, options?: { paginate?: boolean | undefined, cliOnly?: boolean | undefined }) => Promise<unknown>,
 *   text: (path: string) => Promise<string>,
 *   graphql: (query: string, variables?: Record<string, unknown>, options?: { paginate?: boolean | undefined, cliOnly?: boolean | undefined }) => Promise<unknown>,
 *   close: () => void,
 * }} GhClient
 * @typedef {{
 *   action: "abort",
 *   kind: "queryFailed" | "timeout",
 *   description: string,
 *   message: string,
 * } | {
 *   action: "wait",
 *   description: string,
 *   waitSeconds: number,
 * }} RateLimitDecision
 * @typedef {{
 *   action: "abort",
 *   kind: "queryFailed" | "timeout",
 *   message: string,
 * } | {
 *   action: "retry",
 *   failures: number,
 *   maxFailures: number,
 *   authRetry?: boolean,
 * }} FailureDecision
 */

/** Consecutive failed polls before a watcher gives up. */
export const MAX_QUERY_FAILURES = 5;
export const MIN_INTERVAL_SECONDS = 10;
export const POLL_INTERVAL_HELP = `fixed seconds between polls (minimum ${MIN_INTERVAL_SECONDS}); default: 15s for 3 min, 30s until 10 min, then 60s`;
/**
 * Per-request timeout (30s), shared with `gh` and `depot` subprocesses because
 * both CLIs leave Go `http.Client.Timeout` unset (`cli/go-gh` `pkg/api/http_client.go:129`,
 * `depot/cli` `pkg/api/api.go:173` + `pkg/api/dialer.go:25-27,47` 30s `DefaultHTTPDialer`).
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const RULESETS_PLAN_LIMIT = /upgrade to github pro|make this repository public/i;
const HEARTBEAT_SECONDS = 300;
/** Bounded in-memory ETag cache size per client instance (protects long-running watchers). */
const MAX_ETAG_CACHE_ENTRIES = 128;
const DEFAULT_API_BASE_URL = "https://api.github.com";
const MAX_REDIRECTS = 5;
const USER_AGENT = "pi-agent-skills-watch-pr";
const GITHUB_API_VERSION = "2022-11-28";

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Clamps any positive polling interval below the mandatory minimum up to `MIN_INTERVAL_SECONDS`.
 * @param {number} seconds
 * @returns {number}
 */
export const clampInterval = (seconds) => Math.max(MIN_INTERVAL_SECONDS, seconds);

/**
 * Ordinary polls use elapsed watch time. Rate-limit waits have their own deadlines.
 * @param {number} elapsed
 * @param {number | undefined} interval
 * @returns {number}
 */
export function nextPollAt(elapsed, interval) {
  if (interval !== undefined) {
    return elapsed + interval;
  }
  if (elapsed < 180) {
    return elapsed + 15;
  }
  return elapsed + (elapsed < 600 ? 30 : 60);
}

/**
 * @param {(line: string) => void} log
 * @param {() => number} elapsed
 * @returns {(line: string) => void}
 */
export function createProgressLogger(log, elapsed) {
  /** @type {string | undefined} */
  let progress;
  let lastProgressAt = 0;
  return (line) => {
    const now = elapsed();
    if (line !== progress) {
      log(line);
    } else if (now - lastProgressAt >= HEARTBEAT_SECONDS) {
      log(`${line} (${Math.floor(now)} s elapsed)`);
    } else {
      return;
    }
    progress = line;
    lastProgressAt = now;
  };
}

/**
 * A GitHub API or CLI request that failed. `retryable` is false when repeating it cannot help.
 */
export class QueryError extends Error {
  /** @type {boolean} */
  retryable;
  /** @type {RateLimitInfo | undefined} */
  rateLimit;
  /** @type {number | undefined} */
  status;
  /** @type {SamlSsoInfo | undefined} */
  sso;
  /** @type {boolean} */
  authError;

  /**
   * @param {string} message
   * @param {{
   *   retryable?: boolean | undefined,
   *   rateLimit?: RateLimitInfo | undefined,
   *   status?: number | undefined,
   *   sso?: SamlSsoInfo | undefined,
   *   authError?: boolean | undefined,
   * }} [options]
   */
  constructor(message, { retryable = true, rateLimit, status, sso, authError = false } = {}) {
    super(message);
    this.name = "QueryError";
    this.retryable = retryable;
    this.rateLimit = rateLimit;
    this.status = status;
    this.sso = sso;
    this.authError = authError;
  }
}

/**
 * URL-encodes each slash-separated segment of a GitHub ref or path parameter.
 * @param {string} value
 * @returns {string}
 */
export const segment = (value) => value.split("/").map(encodeURIComponent).join("/");

/**
 * Bot logins end in `[bot]` in REST and not in GraphQL; compare without it.
 * @param {string | null | undefined} value
 * @returns {string}
 */
export const login = (value) => (value ?? "").replace(/\[bot\]$/, "").toLowerCase();

/**
 * Builds the child environment for invoking a GitHub CLI executable.
 * Strips ambient `GH_TOKEN` and `GITHUB_TOKEN` so account-routing wrappers
 * (`gh-work`, `gh-personal`) always authenticate with their own selected account.
 *
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @param {{ host?: string | undefined }} [options]
 * @returns {NodeJS.ProcessEnv}
 */
export function sanitizedEnv(baseEnv = process.env, { host } = {}) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...baseEnv, NO_COLOR: "1" };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  if (host !== undefined && host.length > 0) {
    env.GH_HOST = host;
  }
  return env;
}

/**
 * Finish in-flight reads together before deciding whether and when to poll again.
 * @template {readonly unknown[] | []} T
 * @param {T} reads
 * @returns {Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }>}
 */
export async function readTogether(reads) {
  const results = await Promise.allSettled(reads);
  /** @type {unknown[]} */
  const errors = [];
  for (const result of results) {
    if (result.status === "rejected") {
      errors.push(result.reason);
    }
  }
  if (errors.length > 0) {
    const terminal = errors.find((error) => !(error instanceof QueryError) || !error.retryable);
    /** @type {QueryError | null} */
    let latestLimit = null;
    for (const error of errors) {
      if (
        error instanceof QueryError &&
        error.rateLimit !== undefined &&
        (latestLimit === null || error.rateLimit.notBefore > (latestLimit.rateLimit?.notBefore ?? -Infinity))
      ) {
        latestLimit = error;
      }
    }
    const auth = errors.find((error) => error instanceof QueryError && error.authError);
    const chosen = terminal ?? latestLimit ?? auth ?? errors[0];
    throw chosen instanceof Error ? chosen : new Error(String(chosen));
  }
  /** @type {unknown} */
  const fulfilled = results.map((result) => (result.status === "fulfilled" ? result.value : undefined));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every settled entry is fulfilled when errors is empty.
  return /** @type {{ -readonly [P in keyof T]: Awaited<T[P]> }} */ (fulfilled);
}

/**
 * @param {string} text
 * @returns {unknown}
 */
function parseJSON(text) {
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(text);
    return parsed;
  } catch {
    return;
  }
}

/**
 * @param {http.IncomingHttpHeaders | undefined} rawHeaders
 * @returns {Map<string, string>}
 */
function normalizeHeaders(rawHeaders) {
  /** @type {Map<string, string>} */
  const headers = new Map();
  for (const [key, value] of Object.entries(rawHeaders ?? {})) {
    if (value === undefined) {
      continue;
    }
    headers.set(key.toLowerCase(), Array.isArray(value) ? value.join(", ") : value);
  }
  return headers;
}

/**
 * `gh api --include --paginate --jq .` prints each response's status and
 * headers, then one JSON value and a newline for each successful page.
 * @param {string} stdout
 * @returns {Array<{ status: number, headers: Map<string, string>, body: unknown }>}
 */
export function responsePages(stdout) {
  const blocks = stdout.split(/^(?=HTTP\/[\d.]+ \d{3}\b)/m);
  return blocks
    .filter((block) => block.length > 0)
    .map((block) => {
      const [head = "", ...body] = block.split(/\r?\n\r?\n/);
      const [line = "", ...fields] = head.split(/\r?\n/);
      /** @type {Map<string, string>} */
      const headers = new Map(
        fields.map((field) => {
          const colon = field.indexOf(":");
          return [field.slice(0, colon).toLowerCase(), field.slice(colon + 1).trim()];
        }),
      );
      return {
        status: Number(/^HTTP\/[\d.]+ (\d{3})\b/.exec(line)?.[1]),
        headers,
        body: parseJSON(body.join("\n\n")),
      };
    });
}

/**
 * Sleeps until `elapsedDeadline` (in seconds from watcher start) or until
 * `remaining()` hits 0. Clamps each `setTimeout` call to Node's signed 32-bit
 * timer limit so long waits never collapse to 1 ms.
 *
 * @param {number} elapsedDeadline
 * @param {{ elapsed: () => number, remaining: () => number, sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<void>}
 */
export async function waitUntilElapsed(elapsedDeadline, { elapsed, remaining, sleep = delay }) {
  for (;;) {
    const seconds = Math.min(elapsedDeadline - elapsed(), remaining());
    if (seconds <= 0) {
      break;
    }
    await sleep(Math.min(Math.ceil(1000 * seconds), 2 ** 31 - 1));
  }
}

/**
 * Shared retry and rate-limit backoff state machine for polling scripts.
 * Tracks ordinary consecutive failures, bounded single auth-recovery retries,
 * and repeated secondary rate-limit exponential backoff separately.
 * Keep the 60s fallback for an expired reset time even during fast polling.
 *
 * @param {{ interval?: number | undefined, maxFailures?: number | undefined, now?: (() => number) | undefined }} options
 */
export function createRateLimitBackoff({ interval = 60, maxFailures = MAX_QUERY_FAILURES, now = () => Date.now() }) {
  let failures = 0;
  let authFailures = 0;
  let secondaryFailures = 0;
  let previousSecondaryWait = 0;

  return {
    reset() {
      failures = 0;
      authFailures = 0;
      secondaryFailures = 0;
      previousSecondaryWait = 0;
    },

    /**
     * Evaluates a rate-limited QueryError and returns either abort or wait.
     * @param {RateLimitInfo} rateLimit
     * @param {{ once?: boolean | undefined, timedOut?: boolean | undefined, timeout?: number | undefined }} [options]
     * @returns {RateLimitDecision}
     */
    onRateLimit(rateLimit, { once = false, timedOut = false, timeout = 0 } = {}) {
      const description = formatRateLimit(rateLimit);
      if (once) {
        return { action: "abort", kind: "queryFailed", description, message: `GitHub query failed: ${description}` };
      }
      if (timedOut) {
        return {
          action: "abort",
          kind: "timeout",
          description,
          message: `timed out after ${timeout} s; ${description}`,
        };
      }
      const untilReset = (rateLimit.notBefore - now()) / 1000;
      let waitSeconds = untilReset > 0 ? untilReset : interval;
      if (rateLimit.kind === "secondary") {
        // GitHub asks for exponential backoff and a separate stop on repeated secondary limits.
        secondaryFailures++;
        if (secondaryFailures >= maxFailures) {
          return {
            action: "abort",
            kind: "queryFailed",
            description,
            message: `GitHub query failed: ${description}; hit ${secondaryFailures} secondary limits`,
          };
        }
        waitSeconds = Math.max(waitSeconds, previousSecondaryWait * 2);
        previousSecondaryWait = waitSeconds;
      }
      return { action: "wait", description, waitSeconds };
    },

    /**
     * Evaluates a non-rate-limit QueryError and returns either abort or retry.
     * @param {QueryError} error
     * @param {{ once?: boolean | undefined, timedOut?: boolean | undefined, timeout?: number | undefined }} [options]
     * @returns {FailureDecision}
     */
    onFailure(error, { once = false, timedOut = false, timeout = 0 } = {}) {
      if (error.authError) {
        authFailures++;
        const gaveUp = !error.retryable || once || authFailures > 1;
        if (gaveUp || timedOut) {
          return abortDecision(gaveUp, timeout, error.message, "GitHub query failed");
        }
        return { action: "retry", failures: authFailures, maxFailures: 1, authRetry: true };
      }
      failures++;
      const gaveUp = !error.retryable || once || failures >= maxFailures;
      if (gaveUp || timedOut) {
        const suffix = failures > 1 ? ` ${failures} times in a row` : "";
        return abortDecision(gaveUp, timeout, error.message, `GitHub query failed${suffix}`);
      }
      return { action: "retry", failures, maxFailures };
    },
  };
}

/**
 * Extracts the `rel="next"` URL from an RFC 8288 `Link` header, or null if absent.
 * @param {Map<string, string>} headers
 * @returns {string | null}
 */
function nextPageLink(headers) {
  const link = headers.get("link");
  if (link === undefined || link.length === 0) {
    return null;
  }
  for (const part of link.split(",")) {
    const match = /<([^>]+)>/.exec(part);
    if (match?.[1] === undefined || match[1].length === 0) {
      continue;
    }
    if (/;\s*rel=(?:"next"|next)(?:\s*;|\s*$)/i.test(part.slice(match.index + match[0].length))) {
      return match[1];
    }
  }
  return null;
}

/**
 * Returns true when a REST response's `Link` header advertises a next page.
 * @param {Map<string, string>} headers
 * @returns {boolean}
 */
function hasNextPageLink(headers) {
  return nextPageLink(headers) !== null;
}

/**
 * GitHub REST `per_page` size for a request path (defaults to GitHub's 30).
 * @param {string} path
 * @returns {number}
 */
function perPageOf(path) {
  try {
    const raw = new URL(path, "https://api.github.invalid/").searchParams.get("per_page");
    if (raw !== null && /^\d+$/.test(raw)) {
      return Number(raw);
    }
  } catch {
    // Fall back to GitHub's default page size when the path cannot be parsed.
  }
  return 30;
}

/**
 * Returns true when a single-page REST response can safely be revalidated with
 * `If-None-Match` on subsequent polls without risking missed later pages.
 * @param {string} path
 * @param {boolean} paginate
 * @param {Array<{ status: number, headers: Map<string, string>, body: unknown }>} pages
 * @returns {boolean}
 */
function isCacheableRestResponse(path, paginate, pages) {
  const page = pages[0];
  if (pages.length !== 1 || !page || page.status !== 200 || page.body === undefined) {
    return false;
  }
  const etag = page.headers.get("etag")?.trim();
  if (etag === undefined || etag.length === 0) {
    return false;
  }
  if (!paginate) {
    return true;
  }
  if (hasNextPageLink(page.headers)) {
    return false;
  }
  // A bare JSON array at exact page capacity has no `total_count` in page 1, so
  // an item appended onto page 2 could leave page 1's ETag unchanged.
  if (Array.isArray(page.body) && page.body.length >= perPageOf(path)) {
    return false;
  }
  return true;
}

/**
 * Returns true when a GraphQL document is a mutation (must stay on CLI and never retry).
 * @param {string} query
 * @returns {boolean}
 */
function isGraphqlMutation(query) {
  const stripped = query.replace(/^(?:\s|#[^\r\n]*(?:\r?\n|$))*/g, "");
  return /^mutation\b/.test(stripped);
}

/**
 * Returns true when `token` is a single-line non-empty token safe for an Authorization header.
 * @param {string} token
 * @returns {boolean}
 */
function isValidToken(token) {
  return token.length > 0 && !/[\s\x00-\x1f\x7f]/.test(token);
}

/**
 * Finds the next forward-pagination cursor in a GraphQL `data` payload,
 * matching `gh api graphql --paginate` while skipping `pageInfo` blocks that
 * only select backward pagination (`hasPreviousPage` without `hasNextPage`).
 * @param {unknown} node
 * @returns {string | null}
 */
function findGraphqlNextCursor(node) {
  if (node === null || typeof node !== "object") {
    return null;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const cursor = findGraphqlNextCursor(item);
      if (cursor !== null) {
        return cursor;
      }
    }
    return null;
  }
  const pageInfo = isRecord(node) ? node.pageInfo : undefined;
  if (
    isRecord(pageInfo) &&
    typeof pageInfo.hasNextPage === "boolean" &&
    pageInfo.hasNextPage &&
    typeof pageInfo.endCursor === "string" &&
    pageInfo.endCursor.length > 0
  ) {
    return pageInfo.endCursor;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "pageInfo") {
      continue;
    }
    const cursor = findGraphqlNextCursor(value);
    if (cursor !== null) {
      return cursor;
    }
  }
  return null;
}

/**
 * @param {unknown} text
 * @param {number} [maxLength]
 * @returns {string}
 */
function firstLine(text, maxLength = 240) {
  const raw = typeof text === "string" ? text : "";
  return (raw.trim().split(/\r?\n/, 1)[0] ?? "").slice(0, maxLength);
}

/**
 * @param {SamlSsoInfo} sso
 * @param {string} fallback
 * @returns {string}
 */
function formatSamlMessage(sso, fallback) {
  const detail = firstLine(sso.message ?? fallback);
  const urlPart = sso.url !== null && sso.url.length > 0 ? ` (${sso.url})` : "";
  return `GitHub SAML SSO authorization required${urlPart}${detail.length > 0 ? `: ${detail}` : ""}`;
}

/**
 * @param {unknown} body
 * @returns {GraphqlErrorLike[]}
 */
function extractGraphqlErrors(body) {
  if (!isRecord(body) || !Array.isArray(body.errors)) {
    return [];
  }
  /** @type {GraphqlErrorLike[]} */
  const errors = [];
  for (const item of body.errors) {
    if (isRecord(item)) {
      errors.push(item);
    }
  }
  return errors;
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {http.IncomingMessage} res
 * @param {string | undefined} encoding
 * @returns {NodeJS.ReadableStream}
 */
function decompressStream(res, encoding) {
  if (encoding === "gzip" || encoding === "x-gzip") {
    return res.pipe(createGunzip());
  }
  if (encoding === "deflate") {
    return res.pipe(createInflate());
  }
  if (encoding === "br") {
    return res.pipe(createBrotliDecompress());
  }
  return res;
}

/**
 * @param {boolean} gaveUp
 * @param {number} timeout
 * @param {string} message
 * @param {string} label
 * @returns {FailureDecision}
 */
function abortDecision(gaveUp, timeout, message, label) {
  const reason = gaveUp ? label : `timed out after ${timeout} s; GitHub query failed`;
  return { action: "abort", kind: gaveUp ? "queryFailed" : "timeout", message: `${reason}: ${message}` };
}

/**
 * @param {HttpsResponse} response
 * @param {string} label
 * @param {readonly GraphqlErrorLike[]} [graphqlErrors]
 * @returns {QueryError}
 */
function classifyHttpsFailure(response, label, graphqlErrors = []) {
  const sso = samlSsoOf(response, graphqlErrors);
  if (sso !== undefined) {
    return new QueryError(formatSamlMessage(sso, response.rawBody), {
      retryable: false,
      status: response.status,
      sso,
    });
  }
  const firstGraphqlMsg = typeof graphqlErrors[0]?.message === "string" ? graphqlErrors[0].message : undefined;
  const bodyMsg = bodyMessage(response.body);
  const detail = firstLine(firstGraphqlMsg ?? bodyMsg ?? response.rawBody);
  const suffix = detail.length > 0 ? `: ${detail}` : "";
  if (response.status === 401) {
    return new QueryError(`GitHub API ${label} returned HTTP 401${suffix}`, {
      retryable: true,
      status: 401,
      authError: true,
    });
  }
  const rateLimit = rateLimitOf(response, graphqlErrors);
  const planLimit = response.status === 403 && RULESETS_PLAN_LIMIT.test(detail);
  const retryable = !planLimit && !hasTerminalGraphqlError(graphqlErrors);
  return new QueryError(`GitHub API ${label} returned HTTP ${response.status}${suffix}`, {
    retryable,
    rateLimit: retryable || planLimit ? rateLimit : undefined,
    status: response.status,
  });
}

/**
 * @param {readonly GraphqlErrorLike[]} graphqlErrors
 * @returns {boolean}
 */
function hasTerminalGraphqlError(graphqlErrors) {
  return graphqlErrors.some(
    (error) => typeof error.type === "string" && ["NOT_FOUND", "FORBIDDEN", "UNAUTHORIZED"].includes(error.type),
  );
}

/**
 * @param {string} label
 * @param {string} detail
 * @param {number} code
 * @param {{ status: number, headers: Map<string, string>, body: unknown } | undefined} response
 * @param {boolean} allowAuthRetry
 * @returns {QueryError | null}
 */
function buildCliAuthFailure(label, detail, code, response, allowAuthRetry) {
  if (code !== 4 && response?.status !== 401) {
    return null;
  }
  return new QueryError(`${label}${detail.length > 0 ? `: ${detail}` : ""}`, {
    retryable: allowAuthRetry,
    status: response?.status ?? 401,
    authError: true,
  });
}

/**
 * @param {string} label
 * @param {number} code
 * @param {string} detail
 * @param {{ status: number, headers: Map<string, string>, body: unknown } | undefined} response
 * @param {readonly GraphqlErrorLike[]} graphqlErrors
 * @param {boolean} allowAuthRetry
 * @returns {QueryError}
 */
/**
 * @param {boolean} planLimit
 * @param {string | undefined} bodyMsg
 * @param {string} detail
 * @returns {string}
 */
function resolveCliErrorMessage(planLimit, bodyMsg, detail) {
  if (!planLimit) {
    return detail;
  }
  const bodyLine = firstLine(bodyMsg);
  return bodyLine.length > 0 ? bodyLine : detail;
}

/**
 * @param {string} label
 * @param {number} code
 * @param {string} detail
 * @param {{ status: number, headers: Map<string, string>, body: unknown } | undefined} response
 * @param {readonly GraphqlErrorLike[]} graphqlErrors
 * @param {boolean} allowAuthRetry
 * @returns {QueryError}
 */
function buildCliHttpFailure(label, code, detail, response, graphqlErrors, allowAuthRetry) {
  const auth = buildCliAuthFailure(label, detail, code, response, allowAuthRetry);
  if (auth !== null) {
    return auth;
  }
  const bodyMsg = bodyMessage(response?.body);
  const planLimit = response?.status === 403 && RULESETS_PLAN_LIMIT.test(bodyMsg ?? detail);
  const retryable = allowAuthRetry && !planLimit && !hasTerminalGraphqlError(graphqlErrors);
  const rateLimit =
    response !== undefined && allowAuthRetry && (retryable || planLimit)
      ? rateLimitOf(response, graphqlErrors)
      : undefined;
  const message = resolveCliErrorMessage(planLimit, bodyMsg, detail);
  return new QueryError(`${label}${message.length > 0 ? `: ${message}` : ""}`, {
    retryable,
    rateLimit,
    status: response?.status,
  });
}

/**
 * @param {string} executable
 * @param {readonly string[]} args
 * @param {number} code
 * @param {string} stderr
 * @param {Array<{ status: number, headers: Map<string, string>, body: unknown }>} pages
 * @param {boolean} allowAuthRetry
 * @returns {QueryError}
 */
function classifyCliFailure(executable, args, code, stderr, pages, allowAuthRetry) {
  const response = pages.at(-1);
  const graphqlErrors = args[1] === "graphql" ? extractGraphqlErrors(response?.body) : [];
  const sso = response !== undefined ? samlSsoOf(response, graphqlErrors) : undefined;
  if (sso !== undefined) {
    return new QueryError(formatSamlMessage(sso, stderr), { retryable: false, status: response?.status, sso });
  }
  const label = `${executable} ${args.slice(0, 2).join(" ")} exited ${code}`;
  const stderrLine = firstLine(stderr);
  const detail = stderrLine.length > 0 ? stderrLine : firstLine(bodyMessage(response?.body));
  return buildCliHttpFailure(label, code, detail, response, graphqlErrors, allowAuthRetry);
}

/**
 * Low-level GitHub client sharing `GH_TOKEN`/`GITHUB_TOKEN` stripping,
 * keep-alive `node:https` reads for `github.com` (with one-time token lookup
 * via `<executable> auth token --hostname github.com`), clean CLI fallback for
 * enterprise hosts/custom wrappers/mutations, in-memory ETag (`If-None-Match`)
 * revalidation for single-page REST reads, single bounded `401` token-refresh
 * recovery on reads, SAML SSO diagnostics, and rate-limit error classification.
 *
 * @param {string} executable GitHub CLI name on PATH, or a path to it.
 * @param {{
 *   env?: NodeJS.ProcessEnv | undefined,
 *   host?: string | undefined,
 *   apiBaseUrl?: string | undefined,
 *   agent?: import("node:https").Agent | import("node:http").Agent | undefined,
 *   timeoutMs?: number | undefined,
 *   cliTimeoutMs?: number | undefined,
 * }} [options]
 * @returns {GhClient}
 */
export function createGhClient(
  executable,
  {
    env = process.env,
    host,
    apiBaseUrl,
    agent: providedAgent,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    cliTimeoutMs = timeoutMs,
  } = {},
) {
  const baseUrl = new URL(apiBaseUrl ?? DEFAULT_API_BASE_URL);
  const baseHref = baseUrl.href.endsWith("/") ? baseUrl.href : `${baseUrl.href}/`;
  const ghHost = (host ?? env.GH_HOST)?.trim().toLowerCase();
  const httpsEligible =
    (apiBaseUrl !== undefined && apiBaseUrl.length > 0) ||
    ghHost === undefined ||
    ghHost.length === 0 ||
    ghHost === "github.com";
  const plainGh = basename(executable) === "gh";

  /** @type {Map<string, { etag: string, value: unknown }>} */
  const etagCache = new Map();
  /** @type {"https" | "cli" | null} */
  let transport = httpsEligible ? null : "cli";
  /** @type {string | null} */
  let activeToken = null;
  let pendingTokenRefresh = false;
  /** @type {Promise<"https" | "cli"> | null} */
  let initPromise = null;
  /** @type {{ forToken: string | null, promise: Promise<{ ok: boolean, changed: boolean, token: string | null, code?: number | null, detail?: string }>, retryPoll: boolean } | null} */
  let refreshPromise = null;
  /** @type {import("node:https").Agent | import("node:http").Agent | null} */
  let ownedAgent = null;

  function getAgent() {
    if (providedAgent) {
      return providedAgent;
    }
    ownedAgent ??=
      baseUrl.protocol === "http:" ? new http.Agent({ keepAlive: true }) : new https.Agent({ keepAlive: true });
    return ownedAgent;
  }

  /**
   * @param {string} key
   * @param {{ etag: string, value: unknown }} entry
   */
  function rememberEtag(key, entry) {
    etagCache.delete(key);
    if (etagCache.size >= MAX_ETAG_CACHE_ENTRIES) {
      const oldest = etagCache.keys().next().value;
      if (oldest !== undefined) {
        etagCache.delete(oldest);
      }
    }
    etagCache.set(key, entry);
  }

  /**
   * @param {readonly string[]} args
   * @param {{ input?: string | undefined, retryable?: boolean | undefined }} [options]
   * @returns {Promise<CliRunResult>}
   */
  function run(args, { input, retryable = true } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, {
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        env: sanitizedEnv(env, { host }),
        signal: AbortSignal.timeout(cliTimeoutMs),
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
        stdout += chunk;
      });
      child.stderr?.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
        stderr += chunk;
      });
      child.on("error", (error) => {
        reject(
          error.name === "AbortError"
            ? new QueryError(`GitHub CLI "${executable}" timed out after ${cliTimeoutMs} ms`, { retryable })
            : new QueryError(`cannot run GitHub CLI "${executable}": ${error.message}`, { retryable: false }),
        );
      });
      if (child.stdin) {
        // If the CLI exits early, report its exit status and error output.
        child.stdin.on("error", (error) => {
          if (!isRecord(error) || error.code !== "EPIPE") {
            reject(new QueryError(`cannot write to "${executable}": ${errorMessage(error)}`, { retryable }));
          }
        });
        child.stdin.end(input);
      }
      child.on("close", (code) => {
        resolve({ code, stdout, stderr });
      });
    });
  }

  async function fetchToken() {
    const { code, stdout, stderr } = await run(["auth", "token", "--hostname", "github.com"]);
    const token = stdout.trim();
    if (code === 0 && isValidToken(token)) {
      return { ok: true, token };
    }
    return { ok: false, code, detail: firstLine(stderr) };
  }

  function ensureTransport() {
    if (transport !== null) {
      return Promise.resolve(transport);
    }
    if (initPromise !== null) {
      return initPromise;
    }
    initPromise = (async () => {
      const result = await fetchToken();
      if (result.ok && result.token !== undefined) {
        activeToken = result.token;
        transport = "https";
      } else {
        transport = "cli";
      }
      return transport;
    })().finally(() => {
      initPromise = null;
    });
    return initPromise;
  }

  /**
   * @param {string | null} failedToken
   * @param {{ retryPoll?: boolean }} [options]
   * @returns {Promise<{ ok: boolean, changed: boolean, token: string | null, code?: number | null, detail?: string }>}
   */
  function refreshToken(failedToken, { retryPoll = false } = {}) {
    if (activeToken !== null && activeToken !== failedToken) {
      return Promise.resolve({ ok: true, changed: true, token: activeToken });
    }
    if (refreshPromise !== null && refreshPromise.forToken === failedToken) {
      return refreshPromise.promise;
    }
    const promise = (async () => {
      const result = await fetchToken();
      if (!result.ok || result.token === undefined) {
        return { ok: false, changed: false, token: null, code: result.code ?? null, detail: result.detail ?? "" };
      }
      const changed = result.token !== failedToken;
      if (changed) {
        activeToken = result.token;
        etagCache.clear();
      }
      return { ok: true, changed, token: activeToken };
    })().finally(() => {
      if (refreshPromise?.promise === promise) {
        refreshPromise = null;
      }
    });
    refreshPromise = { forToken: failedToken, promise, retryPoll };
    return promise;
  }

  /**
   * @param {URL} url
   * @param {string} method
   * @param {string | null} token
   * @param {Record<string, string>} extraHeaders
   * @param {string | undefined} body
   * @param {number} [redirectCount]
   * @returns {Promise<HttpsResponse>}
   */
  function requestOnce(url, method, token, extraHeaders, body, redirectCount = 0) {
    return new Promise((resolve, reject) => {
      const mod = url.protocol === "http:" ? http : https;
      /** @type {Record<string, string>} */
      const headers = {
        "User-Agent": USER_AGENT,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        "Accept-Encoding": "gzip, deflate, br",
        ...extraHeaders,
      };
      if (token !== null && token.length > 0 && url.origin === baseUrl.origin) {
        headers.Authorization = `Bearer ${token}`;
      }
      const payload = body === undefined ? null : Buffer.from(body, "utf8");
      if (payload !== null) {
        headers["Content-Type"] = "application/json; charset=utf-8";
        headers["Content-Length"] = String(payload.length);
      }
      let settled = false;
      /** @param {HttpsResponse} value */
      const resolveOnce = (value) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      /** @param {unknown} err */
      const rejectOnce = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const req = mod.request(url, { method, agent: getAgent(), headers }, (res) => {
        const status = res.statusCode ?? 0;
        const responseHeaders = normalizeHeaders(res.headers);
        const isRedirect = status === 301 || status === 302 || status === 307 || status === 308;
        const location = responseHeaders.get("location");
        if (
          isRedirect &&
          location !== undefined &&
          location.length > 0 &&
          (method === "GET" || status === 307 || status === 308)
        ) {
          res.resume();
          handleRedirect({ url, location, method, token, extraHeaders, body, redirectCount })
            .then(resolveOnce, rejectOnce)
            .catch(rejectOnce);
          return;
        }
        if (status === 304 || status === 204) {
          res.resume();
          res.on("end", () => {
            resolveOnce({ status, headers: responseHeaders, body: undefined, rawBody: "" });
          });
          res.on("error", (error) => {
            rejectOnce(new QueryError(`GitHub API ${method} ${url.pathname} stream error: ${error.message}`));
          });
          return;
        }
        const encoding = responseHeaders.get("content-encoding")?.toLowerCase().trim();
        const stream = decompressStream(res, encoding);
        /** @type {Buffer[]} */
        const chunks = [];
        stream.on("data", (/** @type {Buffer | string} */ chunk) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        stream.on("end", () => {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          resolveOnce({ status, headers: responseHeaders, body: parseJSON(rawBody), rawBody });
        });
        /** @param {Error} error */
        const onStreamError = (error) => {
          rejectOnce(new QueryError(`GitHub API ${method} ${url.pathname} failed: ${error.message}`));
        };
        res.on("error", onStreamError);
        if (stream !== res) {
          stream.on("error", onStreamError);
        }
      });

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`request timed out after ${timeoutMs} ms`));
      });
      req.on("error", (error) => {
        rejectOnce(new QueryError(`GitHub API ${method} ${url.pathname} failed: ${error.message}`));
      });
      if (payload !== null) {
        req.write(payload);
      }
      req.end();
    });
  }

  /**
   * @param {{
   *   url: URL,
   *   location: string,
   *   method: string,
   *   token: string | null,
   *   extraHeaders: Record<string, string>,
   *   body: string | undefined,
   *   redirectCount: number,
   * }} redirect
   * @returns {Promise<HttpsResponse>}
   */
  function handleRedirect({ url, location, method, token, extraHeaders, body, redirectCount }) {
    if (redirectCount >= MAX_REDIRECTS) {
      return Promise.reject(new QueryError(`GitHub API ${method} ${url.pathname} exceeded ${MAX_REDIRECTS} redirects`));
    }
    /** @type {URL} */
    let nextUrl;
    try {
      nextUrl = new URL(location, url);
    } catch {
      return Promise.reject(new QueryError(`GitHub API ${method} ${url.pathname} returned invalid redirect location`));
    }
    if (
      (nextUrl.protocol !== "https:" && nextUrl.protocol !== "http:") ||
      (url.protocol === "https:" && nextUrl.protocol !== "https:")
    ) {
      return Promise.reject(
        new QueryError(`GitHub API ${method} ${url.pathname} redirected to disallowed protocol ${nextUrl.protocol}`, {
          retryable: false,
        }),
      );
    }
    const nextHeaders = nextUrl.origin === baseUrl.origin ? extraHeaders : {};
    return requestOnce(nextUrl, method, token, nextHeaders, body, redirectCount + 1);
  }

  /** @returns {Promise<boolean>} */
  async function ensureFreshToken() {
    if (!pendingTokenRefresh && refreshPromise === null) {
      return false;
    }
    const retryPoll = pendingTokenRefresh || refreshPromise?.retryPoll === true;
    pendingTokenRefresh = false;
    const outcome = await (refreshPromise?.promise ?? refreshToken(activeToken, { retryPoll }));
    if (!outcome.ok) {
      const reason =
        outcome.detail !== undefined && outcome.detail.length > 0
          ? outcome.detail
          : `exit ${String(outcome.code ?? "")}`;
      throw new QueryError(
        `GitHub authentication failed: ${executable} auth token --hostname github.com failed (${reason})`,
        { retryable: !retryPoll, status: 401, authError: true },
      );
    }
    return retryPoll || outcome.changed;
  }

  /**
   * @template T
   * @param {(token: string | null) => Promise<T>} executeWithToken
   * @returns {Promise<T>}
   */
  async function withHttpsAuth(executeWithToken) {
    const refreshedBeforeRequest = await ensureFreshToken();
    const usedToken = activeToken;
    try {
      return await executeWithToken(usedToken);
    } catch (error) {
      if (!(error instanceof QueryError) || error.status !== 401 || !error.authError) {
        throw error;
      }
      return retryAfter401(error, usedToken, refreshedBeforeRequest, executeWithToken);
    }
  }

  /**
   * @template T
   * @param {QueryError} error
   * @param {string | null} usedToken
   * @param {boolean} refreshedBeforeRequest
   * @param {(token: string | null) => Promise<T>} executeWithToken
   * @returns {Promise<T>}
   */
  async function retryAfter401(error, usedToken, refreshedBeforeRequest, executeWithToken) {
    if (refreshedBeforeRequest) {
      throw new QueryError(`${error.message} (after refreshing token via ${executable})`, {
        retryable: false,
        status: 401,
        authError: true,
      });
    }
    if (pendingTokenRefresh && usedToken === activeToken) {
      throw new QueryError(`${error.message} (${executable} auth token already checked for this poll)`, {
        retryable: true,
        status: 401,
        authError: true,
      });
    }
    const outcome = await refreshToken(usedToken);
    if (outcome.ok && outcome.changed) {
      try {
        return await executeWithToken(outcome.token);
      } catch (retryError) {
        if (retryError instanceof QueryError && retryError.status === 401 && retryError.authError) {
          throw new QueryError(`${retryError.message} (after refreshing token via ${executable})`, {
            retryable: false,
            status: 401,
            authError: true,
          });
        }
        throw retryError;
      }
    }
    pendingTokenRefresh = true;
    const detail = outcome.detail ?? "";
    const suffix = outcome.ok
      ? ` (${executable} auth token returned the same token)`
      : ` (${executable} auth token failed${detail.length > 0 ? `: ${detail}` : ""})`;
    throw new QueryError(`${error.message}${suffix}`, {
      retryable: true,
      status: 401,
      authError: true,
    });
  }

  /**
   * @param {string} path
   * @param {URL} firstUrl
   * @param {HttpsResponse} firstPage
   * @param {string | null} token
   * @returns {Promise<HttpsResponse[]>}
   */
  async function readRemainingRestPages(path, firstUrl, firstPage, token) {
    const pages = [firstPage];
    const seenUrls = new Set([firstUrl.href]);
    let nextHref = nextPageLink(firstPage.headers);
    while (nextHref !== null) {
      /** @type {URL} */
      let nextUrl;
      try {
        nextUrl = new URL(nextHref, baseHref);
      } catch {
        throw new QueryError(`GitHub API ${path} returned invalid pagination Link`, { retryable: false });
      }
      if (nextUrl.origin !== baseUrl.origin) {
        throw new QueryError(`GitHub API ${path} returned off-origin pagination Link (${nextUrl.origin})`, {
          retryable: false,
        });
      }
      if (seenUrls.has(nextUrl.href)) {
        break;
      }
      seenUrls.add(nextUrl.href);
      const page = await requestOnce(nextUrl, "GET", token, {}, undefined);
      if (page.status < 200 || page.status >= 300) {
        throw classifyHttpsFailure(page, path);
      }
      if (page.body === undefined) {
        throw new QueryError(`GitHub API ${path} did not return JSON`);
      }
      pages.push(page);
      nextHref = nextPageLink(page.headers);
    }
    return pages;
  }

  /**
   * @param {string} cacheKey
   * @param {string} path
   * @param {boolean} paginate
   * @param {Array<{ status: number, headers: Map<string, string>, body: unknown }>} pages
   * @param {unknown} value
   */
  function updateEtagCache(cacheKey, path, paginate, pages, value) {
    const etag = pages[0]?.headers.get("etag")?.trim();
    if (isCacheableRestResponse(path, paginate, pages) && etag !== undefined && etag.length > 0) {
      rememberEtag(cacheKey, { etag, value: structuredClone(value) });
    } else {
      etagCache.delete(cacheKey);
    }
  }

  /**
   * @param {string} cacheKey
   * @param {{ etag: string, value: unknown }} cached
   * @param {Map<string, string>} headers
   * @returns {unknown}
   */
  function refreshCachedValue(cacheKey, cached, headers) {
    const refreshedEtag = headers.get("etag")?.trim();
    rememberEtag(cacheKey, {
      etag: refreshedEtag !== undefined && refreshedEtag.length > 0 ? refreshedEtag : cached.etag,
      value: cached.value,
    });
    return structuredClone(cached.value);
  }

  /**
   * @param {string} path
   * @param {{ paginate?: boolean | undefined }} [options]
   * @returns {Promise<unknown>}
   */
  function restHttps(path, { paginate = true } = {}) {
    const cacheKey = `${paginate ? "P" : "S"}:${path}`;
    const firstUrl = new URL(path.replace(/^\/+/, ""), baseHref);
    return withHttpsAuth(async (token) => {
      const cached = etagCache.get(cacheKey);
      /** @type {Record<string, string>} */
      const firstHeaders = cached !== undefined ? { "If-None-Match": cached.etag } : {};
      const firstPage = await requestOnce(firstUrl, "GET", token, firstHeaders, undefined);
      if (cached !== undefined && firstPage.status === 304) {
        return refreshCachedValue(cacheKey, cached, firstPage.headers);
      }
      if (firstPage.status < 200 || firstPage.status >= 300) {
        throw classifyHttpsFailure(firstPage, path);
      }
      if (firstPage.body === undefined) {
        throw new QueryError(`GitHub API ${path} did not return JSON`);
      }
      const pages = paginate ? await readRemainingRestPages(path, firstUrl, firstPage, token) : [firstPage];
      const value = paginate ? pages.map((page) => page.body) : firstPage.body;
      updateEtagCache(cacheKey, path, paginate, pages, value);
      return value;
    });
  }

  /**
   * @param {string} query
   * @param {Record<string, unknown>} [variables]
   * @param {{ paginate?: boolean | undefined }} [options]
   * @returns {Promise<unknown>}
   */
  function graphqlHttps(query, variables = {}, { paginate = false } = {}) {
    const graphqlUrl = new URL("graphql", baseHref);
    /** @type {Record<string, unknown>} */
    const baseVariables = {};
    for (const [name, value] of Object.entries(variables)) {
      if (value !== undefined) {
        baseVariables[name] = value;
      }
    }
    return withHttpsAuth(async (token) => {
      /** @type {unknown[]} */
      const pages = [];
      /** @type {Set<string>} */
      const seenCursors = new Set();
      let cursor = baseVariables.endCursor;
      for (;;) {
        const pageVariables = cursor === undefined ? baseVariables : { ...baseVariables, endCursor: cursor };
        const response = await requestOnce(
          graphqlUrl,
          "POST",
          token,
          {},
          JSON.stringify({ query, variables: pageVariables }),
        );
        const graphqlErrors = extractGraphqlErrors(response.body);
        if (response.status < 200 || response.status >= 300 || graphqlErrors.length > 0) {
          throw classifyHttpsFailure(response, "graphql", graphqlErrors);
        }
        if (response.body === undefined) {
          throw new QueryError("GitHub API graphql did not return JSON");
        }
        pages.push(response.body);
        if (!paginate) {
          return response.body;
        }
        const data = isRecord(response.body) ? response.body.data : undefined;
        const nextCursor = findGraphqlNextCursor(data);
        if (nextCursor === null || seenCursors.has(nextCursor)) {
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      return pages;
    });
  }

  /**
   * @param {readonly string[]} args
   * @param {string | undefined} cacheKey
   * @param {Array<{ status: number, headers: Map<string, string>, body: unknown }>} pages
   * @param {boolean} allowAuthRetry
   * @returns {unknown}
   */
  function finalizeCliJson(args, cacheKey, pages, allowAuthRetry) {
    const singlePage = pages[0];
    if (!singlePage || pages.some((page) => page.body === undefined)) {
      throw new QueryError(`${executable} ${args.slice(0, 2).join(" ")} did not return JSON`, {
        retryable: allowAuthRetry,
      });
    }
    const paginate = args.includes("--paginate");
    const value = paginate ? pages.map((page) => page.body) : singlePage.body;
    if (cacheKey !== undefined) {
      updateEtagCache(cacheKey, args[1] ?? "", paginate, pages, value);
    }
    return value;
  }

  /**
   * @param {readonly string[]} args
   * @param {{ cacheKey?: string | undefined, allowAuthRetry?: boolean | undefined, input?: string | undefined }} [options]
   * @returns {Promise<unknown>}
   */
  /**
   * @param {readonly string[]} args
   * @param {{ cacheKey?: string | undefined, allowAuthRetry?: boolean | undefined, input?: string | undefined }} [options]
   * @returns {Promise<unknown>}
   */
  /**
   * @param {readonly string[]} args
   * @param {{ cacheKey?: string | undefined, allowAuthRetry?: boolean | undefined, input?: string | undefined }} [options]
   * @returns {Promise<unknown>}
   */
  async function json(args, { cacheKey, allowAuthRetry = true, input } = {}) {
    const cached = cacheKey !== undefined ? etagCache.get(cacheKey) : undefined;
    const etagArgs = cached !== undefined ? ["-H", `If-None-Match: ${cached.etag}`] : [];
    const { code, stdout, stderr } = await run([...args, ...etagArgs, "--include", "--jq", "."], {
      input,
      retryable: allowAuthRetry,
    });
    const pages = responsePages(stdout);
    const singlePage = pages[0];
    if (cached !== undefined && cacheKey !== undefined && pages.length === 1 && singlePage?.status === 304) {
      return refreshCachedValue(cacheKey, cached, singlePage.headers);
    }
    const graphqlErrors = args[1] === "graphql" ? extractGraphqlErrors(pages.at(-1)?.body) : [];
    if (code !== 0 || graphqlErrors.length > 0) {
      handleCliJsonFailure(executable, args, code ?? 1, stderr, pages, allowAuthRetry);
    }
    return finalizeCliJson(args, cacheKey, pages, allowAuthRetry);
  }

  /**
   * @param {string} cli
   * @param {readonly string[]} args
   * @param {number} code
   * @param {string} stderr
   * @param {Array<{ status: number, headers: Map<string, string>, body: unknown }>} pages
   * @param {boolean} allowAuthRetry
   * @returns {never}
   */
  function handleCliJsonFailure(cli, args, code, stderr, pages, allowAuthRetry) {
    const err = classifyCliFailure(cli, args, code, stderr, pages, allowAuthRetry);
    if (err.authError && allowAuthRetry) {
      etagCache.clear();
    }
    throw err;
  }

  /**
   * REST API read. With `paginate: true` (default), returns an array of page bodies.
   * @param {string} path
   * @param {{ paginate?: boolean | undefined, cliOnly?: boolean | undefined }} [options]
   * @returns {Promise<unknown>}
   */
  async function rest(path, { paginate = true, cliOnly = false } = {}) {
    if (!cliOnly && !plainGh && (await ensureTransport()) === "https") {
      return restHttps(path, { paginate });
    }
    const args = ["api", path];
    if (paginate) {
      args.push("--paginate");
    }
    return json(args, { cacheKey: `${paginate ? "P" : "S"}:${path}` });
  }

  /**
   * REST read of a plain-text response, such as a workflow job or step log.
   * @param {string} path
   * @returns {Promise<string>}
   */
  async function text(path) {
    if (!plainGh && (await ensureTransport()) === "https") {
      const url = new URL(path.replace(/^\/+/, ""), baseHref);
      return withHttpsAuth(async (token) => {
        const response = await requestOnce(url, "GET", token, {}, undefined);
        if (response.status !== 200) {
          throw classifyHttpsFailure(response, path);
        }
        return response.rawBody;
      });
    }
    const { code, stdout, stderr } = await run(["api", "--allow-escape-sequences", path]);
    if (code !== 0) {
      const message = `${executable} api ${path}: ${firstLine(stderr).length > 0 ? firstLine(stderr) : `exit ${String(code ?? "")}`}`;
      if (code === 4) {
        throw new QueryError(message, { retryable: true, status: 401, authError: true });
      }
      const httpStatus = /\(HTTP (\d{3})\)/.exec(stderr)?.[1];
      const status = httpStatus === undefined ? undefined : Number(httpStatus);
      throw new QueryError(message, {
        status,
        retryable: status === undefined || ![401, 403, 404, 410, 422].includes(status),
      });
    }
    return stdout;
  }

  /**
   * GraphQL query or mutation. Mutations always use the CLI path and never retry.
   * @param {string} query
   * @param {Record<string, unknown>} [variables]
   * @param {{ paginate?: boolean | undefined, cliOnly?: boolean | undefined }} [options]
   * @returns {Promise<unknown>}
   */
  async function graphql(query, variables = {}, { paginate = false, cliOnly = false } = {}) {
    const mutation = cliOnly || isGraphqlMutation(query);
    if (!mutation && (await ensureTransport()) === "https") {
      return graphqlHttps(query, variables, { paginate });
    }
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [name, value] of Object.entries(variables)) {
      if (value === undefined) {
        continue;
      }
      if (typeof value === "number" || typeof value === "boolean") {
        args.push("-F", `${name}=${String(value)}`);
      } else {
        args.push("-f", `${name}=${typeof value === "string" ? value : JSON.stringify(value)}`);
      }
    }
    if (paginate) {
      args.push("--paginate");
    }
    return json(args, { allowAuthRetry: !mutation });
  }

  /** Tears down any keep-alive sockets created by this client. */
  function close() {
    ownedAgent?.destroy();
    ownedAgent = null;
  }

  return { executable, run, json, rest, text, graphql, close };
}
