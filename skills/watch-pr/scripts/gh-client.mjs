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

import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createEtagCache, createHttpsTransport, isGraphqlMutation, parseJSON } from "./gh-https.mjs";
import {
  QueryError,
  RULESETS_PLAN_LIMIT,
  classifyCliFailure,
  extractGraphqlErrors,
  firstLine,
  formatRateLimit,
  rateLimitOf,
  samlSsoOf,
} from "./gh-rate-limit.mjs";

export { QueryError, RULESETS_PLAN_LIMIT, formatRateLimit, rateLimitOf, samlSsoOf };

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
 *   retryAtMs?: number,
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
export const MAX_AUTH_FAILURES = 2;
const MIN_INTERVAL_SECONDS = 10;
export const POLL_INTERVAL_HELP = `fixed seconds between polls (minimum ${MIN_INTERVAL_SECONDS}); default: 15s for 3 min, 30s until 10 min, then 60s`;
/**
 * Per-request timeout (30s), shared with `gh` and `depot` subprocesses because
 * both CLIs leave Go `http.Client.Timeout` unset (`cli/go-gh` `pkg/api/http_client.go:129`,
 * `depot/cli` `pkg/api/api.go:173` + `pkg/api/dialer.go:25-27,47` 30s `DefaultHTTPDialer`).
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const HEARTBEAT_SECONDS = 300;
const DEFAULT_API_BASE_URL = "https://api.github.com";

/** @type {AsyncLocalStorage<AbortSignal>} */
const watcherCli = new AsyncLocalStorage();

export function watcherCliSignal() {
  return watcherCli.getStore();
}

/** @param {() => Promise<number>} run */
export async function runWatcherCli(run) {
  const controller = new AbortController();
  function restoreDefaultSignals() {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  /** @param {NodeJS.Signals} signal */
  function interrupt(signal) {
    // Cancel foreground subprocesses before preserving the watcher's native signal exit.
    controller.abort();
    restoreDefaultSignals();
    process.kill(process.pid, signal);
  }
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    return await watcherCli.run(controller.signal, run);
  } finally {
    restoreDefaultSignals();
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
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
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
 * Strips ambient GitHub tokens (`GH_TOKEN`, `GITHUB_TOKEN`) so account-routing
 * wrappers (`gh-work`, `gh-personal`) always authenticate with their own
 * selected account. Enterprise tokens stay available for GHES `GH_HOST`.
 *
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @param {{ host?: string | undefined }} [options]
 * @returns {NodeJS.ProcessEnv}
 */
export function sanitizedEnv(baseEnv = process.env, { host } = {}) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...baseEnv, NO_COLOR: "1" };
  delete env["GH_TOKEN"];
  delete env["GITHUB_TOKEN"];
  if (host !== undefined && host.length > 0) {
    env["GH_HOST"] = host;
  }
  return env;
}

/**
 * Finish in-flight reads together before deciding whether and when to poll again.
 * @template {readonly unknown[] | []} T
 * @overload
 * @param {T} reads
 * @returns {Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }>}
 */
/**
 * @param {readonly unknown[]} reads
 * @returns {Promise<unknown[]>}
 */
