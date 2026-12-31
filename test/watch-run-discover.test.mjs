import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { runWithHarness } from "../test-support/watch-pr-harness.mjs";

const { runWatchRun } = await import("../skills/watch-pr/scripts/watch-run.mjs");
const HEAD = "abe04d463cbda8f7f34b2237de00fcea57cb4c45";
const OLD = "11a9aa048330dd5d4ea528e1884db45fcc7054b1";
const REPO = "acme/app";
const REPO_PATH = `repos/${REPO}`;
const ACTIONS = `${REPO_PATH}/actions`;

/** @import {MockCliHandler, MockCliResult} from "../test-support/watch-pr-harness.mjs" */

/** @param {unknown} value @returns {MockCliResult} */
function gitHubJson(value) {
  return { stdout: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(value)}\n` };
}

/** @param {number} code @param {string} message @returns {MockCliResult} */
function gitHubError(code, message) {
  return {
    code: 1,
    stdout: `HTTP/2.0 ${code}\r\n\r\n${JSON.stringify({ message })}\n`,
    stderr: `gh: ${message} (HTTP ${code})`,
  };
}

/** @param {unknown} value @returns {MockCliResult} */
function json(value) {
  return { stdout: `${JSON.stringify(value)}\n` };
}

/**
 * @param {string[]} args
 * @param {(program: string, argv: readonly string[]) => MockCliResult} [invoke]
 */
async function watch(args, invoke) {
  const temp = mkdtempSync(join(tmpdir(), "watch-run-discover-"));
  /** @type {{ program: string, argv: readonly string[] }[]} */
  const calls = [];
  /** @type {MockCliHandler} */
  const cliHandler = {
    accept: () => true,
    invoke(command, argv) {
      const program = basename(command);
      if (program === "gh" && argv[0] === "auth") {
        return { code: 1 };
      }
      calls.push({ program, argv });
      assert.ok(invoke, `unexpected ${program} ${argv.join(" ")}`);
      return invoke(program, argv);
    },
  };
  const env = { ...process.env, WATCH_PR_CONFIG: join(temp, "watch-pr.json"), WATCH_PR_GH: "gh", GH_HOST: "" };
  try {
    const result = await runWithHarness(() => runWatchRun(["--repo", REPO, ...args], env), {
      fastClock: true,
      cliHandler,
    });
    return { ...result, calls };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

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

await test("GitHub discovery resolves HEAD once, pushes filters to GitHub, and locks the newest matching run", async () => {
  let lists = 0;
  let polls = 0;
  const args = [
    "--commit",
    "HEAD",
    "--branch",
    " release/train ",
    "--workflow",
    " WORKFLOWS/DEPLOY.YML ",
    "--event",
    " push ",
  ];
  const result = await watch(args, (program, argv) => {
    if (program === "git") {
      assert.deepEqual(argv, ["rev-parse", "--verify", "HEAD^{commit}"]);
      return { stdout: `${HEAD}\n` };
    }
    if (argv[1]?.startsWith(`${ACTIONS}/workflows/DEPLOY.YML/runs?`) === true) {
      return gitHubError(404, "Not Found");
    }
    if (argv[1]?.startsWith(`${ACTIONS}/workflows/deploy.yml/runs?`) === true) {
      const query = new URLSearchParams(argv[1].split("?")[1]);
      assert.deepEqual(Object.fromEntries(query), {
        per_page: "100",
        head_sha: HEAD,
        branch: "release/train",
        event: "push",
      });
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
    if (argv[1] === `${ACTIONS}/runs/103`) {
      polls += 1;
      return gitHubJson(polls === 1 ? workflow(103, { status: "in_progress", conclusion: null }) : workflow(103));
    }
    assert.equal(argv[1], `${ACTIONS}/runs/103/jobs?per_page=100`);
    return gitHubJson({ jobs: [] });
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /waiting for workflow run on abe04d4/);
  assert.match(result.stdout, /matched Deploy \(run 103\)/);
  assert.match(result.stdout, /PASSED\nrun: https:\/\/github\.com\/acme\/app\/actions\/runs\/103/);
  assert.equal(lists, 2);
  assert.equal(polls, 2);
  assert.equal(result.calls.filter(({ program }) => program === "git").length, 1);
});

await test("GitHub discovery resolves short SHAs before search and matches display names case-insensitively", async () => {
  const result = await watch(["--commit", "ABE04D4", "--workflow", "dEpLoY", "--once"], (program, argv) => {
    assert.equal(program, "gh");
    switch (argv[1] ?? "") {
      case `${REPO_PATH}/commits/abe04d4`:
        return gitHubJson({ sha: HEAD });
      case `${ACTIONS}/runs?per_page=100&head_sha=${HEAD}`:
        return gitHubJson({
          workflow_runs: [
            workflow(201, { head_sha: `${HEAD.slice(0, 7)}${OLD.slice(7)}` }),
            workflow(200, { head_sha: OLD }),
            workflow(199, { name: "Deploy Preview" }),
            workflow(198),
          ],
        });
      case `${ACTIONS}/runs/198`:
        return gitHubJson(workflow(198));
      case `${ACTIONS}/runs/198/jobs?per_page=100`:
        return gitHubJson({ jobs: [] });
      default:
        assert.fail(`unexpected GitHub request: ${argv.join(" ")}`);
    }
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /matched Deploy \(run 198\)/);
});

await test("GitHub discovery matches a dynamic workflow by its raw path", async () => {
  const path = "dynamic/dependabot/dependabot-updates";
  const run = workflow(201, { name: "Dependabot Updates", path, conclusion: "failure" });
  const result = await watch(["--commit", HEAD, "--workflow", path, "--once"], (program, argv) => {
    assert.equal(program, "gh");
    switch (argv[1] ?? "") {
      case `${ACTIONS}/runs?per_page=100&head_sha=${HEAD}`:
        return gitHubJson({ workflow_runs: [run] });
      case `${ACTIONS}/runs/${run.id}`:
        return gitHubJson(run);
      case `${ACTIONS}/runs/${run.id}/jobs?per_page=100`:
        return gitHubJson({ jobs: [] });
      default:
        assert.fail(`unexpected GitHub request: ${argv.join(" ")}`);
    }
  });
  assert.equal(result.code, 4, result.stdout + result.stderr);
  assert.match(result.stdout, /^FAILED: workflow run completed as failure$/m);
  assert.ok(result.stdout.includes(`run: ${run.html_url}\n`), result.stdout);
});

await test("GitHub discovery searches beyond the first 100 results when no earlier workflow matches", async () => {
  const result = await watch(["--commit", HEAD, "--workflow", "Deploy", "--once"], (program, argv) => {
    assert.equal(program, "gh");
    switch (argv[1] ?? "") {
      case `${ACTIONS}/runs?per_page=100&head_sha=${HEAD}`:
        return gitHubJson({
          total_count: 101,
          workflow_runs: Array.from({ length: 100 }, (_, index) => workflow(300 - index, { name: "Another workflow" })),
        });
      case `${ACTIONS}/runs?per_page=100&head_sha=${HEAD}&page=2`:
        return gitHubJson({ total_count: 101, workflow_runs: [workflow(200)] });
      case `${ACTIONS}/runs/200`:
        return gitHubJson(workflow(200));
      case `${ACTIONS}/runs/200/jobs?per_page=100`:
        return gitHubJson({ jobs: [] });
      default:
        assert.fail(`unexpected GitHub request: ${argv.join(" ")}`);
    }
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /matched Deploy \(run 200\)/);
});

await test("GitHub filename fallback does not settle on an alias before searching for the file", async (t) => {
  const list = `${ACTIONS}/runs?per_page=100&branch=main`;
  const native = `${ACTIONS}/workflows/deploy.yml/runs?per_page=100&branch=main`;
  const alias = workflow(300, { name: "deploy.yml", path: ".github/workflows/preview.yml@main" });
  const prod = workflow(200, { name: "Prod" });
  /** @param {number} firstId */
  const filler = (firstId) =>
    Array.from({ length: 99 }, (_, index) =>
      workflow(firstId - index, { name: "Unrelated", path: ".github/workflows/ci.yml@main" }),
    );
  for (const [scenario, expected, expectedLists] of /** @type {const} */ ([
    ["file on next page", prod, [native, list, `${list}&page=2`]],
    ["alias only", alias, [native, list, `${list}&page=2`]],
    ["later page error", null, [native, list, `${list}&page=2`]],
    ["ordinary name", alias, [list]],
  ])) {
    await t.test(scenario, async () => {
      const selector = scenario === "ordinary name" ? "Preview runs" : "deploy.yml";
      const first = selector === alias.name ? alias : { ...alias, name: selector };
      const result = await watch(["--branch", "main", "--workflow", selector, "--once"], (program, argv) => {
        assert.equal(program, "gh");
        switch (argv[1] ?? "") {
          case native:
            return gitHubError(404, "Not Found");
          case list:
            return gitHubJson({
              total_count: scenario === "file on next page" ? 201 : 101,
              workflow_runs: [first, ...filler(299)],
            });
          case `${list}&page=2`:
            if (scenario === "later page error") {
              return gitHubError(429, "Too Many Requests");
            }
            return scenario === "file on next page"
              ? gitHubJson({ total_count: 201, workflow_runs: [prod, ...filler(199)] })
              : gitHubJson({ total_count: 101, workflow_runs: [{ ...alias, id: 200 }] });
          case `${ACTIONS}/runs/200`:
            return gitHubJson(prod);
          case `${ACTIONS}/runs/300`:
            return gitHubJson(first);
          case `${ACTIONS}/runs/200/jobs?per_page=100`:
          case `${ACTIONS}/runs/300/jobs?per_page=100`:
            return gitHubJson({ jobs: [] });
          default:
            assert.fail(`unexpected GitHub request: ${argv.join(" ")}`);
        }
      });
      assert.equal(result.code, expected === null ? 7 : 0, result.stdout + result.stderr);
      if (expected === null) {
        assert.match(result.stdout, /GitHub secondary rate limit/);
      } else {
        assert.ok(result.stdout.includes(`PASSED\nrun: ${expected.html_url}\n`), result.stdout);
      }
      assert.deepEqual(
        result.calls.map(({ argv }) => argv[1]).filter((path) => path?.includes("/runs?") === true),
        expectedLists,
      );
    });
  }
});

await test("an existing GitHub workflow with no runs stays pending despite a successful same-named alias", async () => {
  const alias = workflow(200, { name: "deploy.yml", path: ".github/workflows/other.yml" });
  const result = await watch(["--commit", HEAD, "--workflow", "deploy.yml", "--once"], (_program, argv) => {
    switch (argv[1] ?? "") {
      case `${ACTIONS}/workflows/deploy.yml/runs?per_page=100&head_sha=${HEAD}`:
        return gitHubJson({ workflow_runs: [] });
      case `${ACTIONS}/runs?per_page=100&head_sha=${HEAD}`:
        return gitHubJson({ workflow_runs: [alias] });
      case `${ACTIONS}/runs/200`:
        return gitHubJson(alias);
      case `${ACTIONS}/runs/200/jobs?per_page=100`:
        return gitHubJson({ jobs: [] });
      default:
        assert.fail(`unexpected GitHub request: ${argv.join(" ")}`);
    }
  });
  assert.equal(result.code, 8, result.stdout + result.stderr);
  assert.match(result.stdout, /^PENDING: waiting for workflow run.*deploy.yml/m);
  assert.equal(result.calls.length, 1);
});

await test("GitHub keeps terminal YAML filenames unless the reported branch identifies a ref", async (t) => {
  const path = ".github/workflows/deploy.yml";
  const prod = workflow(200, { name: "Prod", path, head_branch: "main", created_at: "2026-12-30T13:00:00Z" });
  const native = `${ACTIONS}/workflows/deploy.yml/runs?per_page=100&head_sha=${HEAD}`;
  const list = `${ACTIONS}/runs?per_page=100&head_sha=${HEAD}`;
  for (const [scenario, branch, splitPages, expectedId] of /** @type {const} */ ([
    ["unsuffixed filenames on one page", "main", false, 200],
    ["unsuffixed filenames across pages", "main", true, 200],
    ["a confirmed ref ending in YAML", "stage.yml", false, 300],
  ])) {
    await t.test(scenario, async () => {
      const stage = workflow(300, {
        name: "Stage",
        path: `${path}@stage.yml`,
        head_branch: branch,
        created_at: "2026-12-30T14:00:00Z",
      });
      const result = await watch(["--commit", HEAD, "--workflow", path, "--once"], (_program, argv) => {
        switch (argv[1] ?? "") {
          case native:
            return gitHubError(404, "Not Found");
          case list:
            return gitHubJson({
              total_count: splitPages ? 101 : 2,
              workflow_runs: splitPages
                ? Array.from({ length: 100 }, (_, index) => ({ ...stage, id: stage.id - index }))
                : [stage, prod],
            });
          case `${list}&page=2`:
            assert.ok(splitPages);
            return gitHubJson({ total_count: 101, workflow_runs: [prod] });
          case `${ACTIONS}/runs/200`:
            return gitHubJson(prod);
          case `${ACTIONS}/runs/300`:
            return gitHubJson(stage);
          case `${ACTIONS}/runs/200/jobs?per_page=100`:
          case `${ACTIONS}/runs/300/jobs?per_page=100`:
            return gitHubJson({ jobs: [] });
          default:
            assert.fail(`unexpected GitHub request: ${argv.join(" ")}`);
        }
      });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      const expected = expectedId === prod.id ? prod : stage;
      assert.ok(result.stdout.includes(`PASSED\nrun: ${expected.html_url}\n`), result.stdout);
    });
  }
});

await test("GitHub file selectors use native filtering while YAML-like display aliases still work after all 404s", async () => {
  for (const alias of [false, true]) {
    const run = alias ? workflow(200, { name: "Deploy.YML", path: ".github/workflows/other.yml" }) : workflow(200);
    const result = await watch(["--branch", "main", "--workflow", "Deploy.YML", "--once"], (_program, argv) => {
      switch (argv[1] ?? "") {
        case `${ACTIONS}/workflows/Deploy.YML/runs?per_page=100&branch=main`:
          return gitHubError(404, "Not Found");
        case `${ACTIONS}/workflows/deploy.yml/runs?per_page=100&branch=main`:
          return alias ? gitHubError(404, "Not Found") : gitHubJson({ workflow_runs: [run] });
        case `${ACTIONS}/runs?per_page=100&branch=main`:
          assert.ok(alias, "a native workflow hit must not scan repo runs");
          return gitHubJson({ workflow_runs: [run] });
        case `${ACTIONS}/runs/200`:
          return gitHubJson(run);
        case `${ACTIONS}/runs/200/jobs?per_page=100`:
          return gitHubJson({ jobs: [] });
        default:
          assert.fail(`unexpected GitHub request: ${argv.join(" ")}`);
      }
    });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.deepEqual(
      result.calls.slice(0, 2).map(({ argv }) => argv[1]),
      ["Deploy.YML", "deploy.yml"].map((name) => `${ACTIONS}/workflows/${name}/runs?per_page=100&branch=main`),
    );
  }
});

await test("workflow discovery prefers files to display aliases on both providers", async (t) => {
  for (const provider of ["gh", "depot"]) {
    const isDepot = provider === "depot";
    const root = isDepot ? ".depot/workflows" : ".github/workflows";
    const otherRoot = isDepot ? ".github/workflows" : ".depot/workflows";
    for (const [
      selector,
      includeFile,
      expectedId,
      filename = "deploy.yml",
      ref = "main",
      branch,
    ] of /** @type {const} */ ([
      [`${root}/deploy.yml`, false, null],
      [`${root}/deploy.yml`, true, 201],
      ["workflows/deploy.yml", false, null],
      ["workflows/deploy.yml", true, 201],
      [`${otherRoot}/deploy.yml`, true, null],
      ["deploy.yml", false, 200],
      ["deploy.yml", true, 201],
      ["Release/Train.yml", true, 200],
      ["deploy@prod.yml", true, 201, "deploy@prod.yml"],
      [`${root}/deploy@prod.yml`, true, 201, "deploy@prod.yml", "release/train@candidate"],
      ...(isDepot
        ? /** @type {const} */ ([
            [`${root}/deploy.yml`, true, null, "deploy.yml@stage.yml"],
            [`${root}/deploy.yml@stage.yml`, true, 201, "deploy.yml@stage.yml"],
          ])
        : /** @type {const} */ ([
            [`${root}/deploy.yml`, true, null, "deploy.yml@stage.yml", "main", "main"],
            [`${root}/deploy.yml@stage.yml`, true, 201, "deploy.yml@stage.yml", "main", "main"],
            [`${root}/deploy.yml`, true, null, "deploy.yml@stage.yml", "release/train", "main"],
            [`${root}/deploy.yml@stage.yml`, true, 201, "deploy.yml@stage.yml", "release/train", "main"],
            [`${root}/deploy.yml`, true, 201, "deploy.yml", "release/train.yml", "main"],
            [`${root}/deploy.yml`, true, 201, "deploy.yml", "stage.yml@release/train", "stage.yml@release/train"],
          ])),
    ])) {
      const listedFile = isDepot ? filename : `${filename}@${ref}`;
      const candidate = includeFile ? ` with ${listedFile}` : " with alias only";
      const branchLabel = branch === undefined ? "" : ` on ${branch}`;
      await t.test(`${provider}: ${selector}${candidate}${branchLabel}`, async () => {
        const candidates = [
          { id: 200, name: selector, path: `${root}/preview.yml`, created_at: "2026-12-30T14:00:00Z" },
          ...(includeFile
            ? [{ id: 201, name: "Deploy", path: `${root}/${filename}`, created_at: "2026-12-30T13:00:00Z" }]
            : []),
        ];
        const runs = candidates.map((entry) =>
          workflow(entry.id, { ...entry, path: `${entry.path}@${ref}`, head_branch: branch }),
        );
        const depotWorkflows = candidates.map(({ id, name, path, created_at }) => ({
          workflow_id: String(id),
          name,
          workflow_path: path,
          created_at,
          status: "finished",
          jobs: [],
        }));
        const org = isDepot ? ["--org", "team"] : [];
        const result = await watch(["--commit", HEAD, "--workflow", selector, "--once", ...org], (program, argv) => {
          assert.equal(program, provider);
          if (isDepot) {
            if (argv[2] === "list") {
              assert.ok(!argv.includes("--name"));
              return json(depotWorkflows);
            }
            if (argv[2] === "show") {
              return json({
                run: { run_id: "run-123", repo: `gh/${REPO}`, head_sha: HEAD },
                workflow: depotWorkflows.find((entry) => entry.workflow_id === argv[3]),
              });
            }
            assert.deepEqual(argv.slice(0, 3), ["ci", "status", "run-123"]);
            return json({ run_id: "run-123", status: "finished", workflows: depotWorkflows });
          }
          switch (argv[1] ?? "") {
            case `${ACTIONS}/workflows/${encodeURIComponent(selector.split("/").at(-1) ?? "")}/runs?per_page=100&head_sha=${HEAD}`:
              assert.ok(![`${otherRoot}/deploy.yml`, "Release/Train.yml"].includes(selector));
              return gitHubError(404, "Not Found");
            case `${ACTIONS}/runs?per_page=100&head_sha=${HEAD}`:
              return gitHubJson({ workflow_runs: runs });
            case `${ACTIONS}/runs/200`:
            case `${ACTIONS}/runs/201`:
              return gitHubJson(runs.find((run) => String(run.id) === argv[1]?.split("/").at(-1)));
            case `${ACTIONS}/runs/200/jobs?per_page=100`:
            case `${ACTIONS}/runs/201/jobs?per_page=100`:
              return gitHubJson({ jobs: [] });
            default:
              assert.fail(`unexpected GitHub request: ${argv.join(" ")}`);
          }
        });
        assert.equal(result.code, expectedId === null ? 8 : 0, result.stdout + result.stderr);
        if (expectedId === null) {
          assert.match(result.stdout, /^PENDING: waiting for workflow run /m);
        } else {
          const url = isDepot ? "https://depot.dev/orgs/team/workflows" : `https://github.com/${REPO}/actions/runs`;
          assert.ok(result.stdout.includes(`PASSED\nrun: ${url}/${expectedId}\n`), result.stdout);
        }
      });
    }
  }
});

