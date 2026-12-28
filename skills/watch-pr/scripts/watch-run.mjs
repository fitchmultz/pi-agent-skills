#!/usr/bin/env node
// Watches a GitHub Actions or Depot CI run and prints a bounded verdict.
// See ../SKILL.md for flags and exit codes.

import { basename } from "node:path";
import { parseArgs } from "node:util";
import {
  DepotError,
  depotGitHubRepo,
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
import { clip } from "./threads.mjs";
import { formatBoundedBlock, plural, some } from "./verdict.mjs";

/**
 * @typedef {import("./depot.mjs").DepotRun} DepotRun
 * @typedef {import("./depot.mjs").DepotTarget} DepotTarget
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {{
 *   owner: string,
 *   repo: string,
 *   runId: string,
 *   attempt?: string | undefined,
 *   host?: string | undefined,
 * }} RunTarget
 * @typedef {{
 *   id?: number | string | undefined,
 *   name: string,
 *   workflow_name?: string | null | undefined,
 *   workflow?: string | null | undefined,
 *   status?: string | null | undefined,
 *   conclusion?: string | null | undefined,
 *   html_url?: string | undefined,
 * }} RawRunJob
 * @typedef {{
 *   name?: string | undefined,
 *   path?: string | undefined,
 *   status: string,
 *   conclusion?: string | null | undefined,
 *   error_message?: string | undefined,
 *   head_sha?: string | undefined,
 *   html_url?: string | undefined,
 *   run_attempt?: number | undefined,
 * }} RawWorkflowRun
 * @typedef {"passed" | "failed" | "waiting" | "active" | "pending" | "skipped"} JobBucket
 * @typedef {{
 *   id?: number | string | undefined,
 *   name: string,
 *   workflow: string | null,
 *   status: string,
 *   conclusion: string | null,
 *   link: string,
 *   bucket: JobBucket,
 *   detail: string,
 * }} ClassifiedJob
 * @typedef {{
 *   passed: ClassifiedJob[],
 *   failed: ClassifiedJob[],
 *   waiting: ClassifiedJob[],
 *   active: ClassifiedJob[],
 *   pending: ClassifiedJob[],
 *   skipped: ClassifiedJob[],
 * }} RunBuckets
 * @typedef {{ environment: { name: string }, current_user_can_approve: boolean, reviewers: unknown[], wait_timer?: number }} PendingDeployment
 * @typedef {{ run: RawWorkflowRun, id: number, approvals: PendingDeployment[] }} ConcurrencyBlocker
 * @typedef {{
 *   kind: string,
 *   exitCode?: number,
 *   reason?: string,
 *   waiting?: string[],
 *   waitingTarget?: boolean,
 *   pendingTargetIds?: Set<number | string>,
 *   approvals?: PendingDeployment[],
 *   blockers?: ConcurrencyBlocker[],
 * }} RunOutcome
 * @typedef {{
 *   target: RunTarget | DepotTarget,
 *   run: RawWorkflowRun,
 *   buckets: RunBuckets,
 * }} RunView
 * @typedef {{
 *   target: RunTarget | DepotTarget,
 *   depot: DepotTarget | null,
 *   interval: number | undefined,
 *   timeout: number | null,
 *   untilJobs: string[],
 *   stopAtWaiting: boolean,
 *   waitForApproval: boolean,
 *   once: boolean,
 * }} WatchRunOptions
 */

const EXIT = {
  passed: 0,
  failed: 4,
  blocked: 6,
  queryFailed: 7,
  unknown: 7,
  timeout: 8,
  usage: 64,
};

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "action_required", "stale", "startup_failure"]);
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
/** @type {readonly (keyof RunBuckets)[]} */
const JOB_BUCKETS = ["passed", "failed", "waiting", "active", "pending", "skipped"];

