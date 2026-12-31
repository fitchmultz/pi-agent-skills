import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { HEAD, OLD, REPO, gitHubJson, json, watch } from "./fixtures/watch-run-discover.mjs";

const SAME_PREFIX = `${HEAD.slice(0, 7)}${OLD.slice(7)}`;

/** @param {string} id @param {Readonly<Record<string, unknown>>} [overrides] */
function depotWorkflow(id, overrides = {}) {
  return {
    workflow_id: id,
    name: "Deploy",
    workflow_path: ".depot/workflows/deploy.yml",
    status: "finished",
    jobs: [],
    ...overrides,
  };
}

/** @param {string} workflowId @param {Readonly<Record<string, unknown>>} [runFields] */
function depotShow(workflowId, runFields = {}) {
  return { run: { run_id: "run-123", ...runFields }, workflow: { workflow_id: workflowId } };
}

/** @param {readonly string[]} argv */
function depotListFlags(argv) {
  assert.deepEqual(argv.slice(0, 3), ["ci", "workflow", "list"]);
  /** @type {Record<string, string>} */
  const flags = {};
  for (let index = 3; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    assert.ok(
      flag !== undefined && flag.startsWith("-") && value !== undefined,
      `unexpected depot argv: ${argv.join(" ")}`,
    );
    flags[flag] = value;
  }
  return flags;
}

/**
 * @param {{
 *   list?: (argv: readonly string[]) => unknown,
 *   show?: (workflowId: string) => unknown,
 *   status?: (runId: string) => unknown,
 * }} handlers
 */
function depotResponder({ list, show, status }) {
  return (/** @type {string} */ program, /** @type {readonly string[]} */ argv) => {
    assert.equal(program, "depot");
    if (argv[1] === "workflow" && argv[2] === "list") {
      assert.ok(list !== undefined, `unexpected depot list: ${argv.join(" ")}`);
      return json(list(argv));
    }
    if (argv[1] === "workflow" && argv[2] === "show") {
      assert.ok(show !== undefined && argv[3] !== undefined, `unexpected depot show: ${argv.join(" ")}`);
      return json(show(argv[3]));
    }
    if (argv[1] === "status") {
      assert.ok(status !== undefined && argv[2] !== undefined, `status must not be queried: ${argv.join(" ")}`);
      return json(status(argv[2]));
    }
    assert.fail(`unexpected Depot request: ${argv.join(" ")}`);
  };
}

nodeTest(
  "Depot discovery resolves a branch, filters the workflow list, and watches only the matched workflow",
  async () => {
    let lists = 0;
    const respondDepot = depotResponder({
      list(argv) {
        assert.deepEqual(depotListFlags(argv), {
          "-n": "200",
          "--repo": REPO,
          "--sha": HEAD,
          "--trigger": "push",
          "--org": "team",
          "--output": "json",
        });
        lists += 1;
        return lists === 1
          ? []
          : [
              ...Array.from({ length: 25 }, (_, i) => ({
                workflow_id: `other-${i}`,
                name: "Test",
                workflow_path: ".depot/workflows/test.yml",
              })),
              { workflow_id: "deploy", name: "Deploy to prod", workflow_path: ".depot/workflows/deploy.yml" },
            ];
      },
      show(workflowId) {
        assert.equal(workflowId, "deploy");
        return depotShow("deploy", { repo: `gh/${REPO}`, head_sha: HEAD });
      },
      status(runId) {
        assert.equal(runId, "run-123");
        return {
          run_id: "run-123",
          status: "running",
          workflows: [
            { workflow_id: "unrelated", name: "Test", status: "running", jobs: [] },
            { workflow_id: "deploy", name: "Deploy to prod", status: "finished", jobs: [] },
          ],
        };
      },
    });
    const result = await watch(
      ["--branch", " release/train ", "--workflow", " workflows/deploy.yml ", "--org", " team ", "--event", " push "],
      (program, argv) => {
        if (program === "gh") {
          assert.equal(argv[1], `repos/${REPO}/branches/release/train`);
          return gitHubJson({ commit: { sha: HEAD } });
        }
        return respondDepot(program, argv);
      },
    );
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /waiting for workflow run on branch release\/train/);
    assert.match(result.stdout, /matched Deploy to prod \(workflow deploy\)/);
    assert.match(result.stdout, /^PASSED$/m);
    assert.ok(result.stdout.includes("run: https://depot.dev/orgs/team/workflows/deploy"), result.stdout);
    assert.equal(lists, 2);
    assert.equal(result.calls.filter(({ argv }) => argv[2] === "show").length, 1);
  },
);

