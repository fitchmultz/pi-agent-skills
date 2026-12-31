import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import {
  ACTIONS,
  HEAD,
  OLD,
  REPO,
  REPO_PATH,
  gitHubError,
  gitHubJson,
  parseEndpoint,
  watch,
} from "./fixtures/watch-run-discover.mjs";

/** @import { MockCliResult } from "../test-support/watch-pr-harness.mjs" */

/** @param {number} id @param {Record<string, unknown>} [overrides] */
function workflow(id, overrides = {}) {
  return {
    id,
    name: "Deploy",
    path: ".github/workflows/deploy.yml@main",
    head_sha: HEAD,
    status: "completed",
    conclusion: "success",
    html_url: `https://github.com/${REPO}/actions/runs/${String(id)}`,
    ...overrides,
  };
}

/**
 * Answers GitHub `runs/<id>` and `runs/<id>/jobs` lookups for known runs and delegates other endpoints.
 * @param {readonly ReturnType<typeof workflow>[]} runs
 * @param {(path: string, params: Record<string, string>, argv: readonly string[]) => MockCliResult} handle
 */
function gitHubResponder(runs, handle) {
  return (/** @type {string} */ program, /** @type {readonly string[]} */ argv) => {
    assert.equal(program, "gh");
    const { path, params } = parseEndpoint(argv[1]);
    for (const run of runs) {
      if (path === `${ACTIONS}/runs/${run.id}`) {
        return gitHubJson(run);
      }
      if (path === `${ACTIONS}/runs/${run.id}/jobs`) {
        assert.equal(params["per_page"], "100");
        return gitHubJson({ jobs: [] });
      }
    }
    return handle(path, params, argv);
  };
}

nodeTest(
  "GitHub discovery resolves HEAD once, pushes filters to GitHub, and locks the newest matching run",
  async () => {
    let lists = 0;
    let polls = 0;
    const result = await watch(
      ["--commit", "HEAD", "--branch", " release/train ", "--workflow", " WORKFLOWS/DEPLOY.YML ", "--event", " push "],
      (program, argv) => {
        if (program === "git") {
          assert.deepEqual(argv, ["rev-parse", "--verify", "HEAD^{commit}"]);
          return { stdout: `${HEAD}\n` };
        }
        const { path, params } = parseEndpoint(argv[1]);
        if (path === `${ACTIONS}/workflows/DEPLOY.YML/runs`) {
          return gitHubError(404, "Not Found");
        }
        if (path === `${ACTIONS}/workflows/deploy.yml/runs`) {
          assert.deepEqual(params, { per_page: "100", head_sha: HEAD, branch: "release/train", event: "push" });
          assert.ok(!argv.includes("--paginate"));
          lists += 1;
          return gitHubJson({
            workflow_runs:
              lists === 1
                ? []
                : [
                    workflow(100, { created_at: "2026-12-30T11:00:00Z" }),
                    workflow(105, {
                      name: "workflows/deploy.yml",
                      path: ".github/workflows/other.yml",
                      created_at: "2026-12-30T14:00:00Z",
                    }),
                    workflow(103, { created_at: "2026-12-30T13:00:00Z" }),
                  ],
          });
        }
        if (path === `${ACTIONS}/runs/103`) {
          polls += 1;
          return gitHubJson(polls === 1 ? workflow(103, { status: "in_progress", conclusion: null }) : workflow(103));
        }
        assert.equal(path, `${ACTIONS}/runs/103/jobs`);
        return gitHubJson({ jobs: [] });
      },
    );
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /waiting for workflow run on abe04d4/);
    assert.match(result.stdout, /matched Deploy \(run 103\)/);
    assert.match(result.stdout, /^PASSED$/m);
    assert.ok(result.stdout.includes(`run: https://github.com/${REPO}/actions/runs/103`), result.stdout);
    assert.equal(lists, 2);
    assert.equal(polls, 2);
    assert.equal(result.calls.filter(({ program }) => program === "git").length, 1);
  },
);

