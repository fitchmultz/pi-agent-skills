import { basename } from "node:path";
import { DepotError, depotJson, parseDepotUrl } from "./depot.mjs";
import { QueryError, segment } from "./gh-client.mjs";
import { isNotFoundError, isRecord, numOrNull, recordArray, strOrNull } from "./github-parse.mjs";
import { resolveHeadCommit, resolveRepo } from "./repo-config.mjs";

/**
 * @typedef {import("./gh-client.mjs").GhClient} GhClient
 * @typedef {import("./repo-config.mjs").RepoRef} RepoRef
 * @typedef {import("./watch-run-assess.mjs").RunTarget} RunTarget
 * @typedef {import("./depot.mjs").DepotTarget} DepotTarget
 * @typedef {{
 *   repository: RepoRef,
 *   commit: string | undefined,
 *   branch: string | undefined,
 *   workflow: string | undefined,
 *   event: string | undefined,
 *   org: string | undefined,
 *   selector: string,
 * }} RunDiscovery
 * @typedef {{
 *   owner?: string,
 *   repo?: string,
 *   commit?: string,
 *   branch?: string,
 *   workflow?: string,
 *   event?: string,
 *   org?: string,
 *   "stop-at-waiting": boolean,
 *   "wait-for-approval": boolean,
 * }} DiscoveryArgs
 */

const DISCOVERY_FLAGS = /** @type {const} */ (["commit", "branch", "workflow", "event", "org"]);
const GITHUB_PAGE_SIZE = 100;
// GitHub returns at most 1,000 results for a filtered workflow run search.
const GITHUB_MAX_PAGES = 1000 / GITHUB_PAGE_SIZE;
const DEPOT_WORKFLOW_LIMIT = 200;

/**
 * @param {DiscoveryArgs} args
 * @param {new (message: string) => Error} ErrorType
 * @returns {void}
 */
export function rejectDiscoveryFlags(args, ErrorType) {
  const requested = DISCOVERY_FLAGS.filter((name) => args[name] !== undefined);
  if (requested.length > 0) {
    throw new ErrorType(`a run ID or URL cannot be combined with ${requested.map((name) => `--${name}`).join(", ")}`);
  }
}

/**
 * @param {DiscoveryArgs} args
 * @param {new (message: string) => Error} ErrorType
 */
function validateDepotDiscovery(args, ErrorType) {
  if (args.commit !== undefined && args.branch !== undefined) {
    throw new ErrorType("Depot discovery supports either --commit or --branch, not both");
  }
  if (args["stop-at-waiting"] || args["wait-for-approval"]) {
    throw new ErrorType("deployment approval options apply to GitHub Actions only");
  }
}

/**
 * @param {DiscoveryArgs} args
 * @param {NodeJS.ProcessEnv} env
 * @param {new (message: string) => Error} ErrorType
 * @returns {Promise<RunDiscovery>}
 */
export async function parseRunDiscovery(args, env, ErrorType) {
  for (const name of DISCOVERY_FLAGS) {
    if (args[name]?.trim() === "") {
      throw new ErrorType(`--${name} requires a non-empty value`);
    }
  }
  const branch = args.branch?.trim();
  const workflow = args.workflow?.trim();
  const event = args.event?.trim();
  const org = args.org?.trim();
  if (args.commit === undefined && branch === undefined) {
    throw new ErrorType("name a workflow run ID or URL, or pass --commit or --branch");
  }
  if (org !== undefined) {
    validateDepotDiscovery(args, ErrorType);
  }
  const commit = args.commit === undefined ? undefined : await parseDiscoveryCommit(args.commit, env, ErrorType);
  const repository = await resolveRepo({ owner: args.owner, repo: args.repo });
  if (repository === null) {
    throw new ErrorType("name the repository: --repo OWNER/NAME");
  }
  const selector = [commit, branch === undefined ? undefined : `branch ${branch}`, workflow, event]
    .filter((value) => value !== undefined)
    .join(" / ");
  return { repository, commit, branch, workflow, event, org, selector };
}

/**
 * @param {string} value
 * @param {NodeJS.ProcessEnv} env
 * @param {new (message: string) => Error} ErrorType
 * @returns {Promise<string>}
 */
export async function parseDiscoveryCommit(value, env, ErrorType) {
  if (value === "HEAD") {
    const resolved = await resolveHeadCommit({ env });
    if (resolved.error !== undefined) {
      throw new ErrorType(resolved.error.replace("--sha HEAD", "--commit HEAD"));
    }
    return resolved.sha;
  }
  if (!/^[0-9a-f]{7,40}$/i.test(value)) {
    throw new ErrorType(`--commit must be HEAD or the 7 to 40 hex digits of a commit, not: ${value}`);
  }
  return value.toLowerCase();
}