nodeTest("Depot workflow discovery prefers files over display aliases", async () => {
  const cases = /** @type {const} */ ([
    [".depot/workflows/deploy.yml", false, null],
    [".depot/workflows/deploy.yml", true, "201"],
    ["workflows/deploy.yml", true, "201"],
    [".github/workflows/deploy.yml", true, null],
    ["deploy.yml", false, "200"],
    ["deploy.yml", true, "201"],
    ["Release/Train.yml", true, "200"],
    ["deploy@prod.yml", true, "201", "deploy@prod.yml"],
    [".depot/workflows/deploy.yml", true, null, "deploy.yml@stage.yml"],
    [".depot/workflows/deploy.yml@stage.yml", true, "201", "deploy.yml@stage.yml"],
  ]);
  for (const [selector, includeFile, expectedId, filename = "deploy.yml"] of cases) {
    const label = `${selector} (${includeFile ? filename : "alias only"})`;
    const workflows = [
      depotWorkflow("200", {
        name: selector,
        workflow_path: ".depot/workflows/preview.yml",
        created_at: "2026-12-30T14:00:00Z",
      }),
      ...(includeFile
        ? [depotWorkflow("201", { workflow_path: `.depot/workflows/${filename}`, created_at: "2026-12-30T13:00:00Z" })]
        : []),
    ];
    const result = await watch(
      ["--commit", HEAD, "--workflow", selector, "--once", "--org", "team"],
      depotResponder({
        list(argv) {
          assert.equal(depotListFlags(argv)["--name"], undefined, label);
          return workflows;
        },
        show: (id) => ({
          run: { run_id: "run-123", repo: `gh/${REPO}`, head_sha: HEAD },
          workflow: workflows.find((entry) => entry.workflow_id === id),
        }),
        status: () => ({ run_id: "run-123", status: "finished", workflows }),
      }),
    );
    assert.equal(result.code, expectedId === null ? 8 : 0, `${label}: ${result.stdout}${result.stderr}`);
    if (expectedId === null) {
      assert.match(result.stdout, /^PENDING: waiting for workflow run /m, label);
    } else {
      assert.match(result.stdout, /^PASSED$/m, label);
      assert.ok(result.stdout.includes(`run: https://depot.dev/orgs/team/workflows/${expectedId}`), label);
    }
  }
});

nodeTest("Depot discovery rejects mismatched, invalid, or missing repository or commit on workflow show", async () => {
  const cases = /** @type {const} */ ([
    ["changed repository", HEAD, { repo: "other/app", head_sha: HEAD }, /different repository/, false],
    ["non-GitHub repository", HEAD, { repo: `et/${REPO}`, head_sha: HEAD }, /different repository/, false],
    ["empty repository", HEAD, { repo: "", head_sha: HEAD }, /different repository/, false],
    ["missing repository", HEAD, { head_sha: HEAD }, /different repository/, false],
    ["changed head_sha", HEAD, { repo: REPO, head_sha: OLD }, /different commit/, true],
    ["invalid head_sha string", HEAD, { repo: REPO, head_sha: "not-a-sha", sha: HEAD }, /different commit/, false],
    ["invalid head_sha type", HEAD, { repo: REPO, head_sha: 123, sha: HEAD }, /different commit/, false],
    ["truncated head_sha", HEAD.slice(0, 7), { repo: REPO, head_sha: HEAD.slice(0, 7) }, /different commit/, false],
    ["missing SHAs", HEAD, { repo: REPO }, /different commit/, false],
    ["empty SHAs", HEAD, { repo: REPO, head_sha: "", sha: "" }, /different commit/, false],
    [
      "pull_request without head_sha",
      HEAD,
      { repo: REPO, trigger: "pull_request", head_sha: "", sha: HEAD },
      /different commit/,
      false,
    ],
    [
      "pull_request_target base sha fallback",
      HEAD,
      { repo: REPO, trigger: "pull_request_target", head_sha: OLD, sha: HEAD },
      /different commit/,
      false,
    ],
    [
      "short prefix swapped on show",
      HEAD.slice(0, 7),
      { repo: REPO, head_sha: SAME_PREFIX },
      /different commit/,
      false,
    ],
  ]);
  for (const [label, requestedCommit, showRun, pattern, checkBothModes] of cases) {
    for (const flags of checkBothModes ? [["--timeout", "5"], ["--once"]] : [["--once"]]) {
      const result = await watch(
        ["--org", "team", "--commit", requestedCommit, "--workflow", "deploy.yml", ...flags],
        depotResponder({
          list: () => [depotWorkflow("deploy", { repo: REPO, trigger: "push", sha: HEAD, head_sha: HEAD })],
          show: () => depotShow("deploy", showRun),
        }),
      );
      assert.equal(result.code, 7, `${label}: ${result.stdout}${result.stderr}`);
      assert.match(result.stdout, /^UNKNOWN:/m, label);
      assert.match(result.stdout, pattern, label);
      assert.equal(result.calls.filter(({ argv }) => argv[2] === "show").length, 1, label);
    }
  }
});

