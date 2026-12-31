// Shared repository configuration and GitHub CLI routing for watch-pr tools
// (`watch-pr.mjs`, `pr-threads.mjs`, `pr-logs.mjs`, and `watch-run.mjs`).

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * @typedef {{
 *   name: string,
 *   check: string,
 *   timeoutSeconds?: number | undefined,
 * }} CheckReviewerRule
 * @typedef {{
 *   name: string,
 *   author: string,
 *   verdict: RegExp,
 *   pass: string,
 *   commit: RegExp,
 *   timeoutSeconds: number,
 *   check?: undefined,
 * }} TextReviewerRule
 * @typedef {CheckReviewerRule | TextReviewerRule} ReviewerRule
 * @typedef {{
 *   gh: string | undefined,
 *   summaryBot: string | undefined,
 *   mergeWithoutApproval: boolean | undefined,
 *   timeoutSeconds: number | undefined,
 *   optionalChecks: string[],
 *   reviewers: ReviewerRule[],
 * }} ScopeSettings
 * @typedef {{
 *   gh: string | null,
 *   summaryBot: string | null,
 *   mergeWithoutApproval: boolean,
 *   timeoutSeconds: number | null,
 *   optionalChecks: string[],
 *   reviewers: ReviewerRule[],
 * }} RepoSettings
 * @typedef {{ owner: string, repo: string }} RepoRef
 * @typedef {{ owner: string, repo: string, number: number, host?: string | undefined }} PrTarget
 */

export class ConfigError extends Error {}

/** Default per-head stall timeout (10 minutes) for silent text-based reviewer rules. */
export const DEFAULT_TEXT_REVIEWER_TIMEOUT_SECONDS = 600;
export const DEFAULT_WATCH_TIMEOUT_SECONDS = 3600;

const ALLOWED_KEYS = new Set([
  "gh",
  "summaryBot",
  "reviewers",
  "mergeWithoutApproval",
  "optionalChecks",
  "timeoutSeconds",
]);
const TEXT_REVIEWER_REQUIRED_KEYS = ["author", "commit", "name", "pass", "verdict"];
const TEXT_REVIEWER_ALLOWED_KEYS = new Set([...TEXT_REVIEWER_REQUIRED_KEYS, "timeoutSeconds"]);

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
 * Explicit settings win even when missing. Only fall back to Roam for the default profile.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function configPath(env = process.env) {
  if (env["WATCH_PR_CONFIG"] !== undefined && env["WATCH_PR_CONFIG"].length > 0) {
    return env["WATCH_PR_CONFIG"];
  }
  const home = (process.platform === "win32" ? env["USERPROFILE"] : env["HOME"]) ?? homedir();
  const agent = env["PI_CODING_AGENT_DIR"];
  if (agent !== undefined && agent.length > 0) {
    if (agent === "~" || agent.startsWith("~/")) {
      return join(home, agent.slice(2), "watch-pr.json");
    }
    return join(agent, "watch-pr.json");
  }
  const standard = join(home, ".pi", "agent", "watch-pr.json");
  if (existsSync(standard)) {
    return standard;
  }
  const xdg = env["XDG_CONFIG_HOME"];
  const roam = join(xdg !== undefined && xdg.length > 0 ? xdg : join(home, ".config"), "pi", "watch-pr.json");
  return existsSync(roam) ? roam : standard;
}

/**
 * @param {string} path
 * @param {string} message
 * @returns {never}
 */
function fail(path, message) {
  throw new ConfigError(`${path}: ${message}`);
}

/**
 * @param {string} path
 * @param {string} where
 * @param {Record<string, unknown>} value
 * @returns {number | undefined}
 */
function parseTimeout(path, where, value) {
  if (!("timeoutSeconds" in value)) {
    return;
  }
  const raw = value["timeoutSeconds"];
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    fail(path, `${where}.timeoutSeconds must be a positive integer`);
  }
  return raw;
}

/**
 * @param {string} flag
 * @param {string} raw
 * @param {{ zero: boolean }} options
 * @param {new (message: string) => Error} ErrorType
 * @returns {number}
 */
export function parseSeconds(flag, raw, { zero }, ErrorType) {
  const trimmed = raw.trim();
  const seconds = trimmed.length === 0 ? Number.NaN : Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0 || (seconds === 0 && !zero)) {
    throw new ErrorType(`--${flag} must be a number ${zero ? "of at least 0" : "greater than 0"}`);
  }
  return seconds;
}

/**
 * @param {string} path
 * @param {string} where
 * @param {string} value
 * @returns {RegExp}
 */
