import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DEFAULT_REQUEST_TIMEOUT_MS, watcherCliSignal } from "./gh-client.mjs";
import { isRecord, strOrNull } from "./github-parse.mjs";

const exec = promisify(execFile);
const FULL_COMMIT_SHA = /^[0-9a-f]{40}$/i;
const PR_HEAD_ONLY_TRIGGERS = new Set(["pull_request", "pull_request_target"]);

/**
 * @typedef {{
 *   url: string,
 *   org: string,
 *   id: string,
 *   jobId: string | null,
 *   attemptId: string | null,
 *   expectedRepo?: import("./repo-config.mjs").RepoRef | undefined,
 *   expectedCommit?: string | undefined,
 * }} DepotTarget
 * @typedef {{
 *   attempt_id: string,
 *   attempt: number,
 *   status: string,
 *   view_url?: string,
 * }} DepotAttempt
 * @typedef {{
 *   job_id: string,
 *   job_display_name: string,
 *   status: string,
 *   attempts?: DepotAttempt[],
 * }} DepotJob
 * @typedef {{
 *   workflow_id: string,
 *   name: string,
 *   status: string,
 *   error_message?: string,
 *   jobs: DepotJob[],
 * }} DepotWorkflow
 * @typedef {{
 *   run_id: string,
 *   status: string,
 *   workflows: DepotWorkflow[],
 * }} DepotStatus
 * @typedef {{
 *   run_id: string,
 *   repo?: string,
 *   sha?: string,
 *   commit?: string,
 * }} DepotRun
 */

export class DepotError extends Error {}

/**
 * Depot repository names are `owner/repo` or `<forge>/owner/repo`; only GitHub maps to GitHub checks.
 * @param {string | undefined} value
 * @returns {import("./repo-config.mjs").RepoRef | null}
 */
export function depotGitHubRepo(value) {
  if (value === undefined) {
    return null;
  }
  const parts = value.split("/");
  let owner;
  let repo;
  if (parts.length === 2) {
    [owner, repo] = parts;
  } else if (parts.length === 3 && parts[0] === "gh") {
    [, owner, repo] = parts;
  } else {
    return null;
  }
  if (owner === undefined || owner.length === 0 || repo === undefined || repo.length === 0) {
    return null;
  }
  return { owner, repo };
}

/**
 * @param {unknown} rawRepo
 * @param {import("./repo-config.mjs").RepoRef} expected
 * @returns {boolean}
 */
export function depotSameRepo(rawRepo, expected) {
  const actual = typeof rawRepo === "string" ? depotGitHubRepo(rawRepo) : null;
  return (
    actual !== null &&
    actual.owner.toLowerCase() === expected.owner.toLowerCase() &&
    actual.repo.toLowerCase() === expected.repo.toLowerCase()
  );
}

/**
 * Extract the verified 40-character source commit SHA from a Depot run or workflow record.
 * Prefers `head_sha`; falls back to execution `sha` only when `head_sha` is absent or empty
 * and the trigger is not a pull-request event whose execution `sha` is a merge or base commit.
 * @param {Record<string, unknown>} record
 * @returns {string | null}
 */
export function depotVerifiedCommit(record) {
  const rawHead = record["head_sha"];
  if (rawHead !== undefined && rawHead !== null && rawHead !== "") {
    return typeof rawHead === "string" && FULL_COMMIT_SHA.test(rawHead) ? rawHead.toLowerCase() : null;
  }
  const trigger = strOrNull(record["trigger"])?.toLowerCase();
  if (trigger !== undefined && PR_HEAD_ONLY_TRIGGERS.has(trigger)) {
    return null;
  }
  const rawSha = record["sha"];
  return typeof rawSha === "string" && FULL_COMMIT_SHA.test(rawSha) ? rawSha.toLowerCase() : null;
}

/**
 * @param {string | null | undefined} actualCommit
 * @param {string} expectedCommit
 * @returns {boolean}
 */