const USAGE = `Usage: watch-run.mjs <run-id|url> [--repo OWNER/NAME] [--interval SECONDS] [--timeout SECONDS] [--until-job NAME]... [--stop-at-waiting] [--wait-for-approval] [--once]

Waits for a GitHub Actions or Depot CI run to finish or settle, then prints a concise verdict.

  <run-id|url>       GitHub Actions run ID/URL or Depot CI dashboard URL (also --run ID|URL)
  --repo             OWNER/NAME; default: the origin remote (also --owner OWNER --repo NAME)
  --interval         ${POLL_INTERVAL_HELP}
  --timeout          give up after configured timeoutSeconds (${DEFAULT_WATCH_TIMEOUT_SECONDS}s default); 0 waits without limit
  --until-job        repeatable job name (or "Workflow / Job"); settles with exit 0 once all succeed, even while downstream runs
  --stop-at-waiting  GitHub Actions only: settle with exit 0 when only this run's own deployment approval jobs
                     remain (fails closed if any job failed); does not settle another run's gate
  --wait-for-approval  GitHub Actions only: keep polling across approval gates (overrides --stop-at-waiting)
  --once             evaluate the current run state and exit without polling

Exit: 0 passed or settled, 4 failed or cancelled, 6 blocked on approval, 7 unknown or GitHub
query failed, 8 timeout (or still running with --once), 64 usage or configuration error.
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
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/actions\/runs\/([1-9]\d*)(?:\/attempts\/([1-9]\d*))?(?:[/?#].*)?$/.exec(
      runId,
    );
  let attempt;
  if (url?.[1] !== undefined && url[2] !== undefined && url[3] !== undefined) {
    parsedOwner = url[1];
    parsedRepo = url[2];
    runId = url[3];
    attempt = url[4];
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
 * @param {readonly string[]} argv
 * @returns {Promise<WatchRunOptions | null>}
 */
async function parse(argv) {
  const parsed = (() => {
    try {
      return parseArgs({
        args: [...argv],
        allowPositionals: true,
        options: {
          repo: { type: "string" },
          owner: { type: "string" },
          run: { type: "string" },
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
  if (rawTarget === undefined) {
    throw new UsageError("name the workflow run: an ID or URL");
  }
  const { target, depot } = await resolveWatchTarget(rawTarget, values);
  const untilJobs = [...new Set(values["until-job"].map((name) => name.trim()))];
  if (untilJobs.some((name) => name.length === 0)) {
    throw new UsageError("--until-job must be a non-empty job name");
  }
  return {
    target,
    depot,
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
 * @param {string} rawTarget
 * @param {{ owner?: string, repo?: string, "stop-at-waiting": boolean, "wait-for-approval": boolean }} values
 * @returns {Promise<{ target: RunTarget | DepotTarget, depot: DepotTarget | null }>}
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
    return { target: depot, depot };
  }
  const resolved = await parseRunTarget(rawTarget, { owner: values.owner, repo: values.repo });
  if (resolved.error !== undefined) {
    throw new UsageError(resolved.error);
  }
  return { target: resolved.target, depot: null };
}

/**
 * @param {RawRunJob} job
 * @returns {ClassifiedJob}
 */
function classifyJob(job) {
  const status = job.status ?? "unknown";
  const conclusion = job.conclusion ?? null;
  const base = {
    id: job.id,
    name: job.name,
    workflow: job.workflow ?? null,
    status,
    conclusion,
    link: job.html_url ?? "",
  };
  if (status === "waiting") {
    return { ...base, bucket: "waiting", detail: "waiting" };
  }
  if (status !== "completed") {
    return { ...base, bucket: status === "pending" ? "pending" : "active", detail: status };
  }
  if (conclusion === "success") {
    return { ...base, bucket: "passed", detail: "success" };
  }
  if (conclusion === "skipped" || conclusion === "neutral") {
    return { ...base, bucket: "skipped", detail: conclusion };
  }
  return { ...base, bucket: "failed", detail: conclusion ?? "unknown" };
}

/**
 * @param {readonly RawRunJob[]} jobs
 * @returns {RunBuckets}
 */
function partitionJobs(jobs) {
  /** @type {RunBuckets} */
  const buckets = { passed: [], failed: [], waiting: [], active: [], pending: [], skipped: [] };
  for (const raw of jobs) {
    const item = classifyJob(raw);
    buckets[item.bucket].push(item);
  }
  return buckets;
}

/**
 * @param {ClassifiedJob} job
 * @param {string} workflowName
 * @param {string} target
 * @returns {boolean}
 */
function matchesJobTarget(job, workflowName, target) {
  const workflow = job.workflow ?? workflowName;
  return job.name === target || (workflow.length > 0 && `${workflow} / ${job.name}` === target);
}

/**
 * @param {readonly ClassifiedJob[]} failedJobs
 * @param {string} [prefix]
 * @returns {RunOutcome}
 */
function failureOutcome(failedJobs, prefix = "") {
  const cancelled = failedJobs.filter((job) => job.detail === "cancelled").length;
  const nonCancelled = failedJobs.length - cancelled;
  const noun = prefix.length > 0 ? `${prefix} job` : "job";
  const names = prefix.length > 0 ? ` (${some(failedJobs.map((job) => job.name))})` : "";
  if (nonCancelled === 0) {
    return { kind: "cancelled", exitCode: EXIT.failed, reason: `${plural(cancelled, noun)} cancelled${names}` };
  }
  const detail =
    cancelled > 0
      ? `${plural(nonCancelled, noun)} failed, ${cancelled} cancelled`
      : `${plural(nonCancelled, noun)} failed`;
  return { kind: "failed", exitCode: EXIT.failed, reason: `${detail}${names}` };
}

/**
 * @param {RawWorkflowRun} run
 * @returns {RunOutcome}
 */
function completedRunOutcome(run) {
  const conclusion = run.conclusion ?? null;
  if (conclusion === "success") {
    return { kind: "passed", exitCode: EXIT.passed };
  }
  if (conclusion === "cancelled") {
    return { kind: "cancelled", exitCode: EXIT.failed, reason: "workflow run was cancelled" };
  }
  if (conclusion !== null && FAILED_CONCLUSIONS.has(conclusion)) {
    const errorMessage = (run.error_message ?? "").replace(/\s+/g, " ").trim();
    const detail = errorMessage.length > 0 ? `: ${clip(errorMessage, 300)}` : "";
    return { kind: "failed", exitCode: EXIT.failed, reason: `workflow run completed as ${conclusion}${detail}` };
  }
  return { kind: "unknown", exitCode: EXIT.unknown, reason: `workflow run completed as ${conclusion ?? "unknown"}` };
}

/**
 * @param {RunBuckets} buckets
 * @param {RawWorkflowRun} run
 * @param {readonly string[]} [pendingTargets]
 * @returns {string[]}
 */
function waitingSummary(buckets, run, pendingTargets = []) {
  const parts = [
    ...(pendingTargets.length > 0
      ? [`${plural(pendingTargets.length, "target job")} not passed (${some(pendingTargets)})`]
      : []),
    ...(buckets.active.length > 0
      ? [`${plural(buckets.active.length, "job")} active (${some(buckets.active.map((j) => j.name))})`]
      : []),
    ...(buckets.pending.length > 0
      ? [`${plural(buckets.pending.length, "job")} pending (${some(buckets.pending.map((j) => j.name))})`]
      : []),
    ...(buckets.waiting.length > 0
      ? [`${plural(buckets.waiting.length, "job")} waiting (${some(buckets.waiting.map((j) => j.name))})`]
      : []),
  ];
  return parts.length > 0 ? parts : [`workflow run is ${run.status}`];
}

/**
 * @param {readonly ClassifiedJob[]} allJobs
 * @param {string} workflowName
 * @param {readonly string[]} untilJobs
 */
function classifyTargetJobs(allJobs, workflowName, untilJobs) {
  /** @type {{ failedTargetJobs: ClassifiedJob[], skippedTargets: string[], pendingTargets: string[], pendingTargetIds: Set<number | string>, missingTargets: string[], passedTargets: number, waitingTarget: boolean }} */
  const result = {
    failedTargetJobs: [],
    skippedTargets: [],
    pendingTargets: [],
    pendingTargetIds: new Set(),
    missingTargets: [],
    passedTargets: 0,
    waitingTarget: false,
  };
  for (const target of untilJobs) {
    const matching = allJobs.filter((job) => matchesJobTarget(job, workflowName, target));
    const failed = matching.filter((job) => job.bucket === "failed");
    const skipped = matching.filter((job) => job.bucket === "skipped");
    if (failed.length > 0) {
      result.failedTargetJobs.push(...failed);
    } else if (skipped.length > 0) {
      result.skippedTargets.push(target);
    } else if (matching.length > 0 && matching.every((job) => job.bucket === "passed")) {
      result.passedTargets++;
    } else {
      result.pendingTargets.push(target);
      result.waitingTarget ||= matching.some((job) => job.bucket === "waiting");
      for (const job of matching) {
        if (job.bucket === "pending" && job.id !== undefined) {
          result.pendingTargetIds.add(job.id);
        }
      }
      if (matching.length === 0) {
        result.missingTargets.push(target);
      }
    }
  }
  return result;
}

/**
 * @param {RawWorkflowRun} run
 * @param {RunBuckets} buckets
 * @param {readonly string[]} untilJobs
 * @param {boolean} stopAtWaiting
 * @param {ReturnType<typeof classifyTargetJobs>} classified
 * @returns {RunOutcome}
 */
function completedUntilOutcome(run, buckets, untilJobs, stopAtWaiting, classified) {
  const { failedTargetJobs, skippedTargets, pendingTargets, missingTargets, passedTargets } = classified;
  if (failedTargetJobs.length > 0) {
    return failureOutcome(failedTargetJobs, "target");
  }
  if (stopAtWaiting && buckets.failed.length > 0) {
    return failureOutcome(buckets.failed);
  }
  if (skippedTargets.length > 0) {
    const allCancelled = buckets.failed.length > 0 && buckets.failed.every((job) => job.detail === "cancelled");
    return {
      kind: allCancelled ? "cancelled" : "failed",
      exitCode: EXIT.failed,
      reason: `${plural(skippedTargets.length, "target job")} skipped (${some(skippedTargets)})`,
    };
  }
  if (passedTargets === untilJobs.length) {
    if (run.status === "completed" && run.conclusion === "success" && buckets.failed.length === 0) {
      return { kind: "passed", exitCode: EXIT.passed };
    }
    return {
      kind: "settled",
      exitCode: EXIT.passed,
      reason: `${plural(untilJobs.length, "target job")} passed (${some(untilJobs)})`,
    };
  }
  if (run.status === "completed") {
    return completedMissingTargetOutcome(run, missingTargets, pendingTargets);
  }
  return { kind: "waiting", waiting: [] };
}

/**
 * @param {RawWorkflowRun} run
 * @param {readonly string[]} missingTargets
 * @param {readonly string[]} pendingTargets
 * @returns {RunOutcome}
 */
function completedMissingTargetOutcome(run, missingTargets, pendingTargets) {
  if (
    run.conclusion === "cancelled" ||
    (run.conclusion !== null && run.conclusion !== undefined && FAILED_CONCLUSIONS.has(run.conclusion))
  ) {
    return completedRunOutcome(run);
  }
  const missing = missingTargets.length > 0 ? missingTargets : pendingTargets;
  return {
    kind: "unknown",
    exitCode: EXIT.unknown,
    reason: `${plural(missing.length, "target job")} not found in completed run (${some(missing)})`,
  };
}

/**
 * @param {RawWorkflowRun} run
 * @param {RunBuckets} buckets
 * @param {readonly string[]} untilJobs
 * @param {boolean} stopAtWaiting
 * @returns {RunOutcome}
 */
function assessUntilJobs(run, buckets, untilJobs, stopAtWaiting) {
  const workflowName = run.name ?? (run.path !== undefined ? basename(run.path) : "");
  const allJobs = Object.values(buckets).flat();
  const classified = classifyTargetJobs(allJobs, workflowName, untilJobs);
  const decided = completedUntilOutcome(run, buckets, untilJobs, stopAtWaiting, classified);
  if (decided.kind !== "waiting") {
    return decided;
  }
  const { pendingTargets, pendingTargetIds, waitingTarget } = classified;
  return { kind: "waiting", waiting: waitingSummary(buckets, run, pendingTargets), waitingTarget, pendingTargetIds };
}

/**
 * @param {Pick<RunView, "run" | "buckets">} view
 * @param {{ untilJobs: readonly string[], stopAtWaiting: boolean }} options
 * @returns {RunOutcome}
 */
function assessRun({ run, buckets }, { untilJobs, stopAtWaiting }) {
  if (untilJobs.length > 0) {
    return assessUntilJobs(run, buckets, untilJobs, stopAtWaiting);
  }
  if (run.status === "completed") {
    return completedRunOutcome(run);
  }
  if (buckets.failed.length > 0) {
    return failureOutcome(buckets.failed);
  }
  return { kind: "waiting", waiting: waitingSummary(buckets, run) };
}

/**
 * @param {GhClient} client
 * @param {string} path
 * @param {{ paginate?: boolean, missing?: readonly number[] }} [options]
 * @returns {Promise<unknown>}
 */
async function optionalRest(client, path, { paginate = false, missing = [403, 404] } = {}) {
  try {
    return await client.rest(path, { paginate });
  } catch (error) {
    if (
      !(error instanceof QueryError) ||
      error.rateLimit !== undefined ||
      error.sso !== undefined ||
      error.status === undefined ||
      !missing.includes(error.status)
    ) {
      throw error;
    }
    return null;
  }
}

/**
 * @param {unknown} raw
 * @returns {PendingDeployment[]}
 */
function parsePendingDeployments(raw) {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.flatMap((item) => {
    if (!isRecord(item) || !isRecord(item.environment) || typeof item.environment.name !== "string") {
      return [];
    }
    return [
      {
        environment: { name: item.environment.name },
        current_user_can_approve: item.current_user_can_approve === true,
        reviewers: Array.isArray(item.reviewers) ? item.reviewers : [],
        ...(typeof item.wait_timer === "number" ? { wait_timer: item.wait_timer } : {}),
      },
    ];
  });
}

/**
 * @param {readonly PendingDeployment[]} deployments
 * @returns {PendingDeployment[]}
 */
function manualApprovals(deployments) {
  return deployments.filter((deployment) => deployment.reviewers.length > 0 || deployment.wait_timer === 0);
}

/**
 * @param {unknown} raw
 * @returns {RawWorkflowRun | null}
 */
function asWorkflowRun(raw) {
  if (!isRecord(raw) || typeof raw.status !== "string") {
    return null;
  }
  return {
    ...(typeof raw.name === "string" ? { name: raw.name } : {}),
    ...(typeof raw.path === "string" ? { path: raw.path } : {}),
    status: raw.status,
    conclusion: typeof raw.conclusion === "string" ? raw.conclusion : null,
    ...(typeof raw.head_sha === "string" ? { head_sha: raw.head_sha } : {}),
    ...(typeof raw.html_url === "string" ? { html_url: raw.html_url } : {}),
    ...(typeof raw.run_attempt === "number" ? { run_attempt: raw.run_attempt } : {}),
  };
}

/**
 * @param {GhClient} client
 * @param {string} base
 * @param {RunTarget} target
 * @returns {Promise<number | null>}
 */
async function latestRunAttempt(client, base, target) {
  const raw = await client.rest(`${base}/runs/${target.runId}`, { paginate: false });
  return asWorkflowRun(raw)?.run_attempt ?? null;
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
 * @param {GhClient} client
 * @param {string} base
 * @param {string} runId
 * @param {{ targetJobIds: ReadonlySet<number | string> | undefined, active: boolean }} options
 * @returns {Promise<ConcurrencyBlocker[]>}
 */
async function concurrencyBlockers(client, base, runId, { targetJobIds, active }) {
  const rawGroups = await optionalRest(client, `${base}/runs/${runId}/concurrency_groups?per_page=100`, {
    paginate: true,
  });
  const pages = Array.isArray(rawGroups) ? rawGroups : [];
  /** @type {Map<number, ConcurrencyBlocker>} */
  const blockers = new Map();
  for (const page of pages) {
    if (!isRecord(page) || !Array.isArray(page.concurrency_groups)) {
      continue;
    }
    for (const group of page.concurrency_groups) {
      if (!isRecord(group) || typeof group.group_name !== "string" || !Array.isArray(group.group_members)) {
        continue;
      }
      await collectGroupBlockers({
        client,
        base,
        runId,
        name: group.group_name,
        members: group.group_members,
        targetJobIds,
        active,
        blockers,
      });
    }
  }
  return [...blockers.values()];
}

/**
 * @param {readonly Record<string, unknown>[]} queueMembers
 * @param {string} runId
 * @param {unknown} rawRunId
 * @param {number | null} memberJobId
 * @param {Map<number, ConcurrencyBlocker>} blockers
 * @returns {Record<string, unknown> | null}
 */
function findPendingQueueHolder(queueMembers, runId, rawRunId, memberJobId, blockers) {
  const queued = queueMembers.at(-1);
  const queuedJobId = typeof queued?.job_id === "number" ? queued.job_id : null;
  if (queued?.status !== "pending" || queued.run_id !== rawRunId || queuedJobId !== memberJobId) {
    return null;
  }
  const holder = queueMembers.find((item) => item.status === "in_progress");
  if (!holder || typeof holder.run_id !== "number" || String(holder.run_id) === runId || blockers.has(holder.run_id)) {
    return null;
  }
  return holder;
}

/**
 * @param {GhClient} client
 * @param {string} base
 * @param {string} runId
 * @param {string} name
 * @param {Record<string, unknown>} rawMember
 * @param {Map<number, ConcurrencyBlocker>} blockers
 */
async function inspectMemberBlocker(client, base, runId, name, rawMember, blockers) {
  const memberJobId = typeof rawMember.job_id === "number" ? rawMember.job_id : null;
  const filter = memberJobId === null ? `ahead_of_run=${runId}` : `ahead_of_job=${memberJobId}`;
  const queue = await optionalRest(client, `${base}/concurrency_groups/${encodeURIComponent(name)}?${filter}`, {
    missing: [403, 404, 422],
  });
  const queueMembers =
    isRecord(queue) && Array.isArray(queue.group_members) ? queue.group_members.filter(isRecord) : [];
  const holder = findPendingQueueHolder(queueMembers, runId, rawMember.run_id, memberJobId, blockers);
  if (!holder || typeof holder.run_id !== "number") {
    return;
  }
  const holderPath = `${base}/runs/${holder.run_id}`;
  const holderJobId = typeof holder.job_id === "number" ? holder.job_id : null;
  const lease = asWorkflowRun(
    await optionalRest(client, holderJobId === null ? holderPath : `${base}/jobs/${holderJobId}`),
  );
  if (lease?.status !== "waiting") {
    return;
  }
  const approvals = manualApprovals(
    parsePendingDeployments(await optionalRest(client, `${holderPath}/pending_deployments`)),
  );
  if (approvals.length === 0) {
    return;
  }
  const holderRun = holderJobId === null ? lease : asWorkflowRun(await optionalRest(client, holderPath));
  if (holderRun && holderRun.status !== "completed") {
    blockers.set(holder.run_id, { run: holderRun, id: holder.run_id, approvals });
  }
}

/**
 * @param {{
 *   client: GhClient,
 *   base: string,
 *   runId: string,
 *   name: string,
 *   members: readonly unknown[],
 *   targetJobIds: ReadonlySet<number | string> | undefined,
 *   active: boolean,
 *   blockers: Map<number, ConcurrencyBlocker>,
 * }} input
 */
async function collectGroupBlockers({ client, base, runId, name, members, targetJobIds, active, blockers }) {
  for (const rawMember of members) {
    if (!isRecord(rawMember) || String(rawMember.run_id) !== runId || rawMember.status !== "pending") {
      continue;
    }
    const memberJobId = typeof rawMember.job_id === "number" ? rawMember.job_id : null;
    if (memberJobId === null ? active : targetJobIds !== undefined && !targetJobIds.has(memberJobId)) {
      continue;
    }
    await inspectMemberBlocker(client, base, runId, name, rawMember, blockers);
  }
}

/**
 * @param {readonly PendingDeployment[]} approvals
 * @param {number} waitingCount
 * @param {boolean} stopAtWaiting
 * @param {boolean} canSettleAtGate
 * @returns {RunOutcome}
 */
function gateOutcome(approvals, waitingCount, stopAtWaiting, canSettleAtGate) {
  if (approvals.length > 0 && stopAtWaiting && canSettleAtGate) {
    return {
      kind: "settled",
      exitCode: EXIT.passed,
      approvals: [...approvals],
      reason: `waiting at deployment gate (${plural(waitingCount, "waiting job")})`,
    };
  }
  return {
    kind: "blocked",
    exitCode: EXIT.blocked,
    approvals: [...approvals],
    reason:
      approvals.length > 0
        ? "deployment approval required"
        : "waiting at deployment gate (approval details unavailable)",
  };
}

/**
 * @param {GhClient} client
 * @param {string} base
 * @param {string} runId
 * @param {number} waitingCount
 * @param {boolean} canSettle
 * @param {boolean} checkOwnGate
 * @param {boolean} stopAtWaiting
 * @returns {Promise<{ gate: RunOutcome | null, emptyDeployments: boolean }>}
 */
async function inspectOwnDeployments(client, base, runId, waitingCount, canSettle, checkOwnGate, stopAtWaiting) {
  const rawDeployments = await optionalRest(client, `${base}/runs/${runId}/pending_deployments`);
  const deployments = rawDeployments === null ? null : parsePendingDeployments(rawDeployments);
  const approvals = manualApprovals(deployments ?? []);
  if (approvals.length > 0 || (checkOwnGate && deployments === null)) {
    return { gate: gateOutcome(approvals, waitingCount, stopAtWaiting, canSettle), emptyDeployments: false };
  }
  return { gate: null, emptyDeployments: deployments?.length === 0 };
}

/**
 * @param {RawWorkflowRun} run
 * @param {RunBuckets} buckets
 * @param {RunOutcome} outcome
 * @param {{ untilJobs: readonly string[], stopAtWaiting: boolean }} options
 */
function classifyApprovalNeed(run, buckets, outcome, { untilJobs, stopAtWaiting }) {
  const active = buckets.active.length > 0;
  const ownWaiting = run.status === "waiting" || buckets.waiting.length > 0;
  const gateNeeded = untilJobs.length > 0 ? outcome.waitingTarget === true : !stopAtWaiting;
  return {
    active,
    checkOwnGate: ownWaiting && (!active || gateNeeded),
    onlyPending: !ownWaiting && !active && (buckets.pending.length > 0 || run.status === "pending"),
    canSettle: untilJobs.length === 0 && buckets.pending.length === 0 && buckets.waiting.length > 0,
  };
}

/**
 * @param {GhClient} client
 * @param {string} base
 * @param {RunView & { target: RunTarget }} view
 * @param {RunOutcome} outcome
 * @param {{ untilJobs: readonly string[], stopAtWaiting: boolean }} options
 * @returns {Promise<RunOutcome>}
 */
async function assessApproval(client, base, { run, target, buckets }, outcome, options) {
  const { active, checkOwnGate, onlyPending, canSettle } = classifyApprovalNeed(run, buckets, outcome, options);
  const targetJobIds = outcome.pendingTargetIds;
  let checkConcurrency = active && (targetJobIds?.size ?? 0) > 0;
  if (checkOwnGate || onlyPending) {
    const { gate, emptyDeployments } = await inspectOwnDeployments(
      client,
      base,
      target.runId,
      buckets.waiting.length,
      canSettle,
      checkOwnGate,
      options.stopAtWaiting,
    );
    if (gate !== null) {
      return gate;
    }
    checkConcurrency ||= onlyPending && emptyDeployments;
  }
  return checkConcurrency
    ? resolveConcurrencyOutcome(client, base, target.runId, outcome, targetJobIds, active)
    : outcome;
}

/**
 * @param {GhClient} client
 * @param {string} base
 * @param {string} runId
 * @param {RunOutcome} outcome
 * @param {ReadonlySet<number | string> | undefined} targetJobIds
 * @param {boolean} active
 * @returns {Promise<RunOutcome>}
 */
async function resolveConcurrencyOutcome(client, base, runId, outcome, targetJobIds, active) {
  const blockers = await concurrencyBlockers(client, base, runId, { targetJobIds, active });
  if (blockers.length === 0) {
    return outcome;
  }
  return {
    kind: "blocked",
    exitCode: EXIT.blocked,
    blockers,
    reason: "concurrency is held by a run awaiting deployment approval",
  };
}

/** @type {Record<string, string>} */
const HEADLINE_PREFIX = {
  settled: "SETTLED",
  failed: "FAILED",
  cancelled: "CANCELLED",
  blocked: "BLOCKED",
  unknown: "UNKNOWN",
  timeout: "TIMEOUT",
  pending: "PENDING",
};

/** @param {RunOutcome} outcome */
function headline(outcome) {
  if (outcome.kind === "passed") {
    return "PASSED";
  }
  const prefix = HEADLINE_PREFIX[outcome.kind] ?? "UNKNOWN";
  return clip(outcome.reason !== undefined && outcome.reason.length > 0 ? `${prefix}: ${outcome.reason}` : prefix, 400);
}

/**
 * @param {RunTarget | DepotTarget} target
 * @param {string | number} [runId]
 */
function runUrl(target, runId) {
  if ("org" in target) {
    return target.url;
  }
  const id = String(runId ?? target.runId);
  const attempt =
    target.attempt !== undefined && (runId === undefined || String(runId) === target.runId)
      ? `/attempts/${target.attempt}`
      : "";
  return `https://${target.host ?? "github.com"}/${target.owner}/${target.repo}/actions/runs/${id}${attempt}`;
}

