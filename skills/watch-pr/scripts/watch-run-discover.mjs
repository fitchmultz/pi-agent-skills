import { basename } from "node:path";
import {
  DepotError,
  depotCommitMatches,
  depotJson,
  depotSameRepo,
  depotVerifiedCommit,
  parseDepotUrl,
} from "./depot.mjs";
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
const YAML_EXTENSION = /\.ya?ml$/i;
const GITHUB_WORKFLOW_PATH = /^((?:(?:[^/@]+\/[^/@]+\/)?\.github\/workflows\/|workflows\/)?[^/]+\.ya?ml)(?:@.+)?$/i;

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

/** @param {string | undefined} workflow */
function parseWorkflowSelector(workflow) {
  const match = /^(?:(?:(\.github|\.depot)\/)?workflows\/)?([^/]+\.ya?ml)$/i.exec(workflow ?? "");
  const filename = match?.[2];
  return {
    key: workflow?.toLowerCase(),
    filename,
    pathOnly: filename !== undefined && filename !== workflow,
    root: match?.[1]?.toLowerCase(),
  };
}

/**
 * @param {Record<string, unknown>} run
 * @param {"path" | "workflow_path"} field
 */
function workflowPath(run, field) {
  const path = strOrNull(run[field]);
  if (path === null || field === "workflow_path") {
    return path;
  }
  const file = GITHUB_WORKFLOW_PATH.exec(path)?.[1];
  const branch = strOrNull(run["head_branch"]);
  if (file === undefined || branch === null || !path.endsWith(`@${branch}`)) {
    return file ?? path;
  }
  // A confirmed ref can start after an earlier YAML extension in the filename.
  const branchFile = path.slice(0, -branch.length - 1);
  return branchFile.length < file.length && YAML_EXTENSION.test(branchFile) ? branchFile : file;
}

/**
 * @param {Record<string, unknown>[]} runs
 * @param {ReturnType<typeof parseWorkflowSelector>} selector
 * @param {"path" | "workflow_path"} pathField
 * @param {boolean} [requirePath] Native workflow lookups must match the file, even for bare selectors.
 */
function selectWorkflowRun(runs, { key, filename, pathOnly }, pathField, requirePath = false) {
  if (key === undefined) {
    return { run: newestRun(runs), provisional: false };
  }
  const files = runs.filter((run) => {
    const path = workflowPath(run, pathField)?.toLowerCase();
    if (path === undefined || path === "") {
      return false;
    }
    const file = basename(path);
    return key === path || key === file || key === `workflows/${file}`;
  });
  if (files.length > 0 || pathOnly || requirePath) {
    return { run: newestRun(files), provisional: false };
  }
  return {
    run: newestRun(runs.filter((run) => strOrNull(run["name"])?.toLowerCase() === key)),
    provisional: filename !== undefined,
  };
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
  const selector = parseWorkflowSelector(discovery.workflow);
  const { filename, root } = selector;
  let run;
  if (filename !== undefined && root !== ".depot") {
    const filenames = new Set([filename, filename.toLowerCase()]);
    for (const candidate of filenames) {
      run = await findGitHubRun(client, base, discovery, selector, candidate);
      if (run !== undefined) {
        break;
      }
    }
  }
  if (run === undefined) {
    run = await findGitHubRun(client, base, discovery, selector);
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
 * @param {ReturnType<typeof parseWorkflowSelector>} selector
 * @param {string} [filename]
 * @returns {Promise<Record<string, unknown> | null | undefined>} undefined only for an unrecognized filename
 */
async function findGitHubRun(client, base, discovery, selector, filename) {
  const query = gitHubQuery(discovery);
  const path = filename === undefined ? `${base}/runs` : `${base}/workflows/${encodeURIComponent(filename)}/runs`;
  const { commit, repository } = discovery;
  /** @type {Record<string, unknown> | null} */
  let fallback = null;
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
    const eligible = runs.filter(
      (entry) =>
        /^[1-9]\d*$/.test(String(entry["id"])) &&
        (commit === undefined || strOrNull(entry["head_sha"])?.toLowerCase() === commit),
    );
    const { run, provisional } = selectWorkflowRun(eligible, selector, "path", filename !== undefined);
    if (run !== undefined) {
      if (!provisional) {
        return run;
      }
      // Keep the newest display-name match while looking for the actual file.
      fallback ??= run;
    }
    if (lastGitHubPage(raw, page, runs.length)) {
      return fallback;
    }
  }
  if (fallback !== null) {
    return fallback;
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
  return sha.toLowerCase();
}

/**
 * @param {Record<string, unknown>} entry
 * @param {RepoRef} repository
 * @param {string} sha
 * @returns {boolean}
 */
function matchesDepotListEntry(entry, repository, sha) {
  if ("repo" in entry && !depotSameRepo(entry["repo"], repository)) {
    return false;
  }
  if ("head_sha" in entry || "sha" in entry) {
    return depotCommitMatches(depotVerifiedCommit(entry), sha);
  }
  return true;
}

/**
 * @param {Record<string, unknown>[]} eligible
 * @param {string} sha
 * @returns {string}
 */
function expectedDepotCommit(eligible, sha) {
  if (sha.length === 40) {
    return sha;
  }
  const commits = new Set(eligible.map((entry) => depotVerifiedCommit(entry)).filter((value) => value !== null));
  if (commits.size > 1) {
    throw new DepotError(`Depot matched multiple commits for ${sha}; pass the full commit SHA`);
  }
  const [onlyCommit] = commits;
  return onlyCommit ?? sha;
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
  if (workflow !== undefined && !workflow.includes("/") && !YAML_EXTENSION.test(workflow)) {
    args.push("--name", workflow);
  }
  if (event !== undefined) {
    args.push("--trigger", event);
  }
  const raw = await depotJson(org, args);
  if (!Array.isArray(raw)) {
    throw new DepotError("Depot returned an invalid workflow list");
  }
  const eligible = recordArray(raw).filter((entry) => matchesDepotListEntry(entry, repository, sha));
  const expectedCommit = expectedDepotCommit(eligible, sha);
  const { run } = selectWorkflowRun(eligible, parseWorkflowSelector(workflow), "workflow_path");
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
  target.expectedRepo = repository;
  target.expectedCommit = depotVerifiedCommit(run) ?? expectedCommit;
  return { target, name: strOrNull(run["name"]) ?? strOrNull(run["workflow_path"]) ?? "Depot CI" };
}
