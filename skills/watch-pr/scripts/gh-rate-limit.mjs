// Pure GitHub error, SAML SSO, and rate-limit response classification helpers
// shared by `gh-https.mjs`, `gh-client.mjs`, and `pr-logs.mjs`.

/**
 * @typedef {{ kind: "primary" | "secondary" | null, notBefore: number }} RateLimitInfo
 * @typedef {{ url: string | null, header: string | null, message: string | null }} SamlSsoInfo
 * @typedef {{ status: number | undefined, headers: Map<string, string>, body: unknown, rawBody?: string }} ResponseLike
 * @typedef {{ status: number, headers: Map<string, string>, body: unknown, rawBody: string }} HttpsResponse
 * @typedef {{ message?: unknown, type?: unknown }} GraphqlErrorLike
 */

export const RULESETS_PLAN_LIMIT = /upgrade to github pro|make this repository public/i;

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
  /** @type {boolean} */
  notFound;

  /**
   * @param {string} message
   * @param {{
   *   retryable?: boolean | undefined,
   *   rateLimit?: RateLimitInfo | undefined,
   *   status?: number | undefined,
   *   sso?: SamlSsoInfo | undefined,
   *   authError?: boolean | undefined,
   *   notFound?: boolean | undefined,
   * }} [options]
   */
  constructor(message, { retryable = true, rateLimit, status, sso, authError = false, notFound = false } = {}) {
    super(message);
    this.name = "QueryError";
    this.retryable = retryable;
    this.rateLimit = rateLimit;
    this.status = status;
    this.sso = sso;
    this.authError = authError;
    this.notFound = notFound;
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string | undefined} value
 * @param {number} [from]
 * @returns {number | undefined}
 */
function headerTime(value, from = 0) {
  if (!/^\d+$/.test(value ?? "")) {
    return;
  }
  const time = from + Number(value) * 1000;
  return Number.isFinite(new Date(time).getTime()) ? time : undefined;
}

/**
 * @param {string | undefined} value
 * @param {number} now
 * @returns {number | undefined}
 */