nodeTest(
  "GitHub discovery resolves short SHAs before search and matches display names case-insensitively",
  async () => {
    const matched = workflow(198);
    const result = await watch(
      ["--commit", "ABE04D4", "--workflow", "dEpLoY", "--once"],
      gitHubResponder([matched], (path, params) => {
        if (path === `${REPO_PATH}/commits/abe04d4`) {
          return gitHubJson({ sha: HEAD });
        }
        assert.equal(path, `${ACTIONS}/runs`);
        assert.equal(params["head_sha"], HEAD);
        return gitHubJson({
          workflow_runs: [
            workflow(201, { head_sha: `${HEAD.slice(0, 7)}${OLD.slice(7)}` }),
            workflow(200, { head_sha: OLD }),
            workflow(199, { name: "Deploy Preview" }),
            matched,
          ],
        });
      }),
    );
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /matched Deploy \(run 198\)/);
  },
);

nodeTest("GitHub discovery matches a dynamic workflow by its raw path", async () => {
  const workflowPath = "dynamic/dependabot/dependabot-updates";
  const run = workflow(201, { name: "Dependabot Updates", path: workflowPath, conclusion: "failure" });
  const result = await watch(
    ["--commit", HEAD, "--workflow", workflowPath, "--once"],
    gitHubResponder([run], (path, params) => {
      assert.equal(path, `${ACTIONS}/runs`);
      assert.equal(params["head_sha"], HEAD);
      return gitHubJson({ workflow_runs: [run] });
    }),
  );
  assert.equal(result.code, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /^FAILED: workflow run completed as failure$/m);
  assert.ok(result.stdout.includes(`run: ${run.html_url}`), result.stdout);
});

nodeTest("GitHub discovery searches beyond the first 100 results when no earlier workflow matches", async () => {
  const matched = workflow(200);
  const result = await watch(
    ["--commit", HEAD, "--workflow", "Deploy", "--once"],
    gitHubResponder([matched], (path, params) => {
      assert.equal(path, `${ACTIONS}/runs`);
      assert.equal(params["head_sha"], HEAD);
      return params["page"] === undefined
        ? gitHubJson({
            total_count: 101,
            workflow_runs: Array.from({ length: 100 }, (_, i) => workflow(300 - i, { name: "Another workflow" })),
          })
        : gitHubJson({ total_count: 101, workflow_runs: [matched] });
    }),
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /matched Deploy \(run 200\)/);
});

nodeTest("GitHub filename fallback does not settle on an alias before searching for the file", async () => {
  const listPath = `${ACTIONS}/runs`;
  const nativePath = `${ACTIONS}/workflows/deploy.yml/runs`;
  const alias = workflow(300, { name: "deploy.yml", path: ".github/workflows/preview.yml@main" });
  const prod = workflow(200, { name: "Prod" });
  /** @param {number} firstId */
  const filler = (firstId) =>
    Array.from({ length: 99 }, (_, i) =>
      workflow(firstId - i, { name: "Unrelated", path: ".github/workflows/ci.yml@main" }),
    );
  const paged = /** @type {const} */ ([
    [nativePath, undefined],
    [listPath, undefined],
    [listPath, "2"],
  ]);
  for (const [scenario, expected, expectedLists] of /** @type {const} */ ([
    ["file on next page", prod, paged],
    ["alias only", alias, paged],
    ["later page error", null, paged],
    ["ordinary name", alias, [[listPath, undefined]]],
  ])) {
    const selector = scenario === "ordinary name" ? "Preview runs" : "deploy.yml";
    const first = selector === alias.name ? alias : { ...alias, name: selector };
    const result = await watch(
      ["--branch", "main", "--workflow", selector, "--once"],
      gitHubResponder([prod, first], (path, params) => {
        if (path === nativePath) {
          return gitHubError(404, "Not Found");
        }
        assert.equal(path, listPath);
        assert.equal(params["branch"], "main");
        if (params["page"] === undefined) {
          return gitHubJson({
            total_count: scenario === "file on next page" ? 201 : 101,
            workflow_runs: [first, ...filler(299)],
          });
        }
        if (scenario === "later page error") {
          return gitHubError(429, "Too Many Requests");
        }
        return scenario === "file on next page"
          ? gitHubJson({ total_count: 201, workflow_runs: [prod, ...filler(199)] })
          : gitHubJson({ total_count: 101, workflow_runs: [{ ...alias, id: 200 }] });
      }),
    );
    assert.equal(result.code, expected === null ? 7 : 0, `${scenario}: ${result.stdout}${result.stderr}`);
    if (expected === null) {
      assert.match(result.stdout, /GitHub secondary rate limit/, scenario);
    } else {
      assert.match(result.stdout, /^PASSED$/m, scenario);
      assert.ok(result.stdout.includes(`run: ${expected.html_url}`), `${scenario}: ${result.stdout}`);
    }
    assert.deepEqual(
      result.calls
        .map(({ argv }) => parseEndpoint(argv[1]))
        .filter(({ path }) => path.endsWith("/runs"))
        .map(({ path, params }) => [path, params["page"]]),
      expectedLists,
      scenario,
    );
  }
});