/**
 * @param {RunTarget | DepotTarget} target
 * @param {RawWorkflowRun} run
 * @returns {string}
 */
function verdictRunUrl(target, run) {
  const url = run.html_url ?? runUrl(target);
  if ("org" in target || target.attempt === undefined || /\/attempts\/[^/?#]+\/?(?:[?#].*)?$/.test(url)) {
    return url;
  }
  const runPattern = new RegExp(`/actions/runs/${target.runId}/?(?=[?#]|$)`);
  return runPattern.test(url)
    ? url.replace(runPattern, `/actions/runs/${target.runId}/attempts/${target.attempt}`)
    : url;
}

/** @param {PendingDeployment} deployment */
function approvalDetail(deployment) {
  return `environment: ${clip(deployment.environment.name, 120)} (current_user_can_approve: ${String(deployment.current_user_can_approve)})`;
}

/**
 * @param {RunView} view
 * @param {RunOutcome} outcome
 * @returns {string}
 */
function renderRun({ target, run, buckets }, outcome) {
  const fallbackId = "org" in target ? target.id : target.runId;
  const workflowName = run.name ?? (run.path !== undefined ? basename(run.path) : `run ${fallbackId}`);
  const runState =
    run.status === "completed" && run.conclusion !== null && run.conclusion !== undefined
      ? `${run.status}/${run.conclusion}`
      : run.status;
  const counts = JOB_BUCKETS.map((name) => `${buckets[name].length} ${name}`).join(", ");
  const top = [
    headline(outcome),
    `run: ${verdictRunUrl(target, run)}`,
    `workflow: ${clip(workflowName, 120)} (${runState})`,
    `commit: ${run.head_sha ?? "unknown"}`,
    `jobs: ${counts}`,
  ];
  const approvals = (outcome.approvals ?? []).map((deployment) => `  ${approvalDetail(deployment)}`);
  const blockers = (outcome.blockers ?? []).flatMap(({ run: blocker, id, approvals: pending }) =>
    pending.map(
      (deployment) =>
        `  blocking run: ${blocker.html_url ?? runUrl(target, id)} (commit ${blocker.head_sha ?? "unknown"}); ${approvalDetail(deployment)}`,
    ),
  );
  const failed = buckets.failed.map(
    (job) => `  failed: ${clip(job.name, 80)} (${job.detail})${job.link.length > 0 ? ` ${job.link}` : ""}`,
  );
  const waiting = buckets.waiting.map(
    (job) => `  waiting: ${clip(job.name, 80)}${job.link.length > 0 ? ` ${job.link}` : ""}`,
  );
  const active =
    buckets.active.length > 0 ? [clip(`  active: ${some(buckets.active.map((job) => job.name))}`, 300)] : [];
  const pending =
    buckets.pending.length > 0 ? [clip(`  pending: ${some(buckets.pending.map((job) => job.name))}`, 300)] : [];
  return formatBoundedBlock(top, [
    { before: [], items: approvals, more: "environments" },
    { before: [], items: blockers, more: "blocking approvals" },
    { before: [], items: failed, more: "failed jobs" },
    { before: [], items: waiting, more: "waiting jobs" },
    { before: active, items: [], more: "active jobs" },
    { before: pending, items: [], more: "pending jobs" },
  ]);
}

/**
 * @param {RunTarget | DepotTarget} target
 * @param {string} executable
 * @param {string} source
 * @param {string} prefix
 * @param {string} reason
 */
function renderQueryError(target, executable, source, prefix, reason) {
  return formatBoundedBlock(
    [clip(`${prefix}: ${reason}`, 400), `run: ${runUrl(target)}`, clip(`github cli: ${executable} (${source})`, 300)],
    [],
  );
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
  const jobPages = Array.isArray(rawJobPages) ? rawJobPages : [];
  const jobs = jobPages.flatMap((page) => {
    if (!isRecord(page) || !Array.isArray(page.jobs)) {
      throw new QueryError(
        `GitHub returned invalid jobs payload for ${target.owner}/${target.repo} run ${target.runId}`,
      );
    }
    return page.jobs.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string") {
        return [];
      }
      return [
        {
          ...(typeof entry.id === "number" || typeof entry.id === "string" ? { id: entry.id } : {}),
          name: entry.name,
          workflow: jobWorkflowName(entry),
          status: typeof entry.status === "string" ? entry.status : null,
          conclusion: typeof entry.conclusion === "string" ? entry.conclusion : null,
          ...(typeof entry.html_url === "string" ? { html_url: entry.html_url } : {}),
        },
      ];
    });
  });
  return { target, run, buckets: partitionJobs(jobs) };
}