await test("GitHub filename discovery preserves access and rate-limit errors without alias fallback", async () => {
  for (const [failure, reason] of /** @type {const} */ ([
    [{ ...gitHubError(404, "Not Found"), code: 4 }, /GitHub query failed/],
    [gitHubError(403, "Resource not accessible by integration"), /Resource not accessible by integration/],
    [gitHubError(429, "Too Many Requests"), /GitHub secondary rate limit/],
  ])) {
    const result = await watch(["--commit", HEAD, "--workflow", "Deploy.YML", "--once"], (_program, argv) => {
      assert.equal(argv[1], `${ACTIONS}/workflows/Deploy.YML/runs?per_page=100&head_sha=${HEAD}`);
      return failure;
    });
    assert.equal(result.code, 7, result.stdout + result.stderr);
    assert.match(result.stdout, reason);
    assert.equal(result.calls.length, 1);
  }
});

await test("an unresolved short SHA requests the full SHA while a new full SHA can wait for registration", async () => {
  const abbreviated = await watch(["--commit", HEAD.slice(0, 7), "--once"], (_program, argv) => {
    assert.equal(argv[1], `${REPO_PATH}/commits/${HEAD.slice(0, 7)}`);
    return gitHubError(422, `No commit found for SHA: ${HEAD.slice(0, 7)}`);
  });
  assert.equal(abbreviated.code, 7, abbreviated.stdout + abbreviated.stderr);
  assert.match(abbreviated.stdout, /UNKNOWN:.*pass the full commit SHA/);
  assert.equal(abbreviated.calls.length, 1);

  const full = await watch(["--commit", HEAD, "--once"], (_program, argv) => {
    assert.equal(argv[1], `${ACTIONS}/runs?per_page=100&head_sha=${HEAD}`);
    return gitHubJson({ workflow_runs: [] });
  });
  assert.equal(full.code, 8, full.stdout + full.stderr);
  assert.match(full.stdout, /PENDING: waiting for workflow run/);
});