function retryAfterTime(value, now) {
  const delta = headerTime(value, now);
  if (delta !== undefined) {
    return delta;
  }
  if (value === undefined || value.length === 0) {
    return;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * @param {unknown} body
 * @returns {string | undefined}
 */
export function bodyMessage(body) {
  return isRecord(body) && typeof body["message"] === "string" ? body["message"] : undefined;
}

/**
 * @param {readonly GraphqlErrorLike[]} graphqlErrors
 * @returns {string[]}
 */
function graphqlMessages(graphqlErrors) {
  /** @type {string[]} */
  const messages = [];
  for (const error of graphqlErrors) {
    if (typeof error.message === "string" && error.message.length > 0) {
      messages.push(error.message);
    }
  }
  return messages;
}

/**
 * @param {string} ssoHeader
 * @param {readonly string[]} messages
 * @param {number | undefined} status
 * @param {readonly GraphqlErrorLike[]} graphqlErrors
 * @returns {boolean}
 */
function isSamlResponse(ssoHeader, messages, status, graphqlErrors) {
  const required = /\brequired\b/i.test(ssoHeader);
  const hasSaml = messages.some((message) => /\bsaml\b/i.test(message));
  if (status === 403 && (required || hasSaml)) {
    return true;
  }
  return graphqlErrors.length > 0 && (hasSaml || (required && graphqlErrors.some((e) => e.type === "FORBIDDEN")));
}

/**
 * Detects GitHub SAML SSO enforcement responses (`X-GitHub-SSO` / SAML 403 /
 * GraphQL SAML `FORBIDDEN`), distinct from `401` auth expiration and rate limits.
 *
 * @param {ResponseLike} response
 * @param {readonly GraphqlErrorLike[]} [graphqlErrors]
 * @returns {SamlSsoInfo | undefined}
 */
export function samlSsoOf({ status, headers, body }, graphqlErrors = []) {
  const ssoHeader = headers.get("x-github-sso") ?? "";
  const url = /\burl=([^\s;,]+)/i.exec(ssoHeader)?.[1] ?? null;
  const bodyMsg = bodyMessage(body);
  const messages = [
    ...(bodyMsg !== undefined && bodyMsg.length > 0 ? [bodyMsg] : []),
    ...graphqlMessages(graphqlErrors),
  ];
  if (!isSamlResponse(ssoHeader, messages, status, graphqlErrors)) {
    return;
  }
  const samlMessage = messages.find((message) => /\bsaml\b/i.test(message));
  return { url, header: ssoHeader.length > 0 ? ssoHeader : null, message: samlMessage ?? messages[0] ?? null };
}

/**
 * @param {number | undefined} status
 * @param {number | undefined} reset
 * @param {number | undefined} after
 * @param {string} bodyMsg
 * @param {readonly string[]} messages
 * @returns {boolean}
 */
function isSecondaryRateLimit(status, reset, after, bodyMsg, messages) {
  const primaryMessage = /^API rate limit exceeded\b/i.test(bodyMsg);
  if (messages.some((message) => /\b(?:secondary rate limit|abuse detection)\b/i.test(message))) {
    return true;
  }
  return (status === 403 || status === 429) && after !== undefined && reset === undefined && !primaryMessage;
}

/**
 * @param {number | undefined} status
 * @param {boolean} secondary
 * @param {number | undefined} reset
 * @returns {"primary" | "secondary" | null}
 */
function rateLimitKind(status, secondary, reset) {
  if (secondary) {
    return "secondary";
  }
  if (reset !== undefined) {
    return "primary";
  }
  return status === 429 ? "secondary" : null;
}

/**
 * @param {string} bodyMsg
 * @param {number | undefined} status
 * @param {readonly GraphqlErrorLike[]} graphqlErrors
 * @param {boolean} secondary
 * @param {number | undefined} reset
 * @param {number | undefined} after
 * @returns {boolean}
 */
function hasRateLimitSignal(bodyMsg, status, graphqlErrors, secondary, reset, after) {
  if (secondary) {
    return true;
  }
  const quotaError =
    graphqlErrors.some((e) => e.type === "RATE_LIMITED" || e.type === "RATE_LIMIT") ||
    /^API rate limit exceeded\b/i.test(bodyMsg) ||
    status === 429;
  return quotaError && (status === 429 || reset !== undefined || after !== undefined);
}

/**
 * @param {ResponseLike} response
 * @param {readonly GraphqlErrorLike[]} [graphqlErrors]
 * @param {number} [now]
 * @returns {RateLimitInfo | undefined}
 */
export function rateLimitOf({ status, headers, body }, graphqlErrors = [], now = Date.now()) {
  const eligibleStatus = status === 403 || status === 429 || (status === 200 && graphqlErrors.length > 0);
  if (!eligibleStatus || samlSsoOf({ status, headers, body }, graphqlErrors) !== undefined) {
    return;
  }
  const reset = headers.get("x-ratelimit-remaining") === "0" ? headerTime(headers.get("x-ratelimit-reset")) : undefined;
  const after = retryAfterTime(headers.get("retry-after"), now);
  const bodyMsg = bodyMessage(body) ?? "";
  const secondary = isSecondaryRateLimit(status, reset, after, bodyMsg, [bodyMsg, ...graphqlMessages(graphqlErrors)]);
  if (!hasRateLimitSignal(bodyMsg, status, graphqlErrors, secondary, reset, after)) {
    return;
  }
  const notBefore = Math.max(reset ?? -Infinity, after ?? -Infinity);
  return {
    kind: rateLimitKind(status, secondary, reset),
    notBefore: notBefore === -Infinity ? now + 60_000 : notBefore,
  };
}

/**
 * Human-readable description of a rate-limit deadline.
 * @param {RateLimitInfo} rateLimit
 * @returns {string}
 */
export function formatRateLimit({ kind, notBefore }) {
  const label = kind !== null ? `${kind} ` : "";
  return `GitHub ${label}rate limit; retry no earlier than ${new Date(notBefore).toISOString()}`;
}

/**
 * @param {unknown} text
 * @param {number} [maxLength]
 * @returns {string}
 */
export function firstLine(text, maxLength = 240) {
  const raw = typeof text === "string" ? text : "";
  return (raw.trim().split(/\r?\n/, 1)[0] ?? "").slice(0, maxLength);
}

/**
 * @param {SamlSsoInfo} sso
 * @param {string} fallback
 * @returns {string}
 */
export function formatSamlMessage(sso, fallback) {
  const detail = firstLine(sso.message ?? fallback);
  const urlPart = sso.url !== null && sso.url.length > 0 ? ` (${sso.url})` : "";
  return `GitHub SAML SSO authorization required${urlPart}${detail.length > 0 ? `: ${detail}` : ""}`;
}

/**
 * @param {unknown} body
 * @returns {GraphqlErrorLike[]}
 */
export function extractGraphqlErrors(body) {
  if (!isRecord(body) || !Array.isArray(body["errors"])) {
    return [];
  }
  /** @type {GraphqlErrorLike[]} */
  const errors = [];
  for (const item of body["errors"]) {
    if (isRecord(item)) {
      errors.push(item);
    }
  }
  return errors;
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
 * @param {HttpsResponse} response
 * @param {string} label
 * @param {readonly GraphqlErrorLike[]} [graphqlErrors]
 * @returns {QueryError}
 */
export function classifyHttpsFailure(response, label, graphqlErrors = []) {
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
    notFound: graphqlErrors.some((error) => error.type === "NOT_FOUND"),
  });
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
    notFound: graphqlErrors.some((error) => error.type === "NOT_FOUND"),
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
export function classifyCliFailure(executable, args, code, stderr, pages, allowAuthRetry) {
  const response = pages.at(-1);
  const graphqlErrors = args[1] === "graphql" ? extractGraphqlErrors(response?.body) : [];
  const sso = response !== undefined ? samlSsoOf(response, graphqlErrors) : undefined;
  if (sso !== undefined) {
    return new QueryError(formatSamlMessage(sso, stderr), { retryable: false, status: response?.status, sso });
  }
  const label = `${executable} ${args.slice(0, 2).join(" ")} exited ${code}`;
  const stderrLine = firstLine(stderr);
  const graphqlLine = firstLine(graphqlErrors[0]?.message);
  let detail = stderrLine;
  if (stderrLine.length > 0 && graphqlLine.length > 0 && !stderrLine.includes(graphqlLine)) {
    detail = `${stderrLine} (${graphqlLine})`;
  } else if (detail.length === 0) {
    detail = graphqlLine;
  }
  if (detail.length === 0) {
    detail = firstLine(bodyMessage(response?.body));
  }
  return buildCliHttpFailure(label, code, detail, response, graphqlErrors, allowAuthRetry);
}
