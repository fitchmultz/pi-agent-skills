import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  HEAD,
  OLD,
  REPO,
  REPO_PATH,
  gitHubError,
  gitHubJson,
  parseEndpoint,
  watch,
} from "./fixtures/watch-run-discover.mjs";

const DEPLOY_ARGS = ["--commit", HEAD, "--environment", "production"];

/** @param {number} id @param {Record<string, unknown>} [fields] */
function deployment(id, fields = {}) {
  return { id, sha: HEAD, environment: "production", created_at: "2026-12-30T12:00:00Z", ...fields };
}

/** @param {number} id @param {string} state @param {Record<string, unknown>} [fields] */
function status(id, state, fields = {}) {
  return {
    id,
    state,
    environment: "production",
    deployment_url: `https://api.github.com/${REPO_PATH}/deployments/12`,
    created_at: "2026-12-30T12:01:00Z",
    ...fields,
  };
}

/**
 * @param {readonly Record<string, unknown>[]} deployments
 * @param {() => import("../test-support/watch-pr-harness.mjs").MockCliResult} respondStatuses
 * @param {string} [environment]
 */
function deploymentResponder(deployments, respondStatuses, environment = "production") {
  return (/** @type {string} */ program, /** @type {readonly string[]} */ argv) => {
    assert.equal(program, "gh");
    const { path, params } = parseEndpoint(argv[1]);
    if (path === `${REPO_PATH}/deployments`) {
      assert.deepEqual(params, { per_page: "100", sha: HEAD, environment });
      return gitHubJson(deployments);
    }
    assert.equal(path, `${REPO_PATH}/deployments/12/statuses`);
    assert.equal(params["per_page"], "100");
    return respondStatuses();
  };
}

nodeTest("deployment proof never checks workflows and ignores previews or deployments for another commit", async () => {
  for (const [flags, resultLabel] of /** @type {const} */ ([
    [["--once"], /^PENDING: waiting for deployment to production on abe04d4/m],
    [["--timeout", "20"], /^TIMEOUT: timed out after 20 s; waiting for deployment to production on abe04d4/m],
  ])) {
    const result = await watch([...DEPLOY_ARGS, ...flags], (program, argv) => {
      assert.equal(program, "gh");
      const { path, params } = parseEndpoint(argv[1]);
      assert.equal(path, `${REPO_PATH}/deployments`);
      assert.deepEqual(params, { per_page: "100", sha: HEAD, environment: "production" });
      assert.ok(argv.includes("--paginate"));
      return gitHubJson([deployment(20, { sha: OLD }), deployment(21, { environment: "preview" })]);
    });
    assert.equal(result.code, 8, result.stdout + result.stderr);
    assert.match(result.stdout, resultLabel);
  }
});

nodeTest("deployment evidence matches GitHub environment names case-insensitively", async () => {
  for (const [requested, reportedStatus] of /** @type {const} */ ([
    ["PrOdUcTiOn", "production"],
    ["production", "PRODUCTION"],
  ])) {
    const result = await watch(
      ["--commit", HEAD, "--environment", requested, "--once"],
      deploymentResponder(
        [deployment(12)],
        () => gitHubJson([status(23, "success", { environment: reportedStatus })]),
        requested,
      ),
    );
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^PASSED$/m);
    assert.ok(result.stdout.includes("deployment: 12 (success)"), result.stdout);
    assert.ok(result.stdout.includes("deployment status: 23"), result.stdout);
  }
});