await test("a matched GitHub run cannot pass if the fetched run's ID or commit changes", async () => {
  for (const mismatched of [workflow(201), workflow(200, { head_sha: OLD })]) {
    for (const flags of [["--timeout", "5"], ["--once"]]) {
      const result = await watch(["--commit", HEAD, ...flags], (_program, argv) => {
        switch (argv[1] ?? "") {
          case `${ACTIONS}/runs?per_page=100&head_sha=${HEAD}`:
            return gitHubJson({ workflow_runs: [workflow(200)] });
          case `${ACTIONS}/runs/200`:
            return gitHubJson(mismatched);
          case `${ACTIONS}/runs/200/jobs?per_page=100`:
            return gitHubJson({ jobs: [] });
          default:
            assert.fail(`unexpected GitHub request: ${argv.join(" ")}`);
        }
      });
      assert.equal(result.code, 7, result.stdout + result.stderr);
      assert.match(result.stdout, /UNKNOWN:.*different run or commit/);
    }
  }
});

await test("discovery query errors identify the configured GitHub CLI", async () => {
  const result = await watch(["--branch", "main", "--once"], () => ({
    code: 1,
    stderr: "gh: Server unavailable (HTTP 500)",
    stdout: "HTTP/2.0 500 Internal Server Error\r\n\r\n{}\n",
  }));
  assert.equal(result.code, 7, result.stdout + result.stderr);
  assert.match(result.stdout, /UNKNOWN: GitHub query failed/);
  assert.match(result.stdout, /^github cli: gh \(WATCH_PR_GH\)$/m);
});

