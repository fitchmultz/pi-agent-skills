#!/usr/bin/env node
// Watches a GitHub Actions or Depot CI run and prints a bounded verdict.
// See ../SKILL.md for flags and exit codes.

import { parseArgs } from "node:util";
import {
  DepotError,
  depotCommitMatches,
  depotGitHubRepo,
  depotSameRepo,
  depotStatus,
  parseDepotUrl,
  resolveDepotRun,
  selectDepotTarget,
} from "./depot.mjs";
import {
  MAX_QUERY_FAILURES,
  POLL_INTERVAL_HELP,
  QueryError,
  clampInterval,
  createGhClient,
  createProgressLogger,
  createRateLimitBackoff,
  nextPollAt,
  readTogether,
  runWatcherCli,
  waitUntilElapsed,
} from "./gh-client.mjs";
import {
  ConfigError,
  DEFAULT_WATCH_TIMEOUT_SECONDS,
  configPath,
  loadConfig,
  parseSeconds,
  resolveGitHubCli,
  resolveRepo,
  settingsFor,
} from "./repo-config.mjs";
import {
  EXIT,
  asWorkflowRun,
  assessApproval,
  assessRun,
  latestRunAttempt,
  partitionJobs,
  renderDepotError,
  renderQueryError,
  renderRun,
} from "./watch-run-assess.mjs";
import { pollDeployment, renderDeployment } from "./watch-run-deploy.mjs";
import {
  discoverDepotRun,
  discoverGitHubRun,
  parseDiscoveryCommit,
  parseRunDiscovery,
  rejectDiscoveryFlags,
  resolveGitHubCommit,
} from "./watch-run-discover.mjs";

/**
 * @typedef {import("./depot.mjs").DepotRun} DepotRun
 * @typedef {import("./depot.mjs").DepotTarget} DepotTarget
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {import("./watch-run-assess.mjs").RunTarget} RunTarget
 * @typedef {import("./watch-run-assess.mjs").RawWorkflowRun} RawWorkflowRun
 * @typedef {import("./watch-run-assess.mjs").RunOutcome} RunOutcome
 * @typedef {import("./watch-run-assess.mjs").RunView} RunView
 * @typedef {import("./watch-run-discover.mjs").RunDiscovery} RunDiscovery
 * @typedef {import("./watch-run-deploy.mjs").DeploymentTarget} DeploymentTarget
 * @typedef {import("./watch-run-deploy.mjs").DeploymentView} DeploymentView
 * @typedef {RunTarget | DepotTarget | RunDiscovery | DeploymentTarget} WatchTarget
 * @typedef {RunView | DeploymentView | null} WatchView
 * @typedef {{
 *   target: WatchTarget,
 *   interval: number | undefined,
 *   timeout: number | null,
 *   untilJobs: string[],
 *   stopAtWaiting: boolean,
 *   waitForApproval: boolean,
 *   once: boolean,
 * }} WatchRunOptions
 */

const TRANSIENT_DEPOT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);
const TRANSIENT_DEPOT_MESSAGE =
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|socket hang up|connection reset|connection refused|unexpected EOF|i\/o timeout|no such host|network is unreachable|temporary failure in name resolution|tls handshake timeout|timed out after \d+ ms|too many requests|internal server error|bad gateway|service unavailable|gateway timeout|code = Unavailable)\b/i;
const TRANSIENT_DEPOT_HTTP = /\b(?:HTTP[ /](?:408|429|5\d\d)|status(?: code)?\s*[:=]?\s*(?:408|429|5\d\d))\b/i;