function pattern(path, where, value) {
  /** @type {RegExp} */
  let regex;
  try {
    regex = new RegExp(value);
  } catch (error) {
    fail(path, `${where} is not a valid regular expression: ${errorMessage(error)}`);
  }
  const probe = new RegExp(`${value}|`).exec("");
  if (probe?.length !== 2) {
    fail(path, `${where} must have exactly one capture group`);
  }
  return regex;
}

/**
 * @param {string} path
 * @param {string} where
 * @param {unknown} value
 * @returns {ReviewerRule}
 */
function reviewer(path, where, value) {
  if (!isRecord(value)) {
    fail(path, `${where} must be an object`);
  }
  const rawKeys = Object.keys(value);
  const keys = [...rawKeys].sort((a, b) => a.localeCompare(b)).join(",");
  /** @param {string} key */
  const text = (key) => {
    const field = value[key];
    if (typeof field !== "string" || field.length === 0) {
      fail(path, `${where}.${key} must be a non-empty string`);
    }
    return field;
  };
  if (keys === "check,name" || keys === "check,name,timeoutSeconds") {
    return { name: text("name"), check: text("check"), timeoutSeconds: parseTimeout(path, where, value) };
  }
  if (
    rawKeys.every((key) => TEXT_REVIEWER_ALLOWED_KEYS.has(key)) &&
    TEXT_REVIEWER_REQUIRED_KEYS.every((key) => key in value)
  ) {
    return {
      name: text("name"),
      author: text("author"),
      verdict: pattern(path, `${where}.verdict`, text("verdict")),
      pass: text("pass"),
      commit: pattern(path, `${where}.commit`, text("commit")),
      timeoutSeconds: parseTimeout(path, where, value) ?? DEFAULT_TEXT_REVIEWER_TIMEOUT_SECONDS,
    };
  }
  return fail(
    path,
    `${where} must have the keys name and check, or name, author, verdict, pass and commit; both allow timeoutSeconds`,
  );
}

/**
 * @param {string} path
 * @param {string} scope
 * @param {Record<string, unknown>} value
 * @returns {string[]}
 */
function parseOptionalChecks(path, scope, value) {
  if (!("optionalChecks" in value)) {
    return [];
  }
  const rawOptional = value["optionalChecks"];
  if (!Array.isArray(rawOptional) || rawOptional.some((item) => typeof item !== "string" || item.length === 0)) {
    fail(path, `"${scope}".optionalChecks must be a list of non-empty strings`);
  }
  return rawOptional.filter((item) => typeof item === "string");
}

/**
 * @param {string} path
 * @param {string} scope
 * @param {unknown} value
 */
function parseSummaryBot(path, scope, value) {
  if (value === undefined) {
    return;
  }
  if (typeof value !== "string" || !/^[^\s[\]]+(?:\[bot\])?$/i.test(value)) {
    fail(path, `"${scope}".summaryBot must be a non-empty bot login`);
  }
  return value;
}

/**
 * @param {string} path
 * @param {string} scope
 * @param {unknown} value
 * @returns {ScopeSettings}
 */