await test("a not-yet-registered branch run is pending with --once or times out without fabricating an ID", async () => {
  for (const [flags, expected] of /** @type {const} */ ([
    [["--once"], /PENDING: waiting for workflow run on branch main/],
    [["--timeout", "20"], /TIMEOUT: timed out after 20 s; waiting for workflow run on branch main/],
  ])) {
    const result = await watch(["--branch", "main", ...flags], (program, argv) => {
      assert.equal(program, "gh");
      assert.equal(argv[1], `${ACTIONS}/runs?per_page=100&branch=main`);
      return gitHubJson({ workflow_runs: [] });
    });
    assert.equal(result.code, 8, result.stdout + result.stderr);
    assert.match(result.stdout, expected);
    assert.doesNotMatch(result.stdout, /\/actions\/runs\/\d/);
    assert.equal(result.calls.length, flags[0] === "--once" ? 1 : 2);
  }
});

await test("Depot discovery resolves a branch, filters the workflow list, and watches only the matched workflow", async () => {
  let lists = 0;
  const result = await watch(
    ["--branch", " release/train ", "--workflow", " workflows/deploy.yml ", "--org", " team ", "--event", " push "],
    (program, argv) => {
      if (program === "gh") {
        assert.equal(argv[1], `repos/${REPO}/branches/release/train`);
        return gitHubJson({ commit: { sha: HEAD } });
      }
      assert.equal(program, "depot");
      if (argv[2] === "list") {
        assert.deepEqual(argv, [
          "ci",
          "workflow",
          "list",
          "-n",
          "200",
          "--repo",
          REPO,
          "--sha",
          HEAD,
          "--trigger",
          "push",
          "--org",
          "team",
          "--output",
          "json",
        ]);
        lists += 1;
        return json(
          lists === 1
            ? []
            : [
                ...Array.from({ length: 25 }, (_, index) => ({
                  workflow_id: `other-${index}`,
                  name: "Test",
                  workflow_path: ".depot/workflows/test.yml",
                })),
                { workflow_id: "deploy", name: "Deploy to prod", workflow_path: ".depot/workflows/deploy.yml" },
              ],
        );
      }
      if (argv[2] === "show") {
        assert.equal(argv[3], "deploy");
        return json({
          run: { run_id: "run-123", repo: `gh/${REPO}`, head_sha: HEAD },
          workflow: { workflow_id: "deploy" },
        });
      }
      assert.equal(argv[1], "status");
      assert.equal(argv[2], "run-123");
      return json({
        run_id: "run-123",
        status: "running",
        workflows: [
          { workflow_id: "unrelated", name: "Test", status: "running", jobs: [] },
          { workflow_id: "deploy", name: "Deploy to prod", status: "finished", jobs: [] },
        ],
      });
    },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /waiting for workflow run on branch release\/train/);
  assert.match(result.stdout, /matched Deploy to prod \(workflow deploy\)/);
  assert.match(result.stdout, /PASSED\nrun: https:\/\/depot\.dev\/orgs\/team\/workflows\/deploy/);
  assert.equal(lists, 2);
  assert.equal(result.calls.filter(({ argv }) => argv[2] === "show").length, 1);
});

