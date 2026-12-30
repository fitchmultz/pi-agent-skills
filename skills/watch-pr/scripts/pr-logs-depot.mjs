// Depot CI run, diagnosis, step, and annotation inspection helpers for `pr-logs.mjs`.

import {
  depotGitHubRepo,
  depotJson,
  depotStatus,
  parseDepotUrl,
  resolveDepotRun,
  selectDepotTarget,
} from "./depot.mjs";
import { createGitHub } from "./github.mjs";
import {
  CONCURRENCY,
  annotationsFor,
  collect,
  githubFailed,
  isRecord,
  mapConcurrent,
  repoPath,
  tail,
} from "./pr-logs-actions.mjs";

/**
 * @typedef {import("./depot.mjs").DepotAttempt} DepotAttempt
 * @typedef {import("./depot.mjs").DepotJob} DepotJob
 * @typedef {import("./depot.mjs").DepotRun} DepotRun
 * @typedef {import("./depot.mjs").DepotWorkflow} DepotWorkflow
 * @typedef {import("./pr-logs-actions.mjs").Annotation} Annotation
 * @typedef {import("./pr-logs-actions.mjs").DepotLogTarget} DepotLogTarget
 * @typedef {import("./pr-logs-actions.mjs").InspectContext} InspectContext
 * @typedef {import("./pr-logs-actions.mjs").JobDetail} JobDetail
 * @typedef {import("./pr-logs-actions.mjs").TargetReport} TargetReport
 */

/** @param {string} status */
const depotFailed = (status) => status === "failed" || status === "cancelled";

/**
 * @param {DepotLogTarget} target
 * @param {DepotRun} run
 */
export const depotRunKey = (target, run) => `${target.org}/${run.run_id}`;

/**
 * @param {DepotLogTarget} target
 * @param {Map<string, Promise<{ run: DepotRun, workflowId: string | null }>>} runs
 */
export function getDepotRun(target, runs) {
  const key = `${target.org}/${target.id}`;
  const existing = runs.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const pending = resolveDepotRun(target);
  runs.set(key, pending);
  return pending;
}

/**
 * @param {unknown} diagnosis
 * @returns {boolean}
 */
function hasOmittedDuplicates(diagnosis) {
  if (!isRecord(diagnosis)) {
    return false;
  }
  const bounds = isRecord(diagnosis["bounds"]) ? diagnosis["bounds"] : undefined;
  const omittedGroups =
    typeof bounds?.["omitted_failure_group_count"] === "number" ? bounds["omitted_failure_group_count"] : 0;
  const omittedAttempts = typeof bounds?.["omitted_attempt_count"] === "number" ? bounds["omitted_attempt_count"] : 0;
  const groups = Array.isArray(diagnosis["failure_groups"]) ? diagnosis["failure_groups"] : [];
  return (
    omittedGroups > 0 ||
    omittedAttempts > 0 ||
    groups.some(
      (group) =>
        isRecord(group) &&
        typeof group["omitted_representative_count"] === "number" &&
        group["omitted_representative_count"] > 0,
    )
  );
}

/**
 * @param {unknown} raw
 * @param {string} attemptId
 * @returns {Record<string, unknown> | undefined}
 */
function findAttemptDiagnosis(raw, attemptId) {
  if (!isRecord(raw) || !Array.isArray(raw["representative_attempts"])) {
    return;
  }
  for (const item of raw["representative_attempts"]) {
    if (isRecord(item) && item["attempt_id"] === attemptId) {
      return item;
    }
  }
  return;
}

/**
 * @param {DepotLogTarget} target
 * @param {DepotRun} run
 * @param {DepotWorkflow} workflow
 * @param {DepotJob} job
 * @param {TargetReport} report
 * @param {InspectContext} context
 * @returns {Promise<Annotation[]>}
 */
async function readDepotAnnotations(target, run, workflow, job, report, context) {
  const repo = depotGitHubRepo(run.repo);
  const sha = run.head_sha ?? run.sha;
  if (target.check !== undefined || repo === null || sha === undefined || sha.length === 0) {
    return [];
  }
  return collect(
    report.errors,
    async () => {
      const client = context.clientFor(repo);
      const key = `${repoPath(repo)}@${sha}`;
      const existing = context.checks.get(key) ?? createGitHub(client).commitCheckRuns(repo, sha);
      context.checks.set(key, existing);
      const match = (await existing).find((check) => {
        const link = check.details_url !== null ? parseDepotUrl(check.details_url) : null;
        return link?.org === target.org && link.id === workflow.workflow_id && link.jobId === job.job_id;
      });
      return match ? annotationsFor(context, client, repo, match.id) : [];
    },
    [],
  );
}