nodeTest("an existing GitHub workflow with no runs stays pending despite a successful same-named alias", async () => {
  const result = await watch(
    ["--commit", HEAD, "--workflow", "deploy.yml", "--once"],
    gitHubResponder([], (path, params) => {
      assert.equal(path, `${ACTIONS}/workflows/deploy.yml/runs`);
      assert.equal(params["head_sha"], HEAD);
      return gitHubJson({ workflow_runs: [] });
    }),
  );
  assert.equal(result.code, 8, result.stdout + result.stderr);
  assert.match(result.stdout, /^PENDING: waiting for workflow run.*deploy\.yml/m);
  assert.equal(result.calls.length, 1);
});

nodeTest("GitHub keeps terminal YAML filenames unless the reported branch identifies a ref", async () => {
  const workflowPath = ".github/workflows/deploy.yml";
  const prod = workflow(200, {
    name: "Prod",
    path: workflowPath,
    head_branch: "main",
    created_at: "2026-12-30T13:00:00Z",
  });
  for (const [scenario, branch, splitPages, expectedId] of /** @type {const} */ ([
    ["unsuffixed filenames on one page", "main", false, 200],
    ["unsuffixed filenames across pages", "main", true, 200],
    ["a confirmed ref ending in YAML", "stage.yml", false, 300],
  ])) {
    const stage = workflow(300, {
      name: "Stage",
      path: `${workflowPath}@stage.yml`,
      head_branch: branch,
      created_at: "2026-12-30T14:00:00Z",
    });
    const result = await watch(
      ["--commit", HEAD, "--workflow", workflowPath, "--once"],
      gitHubResponder([prod, stage], (path, params) => {
        if (path === `${ACTIONS}/workflows/deploy.yml/runs`) {
          return gitHubError(404, "Not Found");
        }
        assert.equal(path, `${ACTIONS}/runs`);
        if (params["page"] === undefined) {
          return gitHubJson({
            total_count: splitPages ? 101 : 2,
            workflow_runs: splitPages
              ? Array.from({ length: 100 }, (_, i) => ({ ...stage, id: stage.id - i }))
              : [stage, prod],
          });
        }
        assert.ok(splitPages, scenario);
        return gitHubJson({ total_count: 101, workflow_runs: [prod] });
      }),
    );
    assert.equal(result.code, 0, `${scenario}: ${result.stdout}${result.stderr}`);
    const expected = expectedId === prod.id ? prod : stage;
    assert.ok(result.stdout.includes(`run: ${expected.html_url}`), `${scenario}: ${result.stdout}`);
  }
});

nodeTest("GitHub file selectors use native filtering while YAML-like display aliases work after all 404s", async () => {
  for (const alias of [false, true]) {
    const run = alias ? workflow(200, { name: "Deploy.YML", path: ".github/workflows/other.yml" }) : workflow(200);
    const result = await watch(
      ["--branch", "main", "--workflow", "Deploy.YML", "--once"],
      gitHubResponder([run], (path) => {
        if (path === `${ACTIONS}/workflows/Deploy.YML/runs`) {
          return gitHubError(404, "Not Found");
        }
        if (path === `${ACTIONS}/workflows/deploy.yml/runs`) {
          return alias ? gitHubError(404, "Not Found") : gitHubJson({ workflow_runs: [run] });
        }
        assert.ok(alias, "a native workflow hit must not scan repo runs");
        assert.equal(path, `${ACTIONS}/runs`);
        return gitHubJson({ workflow_runs: [run] });
      }),
    );
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.deepEqual(
      result.calls.slice(0, 2).map(({ argv }) => parseEndpoint(argv[1]).path),
      ["Deploy.YML", "deploy.yml"].map((name) => `${ACTIONS}/workflows/${name}/runs`),
    );
  }
});