/**
 * @param {GhClient} client
 * @param {string} repoPath
 * @param {string} commit
 * @returns {Promise<string>}
 */
export async function resolveGitHubCommit(client, repoPath, commit) {
  if (commit.length === 40) {
    return commit;
  }
  let raw;
  try {
    raw = await client.rest(`${repoPath}/commits/${commit}`, { paginate: false });
  } catch (error) {
    if (error instanceof QueryError && error.status === 422 && error.rateLimit === undefined) {
      // GitHub uses the same 422 for absent and ambiguous prefixes. A full SHA
      // can safely wait for registration without resolving a prefix.
      throw new QueryError(`GitHub could not resolve ${commit}; pass the full commit SHA (${error.message})`, {
        retryable: false,
      });
    }
    throw error;
  }
  const sha = isRecord(raw) ? strOrNull(raw["sha"])?.toLowerCase() : undefined;
  if (sha === undefined || !/^[0-9a-f]{40}$/.test(sha) || !sha.startsWith(commit)) {
    throw new QueryError(`GitHub returned no matching full commit SHA for ${commit}`, { retryable: false });
  }
  return sha;
}

/**
 * @param {string | undefined} wanted
 * @param {unknown} rawName
 * @param {unknown} rawPath
 * @returns {boolean}
 */
function matchesWorkflow(wanted, rawName, rawPath) {
  if (wanted === undefined) {
    return true;
  }
  const name = strOrNull(rawName)?.toLowerCase();
  const path = strOrNull(rawPath)?.split("@")[0]?.toLowerCase() ?? "";
  const file = basename(path);
  return [name, path, file, `workflows/${file}`].includes(wanted.toLowerCase());
}

/**
 * @param {Record<string, unknown>[]} runs
 * @returns {Record<string, unknown> | undefined}
 */
function newestRun(runs) {
  // Both APIs return newest first. Keep that order when a timestamp is absent.
  return runs.reduce((newest, run) => {
    const created = Date.parse(strOrNull(run["created_at"]) ?? "");
    const previous = Date.parse(strOrNull(newest?.["created_at"]) ?? "");
    return newest === undefined || created > previous ? run : newest;
  }, /** @type {Record<string, unknown> | undefined} */ (undefined));
}

/**
 * @param {GhClient} client
 * @param {string} base
 * @param {RunDiscovery} discovery
 * @param {string | undefined} host
 * @returns {Promise<{ target: RunTarget, name: string } | null>}
 */
export async function discoverGitHubRun(client, base, discovery, host) {
  const { workflow } = discovery;
  const filename = /^(?:(?:\.github\/)?workflows\/)?([^/]+\.ya?ml)$/i.exec(workflow ?? "")?.[1];
  let run;
  if (filename !== undefined) {
    const filenames = new Set([filename, filename.toLowerCase()]);
    for (const candidate of filenames) {
      run = await findGitHubRun(client, base, discovery, { filename: candidate });
      if (run !== undefined) {
        break;
      }
    }
  }
  // An unrecognized bare filename may be a display name. A qualified path
  // still needs to match a file when searching repository runs.
  if (run === undefined) {
    run = await findGitHubRun(client, base, discovery, { fileOnly: filename !== undefined && filename !== workflow });
  }
  if (run === null || run === undefined) {
    return null;
  }
  const runId = String(run["id"]);
  return {
    target: {
      ...discovery.repository,
      runId,
      ...(discovery.commit !== undefined ? { headSha: discovery.commit } : {}),
      ...(host !== undefined ? { host } : {}),
    },
    name: strOrNull(run["name"]) ?? strOrNull(run["path"]) ?? "GitHub Actions",
  };
}

/** @param {RunDiscovery} discovery */
function gitHubQuery({ commit, branch, event }) {
  const query = new URLSearchParams({ per_page: String(GITHUB_PAGE_SIZE) });
  if (commit !== undefined) {
    query.set("head_sha", commit);
  }
  if (branch !== undefined) {
    query.set("branch", branch);
  }
  if (event !== undefined) {
    query.set("event", event);
  }
  return query;
}

/**
 * @param {GhClient} client
 * @param {string} base
 * @param {RunDiscovery} discovery
 * @param {{ filename?: string, fileOnly?: boolean }} options
 * @returns {Promise<Record<string, unknown> | null | undefined>} undefined only for an unrecognized filename
 */