await test("Depot discovery rejects mismatched, invalid, or missing repository or commit on workflow show", async (t) => {
  const samePrefix = `${HEAD.slice(0, 7)}${OLD.slice(7)}`;
  const cases = /** @type {const} */ ([
    ["changed repository", HEAD, { repo: "other/app", head_sha: HEAD }, /different repository/],
    ["non-GitHub repository", HEAD, { repo: `et/${REPO}`, head_sha: HEAD }, /different repository/],
    ["empty repository", HEAD, { repo: "", head_sha: HEAD }, /different repository/],
    ["missing repository", HEAD, { head_sha: HEAD }, /different repository/],
    ["changed head_sha", HEAD, { repo: REPO, head_sha: OLD }, /different commit/],
    ["invalid head_sha string", HEAD, { repo: REPO, head_sha: "not-a-sha", sha: HEAD }, /different commit/],
    ["invalid head_sha type", HEAD, { repo: REPO, head_sha: 123, sha: HEAD }, /different commit/],
    ["truncated head_sha", HEAD.slice(0, 7), { repo: REPO, head_sha: HEAD.slice(0, 7) }, /different commit/],
    ["missing SHAs", HEAD, { repo: REPO }, /different commit/],
    ["empty SHAs", HEAD, { repo: REPO, head_sha: "", sha: "" }, /different commit/],
    [
      "pull_request without head_sha",
      HEAD,
      { repo: REPO, trigger: "pull_request", head_sha: "", sha: HEAD },
      /different commit/,
    ],
    [
      "pull_request_target base sha fallback",
      HEAD,
      { repo: REPO, trigger: "pull_request_target", head_sha: OLD, sha: HEAD },
      /different commit/,
    ],
    ["short prefix swapped on show", HEAD.slice(0, 7), { repo: REPO, head_sha: samePrefix }, /different commit/],
  ]);
  for (const [label, requestedCommit, showRun, pattern] of cases) {
    await t.test(label, async () => {
      for (const flags of [["--timeout", "5"], ["--once"]]) {
        const result = await watch(
          ["--org", "team", "--commit", requestedCommit, "--workflow", "deploy.yml", ...flags],
          (program, argv) => {
            assert.equal(program, "depot");
            if (argv[2] === "list") {
              return json([
                {
                  workflow_id: "deploy",
                  name: "Deploy",
                  workflow_path: ".depot/workflows/deploy.yml",
                  repo: REPO,
                  trigger: "push",
                  sha: HEAD,
                  head_sha: HEAD,
                },
              ]);
            }
            if (argv[2] === "show") {
              return json({
                run: { run_id: "run-123", ...showRun },
                workflow: { workflow_id: "deploy" },
              });
            }
            assert.fail(`status must not be queried for unverified Depot run: ${argv.join(" ")}`);
          },
        );
        assert.equal(result.code, 7, result.stdout + result.stderr);
        assert.match(result.stdout, /^UNKNOWN:/m);
        assert.match(result.stdout, pattern);
        assert.equal(result.calls.filter(({ argv }) => argv[2] === "show").length, 1);
      }
    });
  }
});