/**
 * @param {Record<string, unknown>} entry
 * @returns {string | null}
 */
function jobWorkflowName(entry) {
  if (typeof entry.workflow_name === "string" && entry.workflow_name.length > 0) {
    return entry.workflow_name;
  }
  return typeof entry.workflow === "string" ? entry.workflow : null;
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
  const sha = metadata.head_sha ?? metadata.sha;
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
  const { target, depot } = options;
  const settingsPath = configPath(env);
  const config = loadConfig(settingsPath);
  if (depot === null && !("org" in target)) {
    const settings = settingsFor(config, target.owner, target.repo);
    const { executable, source } = resolveGitHubCli(settings, { env, settingsPath });
    const ghHost = (env.GH_HOST ?? "").trim();
    if (target.host === undefined && ghHost.length > 0) {
      target.host = ghHost;
    }
    const timeout = options.timeout ?? settings.timeoutSeconds ?? DEFAULT_WATCH_TIMEOUT_SECONDS;
    const client = createGhClient(executable, { env, host: target.host });
    const base = `repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/actions`;
    return { config, timeout, client, base, executable, source };
  }
  const timeout = options.timeout ?? config.get("*")?.timeoutSeconds ?? DEFAULT_WATCH_TIMEOUT_SECONDS;
  return { config, timeout, client: undefined, base: "", executable: "gh", source: "" };
}

