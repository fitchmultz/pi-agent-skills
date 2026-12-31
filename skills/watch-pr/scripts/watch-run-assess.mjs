// Job classification, run/until-job assessment, GitHub approval & concurrency
// blocker inspection, and bounded verdict rendering for `watch-run.mjs`.

import { basename } from "node:path";
import { QueryError } from "./gh-client.mjs";
import { clip } from "./threads.mjs";
import { formatBoundedBlock, plural, some } from "./verdict.mjs";

/**
 * @typedef {import("./depot.mjs").DepotTarget} DepotTarget
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {{
 *   owner: string,
 *   repo: string,
 *   runId: string,
 *   headSha?: string | undefined,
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
 */

export const EXIT = {
  passed: 0,
  failed: 4,
  blocked: 6,
  queryFailed: 7,
  unknown: 7,
  timeout: 8,
  usage: 64,
};

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "action_required", "stale", "startup_failure"]);
/** @type {readonly (keyof RunBuckets)[]} */
const JOB_BUCKETS = ["passed", "failed", "waiting", "active", "pending", "skipped"];

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
export function partitionJobs(jobs) {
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
export function assessRun({ run, buckets }, { untilJobs, stopAtWaiting }) {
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
    if (!isRecord(item) || !isRecord(item["environment"]) || typeof item["environment"]["name"] !== "string") {
      return [];
    }
    return [
      {
        environment: { name: item["environment"]["name"] },
        current_user_can_approve: item["current_user_can_approve"] === true,
        reviewers: Array.isArray(item["reviewers"]) ? item["reviewers"] : [],
        ...(typeof item["wait_timer"] === "number" ? { wait_timer: item["wait_timer"] } : {}),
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
export function asWorkflowRun(raw) {
  if (!isRecord(raw) || typeof raw["status"] !== "string") {
    return null;
  }
  return {
    ...(typeof raw["name"] === "string" ? { name: raw["name"] } : {}),
    ...(typeof raw["path"] === "string" ? { path: raw["path"] } : {}),
    status: raw["status"],
    conclusion: typeof raw["conclusion"] === "string" ? raw["conclusion"] : null,
    ...(typeof raw["head_sha"] === "string" ? { head_sha: raw["head_sha"] } : {}),
    ...(typeof raw["html_url"] === "string" ? { html_url: raw["html_url"] } : {}),
    ...(typeof raw["run_attempt"] === "number" ? { run_attempt: raw["run_attempt"] } : {}),
  };
}

/**
 * @param {GhClient} client
 * @param {string} base
 * @param {RunTarget} target
 * @returns {Promise<number | null>}
 */
export async function latestRunAttempt(client, base, target) {
  const raw = await client.rest(`${base}/runs/${target.runId}`, { paginate: false });
  return asWorkflowRun(raw)?.run_attempt ?? null;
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
  const queuedJobId = typeof queued?.["job_id"] === "number" ? queued["job_id"] : null;
  if (queued?.["status"] !== "pending" || queued["run_id"] !== rawRunId || queuedJobId !== memberJobId) {
    return null;
  }
  const holder = queueMembers.find((item) => item["status"] === "in_progress");
  if (
    !holder ||
    typeof holder["run_id"] !== "number" ||
    String(holder["run_id"]) === runId ||
    blockers.has(holder["run_id"])
  ) {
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
  const memberJobId = typeof rawMember["job_id"] === "number" ? rawMember["job_id"] : null;
  const filter = memberJobId === null ? `ahead_of_run=${runId}` : `ahead_of_job=${memberJobId}`;
  const queue = await optionalRest(client, `${base}/concurrency_groups/${encodeURIComponent(name)}?${filter}`, {
    missing: [403, 404, 422],
  });
  const queueMembers =
    isRecord(queue) && Array.isArray(queue["group_members"]) ? queue["group_members"].filter(isRecord) : [];
  const holder = findPendingQueueHolder(queueMembers, runId, rawMember["run_id"], memberJobId, blockers);
  if (!holder || typeof holder["run_id"] !== "number") {
    return;
  }
  const holderPath = `${base}/runs/${holder["run_id"]}`;
  const holderJobId = typeof holder["job_id"] === "number" ? holder["job_id"] : null;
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
    blockers.set(holder["run_id"], { run: holderRun, id: holder["run_id"], approvals });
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
    if (!isRecord(rawMember) || String(rawMember["run_id"]) !== runId || rawMember["status"] !== "pending") {
      continue;
    }
    const memberJobId = typeof rawMember["job_id"] === "number" ? rawMember["job_id"] : null;
    if (memberJobId === null ? active : targetJobIds !== undefined && !targetJobIds.has(memberJobId)) {
      continue;
    }
    await inspectMemberBlocker(client, base, runId, name, rawMember, blockers);
  }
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
    if (!isRecord(page) || !Array.isArray(page["concurrency_groups"])) {
      continue;
    }
    for (const group of page["concurrency_groups"]) {
      if (!isRecord(group) || typeof group["group_name"] !== "string" || !Array.isArray(group["group_members"])) {
        continue;
      }
      await collectGroupBlockers({
        client,
        base,
        runId,
        name: group["group_name"],
        members: group["group_members"],
        targetJobIds,
        active,
        blockers,
      });
    }
  }
  return [...blockers.values()];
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

/**
 * @param {GhClient} client
 * @param {string} base
 * @param {RunView & { target: RunTarget }} view
 * @param {RunOutcome} outcome
 * @param {{ untilJobs: readonly string[], stopAtWaiting: boolean }} options
 * @returns {Promise<RunOutcome>}
 */
export async function assessApproval(client, base, { run, target, buckets }, outcome, options) {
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
export function headline(outcome) {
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
export function runUrl(target, runId) {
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
export function renderRun({ target, run, buckets }, outcome) {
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
export function renderQueryError(target, executable, source, prefix, reason) {
  return formatBoundedBlock(
    [clip(`${prefix}: ${reason}`, 400), `run: ${runUrl(target)}`, clip(`github cli: ${executable} (${source})`, 300)],
    [],
  );
}

/**
 * @param {RunTarget | DepotTarget} target
 * @param {string} prefix
 * @param {string} reason
 * @returns {string}
 */
export function renderDepotError(target, prefix, reason) {
  const targetUrl = "url" in target ? target.url : runUrl(target);
  return formatBoundedBlock([clip(`${prefix}: ${reason}`, 400), `run: ${targetUrl}`], []);
}