export async function readTogether(reads) {
  const results = await Promise.allSettled(reads);
  /** @type {unknown[]} */
  const errors = [];
  /** @type {unknown[]} */
  const fulfilled = [];
  for (const result of results) {
    if (result.status === "rejected") {
      errors.push(result.reason);
    } else {
      fulfilled.push(result.value);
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
  return fulfilled;
}

/**
 * `gh api --include --paginate --jq .` prints each response's status and
 * headers, then one JSON value and a newline for each successful page.
 * @param {string} stdout
 * @returns {Array<{ status: number, headers: Map<string, string>, body: unknown }>}
 */
function responsePages(stdout) {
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
  let secondaryInBatch = false;

  return {
    reset() {
      failures = 0;
      authFailures = 0;
      secondaryFailures = 0;
      previousSecondaryWait = 0;
      secondaryInBatch = false;
    },

    /**
     * Evaluates a rate-limited QueryError and returns either abort or wait.
     * @param {RateLimitInfo} rateLimit
     * @param {{ once?: boolean | undefined, timedOut?: boolean | undefined, timeout?: number | undefined, overlapping?: boolean | undefined }} [options]
     * @returns {RateLimitDecision}
     */
    onRateLimit(rateLimit, { once = false, timedOut = false, timeout = 0, overlapping = false } = {}) {
      const description = formatRateLimit(rateLimit);
      const nowMs = now();
      const untilReset = (rateLimit.notBefore - nowMs) / 1000;
      const fallback = overlapping ? 0 : interval;
      let waitSeconds = untilReset > 0 ? untilReset : fallback;
      if (once) {
        return {
          action: "abort",
          kind: "queryFailed",
          description,
          message: `GitHub query failed: ${description}`,
          retryAtMs: nowMs + waitSeconds * 1000,
        };
      }
      if (timedOut) {
        return {
          action: "abort",
          kind: "timeout",
          description,
          message: `timed out after ${timeout} s; ${description}`,
        };
      }
      if (!overlapping) {
        secondaryInBatch = false;
      }
      if (rateLimit.kind === "secondary") {
        // Count and double once per retry batch; remember its longest secondary wait for the next batch.
        if (!secondaryInBatch) {
          secondaryInBatch = true;
          secondaryFailures++;
          waitSeconds = Math.max(waitSeconds, previousSecondaryWait * 2);
        }
        if (secondaryFailures >= maxFailures) {
          return {
            action: "abort",
            kind: "queryFailed",
            description,
            message: `GitHub query failed: ${description}; hit ${secondaryFailures} secondary limits`,
          };
        }
        previousSecondaryWait = Math.max(previousSecondaryWait, waitSeconds);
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
        const gaveUp = !error.retryable || once || authFailures >= MAX_AUTH_FAILURES;
        if (gaveUp || timedOut) {
          return abortDecision(gaveUp, timeout, error.message, "GitHub query failed");
        }
        return { action: "retry", failures: authFailures, maxFailures: MAX_AUTH_FAILURES - 1, authRetry: true };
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
 *   beforeRequest?: (() => void) | undefined,
 *   onRateLimit?: ((error: QueryError, limit: RateLimitInfo, startedAt: number) => void) | undefined,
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
    beforeRequest,
    onRateLimit,
  } = {},
) {
  const baseUrl = new URL(apiBaseUrl ?? DEFAULT_API_BASE_URL);
  const ghHost = (host ?? env["GH_HOST"])?.trim().toLowerCase();
  const httpsEligible =
    (apiBaseUrl !== undefined && apiBaseUrl.length > 0) ||
    ghHost === undefined ||
    ghHost.length === 0 ||
    ghHost === "github.com";
  const plainGh = basename(executable) === "gh";
  const etagCache = createEtagCache();

  /**
   * @param {readonly string[]} args
   * @param {{ input?: string | undefined, retryable?: boolean | undefined }} [options]
   * @returns {Promise<CliRunResult>}
   */
  function run(args, { input, retryable = true } = {}) {
    return new Promise((resolve, reject) => {
      beforeRequest?.();
      const timeout = AbortSignal.timeout(cliTimeoutMs);
      const signal = watcherCliSignal();
      const child = spawn(executable, args, {
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        env: sanitizedEnv(env, { host }),
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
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
          if (!isRecord(error) || error["code"] !== "EPIPE") {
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

  const httpsTransport = createHttpsTransport({
    baseUrl,
    httpsEligible,
    executable,
    run,
    etagCache,
    timeoutMs,
    providedAgent,
    beforeRequest,
    onRateLimit,
  });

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
      etagCache.update(cacheKey, args[1] ?? "", paginate, pages, value);
    }
    return value;
  }

  /**
   * @param {readonly string[]} args
   * @param {{ cacheKey?: string | undefined, allowAuthRetry?: boolean | undefined, input?: string | undefined }} [options]
   * @returns {Promise<unknown>}
   */
  async function json(args, { cacheKey, allowAuthRetry = true, input } = {}) {
    const cached = cacheKey !== undefined ? etagCache.get(cacheKey) : undefined;
    const etagArgs = cached !== undefined ? ["-H", `If-None-Match: ${cached.etag}`] : [];
    const startedAt = performance.now();
    const { code, stdout, stderr } = await run([...args, ...etagArgs, "--include", "--jq", "."], {
      input,
      retryable: allowAuthRetry,
    });
    const pages = responsePages(stdout);
    const singlePage = pages[0];
    if (cached !== undefined && cacheKey !== undefined && pages.length === 1 && singlePage?.status === 304) {
      return etagCache.refresh(cacheKey, cached, singlePage.headers);
    }
    const graphqlErrors = args[1] === "graphql" ? extractGraphqlErrors(pages.at(-1)?.body) : [];
    if (code !== 0 || graphqlErrors.length > 0) {
      handleCliJsonFailure(args, code ?? 1, stderr, pages, allowAuthRetry, startedAt);
    }
    return finalizeCliJson(args, cacheKey, pages, allowAuthRetry);
  }

  /**
   * @param {readonly string[]} args
   * @param {number} code
   * @param {string} stderr
   * @param {Array<{ status: number, headers: Map<string, string>, body: unknown }>} pages
   * @param {boolean} allowAuthRetry
   * @param {number} startedAt
   * @returns {never}
   */
  function handleCliJsonFailure(args, code, stderr, pages, allowAuthRetry, startedAt) {
    const error = classifyCliFailure(executable, args, code, stderr, pages, allowAuthRetry);
    if (error.authError && allowAuthRetry) {
      etagCache.clear();
    }
    if (error.rateLimit !== undefined) {
      onRateLimit?.(error, error.rateLimit, startedAt);
    }
    throw error;
  }

  /**
   * REST API read. With `paginate: true` (default), returns an array of page bodies.
   * @param {string} path
   * @param {{ paginate?: boolean | undefined, cliOnly?: boolean | undefined }} [options]
   * @returns {Promise<unknown>}
   */
  async function rest(path, { paginate = true, cliOnly = false } = {}) {
    if (!cliOnly && !plainGh && (await httpsTransport.ensureTransport()) === "https") {
      return httpsTransport.rest(path, { paginate });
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
    if (!plainGh && (await httpsTransport.ensureTransport()) === "https") {
      return httpsTransport.text(path);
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
    if (!mutation && !plainGh && (await httpsTransport.ensureTransport()) === "https") {
      return httpsTransport.graphql(query, variables, { paginate });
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

  return { executable, run, json, rest, text, graphql, close: httpsTransport.close };
}