nodeTest("GitHub workflow discovery prefers files over display aliases across path forms and refs", async () => {
  const cases = /** @type {const} */ ([
    [".github/workflows/deploy.yml", false, null],
    [".github/workflows/deploy.yml", true, 201],
    ["workflows/deploy.yml", true, 201],
    [".depot/workflows/deploy.yml", true, null],
    ["deploy.yml", false, 200],
    ["deploy.yml", true, 201],
    ["Release/Train.yml", true, 200],
    ["deploy@prod.yml", true, 201, "deploy@prod.yml"],
    [".github/workflows/deploy@prod.yml", true, 201, "deploy@prod.yml", "release/train@candidate"],
    [".github/workflows/deploy.yml", true, null, "deploy.yml@stage.yml", "main", "main"],
    [".github/workflows/deploy.yml@stage.yml", true, 201, "deploy.yml@stage.yml", "main", "main"],
    [".github/workflows/deploy.yml", true, null, "deploy.yml@stage.yml", "release/train", "main"],
    [".github/workflows/deploy.yml", true, 201, "deploy.yml", "release/train.yml", "main"],
    [".github/workflows/deploy.yml", true, 201, "deploy.yml", "stage.yml@release/train", "stage.yml@release/train"],
  ]);
  for (const [selector, includeFile, expectedId, filename = "deploy.yml", ref = "main", branch] of cases) {
    const label = `${selector} (${includeFile ? `${filename}@${ref}` : "alias only"})`;
    const runs = [
      workflow(200, {
        name: selector,
        path: `.github/workflows/preview.yml@${ref}`,
        head_branch: branch,
        created_at: "2026-12-30T14:00:00Z",
      }),
      ...(includeFile
        ? [
            workflow(201, {
              name: "Deploy",
              path: `.github/workflows/${filename}@${ref}`,
              head_branch: branch,
              created_at: "2026-12-30T13:00:00Z",
            }),
          ]
        : []),
    ];
    const nativePath = `${ACTIONS}/workflows/${encodeURIComponent(selector.split("/").at(-1) ?? "")}/runs`;
    const result = await watch(
      ["--commit", HEAD, "--workflow", selector, "--once"],
      gitHubResponder(runs, (path) => {
        if (path === nativePath) {
          assert.ok(![".depot/workflows/deploy.yml", "Release/Train.yml"].includes(selector), label);
          return gitHubError(404, "Not Found");
        }
        assert.equal(path, `${ACTIONS}/runs`, label);
        return gitHubJson({ workflow_runs: runs });
      }),
    );
    assert.equal(result.code, expectedId === null ? 8 : 0, `${label}: ${result.stdout}${result.stderr}`);
    if (expectedId === null) {
      assert.match(result.stdout, /^PENDING: waiting for workflow run /m, label);
    } else {
      assert.match(result.stdout, /^PASSED$/m, label);
      assert.ok(result.stdout.includes(`run: https://github.com/${REPO}/actions/runs/${expectedId}`), label);
    }
  }
});

nodeTest("GitHub filename discovery preserves access and rate-limit errors without alias fallback", async () => {
  for (const [failure, reason] of /** @type {const} */ ([
    [{ ...gitHubError(404, "Not Found"), code: 4 }, /GitHub query failed/],
    [gitHubError(403, "Resource not accessible by integration"), /Resource not accessible by integration/],
    [gitHubError(429, "Too Many Requests"), /GitHub secondary rate limit/],
  ])) {
    const result = await watch(["--commit", HEAD, "--workflow", "Deploy.YML", "--once"], (_program, argv) => {
      assert.equal(parseEndpoint(argv[1]).path, `${ACTIONS}/workflows/Deploy.YML/runs`);
      return failure;
    });
    assert.equal(result.code, 7, result.stdout + result.stderr);
    assert.match(result.stdout, reason);
    assert.equal(result.calls.length, 1);
  }
});