export function depotCommitMatches(actualCommit, expectedCommit) {
  if (actualCommit === null || actualCommit === undefined || !FULL_COMMIT_SHA.test(actualCommit)) {
    return false;
  }
  const actual = actualCommit.toLowerCase();
  const expected = expectedCommit.toLowerCase();
  return expected.length === 40 ? actual === expected : actual.startsWith(expected);
}

/**
 * Depot is not a GitHub CLI; strip ambient GitHub credentials like the GitHub helpers.
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {NodeJS.ProcessEnv}
 */
function depotEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env["GH_TOKEN"];
  delete env["GITHUB_TOKEN"];
  delete env["GH_ENTERPRISE_TOKEN"];
  delete env["GITHUB_ENTERPRISE_TOKEN"];
  return env;
}

/**
 * @param {unknown} value
 * @returns {DepotRun | null}
 */
function parseDepotRun(value) {
  if (!isRecord(value) || typeof value["run_id"] !== "string") {
    return null;
  }
  const repo = strOrNull(value["repo"]);
  // PRs carry a source commit; pushes use the execution commit.
  const sha = [value["head_sha"], value["sha"]].map(strOrNull).find((part) => part !== null && part.length > 0);
  const commit = depotVerifiedCommit(value);
  return {
    run_id: value["run_id"],
    ...(repo === null ? {} : { repo }),
    ...(sha === undefined || sha === null ? {} : { sha }),
    ...(commit === null ? {} : { commit }),
  };
}

/**
 * @param {unknown} value
 * @returns {value is DepotStatus}
 */
function isDepotStatus(value) {
  return (
    isRecord(value) &&
    typeof value["run_id"] === "string" &&
    typeof value["status"] === "string" &&
    Array.isArray(value["workflows"])
  );
}

/**
 * Depot emits both workflow IDs and run IDs under the /workflows/ dashboard path.
 * @param {string} value
 * @returns {DepotTarget | null}
 */
export function parseDepotUrl(value) {
  const url = URL.parse(value);
  if (url?.origin !== "https://depot.dev") {
    return null;
  }
  const match = /^\/orgs\/([\w-]+)\/workflows\/([\w-]+)\/?$/.exec(url.pathname);
  if (!match) {
    return null;
  }
  const [, org, id] = match;
  if (org === undefined || id === undefined) {
    return null;
  }
  const jobId = url.searchParams.get("job");
  const attemptId = url.searchParams.get("attempt");
  if (
    (jobId !== null && !/^[\w-]+$/.test(jobId)) ||
    (attemptId !== null && (jobId === null || jobId.length === 0 || !/^[\w-]+$/.test(attemptId)))
  ) {
    return null;
  }
  return { url: url.href, org, id, jobId, attemptId };
}

/**
 * @param {unknown} error
 * @param {number} timeoutMs
 * @returns {string}
 */
function formatExecDetail(error, timeoutMs) {
  if (!isRecord(error)) {
    return String(error);
  }
  if (error["killed"] === true || error["signal"] === "SIGTERM" || error["code"] === "ETIMEDOUT") {
    return `timed out after ${timeoutMs} ms`;
  }
  if (typeof error["stderr"] === "string" && error["stderr"].trim().length > 0) {
    return error["stderr"].trim();
  }
  if (typeof error["message"] === "string") {
    return error["message"];
  }
  return typeof error["code"] === "string" ? error["code"] : "unknown error";
}

/**
 * @param {string} org
 * @param {readonly string[]} args
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<unknown>}
 */
export async function depotJson(org, args, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
  const argv = ["ci", ...args, "--org", org, "--output", "json"];
  /** @type {string} */
  let stdout;
  try {
    ({ stdout } = await exec("depot", argv, {
      timeout: timeoutMs,
      maxBuffer: Infinity,
      env: depotEnv(),
      signal: watcherCliSignal(),
    }));
  } catch (error) {
    const detail = formatExecDetail(error, timeoutMs);
    throw new DepotError(`depot ci ${args.join(" ")}: ${detail.split(/\r?\n/, 1)[0] ?? ""}`, { cause: error });
  }
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(stdout);
    return parsed;
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    throw new DepotError(`depot ci ${args.join(" ")} did not return valid JSON`, { cause: error });
  }
}