/**
 * Matches Depot CLI's truncation marker.
 * @param {boolean} truncated
 * @param {unknown} originalLength
 * @returns {string}
 */
function truncatedSuffix(truncated, originalLength) {
  if (!truncated) {
    return "";
  }
  return typeof originalLength === "number" && originalLength > 0
    ? ` (truncated from ${originalLength} chars)`
    : " (truncated)";
}

/**
 * @param {Record<string, unknown> | undefined} failure
 * @returns {{ relevantLines: string, failureMessage: string }}
 */
function depotFailureText(failure) {
  const relevantLines = Array.isArray(failure?.["relevant_lines"])
    ? failure["relevant_lines"]
        .filter(isRecord)
        .map((line) => {
          const content = typeof line["content"] === "string" ? line["content"] : "";
          return `${content}${truncatedSuffix(line["content_truncated"] === true, line["content_original_length"])}`;
        })
        .join("\n")
    : "";
  const failureMessage =
    typeof failure?.["error_message"] === "string"
      ? `${failure["error_message"]}${truncatedSuffix(
          failure["error_message_truncated"] === true,
          failure["error_message_original_length"],
        )}`
      : "";
  return { relevantLines, failureMessage };
}

/**
 * @param {JobDetail} detail
 * @param {unknown} stepsPayload
 */
function applyDepotSteps(detail, stepsPayload) {
  const stepsRecord = isRecord(stepsPayload) ? stepsPayload : null;
  if (stepsRecord?.["available"] === false) {
    detail.stepsUnavailable = true;
  }
  if (stepsRecord?.["truncated"] === true) {
    detail.stepsTruncated = true;
  }
  const stepsList = stepsRecord !== null && Array.isArray(stepsRecord["steps"]) ? stepsRecord["steps"] : [];
  detail.failedSteps = stepsList
    .filter(isRecord)
    .filter((step) =>
      githubFailed({
        status: typeof step["status"] === "string" ? step["status"] : undefined,
        conclusion: typeof step["conclusion"] === "string" ? step["conclusion"] : null,
      }),
    )
    .map((step) => (typeof step["name"] === "string" ? step["name"] : ""));
}

/**
 * @param {{
 *   target: DepotLogTarget,
 *   run: DepotRun,
 *   workflowId: string | null,
 *   attemptId: string,
 *   statusKey: string,
 *   diagnoseRun: boolean,
 *   report: TargetReport,
 *   context: InspectContext,
 * }} input
 * @returns {Promise<{ failure: Record<string, unknown> | undefined, omitted: boolean }>}
 */
async function fetchDepotFailureDiagnosis({
  target,
  run,
  workflowId,
  attemptId,
  statusKey,
  diagnoseRun,
  report,
  context,
}) {
  /** @type {Record<string, unknown> | undefined} */
  let failure;
  if (diagnoseRun) {
    const diagnosisKey =
      workflowId !== null && target.jobId === null ? `${statusKey}\0workflow\0${workflowId}` : statusKey;
    const diagnosticArgs =
      workflowId !== null && target.jobId === null
        ? ["diagnose", "--workflow", workflowId]
        : ["diagnose", "--run", run.run_id];
    const existingDiag = context.diagnoses.get(diagnosisKey) ?? depotJson(target.org, diagnosticArgs);
    context.diagnoses.set(diagnosisKey, existingDiag);
    const runDiagnosis = await collect(report.errors, () => existingDiag, null);
    failure = findAttemptDiagnosis(runDiagnosis, attemptId);
    if (!failure && hasOmittedDuplicates(runDiagnosis)) {
      return { failure: undefined, omitted: true };
    }
  }
  if (!failure) {
    const attemptDiag = await collect(
      report.errors,
      () => depotJson(target.org, ["diagnose", "--attempt", attemptId]),
      null,
    );
    failure = findAttemptDiagnosis(attemptDiag, attemptId);
  }
  return { failure, omitted: false };
}

