// Keep-alive `node:https` GitHub API transport, RFC 8288 / GraphQL pagination,
// bounded ETag cache, and single bounded `401` token-refresh recovery.

import http from "node:http";
import https from "node:https";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { QueryError, classifyHttpsFailure, extractGraphqlErrors, firstLine } from "./gh-rate-limit.mjs";

/**
 * @typedef {import("./gh-rate-limit.mjs").HttpsResponse & { startedAt: number }} HttpsResponse
 * @typedef {{ code: number | null, stdout: string, stderr: string }} CliRunResult
 * @typedef {{ etag: string, value: unknown }} CachedEtagEntry
 * @typedef {{
 *   get: (key: string) => CachedEtagEntry | undefined,
 *   clear: () => void,
 *   update: (cacheKey: string, path: string, paginate: boolean, pages: Array<{ status: number, headers: Map<string, string>, body: unknown }>, value: unknown) => void,
 *   refresh: (cacheKey: string, cached: CachedEtagEntry, headers: Map<string, string>) => unknown,
 * }} EtagCache
 */

/** Bounded in-memory ETag cache size per client instance (protects long-running watchers). */
const MAX_ETAG_CACHE_ENTRIES = 128;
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
 * @param {string} text
 * @returns {unknown}
 */
export function parseJSON(text) {
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(text);
    return parsed;
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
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
  if (nextPageLink(page.headers) !== null) {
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
export function isGraphqlMutation(query) {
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
  const pageInfo = isRecord(node) ? node["pageInfo"] : undefined;
  if (
    isRecord(pageInfo) &&
    typeof pageInfo["hasNextPage"] === "boolean" &&
    pageInfo["hasNextPage"] &&
    typeof pageInfo["endCursor"] === "string" &&
    pageInfo["endCursor"].length > 0
  ) {
    return pageInfo["endCursor"];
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
 * Bounded LRU ETag cache shared between direct HTTPS and CLI REST reads.
 * @returns {EtagCache}
 */
export function createEtagCache() {
  /** @type {Map<string, CachedEtagEntry>} */
  const entries = new Map();

  /**
   * @param {string} key
   * @param {CachedEtagEntry} entry
   */
  function remember(key, entry) {
    entries.delete(key);
    if (entries.size >= MAX_ETAG_CACHE_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) {
        entries.delete(oldest);
      }
    }
    entries.set(key, entry);
  }

  return {
    get: (key) => entries.get(key),
    clear: () => {
      entries.clear();
    },
    update(cacheKey, path, paginate, pages, value) {
      const etag = pages[0]?.headers.get("etag")?.trim();
      if (isCacheableRestResponse(path, paginate, pages) && etag !== undefined && etag.length > 0) {
        remember(cacheKey, { etag, value: structuredClone(value) });
      } else {
        entries.delete(cacheKey);
      }
    },
    refresh(cacheKey, cached, headers) {
      const refreshedEtag = headers.get("etag")?.trim();
      remember(cacheKey, {
        etag: refreshedEtag !== undefined && refreshedEtag.length > 0 ? refreshedEtag : cached.etag,
        value: cached.value,
      });
      return structuredClone(cached.value);
    },
  };
}

/**
 * @param {{
 *   baseUrl: URL,
 *   httpsEligible: boolean,
 *   executable: string,
 *   run: (args: readonly string[], options?: { input?: string | undefined, retryable?: boolean | undefined }) => Promise<CliRunResult>,
 *   etagCache: EtagCache,
 *   timeoutMs: number,
 *   providedAgent: import("node:https").Agent | import("node:http").Agent | undefined,
 *   beforeRequest?: (() => void) | undefined,
 *   onRateLimit?: ((error: QueryError, limit: import("./gh-rate-limit.mjs").RateLimitInfo, startedAt: number) => void) | undefined,
 * }} config
 */
export function createHttpsTransport({
  baseUrl,
  httpsEligible,
  executable,
  run,
  etagCache,
  timeoutMs,
  providedAgent,
  beforeRequest,
  onRateLimit,
}) {
  const baseHref = baseUrl.href.endsWith("/") ? baseUrl.href : `${baseUrl.href}/`;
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
      beforeRequest?.();
      const startedAt = performance.now();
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
        headers["Authorization"] = `Bearer ${token}`;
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
            resolveOnce({ status, headers: responseHeaders, body: undefined, rawBody: "", startedAt });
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
          resolveOnce({ status, headers: responseHeaders, body: parseJSON(rawBody), rawBody, startedAt });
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
    // A throttle must not consume the pending token refresh before it can run.
    beforeRequest?.();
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
   * @param {HttpsResponse} response
   * @param {string} path
   * @param {readonly import("./gh-rate-limit.mjs").GraphqlErrorLike[]} [graphqlErrors]
   * @returns {QueryError}
   */
  function responseFailure(response, path, graphqlErrors) {
    const error = classifyHttpsFailure(response, path, graphqlErrors);
    if (error.rateLimit !== undefined) {
      onRateLimit?.(error, error.rateLimit, response.startedAt);
    }
    return error;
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
        throw responseFailure(page, path);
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
   * @param {string} path
   * @param {{ paginate?: boolean | undefined }} [options]
   * @returns {Promise<unknown>}
   */
  function rest(path, { paginate = true } = {}) {
    const cacheKey = `${paginate ? "P" : "S"}:${path}`;
    const firstUrl = new URL(path.replace(/^\/+/, ""), baseHref);
    return withHttpsAuth(async (token) => {
      const cached = etagCache.get(cacheKey);
      /** @type {Record<string, string>} */
      const firstHeaders = cached !== undefined ? { "If-None-Match": cached.etag } : {};
      const firstPage = await requestOnce(firstUrl, "GET", token, firstHeaders, undefined);
      if (cached !== undefined && firstPage.status === 304) {
        return etagCache.refresh(cacheKey, cached, firstPage.headers);
      }
      if (firstPage.status < 200 || firstPage.status >= 300) {
        throw responseFailure(firstPage, path);
      }
      if (firstPage.body === undefined) {
        throw new QueryError(`GitHub API ${path} did not return JSON`);
      }
      const pages = paginate ? await readRemainingRestPages(path, firstUrl, firstPage, token) : [firstPage];
      const value = paginate ? pages.map((page) => page.body) : firstPage.body;
      etagCache.update(cacheKey, path, paginate, pages, value);
      return value;
    });
  }

  /**
   * @param {string} query
   * @param {Record<string, unknown>} [variables]
   * @param {{ paginate?: boolean | undefined }} [options]
   * @returns {Promise<unknown>}
   */
  function graphql(query, variables = {}, { paginate = false } = {}) {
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
      let cursor = baseVariables["endCursor"];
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
          throw responseFailure(response, "graphql", graphqlErrors);
        }
        if (response.body === undefined) {
          throw new QueryError("GitHub API graphql did not return JSON");
        }
        pages.push(response.body);
        if (!paginate) {
          return response.body;
        }
        const data = isRecord(response.body) ? response.body["data"] : undefined;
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
   * @param {string} path
   * @returns {Promise<string>}
   */
  function text(path) {
    const url = new URL(path.replace(/^\/+/, ""), baseHref);
    return withHttpsAuth(async (token) => {
      const response = await requestOnce(url, "GET", token, {}, undefined);
      if (response.status !== 200) {
        throw responseFailure(response, path);
      }
      return response.rawBody;
    });
  }

  function close() {
    ownedAgent?.destroy();
    ownedAgent = null;
  }

  return { ensureTransport, rest, graphql, text, close };
}