nodeTest("Depot discovery accepts supported repo formats, push/PR SHA shapes, and unambiguous prefixes", async () => {
  const mergeSha = "9999999999999999999999999999999999999999";
  for (const [label, requestedCommit, fields] of /** @type {const} */ ([
    ["owner/repo push", HEAD, { repo: REPO, trigger: "push", sha: HEAD, head_sha: HEAD }],
    [
      "case-insensitive repo and uppercase SHA",
      HEAD,
      { repo: REPO.toUpperCase(), trigger: "push", sha: HEAD.toUpperCase(), head_sha: HEAD.toUpperCase() },
    ],
    ["gh/ prefixed repo", HEAD, { repo: `gh/${REPO}`, trigger: "push", sha: HEAD, head_sha: HEAD }],
    ["push empty head_sha fallback", HEAD, { repo: REPO, trigger: "push", sha: HEAD, head_sha: "" }],
    ["pull_request distinct merge sha", HEAD, { repo: REPO, trigger: "pull_request", sha: mergeSha, head_sha: HEAD }],
    ["unambiguous short prefix", HEAD.slice(0, 7), { repo: REPO, trigger: "push", sha: HEAD, head_sha: HEAD }],
  ])) {
    const result = await watch(
      ["--org", "team", "--commit", requestedCommit, "--workflow", "deploy.yml", "--once"],
      depotResponder({
        list: () => [depotWorkflow("deploy", fields)],
        show: () => depotShow("deploy", fields),
        status: () => ({ run_id: "run-123", status: "finished", workflows: [depotWorkflow("deploy")] }),
      }),
    );
    assert.equal(result.code, 0, `${label}: ${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /^PASSED$/m, label);
    assert.ok(result.stdout.includes("run: https://depot.dev/orgs/team/workflows/deploy"), label);
  }
});

nodeTest("Depot discovery filters mismatched list rows and fails closed on ambiguous short SHAs", async () => {
  const filtered = await watch(
    ["--org", "team", "--commit", HEAD, "--workflow", "deploy.yml", "--once"],
    depotResponder({
      list: () => [
        depotWorkflow("wrong-repo", { repo: "other/app", head_sha: HEAD, created_at: "2026-12-30T15:00:00Z" }),
        depotWorkflow("wrong-sha", {
          repo: REPO,
          trigger: "pull_request_target",
          sha: HEAD,
          head_sha: OLD,
          created_at: "2026-12-30T14:00:00Z",
        }),
        depotWorkflow("real-deploy", {
          repo: REPO,
          trigger: "push",
          sha: HEAD,
          head_sha: HEAD,
          created_at: "2026-12-30T13:00:00Z",
        }),
      ],
      show(workflowId) {
        assert.equal(workflowId, "real-deploy");
        return depotShow("real-deploy", { repo: REPO, trigger: "push", sha: HEAD, head_sha: HEAD });
      },
      status: () => ({ run_id: "run-123", status: "finished", workflows: [depotWorkflow("real-deploy")] }),
    }),
  );
  assert.equal(filtered.code, 0, filtered.stdout + filtered.stderr);
  assert.ok(filtered.stdout.includes("run: https://depot.dev/orgs/team/workflows/real-deploy"), filtered.stdout);

  const ambiguous = await watch(
    ["--org", "team", "--commit", HEAD.slice(0, 7), "--once"],
    depotResponder({
      list: () => [
        depotWorkflow("wf-1", { repo: REPO, head_sha: HEAD }),
        depotWorkflow("wf-2", { repo: REPO, head_sha: SAME_PREFIX }),
      ],
    }),
  );
  assert.equal(ambiguous.code, 7, ambiguous.stdout + ambiguous.stderr);
  assert.match(ambiguous.stdout, /UNKNOWN: Depot matched multiple commits.*pass the full commit SHA/);

  const mixedPrefix = await watch(
    ["--org", "team", "--commit", HEAD.slice(0, 7), "--workflow", "deploy.yml", "--once"],
    depotResponder({
      list: () => [
        depotWorkflow("test-wf", {
          name: "Test",
          workflow_path: ".depot/workflows/test.yml",
          repo: REPO,
          head_sha: HEAD,
        }),
        depotWorkflow("deploy", { repo: REPO }),
      ],
      show: () => depotShow("deploy", { repo: REPO, head_sha: SAME_PREFIX }),
    }),
  );
  assert.equal(mixedPrefix.code, 7, mixedPrefix.stdout + mixedPrefix.stderr);
  assert.match(mixedPrefix.stdout, /UNKNOWN:.*different commit/);
});

nodeTest("Depot watches prefer a nonempty head SHA and otherwise report a nonempty execution SHA", async () => {
  for (const [label, fields, commit] of /** @type {const} */ ([
    ["empty head", { head_sha: "", sha: HEAD }, HEAD],
    ["null head", { head_sha: null, sha: HEAD }, HEAD],
    ["non-string head", { head_sha: ["not a commit"], sha: HEAD }, HEAD],
    ["absent SHAs", {}, "unknown"],
    ["invalid SHAs", { head_sha: 123, sha: { not: "a commit" } }, "unknown"],
    ["head and execution commits", { head_sha: OLD, sha: HEAD }, OLD],
  ])) {
    const result = await watch(
      ["https://depot.dev/orgs/team/workflows/deploy", "--once"],
      depotResponder({
        show: () => depotShow("deploy", { repo: `gh/${REPO}`, ...fields }),
        status: () => ({ run_id: "run-123", status: "finished", workflows: [depotWorkflow("deploy")] }),
      }),
    );
    assert.equal(result.code, 0, `${label}: ${result.stdout}${result.stderr}`);
    assert.ok(result.stdout.split("\n").includes(`commit: ${commit}`), `${label}: ${result.stdout}`);
  }
});

nodeTest("Depot commit discovery skips GitHub and passes --name only for display names", async () => {
  for (const [workflowArg, expectedName] of /** @type {const} */ ([
    [[], undefined],
    [["--workflow", "deploy.YAML"], undefined],
    [["--workflow", "Deploy Production"], "Deploy Production"],
  ])) {
    const result = await watch(
      ["--org", "team", "--commit", OLD, ...workflowArg, "--once"],
      depotResponder({
        list(argv) {
          assert.deepEqual(depotListFlags(argv), {
            "-n": "200",
            "--repo": REPO,
            "--sha": OLD,
            "--org": "team",
            "--output": "json",
            ...(expectedName === undefined ? {} : { "--name": expectedName }),
          });
          return [];
        },
      }),
    );
    assert.equal(result.code, 8, result.stdout + result.stderr);
    assert.equal(result.calls.length, 1);
  }
});

nodeTest(
  "Depot reports insufficient evidence when a filename does not match within its full result window",
  async () => {
    const result = await watch(
      ["--org", "team", "--commit", HEAD, "--workflow", "deploy.yml", "--once"],
      depotResponder({
        list(argv) {
          assert.equal(depotListFlags(argv)["-n"], "200");
          return Array.from({ length: 200 }, () => ({ workflow_path: ".depot/workflows/test.yml" }));
        },
      }),
    );
    assert.equal(result.code, 7, result.stdout + result.stderr);
    assert.match(result.stdout, /UNKNOWN:.*200 most recent results/);
  },
);

nodeTest(
  "Depot discovery rejects invalid selector combinations and GitHub-only approval flags before querying",
  async () => {
    for (const [args, pattern] of /** @type {const} */ ([
      [
        ["--org", "team", "--commit", HEAD, "--branch", "main", "--once"],
        /Depot discovery supports either --commit or --branch, not both/,
      ],
      [["123", "--org", "team"], /cannot be combined with --org/],
      [["--org", "team"], /pass --commit or --branch/],
      [["--branch", "main", "--org", "  "], /--org requires a non-empty value/],
      [["--org", "team", "--branch", "main", "--stop-at-waiting"], /GitHub Actions only/],
      [["--org", "team", "--branch", "main", "--wait-for-approval"], /GitHub Actions only/],
    ])) {
      const result = await watch(args);
      assert.equal(result.code, 64, result.stdout + result.stderr);
      assert.match(result.stderr, pattern);
      assert.deepEqual(result.calls, []);
    }
  },
);