nodeTest(
  "deployment proof follows registration and pending statuses until the latest deployment succeeds",
  async () => {
    let lists = 0;
    let statuses = 0;
    const result = await watch(["--commit", "ABE04D4", "--environment", "production"], (program, argv) => {
      assert.equal(program, "gh");
      const { path, params } = parseEndpoint(argv[1]);
      if (path === `${REPO_PATH}/commits/abe04d4`) {
        return gitHubJson({ sha: HEAD });
      }
      if (path === `${REPO_PATH}/deployments`) {
        assert.deepEqual(params, { per_page: "100", sha: HEAD, environment: "production" });
        lists += 1;
        return lists === 1
          ? gitHubJson([])
          : {
              stdout: [
                gitHubJson([deployment(11, { created_at: "2026-12-30T11:00:00Z" })]).stdout,
                gitHubJson([deployment(12, { production_environment: false })]).stdout,
              ].join(""),
            };
      }
      assert.equal(path, `${REPO_PATH}/deployments/12/statuses`);
      assert.ok(argv.includes("--paginate"));
      statuses += 1;
      if (statuses === 1) {
        return gitHubJson([]);
      }
      if (statuses <= 3) {
        return gitHubJson([status(22, statuses === 2 ? "queued" : "in_progress")]);
      }
      return {
        stdout: [
          gitHubJson([status(22, "in_progress")]).stdout,
          gitHubJson([status(23, "success", { environment: "" })]).stdout,
        ].join(""),
      };
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    for (const line of [
      "PASSED",
      `repository: ${REPO}`,
      `commit: ${HEAD}`,
      "environment: production",
      "deployment: 12 (success)",
      "deployment status: 23",
    ]) {
      assert.ok(result.stdout.split("\n").includes(line), `missing "${line}" in:\n${result.stdout}`);
    }
    assert.equal(statuses, 4);
    assert.equal(
      result.calls.filter(({ argv }) => parseEndpoint(argv[1]).path === `${REPO_PATH}/commits/abe04d4`).length,
      1,
    );
  },
);

nodeTest("the latest deployment status overrides older successes, including when inactive or skipped", async () => {
  for (const [state, code, verdict] of /** @type {const} */ ([
    ["pending", 8, "PENDING"],
    ["error", 4, "FAILED"],
    ["failure", 4, "FAILED"],
    ["inactive", 4, "FAILED"],
    ["skipped", 4, "FAILED"],
  ])) {
    const result = await watch(
      [...DEPLOY_ARGS, "--once"],
      // Two deployments registered in the same second: higher ID (12) wins.
      deploymentResponder([deployment(11), deployment(12)], () =>
        gitHubJson([status(22, "success"), status(23, state)]),
      ),
    );
    assert.equal(result.code, code, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`^${verdict}:`, "m"));
    assert.ok(result.stdout.includes(`deployment: 12 (${state})`), result.stdout);
  }
});

nodeTest("deployment proof rejects mismatched status identity even when an older status succeeded", async () => {
  for (const [fields, reason, checkBothModes] of /** @type {const} */ ([
    [{ environment: "preview" }, /latest status .* does not target production/, true],
    [
      { deployment_url: `https://api.github.com/${REPO_PATH}/deployments/11` },
      /status for a different deployment/,
      false,
    ],
    [
      { deployment_url: "https://api.github.com/repos/acme/another/deployments/12" },
      /status for a different deployment/,
      false,
    ],
  ])) {
    for (const flags of checkBothModes ? [["--timeout", "5"], ["--once"]] : [["--once"]]) {
      const result = await watch(
        [...DEPLOY_ARGS, ...flags],
        deploymentResponder([deployment(12)], () => gitHubJson([status(22, "success"), status(23, "success", fields)])),
      );
      assert.equal(result.code, 7, result.stdout + result.stderr);
      assert.match(result.stdout, reason);
    }
  }
});

nodeTest("a deployment query failure is unknown rather than pending or passed", async () => {
  const result = await watch(
    [...DEPLOY_ARGS, "--once"],
    deploymentResponder([deployment(12)], () => gitHubError(403, "Resource not accessible by integration")),
  );
  assert.equal(result.code, 7, result.stdout + result.stderr);
  assert.match(result.stdout, /^UNKNOWN: GitHub query failed:.*Resource not accessible by integration/m);
});

nodeTest("deployment mode requires a commit and rejects all run-only selectors before querying", async () => {
  for (const args of [
    ["--environment", "production"],
    ["--commit", HEAD, "--environment", " "],
    ...[
      ["123"],
      ["--run", "123"],
      ["https://depot.dev/orgs/team/workflows/deploy"],
      ["--org", "team"],
      ["--branch", "main"],
      ["--workflow", "Deploy"],
      ["--event", "push"],
      ["--until-job", "Deploy"],
      ["--stop-at-waiting"],
      ["--wait-for-approval"],
    ].map((runSelector) => DEPLOY_ARGS.concat(runSelector)),
  ]) {
    const result = await watch(args);
    assert.equal(result.code, 64, result.stdout + result.stderr);
    assert.match(result.stderr, /--environment (cannot be combined|requires)/);
    assert.deepEqual(result.calls, []);
  }
});