/**
 * @param {DepotError} error
 * @returns {boolean}
 */
function isRetryableDepotError(error) {
  const cause = isRecord(error.cause) ? error.cause : null;
  if (cause !== null) {
    if (cause.killed === true || cause.signal === "SIGTERM" || cause.code === "ETIMEDOUT") {
      return true;
    }
    if (typeof cause.code === "string" && TRANSIENT_DEPOT_CODES.has(cause.code)) {
      return true;
    }
  }
  return TRANSIENT_DEPOT_MESSAGE.test(error.message) || TRANSIENT_DEPOT_HTTP.test(error.message);
}

/**
 * @param {RunTarget | DepotTarget} target
 * @param {string} prefix
 * @param {string} reason
 * @returns {string}
 */
function renderDepotError(target, prefix, reason) {
  const targetUrl = "url" in target ? target.url : runUrl(target);
  return formatBoundedBlock([clip(`${prefix}: ${reason}`, 400), `run: ${targetUrl}`], []);
}

/**
 * @param {{ target: RunTarget | DepotTarget, executable: string, source: string }} ctx
 * @param {string} prefix
 * @param {string} reason
 * @param {number} code
 * @returns {number}
 */
function writeQueryError(ctx, prefix, reason, code) {
  process.stdout.write(renderQueryError(ctx.target, ctx.executable, ctx.source, prefix, reason));
  return code;
}

