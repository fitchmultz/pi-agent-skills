import { parseArgs } from "node:util";
import { POLL_INTERVAL_HELP, clampInterval } from "./gh-client.mjs";
import { DEFAULT_WATCH_TIMEOUT_SECONDS, parsePrTarget, parseSeconds, resolveHeadCommit } from "./repo-config.mjs";

/**
 * @typedef {import("./repo-config.mjs").PrTarget} PrTarget
 * @typedef {{
 *   prs: PrTarget[],
 *   timeout: number | null,
 *   interval: number | undefined,
 *   sha: string | undefined,
 *   requiredChecksOnly: boolean,
 *   selectedChecks: readonly string[],
 *   until: "ready" | "merged",
 *   once: boolean,
 *   json: boolean,
 * }} WatchOptions
 */

export const USAGE = `Usage: watch-pr.mjs <number|url> [<number|url> ...] [--repo OWNER/NAME] [--timeout SECONDS] [--interval SECONDS] [--sha SHA|HEAD] [--required-checks-only | --check NAME...] [--until ready|merged] [--once [--json]]

Waits for pull request readiness, merge, or selected checks. The last output is the verdict.

  <number|url>            pull request number or URL (also --pr NUMBER)
  --repo                  OWNER/NAME; default: the origin remote (also --owner OWNER --repo NAME)
  --timeout               give up after this many seconds; defaults to configured timeoutSeconds
                          or ${DEFAULT_WATCH_TIMEOUT_SECONDS}, 0 waits without limit
  --interval              ${POLL_INTERVAL_HELP}
  --sha                   wait for this head commit (HEAD or 7 to 40 hex digits; one PR only)
  --required-checks-only  treat non-required checks as optional when pending or cancelled
                          (requires branch protection or rulesets to declare required checks)
  --check                 watch only the named check on the PR head (repeatable)
  --until                 ready (default) or merged; blockers still stop the watch
  --once                  print the current verdict and exit; multiple PRs print one line each
  --json                  with --once, print a verdict object (array for multiple PRs)
  -h, --help              show this help and exit

Exit: 0 ready or merged, 2 merge conflicts, 3 unresolved or re-surfaced review threads or unaddressed PR comments,
4 failed checks, 5 still waiting (timeout, --once, or --sha not reached / absent on GitHub), 6 draft,
closed, changes requested, approval required or behind base, 7 GitHub query failed, 8 a required
reviewer did not sign off, 9 unknown, 64 usage.
`;

export class UsageError extends Error {}

/**
 * @param {readonly string[]} argv
 */
function parseWatchArgs(argv) {
  try {
    return parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        repo: { type: "string" },
        owner: { type: "string" },
        pr: { type: "string" },
        timeout: { type: "string" },
        interval: { type: "string" },
        sha: { type: "string" },
        "required-checks-only": { type: "boolean", default: false },
        check: { type: "string", multiple: true, default: [] },
        until: { type: "string", default: "ready" },
        once: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

/**
 * @param {string | undefined} rawSha
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string | undefined>}
 */
async function resolveShaOption(rawSha, env) {
  if (rawSha === undefined) {
    return;
  }
  if (rawSha === "HEAD") {
    const resolved = await resolveHeadCommit({ env });
    if (resolved.error !== undefined) {
      throw new UsageError(resolved.error);
    }
    return resolved.sha;
  }
  const sha = rawSha.toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(sha)) {
    throw new UsageError(`--sha must be HEAD or the 7 to 40 hex digits of a commit, not: ${rawSha}`);
  }
  return sha;
}

/**
 * @param {Record<string, string | boolean | string[] | undefined>} values
 * @param {readonly string[]} positionals
 * @returns {string[]}
 */
function parseWatchTargets(values, positionals) {
  if (values["json"] === true && values["once"] !== true) {
    throw new UsageError("--json requires --once");
  }
  if (positionals.length > 0 && values["pr"] !== undefined) {
    throw new UsageError("name the pull request once");
  }
  const targets = typeof values["pr"] === "string" ? [values["pr"]] : [...positionals];
  if (targets.length === 0) {
    throw new UsageError("name the pull request: a number or a URL");
  }
  if (targets.length > 1 && values["sha"] !== undefined) {
    throw new UsageError("--sha can only be used with one pull request");
  }
  return targets;
}

/**
 * @param {{ check: string[], until: string, "required-checks-only": boolean }} values
 * @returns {Pick<WatchOptions, "selectedChecks" | "until">}
 */
function parseMode(values) {
  const selectedChecks = [...new Set(values.check.map((name) => name.trim()))];
  if (selectedChecks.some((name) => name.length === 0)) {
    throw new UsageError("--check must be a non-empty check name");
  }
  const until = values.until.toLowerCase();
  if (until !== "ready" && until !== "merged") {
    throw new UsageError("--until must be ready or merged");
  }
  if (selectedChecks.length > 0 && (until === "merged" || values["required-checks-only"])) {
    throw new UsageError("--check cannot be combined with --required-checks-only or --until merged");
  }
  return { selectedChecks, until };
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<WatchOptions | null>}
 */
export async function parseWatchArgsForCli(argv, env) {
  const { values, positionals } = parseWatchArgs(argv);
  if (values.help) {
    return null;
  }
  const targets = parseWatchTargets(values, positionals);
  const { selectedChecks, until } = parseMode(values);
  /** @type {PrTarget[]} */
  const prs = [];
  for (const target of targets) {
    const resolved = await parsePrTarget(target, { owner: values.owner, repo: values.repo });
    if (resolved.error !== undefined) {
      throw new UsageError(resolved.error);
    }
    prs.push(resolved.pr);
  }
  const sha = await resolveShaOption(values.sha, env);
  return {
    prs,
    timeout: values.timeout === undefined ? null : parseSeconds("timeout", values.timeout, { zero: true }, UsageError),
    interval:
      values.interval === undefined
        ? undefined
        : clampInterval(parseSeconds("interval", values.interval, { zero: false }, UsageError)),
    sha,
    requiredChecksOnly: values["required-checks-only"],
    selectedChecks,
    until,
    once: values.once,
    json: values.json,
  };
}
