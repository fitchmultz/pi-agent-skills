// Pure GitHub SAML SSO and rate-limit response classification helpers shared
// by `gh-client.mjs` and `pr-logs.mjs`.

/**
 * @typedef {{ kind: "primary" | "secondary" | null, notBefore: number }} RateLimitInfo
 * @typedef {{ url: string | null, header: string | null, message: string | null }} SamlSsoInfo
 * @typedef {{ status: number | undefined, headers: Map<string, string>, body: unknown, rawBody?: string }} ResponseLike
 * @typedef {{ message?: unknown, type?: unknown }} GraphqlErrorLike
 */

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
  return isRecord(body) && typeof body.message === "string" ? body.message : undefined;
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
    graphqlErrors.some((e) => e.type === "RATE_LIMITED") ||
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