await test("Depot discovery accepts supported repo formats, push/PR SHA shapes, and unambiguous prefixes", async (t) => {
  const mergeSha = "9999999999999999999999999999999999999999";
  for (const [label, requestedCommit, listFields, showFields] of /** @type {const} */ ([
    [
      "owner/repo push with head_sha and sha",
      HEAD,
      { repo: REPO, trigger: "push", sha: HEAD, head_sha: HEAD },
      { repo: REPO, trigger: "push", sha: HEAD, head_sha: HEAD },
    ],
    [
      "case-insensitive repo and uppercase SHA",
      HEAD,
      { repo: REPO.toUpperCase(), trigger: "push", sha: HEAD.toUpperCase(), head_sha: HEAD.toUpperCase() },
      { repo: REPO.toUpperCase(), trigger: "push", sha: HEAD.toUpperCase(), head_sha: HEAD.toUpperCase() },
    ],
    [
      "gh/ prefixed repo",
      HEAD,
      { repo: `gh/${REPO}`, trigger: "push", sha: HEAD, head_sha: HEAD },
      { repo: `gh/${REPO}`, trigger: "push", sha: HEAD, head_sha: HEAD },
    ],
    [
      "push with empty head_sha falls back to execution sha",
      HEAD,
      { repo: REPO, trigger: "push", sha: HEAD, head_sha: "" },
      { repo: REPO, trigger: "push", sha: HEAD, head_sha: "" },
    ],
    [
      "pull_request with distinct merge sha matches head_sha",
      HEAD,
      { repo: REPO, trigger: "pull_request", sha: mergeSha, head_sha: HEAD },
      { repo: REPO, trigger: "pull_request", sha: mergeSha, head_sha: HEAD },
    ],
    [
      "unambiguous short prefix",
      HEAD.slice(0, 7),
      { repo: REPO, trigger: "push", sha: HEAD, head_sha: HEAD },
      { repo: REPO, trigger: "push", sha: HEAD, head_sha: HEAD },
    ],
  ])) {
    await t.test(label, async () => {
      const result = await watch(
        ["--org", "team", "--commit", requestedCommit, "--workflow", "deploy.yml", "--once"],
        (program, argv) => {
          assert.equal(program, "depot");
          if (argv[2] === "list") {
            return json([
              {
                workflow_id: "deploy",
                name: "Deploy",
                workflow_path: ".depot/workflows/deploy.yml",
                ...listFields,
              },
            ]);
          }
          if (argv[2] === "show") {
            return json({
              run: { run_id: "run-123", ...showFields },
              workflow: { workflow_id: "deploy" },
            });
          }
          assert.deepEqual(argv.slice(0, 3), ["ci", "status", "run-123"]);
          return json({
            run_id: "run-123",
            status: "finished",
            workflows: [{ workflow_id: "deploy", name: "Deploy", status: "finished", jobs: [] }],
          });
        },
      );
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /^PASSED\nrun: https:\/\/depot\.dev\/orgs\/team\/workflows\/deploy$/m);
    });
  }
});

await test("Depot discovery filters mismatched list rows and fails closed on ambiguous short SHAs", async () => {
  const samePrefix = `${HEAD.slice(0, 7)}${OLD.slice(7)}`;
  const filtered = await watch(
    ["--org", "team", "--commit", HEAD, "--workflow", "deploy.yml", "--once"],
    (program, argv) => {
      assert.equal(program, "depot");
      if (argv[2] === "list") {
        return json([
          {
            workflow_id: "wrong-repo",
            name: "Deploy",
            workflow_path: ".depot/workflows/deploy.yml",
            repo: "other/app",
            head_sha: HEAD,
            created_at: "2026-12-30T15:00:00Z",
          },
          {
            workflow_id: "wrong-sha",
            name: "Deploy",
            workflow_path: ".depot/workflows/deploy.yml",
            repo: REPO,
            trigger: "pull_request_target",
            sha: HEAD,
            head_sha: OLD,
            created_at: "2026-12-30T14:00:00Z",
          },
          {
            workflow_id: "real-deploy",
            name: "Deploy",
            workflow_path: ".depot/workflows/deploy.yml",
            repo: REPO,
            trigger: "push",
            sha: HEAD,
            head_sha: HEAD,
            created_at: "2026-12-30T13:00:00Z",
          },
        ]);
      }
      if (argv[2] === "show") {
        assert.equal(argv[3], "real-deploy");
        return json({
          run: { run_id: "run-123", repo: REPO, trigger: "push", sha: HEAD, head_sha: HEAD },
          workflow: { workflow_id: "real-deploy" },
        });
      }
      assert.deepEqual(argv.slice(0, 3), ["ci", "status", "run-123"]);
      return json({
        run_id: "run-123",
        status: "finished",
        workflows: [{ workflow_id: "real-deploy", name: "Deploy", status: "finished", jobs: [] }],
      });
    },
  );
  assert.equal(filtered.code, 0, filtered.stdout + filtered.stderr);
  assert.match(filtered.stdout, /^PASSED\nrun: https:\/\/depot\.dev\/orgs\/team\/workflows\/real-deploy$/m);

  const ambiguous = await watch(["--org", "team", "--commit", HEAD.slice(0, 7), "--once"], (program, argv) => {
    assert.equal(program, "depot");
    assert.equal(argv[2], "list");
    return json([
      { workflow_id: "wf-1", name: "Deploy", workflow_path: ".depot/workflows/deploy.yml", repo: REPO, head_sha: HEAD },
      {
        workflow_id: "wf-2",
        name: "Deploy",
        workflow_path: ".depot/workflows/deploy.yml",
        repo: REPO,
        head_sha: samePrefix,
      },
    ]);
  });
  assert.equal(ambiguous.code, 7, ambiguous.stdout + ambiguous.stderr);
  assert.match(ambiguous.stdout, /UNKNOWN: Depot matched multiple commits.*pass the full commit SHA/);

  const mixedPrefix = await watch(
    ["--org", "team", "--commit", HEAD.slice(0, 7), "--workflow", "deploy.yml", "--once"],
    (program, argv) => {
      assert.equal(program, "depot");
      if (argv[2] === "list") {
        return json([
          {
            workflow_id: "test-wf",
            name: "Test",
            workflow_path: ".depot/workflows/test.yml",
            repo: REPO,
            head_sha: HEAD,
          },
          { workflow_id: "deploy", name: "Deploy", workflow_path: ".depot/workflows/deploy.yml", repo: REPO },
        ]);
      }
      if (argv[2] === "show") {
        assert.equal(argv[3], "deploy");
        return json({
          run: { run_id: "run-123", repo: REPO, head_sha: samePrefix },
          workflow: { workflow_id: "deploy" },
        });
      }
      assert.fail(`status must not be queried for conflicting short prefix commit: ${argv.join(" ")}`);
    },
  );
  assert.equal(mixedPrefix.code, 7, mixedPrefix.stdout + mixedPrefix.stderr);
  assert.match(mixedPrefix.stdout, /UNKNOWN:.*different commit/);
});