async function findGitHubRun(client, base, discovery, { filename, fileOnly = filename !== undefined }) {
  const query = gitHubQuery(discovery);
  const path = filename === undefined ? `${base}/runs` : `${base}/workflows/${encodeURIComponent(filename)}/runs`;
  const { commit, workflow, repository } = discovery;
  for (let page = 1; page <= GITHUB_MAX_PAGES; page++) {
    if (page > 1) {
      query.set("page", String(page));
    }
    let raw;
    try {
      raw = await client.rest(`${path}?${query.toString()}`, { paginate: false });
    } catch (error) {
      if (filename !== undefined && page === 1 && isNotFoundError(error)) {
        return;
      }
      throw error;
    }
    if (!isRecord(raw) || !Array.isArray(raw["workflow_runs"])) {
      throw new QueryError(`GitHub returned an invalid workflow runs list for ${repository.owner}/${repository.repo}`);
    }
    const runs = recordArray(raw["workflow_runs"]);
    const run = newestRun(runs.filter((entry) => matchesGitHubRun(entry, commit, workflow, fileOnly)));
    if (run !== undefined) {
      return run;
    }
    if (lastGitHubPage(raw, page, runs.length)) {
      return null;
    }
  }
  throw new QueryError(
    `no matching workflow in GitHub's first 1,000 runs; narrow discovery with --commit, --event, or a workflow filename`,
    { retryable: false },
  );
}

/** @param {Record<string, unknown>} page @param {number} pageNumber @param {number} length */
function lastGitHubPage(page, pageNumber, length) {
  const total = numOrNull(page["total_count"]);
  return total === null ? length < GITHUB_PAGE_SIZE : pageNumber * GITHUB_PAGE_SIZE >= total;
}

/**
 * @param {Record<string, unknown>} run
 * @param {string | undefined} commit
 * @param {string | undefined} workflow
 * @param {boolean} fileOnly
 */
function matchesGitHubRun(run, commit, workflow, fileOnly) {
  return (
    /^[1-9]\d*$/.test(String(run["id"])) &&
    (commit === undefined || strOrNull(run["head_sha"])?.toLowerCase() === commit) &&
    matchesWorkflow(workflow, fileOnly ? undefined : run["name"], run["path"])
  );
}

/**
 * @param {GhClient | undefined} client
 * @param {RunDiscovery} discovery
 * @returns {Promise<string>}
 */
async function depotCommit(client, { commit, branch, repository }) {
  if (commit !== undefined) {
    return commit;
  }
  if (client === undefined || branch === undefined) {
    throw new DepotError("Depot discovery requires --commit or a GitHub branch to resolve");
  }
  const { owner, repo } = repository;
  const path = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${segment(branch)}`;
  const raw = await client.rest(path, { paginate: false });
  const sha = isRecord(raw) && isRecord(raw["commit"]) ? strOrNull(raw["commit"]["sha"]) : null;
  if (sha === null || !/^[0-9a-f]{40}$/i.test(sha)) {
    throw new QueryError(`GitHub returned no commit for ${owner}/${repo} branch ${branch}`);
  }
  return sha;
}

/**
 * @param {RunDiscovery} discovery
 * @param {string} org
 * @param {GhClient | undefined} client
 * @returns {Promise<{ target: DepotTarget, name: string } | null>}
 */
export async function discoverDepotRun(discovery, org, client) {
  const { repository, workflow, event } = discovery;
  const sha = await depotCommit(client, discovery);
  const args = [
    "workflow",
    "list",
    "-n",
    String(DEPOT_WORKFLOW_LIMIT),
    "--repo",
    `${repository.owner}/${repository.repo}`,
    "--sha",
    sha,
  ];
  if (workflow !== undefined && !workflow.includes("/") && !/\.ya?ml$/i.test(workflow)) {
    args.push("--name", workflow);
  }
  if (event !== undefined) {
    args.push("--trigger", event);
  }
  const raw = await depotJson(org, args);
  if (!Array.isArray(raw)) {
    throw new DepotError("Depot returned an invalid workflow list");
  }
  const run = newestRun(
    recordArray(raw).filter((entry) => matchesWorkflow(workflow, entry["name"], entry["workflow_path"])),
  );
  if (run === undefined) {
    if (raw.length >= DEPOT_WORKFLOW_LIMIT) {
      throw new DepotError(
        `no matching workflow in Depot's ${DEPOT_WORKFLOW_LIMIT} most recent results; narrow discovery with --event or a workflow name`,
      );
    }
    return null;
  }
  const id = strOrNull(run["workflow_id"]);
  const target = id === null ? null : parseDepotUrl(`https://depot.dev/orgs/${org}/workflows/${id}`);
  if (target === null) {
    throw new DepotError("Depot returned a workflow without a valid ID");
  }
  return { target, name: strOrNull(run["name"]) ?? strOrNull(run["workflow_path"]) ?? "Depot CI" };
}