/**
 * @param {{ kind: "timeout" | "queryFailed", message: string }} decision
 * @param {{ target: RunTarget | DepotTarget, executable: string, source: string }} ctx
 * @returns {number}
 */
function abortQueryError(decision, ctx) {
  const prefix = decision.kind === "timeout" ? "TIMEOUT" : "UNKNOWN";
  return writeQueryError(ctx, prefix, decision.message, EXIT[decision.kind]);
}

/**
 * @param {DepotError} error
 * @param {{
 *   target: RunTarget | DepotTarget,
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
    process.stdout.write(renderDepotError(ctx.target, "UNKNOWN", error.message));
    return EXIT.queryFailed;
  }
  const decision = ctx.backoff.onFailure(new QueryError(error.message, { retryable: true }), {
    once: ctx.once,
    timedOut: ctx.timedOut(),
    timeout: ctx.timeout,
  });
  if (decision.action === "abort") {
    const prefix = decision.kind === "timeout" ? "TIMEOUT" : "UNKNOWN";
    const reason = decision.kind === "timeout" ? `timed out after ${ctx.timeout} s; ${error.message}` : error.message;
    process.stdout.write(renderDepotError(ctx.target, prefix, reason));
    return EXIT[decision.kind];
  }
  ctx.log(`retry ${decision.failures}/${decision.maxFailures}: ${error.message}`);
  await ctx.sleep();
  if (!ctx.timedOut()) {
    return null;
  }
  process.stdout.write(renderDepotError(ctx.target, "TIMEOUT", `timed out after ${ctx.timeout} s; ${error.message}`));
  return EXIT.timeout;
}

/**
 * @param {unknown} error
 * @param {{
 *   target: RunTarget | DepotTarget,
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
  const parsed = await parse(argv);
  if (parsed === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  const options = parsed;
  const { target, depot, interval, waitForApproval, once } = options;
  const ctx = initWatchContext(options, env);
  const { config, client, base, executable, source } = ctx;
  let { timeout } = ctx;
  /** @type {{ run: DepotRun, workflowId: string | null } | undefined} */
  let depotRun;
  const started = performance.now() / 1000;
  const elapsed = () => performance.now() / 1000 - started;
  const remaining = () => (timeout > 0 ? Math.max(0, timeout - elapsed()) : Infinity);
  const timedOut = () => remaining() === 0;
  const sleep = () => waitUntilElapsed(nextPollAt(elapsed(), interval), { elapsed, remaining });
  /** @param {string} text */
  const log = (text) => process.stdout.write(`${new Date().toISOString()} ${text}\n`);
  const logProgress = createProgressLogger(log, elapsed);
  const backoff = createRateLimitBackoff({ interval, maxFailures: MAX_QUERY_FAILURES });
  /**
   * @returns {Promise<{ view: RunView, outcome: RunOutcome }>}
   */
  async function pollOnce() {
    if (depot !== null) {
      if (depotRun === undefined) {
        depotRun = await resolveDepotRun(depot);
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
    if (client !== undefined && !("org" in target)) {
      return assessGitHubTarget(client, base, target, options, waitForApproval);
    }
    throw new UsageError("invalid watch target");
  }

  /** @param {RunView} view @param {RunOutcome} outcome */
  function finishPoll(view, outcome) {
    if (outcome.kind === "waiting" && (once || timedOut())) {
      const label = once ? "not finished" : `timed out after ${timeout} s`;
      return finishPoll(view, {
        kind: once ? "pending" : "timeout",
        exitCode: EXIT.timeout,
        reason: `${label}; waiting for: ${(outcome.waiting ?? []).join("; ")}`,
      });
    }
    if (outcome.kind === "waiting") {
      logProgress(`waiting on ${(view.run.head_sha ?? "unknown").slice(0, 7)}: ${(outcome.waiting ?? []).join("; ")}`);
      return null;
    }
    process.stdout.write(renderRun(view, outcome));
    return outcome.exitCode ?? EXIT.unknown;
  }

  /** @type {{ view: RunView, outcome: RunOutcome } | null} */
  let lastWaiting = null;
  const errorBase = { target, executable, source, backoff, once, elapsed, remaining, timedOut, sleep, log };
  try {
    for (;;) {
      if (lastWaiting !== null && timedOut()) {
        const exitCode = finishPoll(lastWaiting.view, lastWaiting.outcome);
        if (exitCode !== null) {
          return exitCode;
        }
      }
      /** @type {RunView} */
      let view;
      /** @type {RunOutcome} */
      let outcome;
      try {
        ({ view, outcome } = await pollOnce());
        backoff.reset();
      } catch (error) {
        const exitCode = await handleWatchError(error, { ...errorBase, timeout });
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
  process.exitCode = await runWatchRun(process.argv.slice(2), process.env);
}