nodeTest("an unresolved short SHA requests the full SHA while a new full SHA can wait for registration", async () => {
  const abbreviated = await watch(["--commit", HEAD.slice(0, 7), "--once"], (_program, argv) => {
    assert.equal(parseEndpoint(argv[1]).path, `${REPO_PATH}/commits/${HEAD.slice(0, 7)}`);
    return gitHubError(422, `No commit found for SHA: ${HEAD.slice(0, 7)}`);
  });
  assert.equal(abbreviated.code, 7, abbreviated.stdout + abbreviated.stderr);
  assert.match(abbreviated.stdout, /UNKNOWN:.*pass the full commit SHA/);
  assert.equal(abbreviated.calls.length, 1);

  const full = await watch(["--commit", HEAD, "--once"], (_program, argv) => {
    assert.equal(parseEndpoint(argv[1]).path, `${ACTIONS}/runs`);
    return gitHubJson({ workflow_runs: [] });
  });
  assert.equal(full.code, 8, full.stdout + full.stderr);
  assert.match(full.stdout, /PENDING: waiting for workflow run/);
});

nodeTest("a matched GitHub run cannot pass if the fetched run's ID or commit changes", async () => {
  for (const [mismatched, flagSets] of /** @type {const} */ ([
    [workflow(201), [["--timeout", "5"], ["--once"]]],
    [workflow(200, { head_sha: OLD }), [["--once"]]],
  ])) {
    for (const flags of flagSets) {
      const result = await watch(["--commit", HEAD, ...flags], (_program, argv) => {
        const { path } = parseEndpoint(argv[1]);
        if (path === `${ACTIONS}/runs`) {
          return gitHubJson({ workflow_runs: [workflow(200)] });
        }
        return gitHubJson(path === `${ACTIONS}/runs/200` ? mismatched : { jobs: [] });
      });
      assert.equal(result.code, 7, result.stdout + result.stderr);
      assert.match(result.stdout, /UNKNOWN:.*different run or commit/);
    }
  }
});

nodeTest("discovery query errors identify the configured GitHub CLI", async () => {
  const result = await watch(["--branch", "main", "--once"], () => ({
    code: 1,
    stderr: "gh: Server unavailable (HTTP 500)",
    stdout: "HTTP/2.0 500 Internal Server Error\r\n\r\n{}\n",
  }));
  assert.equal(result.code, 7, result.stdout + result.stderr);
  assert.match(result.stdout, /UNKNOWN: GitHub query failed/);
  assert.match(result.stdout, /^github cli: gh \(WATCH_PR_GH\)$/m);
});

nodeTest("a not-yet-registered branch run is pending with --once or times out without fabricating an ID", async () => {
  for (const [flags, expected] of /** @type {const} */ ([
    [["--once"], /PENDING: waiting for workflow run on branch main/],
    [["--timeout", "20"], /TIMEOUT: timed out after 20 s; waiting for workflow run on branch main/],
  ])) {
    const result = await watch(["--branch", "main", ...flags], (program, argv) => {
      assert.equal(program, "gh");
      const { path, params } = parseEndpoint(argv[1]);
      assert.equal(path, `${ACTIONS}/runs`);
      assert.equal(params["branch"], "main");
      return gitHubJson({ workflow_runs: [] });
    });
    assert.equal(result.code, 8, result.stdout + result.stderr);
    assert.match(result.stdout, expected);
    assert.doesNotMatch(result.stdout, /\/actions\/runs\/\d/);
    assert.equal(result.calls.length, flags[0] === "--once" ? 1 : 2);
  }
});

nodeTest("GitHub workflow discovery rejects mixed, invalid, or empty selectors before querying", async () => {
  for (const args of [
    ["123", "--branch", "main"],
    ["--run", "123", "--workflow", "Deploy"],
    ["123", "--event", "push"],
    ["123", "--commit", HEAD],
    ["--workflow", "Deploy"],
    ["--commit", "nope"],
    ["--branch", ""],
    ["--branch", "main", "--workflow", "  "],
    ["--branch", "main", "--event", "  "],
  ]) {
    const result = await watch(args);
    assert.equal(result.code, 64, result.stderr);
    assert.deepEqual(result.calls, []);
  }
});