function parseScopeSettings(path, scope, value) {
  if (!isRecord(value)) {
    fail(path, `"${scope}" must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_KEYS.has(key)) {
      fail(path, `"${scope}" has the unknown key "${key}"`);
    }
  }
  if ("gh" in value && (typeof value["gh"] !== "string" || value["gh"].length === 0)) {
    fail(path, `"${scope}".gh must be a non-empty string`);
  }
  if ("reviewers" in value && !Array.isArray(value["reviewers"])) {
    fail(path, `"${scope}".reviewers must be a list`);
  }
  if ("mergeWithoutApproval" in value && typeof value["mergeWithoutApproval"] !== "boolean") {
    fail(path, `"${scope}".mergeWithoutApproval must be true or false`);
  }
  const optionalChecks = parseOptionalChecks(path, scope, value);
  const rawReviewers = Array.isArray(value["reviewers"]) ? value["reviewers"] : [];
  return {
    gh: typeof value["gh"] === "string" ? value["gh"] : undefined,
    summaryBot: parseSummaryBot(path, scope, value["summaryBot"]),
    mergeWithoutApproval:
      typeof value["mergeWithoutApproval"] === "boolean" ? value["mergeWithoutApproval"] : undefined,
    timeoutSeconds: parseTimeout(path, `"${scope}"`, value),
    optionalChecks,
    reviewers: rawReviewers.map((rule, index) => reviewer(path, `"${scope}".reviewers[${index}]`, rule)),
  };
}

/**
 * Reads the settings file. A missing file is an empty configuration.
 *
 * The file is a JSON object. Each key is `*` (every repository), an owner, or
 * `owner/repository`. Each value may hold `gh` (the GitHub CLI executable),
 * `summaryBot`, `reviewers`, `mergeWithoutApproval`, `optionalChecks`, and `timeoutSeconds`.
 * Unknown keys are rejected: a misspelled rule must not be silently dropped.
 *
 * @param {string} path
 * @returns {Map<string, ScopeSettings>}
 */
export function loadConfig(path) {
  /** @type {string} */
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isRecord(error) && error["code"] === "ENOENT") {
      return new Map();
    }
    throw new ConfigError(`${path}: ${errorMessage(error)}`);
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    fail(path, `not valid JSON: ${errorMessage(error)}`);
  }
  if (!isRecord(parsed)) {
    fail(path, "must be a JSON object");
  }
  /** @type {Map<string, ScopeSettings>} */
  const scopes = new Map();
  for (const [scope, value] of Object.entries(parsed)) {
    scopes.set(scope.toLowerCase(), parseScopeSettings(path, scope, value));
  }
  return scopes;
}

/**
 * Settings for one repository. The most specific `gh`, `mergeWithoutApproval`,
 * and `timeoutSeconds` win: repository, then owner, then `*`. Reviewer rules and
 * optional checks add up across these scopes.
 *
 * @param {Map<string, ScopeSettings>} scopes
 * @param {string} owner
 * @param {string} repo
 * @returns {RepoSettings}
 */
export function settingsFor(scopes, owner, repo) {
  const matching = ["*", owner, `${owner}/${repo}`]
    .map((scope) => scopes.get(scope.toLowerCase()))
    .filter((scope) => scope !== undefined);
  return {
    gh: matching.findLast((scope) => scope.gh !== undefined && scope.gh.length > 0)?.gh ?? null,
    summaryBot: matching.findLast((scope) => scope.summaryBot !== undefined)?.summaryBot ?? null,
    mergeWithoutApproval:
      matching.findLast((scope) => scope.mergeWithoutApproval !== undefined)?.mergeWithoutApproval ?? false,
    timeoutSeconds: matching.findLast((scope) => scope.timeoutSeconds !== undefined)?.timeoutSeconds ?? null,
    optionalChecks: [...new Set(matching.flatMap((scope) => scope.optionalChecks))],
    reviewers: matching.flatMap((scope) => scope.reviewers),
  };
}

/**
 * Resolves the GitHub CLI executable and its provenance description for a repository.
 * Precedence: `WATCH_PR_GH` env var > repo/owner/`*` config `gh` > `"gh"`.
 *
 * @param {RepoSettings} settings
 * @param {{ env?: NodeJS.ProcessEnv, settingsPath?: string }} [options]
 * @returns {{ executable: string, source: string }}
 */
export function resolveGitHubCli(settings, { env = process.env, settingsPath = configPath(env) } = {}) {
  const envGh = env["WATCH_PR_GH"];
  const hasEnvGh = envGh !== undefined && envGh.length > 0;
  const hasSettingsGh = settings.gh !== null && settings.gh.length > 0;
  let executable = "gh";
  if (hasEnvGh) {
    executable = envGh;
  } else if (hasSettingsGh) {
    executable = settings.gh ?? "gh";
  }
  let source;
  if (hasEnvGh) {
    source = "WATCH_PR_GH";
  } else if (hasSettingsGh) {
    source = settingsPath;
  } else {
    source = `the default; none is set in WATCH_PR_GH or ${settingsPath}`;
  }
  return { executable, source };
}

/**
 * Reads the `origin` remote URL of `cwd`, or returns `""` if unavailable.
 * @param {string} [cwd]
 * @returns {Promise<string>}
 */
function originRemote(cwd = process.cwd()) {
  return new Promise((resolve) => {
    execFile("git", ["remote", "get-url", "origin"], { cwd }, (error, stdout) => {
      resolve(error ? "" : stdout.trim());
    });
  });
}

/**
 * Resolves `HEAD` to a full commit OID in `cwd`, or returns `{ error }`.
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<{ sha: string, error?: undefined } | { error: string, sha?: undefined }>}
 */
export function resolveHeadCommit({ cwd = process.cwd(), env = process.env } = {}) {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd, env }, (error, stdout, stderr) => {
      if (error) {
        const rawDetail = stderr.length > 0 ? stderr : error.message;
        const detail = rawDetail.trim().split(/\r?\n/, 1)[0] ?? "";
        resolve({ error: `cannot resolve --sha HEAD in ${cwd}${detail.length > 0 ? `: ${detail}` : ""}` });
        return;
      }
      const sha = stdout.trim().toLowerCase();
      if (!/^[0-9a-f]{40}$/.test(sha)) {
        resolve({ error: `git rev-parse HEAD returned an unexpected commit ID: ${stdout.trim()}` });
        return;
      }
      resolve({ sha });
    });
  });
}

/**
 * Extracts `{ owner, repo }` from a GitHub HTTPS or SSH remote URL.
 * @param {string | null | undefined} remote
 * @returns {RepoRef | null}
 */
function parseGitHubRepoUrl(remote) {
  const value = remote ?? "";
  const match =
    /^(?:(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/|(?:[^@/\s]+@)?github\.com:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(
      value,
    );
  const owner = match?.[1];
  const repo = match?.[2];
  return owner !== undefined && repo !== undefined ? { owner, repo } : null;
}

/**
 * @param {string | undefined} value
 * @returns {value is string}
 */
const isNonEmpty = (value) => value !== undefined && value.length > 0;

/** @param {string | undefined} value @returns {value is string} */
function isRepoSegment(value) {
  return isNonEmpty(value) && value !== "." && value !== ".." && !/[/\\?#%\s]/u.test(value);
}

/**
 * @param {string} repo
 * @returns {RepoRef | null}
 */
function splitSlashRepo(repo) {
  const parts = repo.split("/");
  const [partOwner, partRepo] = parts;
  return parts.length === 2 && isNonEmpty(partOwner) && isNonEmpty(partRepo)
    ? { owner: partOwner, repo: partRepo }
    : null;
}

/**
 * Resolves `{ owner, repo }` from CLI `--owner`/`--repo` flags or the git `origin` remote.
 * Returns `null` if neither provides a complete GitHub repository identity.
 * @param {{ owner?: string | undefined, repo?: string | undefined, cwd?: string | undefined }} [options]
 * @returns {Promise<RepoRef | null>}
 */
export async function resolveRepo({ owner, repo, cwd = process.cwd() } = {}) {
  let resolvedOwner = owner;
  let resolvedRepo = repo;
  if (resolvedRepo?.includes("/") === true) {
    const split = splitSlashRepo(resolvedRepo);
    if (!split) {
      return null;
    }
    resolvedOwner = split.owner;
    resolvedRepo = split.repo;
  }
  if (!isNonEmpty(resolvedOwner) || !isNonEmpty(resolvedRepo)) {
    const origin = parseGitHubRepoUrl(await originRemote(cwd));
    if (!isNonEmpty(resolvedOwner)) {
      resolvedOwner = origin?.owner;
    }
    if (!isNonEmpty(resolvedRepo)) {
      resolvedRepo = origin?.repo;
    }
  }
  return isRepoSegment(resolvedOwner) && isRepoSegment(resolvedRepo)
    ? { owner: resolvedOwner, repo: resolvedRepo }
    : null;
}

/**
 * Parses a PR URL or number (`123`, `#123`) into `{ owner, repo, number, host? }`.
 * @param {string | number} target
 * @param {{ owner?: string | undefined, repo?: string | undefined, cwd?: string | undefined }} [options]
 * @returns {Promise<{ pr: PrTarget, error?: undefined } | { error: string, pr?: undefined }>}
 */
export async function parsePrTarget(target, { owner, repo, cwd = process.cwd() } = {}) {
  const targetText = String(target);
  let parsedOwner = owner;
  let parsedRepo = repo;
  let number = targetText.replace(/^#/, "");
  /** @type {string | undefined} */
  let host;
  const url = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?=[/?#]|$)/u.exec(targetText);
  if (url) {
    const [, urlOwner, urlRepo, urlNumber] = url;
    if (urlOwner !== undefined && urlRepo !== undefined && urlNumber !== undefined) {
      const prefix = `/${urlOwner}/${urlRepo}/pull/${urlNumber}`;
      const { pathname } = new URL(targetText);
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
        return { error: `ambiguous pull request URL: ${targetText}` };
      }
      parsedOwner = urlOwner;
      parsedRepo = urlRepo;
      number = urlNumber;
      host = "github.com";
    }
  }
  if (!/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number))) {
    return { error: `not a pull request number or URL: ${targetText}` };
  }
  const resolved = await resolveRepo({ owner: parsedOwner, repo: parsedRepo, cwd });
  if (!resolved) {
    if (url) {
      return { error: `invalid repository in pull request URL: ${targetText}` };
    }
    return { error: "name the repository: --repo OWNER/NAME" };
  }
  return {
    pr: {
      owner: resolved.owner,
      repo: resolved.repo,
      number: Number(number),
      ...(host !== undefined ? { host } : {}),
    },
  };
}