const USAGE = `Usage: watch-run.mjs <run-id|url> [--repo OWNER/NAME] [--interval SECONDS] [--timeout SECONDS] [--until-job NAME]... [--stop-at-waiting] [--wait-for-approval] [--once]
       watch-run.mjs [--commit SHA|HEAD] [--branch NAME] [--workflow NAME|FILE] [--event EVENT] [--org ORG] [--repo OWNER/NAME]
       watch-run.mjs --environment NAME --commit SHA|HEAD [--repo OWNER/NAME] [--interval SECONDS] [--timeout SECONDS] [--once]

Waits for a GitHub Actions or Depot CI run to finish or settle, then prints a concise verdict.
With --commit or --branch, waits for a matching run to register before watching it.
With --environment, watches GitHub deployment status for the exact commit and environment instead.

  <run-id|url>       GitHub Actions run ID/URL or Depot CI dashboard URL (also --run ID|URL)
  --repo             OWNER/NAME; default: the origin remote (also --owner OWNER --repo NAME)
  --commit           select this commit (HEAD, or 7 to 40 hex digits)
  --environment      prove a GitHub deployment to this environment; use --commit with the merged commit, not the PR head
  --branch           discover a run for this branch (Depot: resolve the branch tip)
  --workflow         narrow discovery to this workflow name or file
  --event            narrow discovery to this trigger, such as push
  --org              discover Depot CI runs; pass either --commit or --branch, not both
  --interval         ${POLL_INTERVAL_HELP}
  --timeout          give up after configured timeoutSeconds (${DEFAULT_WATCH_TIMEOUT_SECONDS}s default); 0 waits without limit
  --until-job        repeatable job name (or "Workflow / Job"); settles with exit 0 once all succeed, even while downstream runs
  --stop-at-waiting  GitHub Actions only: settle with exit 0 when only this run's own deployment approval jobs
                     remain (fails closed if any job failed); does not settle another run's gate
  --wait-for-approval  GitHub Actions only: keep polling across approval gates (overrides --stop-at-waiting)
  --once             evaluate the current run state and exit without polling

Exit: 0 passed or settled, 4 failed or cancelled, 6 blocked on approval, 7 unknown or
query failed, 8 timeout (or pending with --once), 64 usage or configuration error.
`;

class UsageError extends Error {}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses a workflow run URL or numeric ID into `{ owner, repo, runId, host? }`.
 * @param {string} target
 * @param {{ owner?: string | undefined, repo?: string | undefined, cwd?: string | undefined }} [options]
 * @returns {Promise<{ target: RunTarget, error?: undefined } | { error: string, target?: undefined }>}
 */