await test("Depot watches prefer a nonempty head SHA and otherwise report a nonempty execution SHA", async (t) => {
  for (const [label, fields, commit] of /** @type {const} */ ([
    ["empty head", { head_sha: "", sha: HEAD }, HEAD],
    ["null head", { head_sha: null, sha: HEAD }, HEAD],
    ["non-string head", { head_sha: ["not a commit"], sha: HEAD }, HEAD],
    ["absent SHAs", {}, "unknown"],
    ["invalid SHAs", { head_sha: 123, sha: { not: "a commit" } }, "unknown"],
    ["head and execution commits", { head_sha: OLD, sha: HEAD }, OLD],
  ])) {
    await t.test(label, async () => {
      const url = "https://depot.dev/orgs/team/workflows/deploy";
      const result = await watch([url, "--once"], (program, argv) => {
        assert.equal(program, "depot");
        if (argv[1] === "workflow" && argv[2] === "show") {
          assert.equal(argv[3], "deploy");
          return json({
            run: { run_id: "run-123", repo: `gh/${REPO}`, ...fields },
            workflow: { workflow_id: "deploy" },
          });
        }
        assert.deepEqual(argv.slice(0, 3), ["ci", "status", "run-123"]);
        return json({
          run_id: "run-123",
          status: "finished",
          workflows: [{ workflow_id: "deploy", name: "Deploy", status: "finished", jobs: [] }],
        });
      });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.ok(result.stdout.split("\n").includes(`commit: ${commit}`), result.stdout);
    });
  }
});

await test("a Depot commit selector needs no GitHub authentication or branch lookup", async () => {
  const result = await watch(["--org", "team", "--commit", OLD, "--once"], (program, argv) => {
    assert.equal(program, "depot");
    assert.deepEqual(argv, [
      "ci",
      "workflow",
      "list",
      "-n",
      "200",
      "--repo",
      REPO,
      "--sha",
      OLD,
      "--org",
      "team",
      "--output",
      "json",
    ]);
    return json([]);
  });
  assert.equal(result.code, 8, result.stdout + result.stderr);
  assert.equal(result.calls.length, 1);
});

await test("Depot only sends --name for display names, leaving YAML selectors for client-side matching", async () => {
  for (const [selector, nameFilter] of /** @type {const} */ ([
    ["deploy.YAML", []],
    ["Deploy Production", ["--name", "Deploy Production"]],
  ])) {
    const result = await watch(
      ["--org", "team", "--commit", OLD, "--workflow", selector, "--once"],
      (program, argv) => {
        assert.equal(program, "depot");
        assert.deepEqual(argv, [
          "ci",
          "workflow",
          "list",
          "-n",
          "200",
          "--repo",
          REPO,
          "--sha",
          OLD,
          ...nameFilter,
          "--org",
          "team",
          "--output",
          "json",
        ]);
        return json([]);
      },
    );
    assert.equal(result.code, 8, result.stdout + result.stderr);
  }
});

await test("Depot reports insufficient evidence when a filename does not match within its full result window", async () => {
  const result = await watch(
    ["--org", "team", "--commit", HEAD, "--workflow", "deploy.yml", "--once"],
    (program, argv) => {
      assert.equal(program, "depot");
      assert.deepEqual(argv.slice(0, 5), ["ci", "workflow", "list", "-n", "200"]);
      return json(Array.from({ length: 200 }, () => ({ workflow_path: ".depot/workflows/test.yml" })));
    },
  );
  assert.equal(result.code, 7, result.stdout + result.stderr);
  assert.match(result.stdout, /UNKNOWN:.*200 most recent results/);
});

await test("Depot discovery rejects a commit and a branch together before making any query", async () => {
  const result = await watch(["--org", "team", "--commit", HEAD, "--branch", "main", "--once"], () => json([]));
  assert.equal(result.code, 64, result.stdout + result.stderr);
  assert.match(result.stderr, /Depot discovery supports either --commit or --branch, not both/);
  assert.deepEqual(result.calls, []);
});

await test("workflow discovery rejects mixed selectors, invalid commits, empty selectors and Depot approval flags", async () => {
  for (const args of [
    ["123", "--branch", "main"],
    ["--run", "123", "--workflow", "Deploy"],
    ["123", "--event", "push"],
    ["123", "--commit", HEAD],
    ["123", "--org", "team"],
    ["--workflow", "Deploy"],
    ["--org", "team"],
    ["--commit", "nope"],
    ["--branch", ""],
    ["--branch", "main", "--workflow", "  "],
    ["--branch", "main", "--event", "  "],
    ["--branch", "main", "--org", "  "],
    ["--org", "team", "--branch", "main", "--stop-at-waiting"],
    ["--org", "team", "--branch", "main", "--wait-for-approval"],
  ]) {
    const result = await watch(args);
    assert.equal(result.code, 64, result.stderr);
    assert.deepEqual(result.calls, []);
  }
});

