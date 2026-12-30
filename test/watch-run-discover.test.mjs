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
const ACTIONS = `repos/${REPO}/actions`;

/** @import {MockCliHandler, MockCliResult} from "../test-support/watch-pr-harness.mjs" */

/** @param {unknown} value @returns {MockCliResult} */
function gitHubJson(value) {
  return { stdout: `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(value)}\n` };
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
    if (argv[1]?.startsWith(`${ACTIONS}/runs?`) === true) {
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
                workflow(105, { path: ".github/workflows/other.yml", created_at: "2026-12-30T14:00:00Z" }),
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

await test("GitHub discovery filters short SHAs locally and matches workflow display names case-insensitively", async () => {
  const result = await watch(["--commit", "ABE04D4", "--workflow", "dEpLoY", "--once"], (program, argv) => {
    assert.equal(program, "gh");
    switch (argv[1] ?? "") {
      case `${ACTIONS}/runs?per_page=100`:
        return gitHubJson({
          workflow_runs: [workflow(200, { head_sha: OLD }), workflow(199, { name: "Deploy Preview" }), workflow(198)],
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

await test("GitHub discovery searches beyond the first 100 results when no earlier workflow matches", async () => {
  const result = await watch(["--commit", "abe04d4", "--workflow", "deploy.yml", "--once"], (program, argv) => {
    assert.equal(program, "gh");
    switch (argv[1] ?? "") {
      case `${ACTIONS}/runs?per_page=100`:
        return gitHubJson({
          total_count: 101,
          workflow_runs: Array.from({ length: 100 }, (_, index) => workflow(300 - index, { head_sha: OLD })),
        });
      case `${ACTIONS}/runs?per_page=100&page=2`:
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
          "20",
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
                { workflow_id: "wrong", name: "Test", workflow_path: ".depot/workflows/test.yml" },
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

await test("a Depot commit selector needs no GitHub authentication or branch lookup", async () => {
  const result = await watch(["--org", "team", "--commit", OLD, "--once"], (program, argv) => {
    assert.equal(program, "depot");
    assert.deepEqual(argv, [
      "ci",
      "workflow",
      "list",
      "-n",
      "20",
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
          "20",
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
