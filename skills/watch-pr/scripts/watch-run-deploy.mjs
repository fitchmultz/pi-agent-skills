import { QueryError } from "./gh-client.mjs";
import { isRecord, strOrNull } from "./github-parse.mjs";
import { clip } from "./threads.mjs";
import { formatBoundedBlock } from "./verdict.mjs";
import { EXIT, headline } from "./watch-run-assess.mjs";

/**
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {import("./watch-run-assess.mjs").RunOutcome} RunOutcome
 * @typedef {{
 *   kind: "deployment",
 *   repository: import("./repo-config.mjs").RepoRef,
 *   commit: string,
 *   environment: string,
 * }} DeploymentTarget
 * @typedef {{
 *   target: DeploymentTarget,
 *   id: number,
 *   statusId?: number,
 *   state: string,
 * }} DeploymentView
 */

/**
 * @param {GhClient} client
 * @param {string} path
 * @returns {Promise<Record<string, unknown>[]>}
 */
async function listRecords(client, path) {
  const pages = await client.rest(path, { paginate: true });
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new QueryError(`GitHub returned an invalid list for ${path}`);
  }
  return pages.flatMap((page) => {
    if (!Array.isArray(page) || !page.every(isRecord)) {
      throw new QueryError(`GitHub returned an invalid list for ${path}`);
    }
    return page;
  });
}

/**
 * @param {Record<string, unknown>[]} records
 * @param {string} label
 */
function newest(records, label) {
  /** @type {{ record: Record<string, unknown>, id: number, created: number } | undefined} */
  let latest;
  for (const record of records) {
    const id = record["id"];
    const created = Date.parse(strOrNull(record["created_at"]) ?? "");
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(created)) {
      throw new QueryError(`GitHub returned an invalid ${label} ID or creation time`);
    }
    if (latest === undefined || created > latest.created || (created === latest.created && id > latest.id)) {
      latest = { record, id, created };
    }
  }
  return latest;
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {string} host
 */
function matchesDeploymentUrl(value, path, host) {
  const cloud = host === "github.com" || host.endsWith(".ghe.com");
  const url = typeof value === "string" ? URL.parse(value) : null;
  return (
    url?.protocol === "https:" &&
    url.host === (cloud ? `api.${host}` : host) &&
    url.pathname.toLowerCase() === `${cloud ? "" : "/api/v3"}/${path.toLowerCase()}`
  );
}

/**
 * @param {GhClient} client
 * @param {string} base
 * @param {DeploymentTarget} target
 * @param {string} [host]
 * @returns {Promise<{ view: DeploymentView | null, outcome: RunOutcome }>}
 */
export async function pollDeployment(client, base, target, host = "github.com") {
  const { commit, environment } = target;
  const environmentKey = environment.toLowerCase();
  const selector = `deployment to ${environment} on ${commit}`;
  const query = new URLSearchParams({ per_page: "100", sha: commit, environment });
  const deployments = await listRecords(client, `${base}/deployments?${query.toString()}`);
  const deployment = newest(
    deployments.filter((record) => {
      const sha = strOrNull(record["sha"])?.toLowerCase();
      const name = record["environment"];
      if (sha === undefined || !/^[0-9a-f]{40}$/.test(sha) || typeof name !== "string" || name.length === 0) {
        throw new QueryError("GitHub returned a deployment without a commit SHA or environment");
      }
      return sha === commit && name.toLowerCase() === environmentKey;
    }),
    "deployment",
  );
  if (deployment === undefined) {
    return { view: null, outcome: { kind: "waiting", waiting: [selector] } };
  }

  // Re-select the newest deployment each poll. A newer registration with no
  // status supersedes older successes, and so does its latest status.
  const path = `${base}/deployments/${deployment.id}`;
  const status = newest(await listRecords(client, `${path}/statuses?per_page=100`), "deployment status");
  if (status === undefined) {
    return {
      view: { target, id: deployment.id, state: "registered" },
      outcome: { kind: "waiting", waiting: [`first status for ${selector}`] },
    };
  }
  if (!matchesDeploymentUrl(status.record["deployment_url"], path, host.toLowerCase())) {
    throw new QueryError(`GitHub returned a status for a different deployment than ${deployment.id}`, {
      retryable: false,
    });
  }
  const statusEnvironment = status.record["environment"];
  if (
    statusEnvironment !== undefined &&
    statusEnvironment !== "" &&
    strOrNull(statusEnvironment)?.toLowerCase() !== environmentKey
  ) {
    throw new QueryError(`GitHub's latest status for deployment ${deployment.id} does not target ${environment}`, {
      retryable: false,
    });
  }
  const state = strOrNull(status.record["state"]) ?? "unknown";
  const view = { target, id: deployment.id, statusId: status.id, state };
  return { view, outcome: assessStatus(state, selector) };
}

/** @param {string} state @param {string} selector @returns {RunOutcome} */
function assessStatus(state, selector) {
  switch (state) {
    case "success":
      return { kind: "passed", exitCode: EXIT.passed };
    case "queued":
    case "pending":
    case "in_progress":
      return { kind: "waiting", waiting: [`${selector} (${state})`] };
    case "error":
    case "failure":
    case "inactive":
    case "skipped":
      return { kind: "failed", exitCode: EXIT.failed, reason: `deployment is ${state}` };
    default:
      return { kind: "unknown", exitCode: EXIT.unknown, reason: `unrecognized deployment state: ${state}` };
  }
}

/** @param {DeploymentView} view @param {RunOutcome} outcome */
export function renderDeployment({ target, id, statusId, state }, outcome) {
  return formatBoundedBlock(
    [
      headline(outcome),
      `repository: ${target.repository.owner}/${target.repository.repo}`,
      `commit: ${target.commit}`,
      `environment: ${clip(target.environment, 120)}`,
      `deployment: ${id} (${clip(state, 120)})`,
      ...(statusId === undefined ? [] : [`deployment status: ${statusId}`]),
    ],
    [],
  );
}