/**
 * @param {{
 *   target: DepotLogTarget,
 *   run: DepotRun,
 *   workflowId: string | null,
 *   workflow: DepotWorkflow,
 *   job: DepotJob,
 *   jobAttempt: DepotAttempt | null,
 *   statusKey: string,
 *   diagnoseRun: boolean,
 *   report: TargetReport,
 *   context: InspectContext,
 * }} input
 * @returns {Promise<JobDetail>}
 */
async function inspectDepotJob({
  target,
  run,
  workflowId,
  workflow,
  job,
  jobAttempt,
  statusKey,
  diagnoseRun,
  report,
  context,
}) {
  /** @type {JobDetail} */
  const detail = {
    id: job.job_id,
    name: job.job_display_name,
    status: jobAttempt?.status ?? job.status,
    url: jobAttempt?.view_url,
    failedSteps: [],
    logTail: [],
    annotations: await readDepotAnnotations(target, run, workflow, job, report, context),
  };
  if (!jobAttempt || jobAttempt.status === "cancelled") {
    return detail;
  }
  const { attempt_id: attemptId } = jobAttempt;
  const { failure, omitted } = await fetchDepotFailureDiagnosis({
    target,
    run,
    workflowId,
    attemptId,
    statusKey,
    diagnoseRun,
    report,
    context,
  });
  if (omitted) {
    detail.omitted = "Omitted by Depot run diagnosis after representative failures.";
    return detail;
  }
  const stepsPayload = await collect(report.errors, () => depotJson(target.org, ["steps", attemptId]), null);
  applyDepotSteps(detail, stepsPayload);
  const { relevantLines, failureMessage } = depotFailureText(failure);
  if (relevantLines.length > 0 && failure?.["error_message_truncated"] === true && failureMessage.length > 0) {
    detail.errorMessage = failureMessage;
  }
  detail.logTail = tail(relevantLines.length > 0 ? relevantLines : failureMessage, context.maxLines);
  return detail;
}

/**
 * @param {DepotLogTarget} target
 * @param {TargetReport} report
 * @param {InspectContext} context
 */
export async function inspectDepot(target, report, context) {
  const { runs, statuses, failedJobsByRun } = context;
  const { run, workflowId } = await getDepotRun(target, runs);
  report.runId = run.run_id;
  const statusKey = depotRunKey(target, run);
  const existingStatus = statuses.get(statusKey) ?? depotStatus(target.org, run.run_id);
  statuses.set(statusKey, existingStatus);
  const snapshot = await existingStatus;
  const { workflows, status, attempt } = selectDepotTarget(snapshot, { ...target, workflowId });
  report.status = status;
  const retry = ["depot", "ci", "retry", run.run_id, "--org", target.org];
  const diagnoseRun = target.jobId === null || (failedJobsByRun.get(statusKey)?.size ?? 0) > 1;
  /** @type {Array<{ workflow: DepotWorkflow, job: DepotJob }>} */
  const failedJobs = [];
  for (const workflow of workflows) {
    const failures = workflow.jobs.filter((job) => depotFailed(attempt?.status ?? job.status));
    failedJobs.push(...failures.map((job) => ({ workflow, job })));
    if (workflow.error_message !== undefined && workflow.error_message.length > 0) {
      report.workflowErrors.push({ name: workflow.name, message: workflow.error_message });
    }
    if (target.jobId !== null) {
      for (const job of failures) {
        if (depotFailed(job.status)) {
          report.rerunCommands.push([...retry, "--job", job.job_id]);
        }
      }
    } else if (failures.length > 0) {
      report.rerunCommands.push([...retry, "--failed", "--workflow", workflow.workflow_id]);
    }
  }
  report.jobs = await mapConcurrent(failedJobs, CONCURRENCY, ({ workflow, job }) =>
    context.limit(() => {
      const jobAttempt =
        attempt ??
        (job.attempts ?? []).reduce(
          (/** @type {DepotAttempt | null} */ latest, item) =>
            latest === null || item.attempt > latest.attempt ? item : latest,
          null,
        );
      return inspectDepotJob({
        target,
        run,
        workflowId,
        workflow,
        job,
        jobAttempt,
        statusKey,
        diagnoseRun,
        report,
        context,
      });
    }),
  );
}