const DEPLOYMENTS = `${REPO_PATH}/deployments?per_page=100&sha=${HEAD}&environment=production`;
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

await test("deployment proof never checks workflows and ignores previews or deployments for another commit", async () => {
  for (const [flags, resultLabel] of /** @type {const} */ ([
    [["--once"], /^PENDING: waiting for deployment to production on abe04d4/m],
    [["--timeout", "20"], /^TIMEOUT: timed out after 20 s; waiting for deployment to production on abe04d4/m],
  ])) {
    const result = await watch([...DEPLOY_ARGS, ...flags], (program, argv) => {
      assert.equal(program, "gh");
      assert.equal(argv[1], DEPLOYMENTS);
      assert.ok(argv.includes("--paginate"));
      return gitHubJson([deployment(20, { sha: OLD }), deployment(21, { environment: "preview" })]);
    });
    assert.equal(result.code, 8, result.stdout + result.stderr);
    assert.match(result.stdout, resultLabel);
  }
});

await test("deployment evidence matches GitHub environment names case-insensitively", async (t) => {
  for (const [requested, reportedStatus] of /** @type {const} */ ([
    ["PrOdUcTiOn", "production"],
    ["production", "PRODUCTION"],
  ])) {
    await t.test(`request ${requested}, status ${reportedStatus}`, async () => {
      const result = await watch(["--commit", HEAD, "--environment", requested, "--once"], (_program, argv) => {
        if (argv[1] === `${REPO_PATH}/deployments?per_page=100&sha=${HEAD}&environment=${requested}`) {
          return gitHubJson([deployment(12)]);
        }
        assert.equal(argv[1], `${REPO_PATH}/deployments/12/statuses?per_page=100`);
        return gitHubJson([status(23, "success", { environment: reportedStatus })]);
      });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /^deployment: 12 \(success\)\ndeployment status: 23$/m);
    });
  }
});

await test("deployment proof follows registration and pending statuses until the latest deployment succeeds", async () => {
  let lists = 0;
  let statuses = 0;
  const result = await watch(["--commit", "ABE04D4", "--environment", "production"], (program, argv) => {
    assert.equal(program, "gh");
    switch (argv[1] ?? "") {
      case `${REPO_PATH}/commits/abe04d4`:
        return gitHubJson({ sha: HEAD });
      case DEPLOYMENTS:
        lists += 1;
        return lists === 1
          ? gitHubJson([])
          : {
              stdout: [
                gitHubJson([deployment(11, { created_at: "2026-12-30T11:00:00Z" })]).stdout,
                gitHubJson([deployment(12, { production_environment: false })]).stdout,
              ].join(""),
            };
      case `${REPO_PATH}/deployments/12/statuses?per_page=100`:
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
      default:
        assert.fail(`unexpected GitHub request: ${argv.join(" ")}`);
    }
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(
    result.stdout,
    new RegExp(`^PASSED\\nrepository: ${REPO}\\ncommit: ${HEAD}\\nenvironment: production`, "m"),
  );
  assert.match(result.stdout, /^deployment: 12 \(success\)\ndeployment status: 23$/m);
  assert.equal(statuses, 4);
  assert.equal(result.calls.filter(({ argv }) => argv[1] === `${REPO_PATH}/commits/abe04d4`).length, 1);
});

await test("the latest deployment status overrides older successes, including when inactive or skipped", async () => {
  for (const [state, code, verdict] of /** @type {const} */ ([
    ["pending", 8, "PENDING"],
    ["error", 4, "FAILED"],
    ["failure", 4, "FAILED"],
    ["inactive", 4, "FAILED"],
    ["skipped", 4, "FAILED"],
  ])) {
    const result = await watch([...DEPLOY_ARGS, "--once"], (_program, argv) => {
      if (argv[1] === DEPLOYMENTS) {
        // Two deployments registered in the same second. Higher ID wins.
        return gitHubJson([deployment(11), deployment(12)]);
      }
      assert.equal(argv[1], `${REPO_PATH}/deployments/12/statuses?per_page=100`);
      return gitHubJson([status(22, "success"), status(23, state)]);
    });
    assert.equal(result.code, code, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`^${verdict}:`, "m"));
    assert.ok(result.stdout.includes(`deployment: 12 (${state})`));
  }
});

await test("deployment proof rejects mismatched status identity even when an older status succeeded", async () => {
  for (const [fields, reason] of /** @type {const} */ ([
    [{ environment: "preview" }, /latest status .* does not target production/],
    [{ deployment_url: `https://api.github.com/${REPO_PATH}/deployments/11` }, /status for a different deployment/],
    [
      { deployment_url: "https://api.github.com/repos/acme/another/deployments/12" },
      /status for a different deployment/,
    ],
  ])) {
    for (const flags of [["--timeout", "5"], ["--once"]]) {
      const result = await watch([...DEPLOY_ARGS, ...flags], (_program, argv) => {
        if (argv[1] === DEPLOYMENTS) {
          return gitHubJson([deployment(12)]);
        }
        assert.equal(argv[1], `${REPO_PATH}/deployments/12/statuses?per_page=100`);
        return gitHubJson([status(22, "success"), status(23, "success", fields)]);
      });
      assert.equal(result.code, 7, result.stdout + result.stderr);
      assert.match(result.stdout, reason);
    }
  }
});

await test("a deployment query failure is unknown rather than pending or passed", async () => {
  const result = await watch([...DEPLOY_ARGS, "--once"], (_program, argv) => {
    if (argv[1] === DEPLOYMENTS) {
      return gitHubJson([deployment(12)]);
    }
    assert.equal(argv[1], `${REPO_PATH}/deployments/12/statuses?per_page=100`);
    return gitHubError(403, "Resource not accessible by integration");
  });
  assert.equal(result.code, 7, result.stdout + result.stderr);
  assert.match(result.stdout, /^UNKNOWN: GitHub query failed:.*Resource not accessible by integration/m);
});

await test("deployment mode requires a commit and rejects all run-only selectors before querying", async () => {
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