/**
 * @param {{ org: string, id: string }} target
 * @returns {Promise<{ run: DepotRun, workflowId: string | null }>}
 */
export async function resolveDepotRun({ org, id }) {
  /** @type {unknown} */
  let result;
  try {
    result = await depotJson(org, ["workflow", "show", id]);
  } catch (error) {
    // `depot ci dispatch` prints /workflows/<run-id>, not /workflows/<workflow-id>.
    const cause = error instanceof Error ? error.cause : undefined;
    const stderr = isRecord(cause) && typeof cause["stderr"] === "string" ? cause["stderr"] : "";
    if (!stderr.includes("not_found: Workflow not found")) {
      throw error;
    }
    const run = parseDepotRun(await depotJson(org, ["run", "show", id]));
    if (run?.run_id !== id) {
      throw new DepotError(`Depot returned no run for ${id}`);
    }
    return { run, workflowId: null };
  }
  const run = parseDepotRun(isRecord(result) ? result["run"] : undefined);
  const workflow = isRecord(result) ? result["workflow"] : undefined;
  if (run === null || !isRecord(workflow) || workflow["workflow_id"] !== id) {
    throw new DepotError(`Depot returned no parent run for workflow ${id}`);
  }
  return { run, workflowId: id };
}

/**
 * @param {string} org
 * @param {string} runId
 * @returns {Promise<DepotStatus>}
 */
export async function depotStatus(org, runId) {
  const status = await depotJson(org, ["status", runId]);
  if (!isDepotStatus(status) || status.run_id !== runId) {
    throw new DepotError(`Depot returned no status for run ${runId}`);
  }
  return status;
}

/**
 * @param {DepotStatus} status
 * @param {string | null} workflowId
 * @returns {DepotWorkflow[]}
 */
function workflowsFor(status, workflowId) {
  return workflowId !== null && workflowId.length > 0
    ? status.workflows.filter((workflow) => workflow.workflow_id === workflowId)
    : status.workflows;
}

/**
 * @param {DepotStatus} status
 * @param {DepotWorkflow[]} workflows
 * @param {string} jobId
 * @param {string | null} attemptId
 * @returns {{ workflows: DepotWorkflow[], status: string, attempt: DepotAttempt | null }}
 */
function selectDepotJob(status, workflows, jobId, attemptId) {
  const hasAttempt = attemptId !== null && attemptId.length > 0;
  for (const workflow of workflows) {
    const job = workflow.jobs.find((entry) => entry.job_id === jobId);
    if (!job) {
      continue;
    }
    const attempt = hasAttempt ? ((job.attempts ?? []).find((entry) => entry.attempt_id === attemptId) ?? null) : null;
    if (hasAttempt && !attempt) {
      throw new DepotError(`Depot job ${jobId} does not contain attempt ${attemptId}`);
    }
    return { workflows: [{ ...workflow, jobs: [job] }], status: attempt?.status ?? job.status, attempt };
  }
  throw new DepotError(`Depot run ${status.run_id} does not contain job ${jobId}`);
}

/**
 * Select the part named by a dashboard URL. An attempt belongs to its job, not the whole run.
 * @param {DepotStatus} status
 * @param {{ workflowId: string | null, jobId: string | null, attemptId: string | null }} selection
 * @returns {{ workflows: DepotWorkflow[], status: string, attempt: DepotAttempt | null }}
 */
export function selectDepotTarget(status, { workflowId, jobId, attemptId }) {
  const hasWorkflow = workflowId !== null && workflowId.length > 0;
  const workflows = workflowsFor(status, workflowId);
  if (hasWorkflow && workflows.length === 0) {
    throw new DepotError(`Depot run ${status.run_id} does not contain workflow ${workflowId}`);
  }
  if (jobId === null || jobId.length === 0) {
    const first = workflows[0];
    return { workflows, status: hasWorkflow && first !== undefined ? first.status : status.status, attempt: null };
  }
  return selectDepotJob(status, workflows, jobId, attemptId);
}