async function parseRunTarget(target, { owner, repo, cwd = process.cwd() } = {}) {
  let parsedOwner = owner;
  let parsedRepo = repo;
  let runId = target.trim();
  /** @type {string | undefined} */
  let host;
  const url =
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/actions\/runs\/([1-9]\d*)(?:\/(attempts)(?:\/([^/?#]*))?)?(?:[/?#].*)?$/.exec(
      runId,
    );
  let attempt;
  if (url?.[1] !== undefined && url[2] !== undefined && url[3] !== undefined) {
    parsedOwner = url[1];
    parsedRepo = url[2];
    runId = url[3];
    attempt = url[5];
    if (url[4] !== undefined && (attempt === undefined || !/^[1-9]\d*$/.test(attempt))) {
      return { error: `invalid workflow run attempt: expected a positive integer in ${target}` };
    }
    host = "github.com";
  }
  if (!/^[1-9]\d*$/.test(runId)) {
    return { error: `not a workflow run ID or URL: ${target}` };
  }
  const resolved = await resolveRepo({ owner: parsedOwner, repo: parsedRepo, cwd });
  if (!resolved) {
    return { error: "name the repository: --repo OWNER/NAME" };
  }
  /** @type {RunTarget} */
  const runTarget = { owner: resolved.owner, repo: resolved.repo, runId };
  if (attempt !== undefined) {
    runTarget.attempt = attempt;
  }
  if (host !== undefined) {
    runTarget.host = host;
  }
  return { target: runTarget };
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function looksLikeDepotUrl(value) {
  const parsed = URL.parse(value);
  if (parsed !== null) {
    return parsed.hostname === "depot.dev" || parsed.hostname.endsWith(".depot.dev");
  }
  return /(?:^|\/\/|@)(?:[\w-]+\.)*depot\.dev(?:[/:?#]|$)/i.test(value);
}

/**
 * @param {string} rawTarget
 * @param {{ owner?: string, repo?: string, "stop-at-waiting": boolean, "wait-for-approval": boolean }} values
 * @returns {Promise<RunTarget | DepotTarget>}
 */
async function resolveWatchTarget(rawTarget, values) {
  const depot = parseDepotUrl(rawTarget);
  if (depot === null && looksLikeDepotUrl(rawTarget)) {
    throw new UsageError(
      `invalid Depot CI URL: ${rawTarget}; expected https://depot.dev/orgs/<org>/workflows/<id> with optional ?job=<id>&attempt=<id> (attempt requires job)`,
    );
  }
  if (depot !== null) {
    if (values["stop-at-waiting"] || values["wait-for-approval"]) {
      throw new UsageError("deployment approval options apply to GitHub Actions only");
    }
    return depot;
  }
  const resolved = await parseRunTarget(rawTarget, { owner: values.owner, repo: values.repo });
  if (resolved.error !== undefined) {
    throw new UsageError(resolved.error);
  }
  return resolved.target;
}

/**
 * @param {{ owner?: string, repo?: string, commit?: string, branch?: string, workflow?: string, event?: string, org?: string, environment?: string, "stop-at-waiting": boolean, "wait-for-approval": boolean, "until-job": string[] }} args
 * @param {string | undefined} run
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<DeploymentTarget>}
 */
async function resolveDeploymentTarget(args, run, env) {
  const environment = args.environment?.trim();
  if (environment === undefined || environment.length === 0) {
    throw new UsageError("--environment requires a non-empty name");
  }
  if (args.commit === undefined) {
    throw new UsageError("--environment requires --commit SHA|HEAD for the merged commit");
  }
  if (
    run !== undefined ||
    args.branch !== undefined ||
    args.workflow !== undefined ||
    args.event !== undefined ||
    args.org !== undefined ||
    args["until-job"].length > 0 ||
    args["stop-at-waiting"] ||
    args["wait-for-approval"]
  ) {
    throw new UsageError(
      "--environment cannot be combined with a run ID or URL, --branch, --workflow, --event, --org, --until-job, --stop-at-waiting, or --wait-for-approval",
    );
  }
  const commit = await parseDiscoveryCommit(args.commit, env, UsageError);
  const repository = await resolveRepo({ owner: args.owner, repo: args.repo });
  if (repository === null) {
    throw new UsageError("name the repository: --repo OWNER/NAME");
  }
  return { kind: "deployment", repository, commit, environment };
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<WatchRunOptions | null>}
 */
async function parse(argv, env) {
  const parsed = (() => {
    try {
      return parseArgs({
        args: [...argv],
        allowPositionals: true,
        options: {
          repo: { type: "string" },
          owner: { type: "string" },
          run: { type: "string" },
          commit: { type: "string" },
          environment: { type: "string" },
          branch: { type: "string" },
          workflow: { type: "string" },
          event: { type: "string" },
          org: { type: "string" },
          interval: { type: "string" },
          timeout: { type: "string" },
          "until-job": { type: "string", multiple: true, default: [] },
          "stop-at-waiting": { type: "boolean", default: false },
          "wait-for-approval": { type: "boolean", default: false },
          once: { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
  })();
  const { values, positionals } = parsed;
  if (values.help) {
    return null;
  }
  if (positionals.length > 1) {
    throw new UsageError("name one workflow run");
  }
  if (positionals.length > 0 && values.run !== undefined) {
    throw new UsageError("name the workflow run once");
  }
  const rawTarget = positionals[0] ?? values.run;
  let target;
  if (values.environment !== undefined) {
    target = await resolveDeploymentTarget(values, rawTarget, env);
  } else if (rawTarget === undefined) {
    target = await parseRunDiscovery(values, env, UsageError);
  } else {
    rejectDiscoveryFlags(values, UsageError);
    target = await resolveWatchTarget(rawTarget, values);
  }
  const untilJobs = [...new Set(values["until-job"].map((name) => name.trim()))];
  if (untilJobs.some((name) => name.length === 0)) {
    throw new UsageError("--until-job must be a non-empty job name");
  }
  return {
    target,
    interval:
      values.interval === undefined
        ? undefined
        : clampInterval(parseSeconds("interval", values.interval, { zero: false }, UsageError)),
    timeout: values.timeout === undefined ? null : parseSeconds("timeout", values.timeout, { zero: true }, UsageError),
    untilJobs,
    stopAtWaiting: values["stop-at-waiting"] && !values["wait-for-approval"],
    waitForApproval: values["wait-for-approval"],
    once: values.once,
  };
}

/**
 * @param {Record<string, unknown>} entry
 * @returns {string | null}
 */
function jobWorkflowName(entry) {
  if (typeof entry["workflow_name"] === "string" && entry["workflow_name"].length > 0) {
    return entry["workflow_name"];
  }
  return typeof entry["workflow"] === "string" ? entry["workflow"] : null;
}

/**
 * @param {GhClient} client
 * @param {string} base
 * @param {RunTarget} target
 * @returns {Promise<RunView & { target: RunTarget }>}
 */
async function fetchRunState(client, base, target) {
  const path = `${base}/runs/${target.runId}${target.attempt !== undefined ? `/attempts/${target.attempt}` : ""}`;
  const [rawRun, rawJobPages] = await readTogether([
    client.rest(path, { paginate: false }),
    client.rest(`${path}/jobs?per_page=100`, { paginate: true }),
  ]);
  const run = asWorkflowRun(rawRun);
  if (!run) {
    throw new QueryError(`GitHub returned no workflow run for ${target.owner}/${target.repo} run ${target.runId}`);
  }
  if (
    target.headSha !== undefined &&
    (run.head_sha?.toLowerCase() !== target.headSha || !isRecord(rawRun) || String(rawRun["id"]) !== target.runId)
  ) {
    throw new QueryError(`GitHub returned a different run or commit than ${target.runId} on ${target.headSha}`, {
      retryable: false,
    });
  }
  const jobPages = Array.isArray(rawJobPages) ? rawJobPages : [];
  const jobs = jobPages.flatMap((page) => {
    if (!isRecord(page) || !Array.isArray(page["jobs"])) {
      throw new QueryError(
        `GitHub returned invalid jobs payload for ${target.owner}/${target.repo} run ${target.runId}`,
      );
    }
    return page["jobs"].flatMap((entry) => {
      if (!isRecord(entry) || typeof entry["name"] !== "string") {
        return [];
      }
      return [
        {
          ...(typeof entry["id"] === "number" || typeof entry["id"] === "string" ? { id: entry["id"] } : {}),
          name: entry["name"],
          workflow: jobWorkflowName(entry),
          status: typeof entry["status"] === "string" ? entry["status"] : null,
          conclusion: typeof entry["conclusion"] === "string" ? entry["conclusion"] : null,
          ...(typeof entry["html_url"] === "string" ? { html_url: entry["html_url"] } : {}),
        },
      ];
    });
  });
  return { target, run, buckets: partitionJobs(jobs) };
}

/**
 * @param {GhClient} client
 * @param {string} base
 * @param {RunTarget} target
 * @param {WatchRunOptions} options
 * @param {boolean} waitForApproval
 * @returns {Promise<{ view: RunView, outcome: RunOutcome }>}
 */
async function assessGitHubTarget(client, base, target, options, waitForApproval) {
  const view = await fetchRunState(client, base, target);
  let outcome = assessRun(view, options);
  if (outcome.kind !== "waiting" || waitForApproval) {
    return { view, outcome };
  }
  outcome = await assessApproval(client, base, view, outcome, options);
  if (target.attempt === undefined) {
    return { view, outcome };
  }
  const latest = await latestRunAttempt(client, base, target);
  if (latest !== null && String(latest) === target.attempt) {
    return { view, outcome };
  }
  const rereadView = await fetchRunState(client, base, target);
  return { view: rereadView, outcome: assessRun(rereadView, options) };
}

/**
 * Shared verdicts use "completed" plus a conclusion. Depot encodes both in one status.
 * @param {string} status
 * @returns {{ status: string, conclusion?: string }}
 */
function depotRunState(status) {
  switch (status) {
    case "finished":
      return { status: "completed", conclusion: "success" };
    case "failed":
      return { status: "completed", conclusion: "failure" };
    case "cancelled":
    case "skipped":
      return { status: "completed", conclusion: status };
    case "running":
    case "waiting":
    case "queued":
      return { status };
    default:
      return { status: "completed", conclusion: status };
  }
}

/**
 * @param {DepotTarget} target
 * @param {DepotRun} run
 * @returns {void}
 */
function assertDepotIdentity(target, run) {
  if (target.expectedRepo !== undefined && !depotSameRepo(run.repo, target.expectedRepo)) {
    const { owner, repo } = target.expectedRepo;
    throw new DepotError(`Depot returned a different repository than ${owner}/${repo} for ${target.id}`);
  }
  if (target.expectedCommit !== undefined && !depotCommitMatches(run.commit, target.expectedCommit)) {
    throw new DepotError(`Depot returned a different commit than ${target.expectedCommit} for ${target.id}`);
  }
}

/**
 * @param {DepotTarget} target
 * @param {{ run: DepotRun, workflowId: string | null }} resolved
 * @returns {Promise<RunView>}
 */
async function fetchDepotState(target, resolved) {
  const { run: metadata, workflowId } = resolved;
  const snapshot = await depotStatus(target.org, metadata.run_id);
  const { workflows, status, attempt } = selectDepotTarget(snapshot, { ...target, workflowId });
  const jobs = workflows.flatMap((workflow) =>
    workflow.jobs.map((job) => {
      const viewUrl = (attempt ?? job.attempts?.at(-1))?.view_url;
      return {
        id: job.job_id,
        name: job.job_display_name,
        workflow: workflow.name,
        ...depotRunState(attempt?.status ?? job.status),
        ...(viewUrl !== undefined ? { html_url: viewUrl } : {}),
      };
    }),
  );
  const singleName = workflows.length === 1 ? workflows[0]?.name : undefined;
  const { sha } = metadata;
  const failedWorkflow =
    jobs.length === 0 && status === "failed"
      ? workflows.find((workflow) => typeof workflow.error_message === "string" && workflow.error_message.length > 0)
      : undefined;
  /** @type {RawWorkflowRun} */
  const run = {
    name: singleName !== undefined && singleName.length > 0 ? singleName : `Depot CI run ${snapshot.run_id}`,
    ...(sha !== undefined ? { head_sha: sha } : {}),
    ...(failedWorkflow !== undefined ? { error_message: failedWorkflow.error_message } : {}),
    html_url: target.url,
    ...depotRunState(status),
  };
  return { target, run, buckets: partitionJobs(jobs) };
}

/**
 * @param {WatchRunOptions} options
 * @param {NodeJS.ProcessEnv} env
 */
function initWatchContext(options, env) {
  const { target } = options;
  const settingsPath = configPath(env);
  const config = loadConfig(settingsPath);
  const discovery = "selector" in target ? target : null;
  const repo = watchRepository(target);
  if (repo === null || (discovery?.org !== undefined && discovery.commit !== undefined)) {
    const timeout = options.timeout ?? settingsTimeout(config, repo) ?? DEFAULT_WATCH_TIMEOUT_SECONDS;
    return { config, timeout, client: undefined, base: "", executable: "gh", source: "", host: undefined };
  }
  const settings = settingsFor(config, repo.owner, repo.repo);
  const timeout = options.timeout ?? settings.timeoutSeconds ?? DEFAULT_WATCH_TIMEOUT_SECONDS;
  const { executable, source } = resolveGitHubCli(settings, { env, settingsPath });
  const host = watchHost(target, env);
  if ("runId" in target && host !== undefined) {
    target.host = host;
  }
  const client = createGhClient(executable, { env, host });
  const base = `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
  return { config, timeout, client, base, executable, source, host };
}

/** @param {WatchTarget} target */
function watchRepository(target) {
  if ("repository" in target) {
    return target.repository;
  }
  return "org" in target ? null : target;
}

/** @param {WatchTarget} target @param {NodeJS.ProcessEnv} env */
function watchHost(target, env) {
  if ("runId" in target && target.host !== undefined) {
    return target.host;
  }
  const ghHost = (env["GH_HOST"] ?? "").trim();
  return ghHost.length > 0 ? ghHost : undefined;
}

/**
 * @param {ReturnType<typeof loadConfig>} config
 * @param {import("./repo-config.mjs").RepoRef | null} repo
 */
function settingsTimeout(config, repo) {
  return repo === null ? config.get("*")?.timeoutSeconds : settingsFor(config, repo.owner, repo.repo).timeoutSeconds;
}

/**
 * @param {DepotError} error
 * @returns {boolean}
 */
function isRetryableDepotError(error) {
  const cause = isRecord(error.cause) ? error.cause : null;
  if (cause !== null) {
    if (cause["killed"] === true || cause["signal"] === "SIGTERM" || cause["code"] === "ETIMEDOUT") {
      return true;
    }
    if (typeof cause["code"] === "string" && TRANSIENT_DEPOT_CODES.has(cause["code"])) {
      return true;
    }
  }
  return TRANSIENT_DEPOT_MESSAGE.test(error.message) || TRANSIENT_DEPOT_HTTP.test(error.message);
}

/**
 * @param {{ target: WatchTarget, executable: string, source: string }} ctx
 * @param {string} prefix
 * @param {string} reason
 * @param {number} code
 * @returns {number}
 */
function writeQueryError(ctx, prefix, reason, code) {
  if ("repository" in ctx.target) {
    const { owner, repo } = ctx.target.repository;
    const cli = ctx.source.length > 0 ? `github cli: ${ctx.executable} (${ctx.source})\n` : "";
    process.stdout.write(`${prefix}: ${reason}\nrepository: ${owner}/${repo}\n${cli}`);
  } else {
    process.stdout.write(renderQueryError(ctx.target, ctx.executable, ctx.source, prefix, reason));
  }
  return code;
}

/**
 * @param {WatchTarget} target
 * @param {string} prefix
 * @param {string} reason
 * @param {number} code
 * @returns {number}
 */
function writeDepotError(target, prefix, reason, code) {
  if ("repository" in target) {
    return writeQueryError({ target, executable: "depot", source: "" }, prefix, reason, code);
  }
  process.stdout.write(renderDepotError(target, prefix, reason));
  return code;
}

/**
 * @param {{ kind: "timeout" | "queryFailed", message: string }} decision
 * @param {{ target: WatchTarget, executable: string, source: string }} ctx
 * @returns {number}
 */
function abortQueryError(decision, ctx) {
  const prefix = decision.kind === "timeout" ? "TIMEOUT" : "UNKNOWN";
  return writeQueryError(ctx, prefix, decision.message, EXIT[decision.kind]);
}

/**
 * @param {DepotError} error
 * @param {{
 *   target: WatchTarget,
 *   backoff: ReturnType<typeof createRateLimitBackoff>,
 *   once: boolean,
 *   timeout: number,
 *   timedOut: () => boolean,
 *   sleep: () => Promise<void>,
 *   log: (text: string) => void,
 * }} ctx
 * @returns {Promise<number | null>}
 */
async function handleDepotError(error, ctx) {
  if (!isRetryableDepotError(error)) {
    return writeDepotError(ctx.target, "UNKNOWN", error.message, EXIT.queryFailed);
  }
  const decision = ctx.backoff.onFailure(new QueryError(error.message, { retryable: true }), {
    once: ctx.once,
    timedOut: ctx.timedOut(),
    timeout: ctx.timeout,
  });
  if (decision.action === "abort") {
    const prefix = decision.kind === "timeout" ? "TIMEOUT" : "UNKNOWN";
    const reason = decision.kind === "timeout" ? `timed out after ${ctx.timeout} s; ${error.message}` : error.message;
    return writeDepotError(ctx.target, prefix, reason, EXIT[decision.kind]);
  }
  ctx.log(`retry ${decision.failures}/${decision.maxFailures}: ${error.message}`);
  await ctx.sleep();
  if (!ctx.timedOut()) {
    return null;
  }
  return writeDepotError(ctx.target, "TIMEOUT", `timed out after ${ctx.timeout} s; ${error.message}`, EXIT.timeout);
}

/**
 * @param {unknown} error
 * @param {{
 *   target: WatchTarget,
 *   executable: string,
 *   source: string,
 *   backoff: ReturnType<typeof createRateLimitBackoff>,
 *   once: boolean,
 *   timeout: number,
 *   elapsed: () => number,
 *   remaining: () => number,
 *   timedOut: () => boolean,
 *   sleep: () => Promise<void>,
 *   log: (text: string) => void,
 * }} ctx
 * @returns {Promise<number | null>}
 */
async function handleWatchError(error, ctx) {
  if (error instanceof DepotError) {
    return handleDepotError(error, ctx);
  }
  if (!(error instanceof QueryError)) {
    throw error instanceof Error ? error : new Error(String(error));
  }
  if (error.rateLimit !== undefined) {
    const decision = ctx.backoff.onRateLimit(error.rateLimit, {
      once: ctx.once,
      timedOut: ctx.timedOut(),
      timeout: ctx.timeout,
    });
    if (decision.action === "abort") {
      return abortQueryError(decision, ctx);
    }
    ctx.log(
      `${decision.description}; ${decision.waitSeconds >= ctx.remaining() ? "waiting for the watch timeout" : `next poll in ${Math.ceil(decision.waitSeconds)} s`}`,
    );
    await waitUntilElapsed(ctx.elapsed() + decision.waitSeconds, { elapsed: ctx.elapsed, remaining: ctx.remaining });
    if (!ctx.timedOut()) {
      return null;
    }
    return writeQueryError(ctx, "TIMEOUT", `timed out after ${ctx.timeout} s; ${decision.description}`, EXIT.timeout);
  }
  const decision = ctx.backoff.onFailure(error, { once: ctx.once, timedOut: ctx.timedOut(), timeout: ctx.timeout });
  if (decision.action === "abort") {
    return abortQueryError(decision, ctx);
  }
  ctx.log(`retry ${decision.failures}/${decision.maxFailures}: ${error.message}`);
  await ctx.sleep();
  if (!ctx.timedOut()) {
    return null;
  }
  return writeQueryError(
    ctx,
    "TIMEOUT",
    `timed out after ${ctx.timeout} s; GitHub query failed: ${error.message}`,
    EXIT.timeout,
  );
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<number>}
 */
async function main(argv, env) {
  const parsed = await parse(argv, env);
  if (parsed === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  const options = parsed;
  const { interval, waitForApproval, once } = options;
  let { target } = options;
  const ctx = initWatchContext(options, env);
  const { config, client, base, executable, source, host } = ctx;
  let { timeout } = ctx;
  /** @type {{ run: DepotRun, workflowId: string | null } | undefined} */
  let depotRun;
  const started = performance.now();
  const elapsed = () => (performance.now() - started) / 1000;
  const remaining = () => (timeout > 0 ? Math.max(0, timeout - elapsed()) : Infinity);
  const timedOut = () => remaining() === 0;
  const sleep = () => waitUntilElapsed(nextPollAt(elapsed(), interval), { elapsed, remaining });
  /** @param {string} text */
  const log = (text) => process.stdout.write(`${new Date().toISOString()} ${text}\n`);
  const logProgress = createProgressLogger(log, elapsed);
  const backoff = createRateLimitBackoff({ interval, maxFailures: MAX_QUERY_FAILURES });
  /**
   * @returns {Promise<{ view: WatchView, outcome: RunOutcome }>}
   */
  async function pollOnce() {
    if ("kind" in target && client !== undefined) {
      target.commit = await resolveGitHubCommit(client, base, target.commit);
      return pollDeployment(client, base, target, host);
    }
    if ("selector" in target) {
      const matched = await discoverTarget(target);
      if (matched === null) {
        return { view: null, outcome: { kind: "waiting", waiting: [`workflow run on ${target.selector}`] } };
      }
      target = matched.target;
      const id = "org" in target ? `workflow ${target.id}` : `run ${target.runId}`;
      log(`matched ${matched.name} (${id})`);
    }
    if ("org" in target) {
      const depot = target;
      if (depotRun === undefined) {
        const resolved = await resolveDepotRun(depot);
        assertDepotIdentity(depot, resolved.run);
        depotRun = resolved;
        const repo = depotGitHubRepo(depotRun.run.repo);
        if (repo !== null) {
          timeout =
            options.timeout ??
            settingsFor(config, repo.owner, repo.repo).timeoutSeconds ??
            DEFAULT_WATCH_TIMEOUT_SECONDS;
        }
      }
      const view = await fetchDepotState(depot, depotRun);
      return { view, outcome: assessRun(view, options) };
    }
    if ("runId" in target && client !== undefined) {
      return assessGitHubTarget(client, `${base}/actions`, target, options, waitForApproval);
    }
    throw new UsageError("invalid watch target");
  }

  /** @param {RunDiscovery} discovery @returns {Promise<{ target: RunTarget | DepotTarget, name: string } | null>} */
  async function discoverTarget(discovery) {
    if (discovery.org !== undefined) {
      return discoverDepotRun(discovery, discovery.org, client);
    }
    if (client === undefined) {
      throw new UsageError("invalid GitHub discovery target");
    }
    if (discovery.commit !== undefined) {
      discovery.commit = await resolveGitHubCommit(client, base, discovery.commit);
    }
    return discoverGitHubRun(client, `${base}/actions`, discovery, host);
  }

  /** @param {WatchView} view @param {RunOutcome} outcome */
  function finishPoll(view, outcome) {
    if (view === null) {
      return finishDiscoveryWait(outcome);
    }
    if (outcome.kind === "waiting" && (once || timedOut())) {
      const label = once ? "not finished" : `timed out after ${timeout} s`;
      return finishPoll(view, {
        kind: once ? "pending" : "timeout",
        exitCode: EXIT.timeout,
        reason: `${label}; waiting for: ${(outcome.waiting ?? []).join("; ")}`,
      });
    }
    if (outcome.kind === "waiting") {
      const sha = "run" in view ? (view.run.head_sha ?? "unknown") : view.target.commit;
      logProgress(`waiting on ${sha.slice(0, 7)}: ${(outcome.waiting ?? []).join("; ")}`);
      return null;
    }
    process.stdout.write("run" in view ? renderRun(view, outcome) : renderDeployment(view, outcome));
    return outcome.exitCode ?? EXIT.unknown;
  }

  /** @param {RunOutcome} outcome */
  function finishDiscoveryWait(outcome) {
    const reason = `waiting for ${(outcome.waiting ?? []).join("; ")}`;
    if (once || timedOut()) {
      const detail = once ? reason : `timed out after ${timeout} s; ${reason}`;
      return writeQueryError({ target, executable, source }, once ? "PENDING" : "TIMEOUT", detail, EXIT.timeout);
    }
    logProgress(reason);
    return null;
  }

  /** @type {{ view: WatchView, outcome: RunOutcome } | null} */
  let lastWaiting = null;
  const errorBase = { executable, source, backoff, once, elapsed, remaining, timedOut, sleep, log };
  try {
    for (;;) {
      if (lastWaiting !== null && timedOut()) {
        const exitCode = finishPoll(lastWaiting.view, lastWaiting.outcome);
        if (exitCode !== null) {
          return exitCode;
        }
      }
      /** @type {WatchView} */
      let view;
      /** @type {RunOutcome} */
      let outcome;
      try {
        ({ view, outcome } = await pollOnce());
        backoff.reset();
      } catch (error) {
        const exitCode = await handleWatchError(error, { ...errorBase, target, timeout });
        if (exitCode !== null) {
          return exitCode;
        }
        continue;
      }
      const exitCode = finishPoll(view, outcome);
      if (exitCode !== null) {
        return exitCode;
      }
      lastWaiting = { view, outcome };
      await sleep();
    }
  } finally {
    client?.close();
  }
}

/**
 * @param {readonly string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>}
 */
export async function runWatchRun(argv, env = process.env) {
  try {
    return await main(argv, env);
  } catch (error) {
    if (!(error instanceof UsageError) && !(error instanceof ConfigError)) {
      throw error;
    }
    process.stderr.write(`watch-run: ${error.message}\n${error instanceof UsageError ? USAGE : ""}`);
    return EXIT.usage;
  }
}

if (import.meta.main) {
  process.exitCode = await runWatcherCli(() => runWatchRun(process.argv.slice(2), process.env));
}
