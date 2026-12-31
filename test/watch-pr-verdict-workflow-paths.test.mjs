import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { classifyWorkflow } from "../skills/watch-pr/scripts/triggers.mjs";
import {
  CI_SUITE,
  PI_WORKFLOWS,
  check,
  ciRun,
  defined,
  open,
  reviewersPassed,
  verdict,
  watch,
} from "../test-support/watch-pr-verdict-fixtures.mjs";
import { dispatchedCi, nextCiRun, siblingPr } from "./fixtures/watch-pr-verdict-workflows.mjs";

/** @import { Poll } from "../test-support/watch-pr-verdict-fixtures.mjs" */

nodeTest("an anchored paths-ignore list proves a skip only when every changed file is covered", async () => {
  const firmware = `on:
  pull_request:
    paths-ignore: &not-firmware
      - '**.md'
      - 'companion/**'
      - package.json
  push:
    paths-ignore: *not-firmware
`;
  const files = ["companion/native.test.ts", "package.json", "README.md", "docs/setup.md"];
  const state = {
    pullRequest: open({ changedFiles: files.length }),
    prFiles: files.map((filename) => ({ filename })),
    checkRuns: reviewersPassed(),
    workflows: { "firmware.yml": firmware, "ci.yml": "on:\n  pull_request:\n    types: [labeled]\n" },
    runs: [ciRun("pull_request")],
  };
  for (const run of [ciRun("pull_request", "success", []), ciRun("pull_request")]) {
    const covered = await watch([{ ...state, runs: [run] }]);
    assert.equal(covered.code, 0, covered.out);
  }
  // A label run on this PR cannot substitute for a firmware run. A source change
  // must keep waiting beyond the first poll, until the firmware run registers.
  const source = { ...state, pullRequest: open({ changedFiles: 1 }), prFiles: [{ filename: "src/main.c" }] };
  const pending = await watch([source]);
  assert.equal(pending.code, 5, pending.out);
  assert.match(pending.lines[0], /no run of 1 workflow \(firmware.yml\)/);
  const launched = { ...source, runs: [{ ...ciRun("pull_request"), path: ".github/workflows/firmware.yml" }] };
  const watched = await watch([source, source, launched], { args: ["--timeout", "180"] });
  assert.equal(watched.code, 0, watched.out);
  assert.equal(watched.calls.filter(({ argv }) => defined(argv[1]).includes("/pulls/418/files")).length, 1);

  for (const prFiles of [
    [],
    [{}],
    [{ filename: "README.md", status: "renamed" }],
    [{ filename: "README.md", previous_filename: "src/main.c" }],
  ]) {
    const result = await watch([{ ...source, prFiles }]);
    assert.equal(result.code, 9, result.out);
    assert.match(result.lines[0], /cannot tell whether firmware.yml was skipped/);
  }
  const plain = firmware.replace("&not-firmware", "");
  /** @param {string} text */
  const classify = (text, changedFiles = files) =>
    classifyWorkflow({ event: "pull_request", text }, "main", { changedFiles });
  assert.equal(classify(firmware), "never");
  assert.equal(classify(firmware, [...files, "src/main.c"]), "always");
  assert.equal(classify(plain, ["src/main.c"]), "always");
  assert.equal(
    classifyWorkflow({ event: "pull_request", text: plain }, "main", { changedFiles: null }),
    "undetermined",
  );
  assert.equal(classify(firmware.replace("**.md", "**.m?")), "undetermined");
  assert.equal(classify(firmware.replace("**.md", "**.m?"), ["package.json"]), "never");
  assert.equal(classify(firmware.replace("**.md", "!package.json"), ["package.json"]), "undetermined");
  assert.equal(classify(firmware.replace("&not-firmware", "*not-firmware")), "unreadable");
  assert.equal(classify("on:\n  pull_request:\n    paths-ignore: &empty\n"), "unreadable");
});

nodeTest(
  "a workflow with anchored paths and no run uses the complete PR diff to decide if it was skipped",
  async () => {
    const front = `on:
  pull_request:
    paths: &front-paths
      - 'src/**'
  push:
    paths: *front-paths
`;
    const state = {
      pullRequest: open({ changedFiles: 1 }),
      workflows: { "front.yml": front },
      checkRuns: reviewersPassed(),
      runs: [],
    };
    const skipped = await watch([{ ...state, prFiles: [{ filename: "README.md" }] }]);
    assert.equal(skipped.code, 0, skipped.out);
    const needed = await watch([{ ...state, prFiles: [{ filename: "src/app.ts" }] }]);
    assert.equal(needed.code, 5, needed.out);
    assert.match(needed.lines[0], /no run of 1 workflow \(front\.yml\)/);
    const partial = await watch([
      { ...state, pullRequest: open({ changedFiles: 2 }), prFiles: [{ filename: "README.md" }] },
    ]);
    assert.equal(partial.code, 9, partial.out);

    const workflow = { event: "pull_request", text: front };
    const rename = { changedFiles: ["README.md"], renamedFrom: new Map([["README.md", "src/app.ts"]]) };
    assert.equal(classifyWorkflow(workflow, "main", rename), "always");
    assert.equal(classifyWorkflow(workflow, "main", { ...rename, pathLimit: 0 }), "filtered");
    const alias = `on:
  push:
    paths: &front-paths
      - 'src/**'
  pull_request:
    paths: *front-paths
`;
    assert.equal(classifyWorkflow({ ...workflow, text: alias }, "main", rename), "unreadable");
    assert.equal(
      classifyWorkflow({ ...workflow, text: front.replace("'src/**'", "'src/[ab].ts'") }, "main", rename),
      "filtered",
    );
  },
);

nodeTest("a green PR run does not prove that a missing paths workflow was skipped", async () => {
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    workflows: {
      "ci.yml": "on: pull_request\n",
      "frontend.yml": "on:\n  pull_request:\n    paths: ['src/**']\n",
    },
    checkRuns: [...reviewersPassed(), check("build", "success", CI_SUITE)],
    runs: [ciRun("pull_request")],
  };
  const needed = await watch([{ ...state, prFiles: [{ filename: "src/button.tsx" }] }]);
  assert.equal(needed.code, 5, needed.out);
  assert.match(needed.lines[0], /no run of 1 workflow \(frontend\.yml\)/);
  const skipped = await watch([{ ...state, prFiles: [{ filename: "README.md" }] }]);
  assert.equal(skipped.lines[0], "READY", skipped.out);
  const unavailable = await watch([
    { ...state, fail: { endpoint: "/pulls/418/files", status: 404, stderr: "gh: HTTP 404: Not Found" } },
  ]);
  assert.ok(unavailable.calls.some(({ argv }) => defined(argv[1]).includes("/pulls/418/files")));
  assert.equal(unavailable.lines[0], "READY", unavailable.out);
});

nodeTest("a transient pullRequestFiles failure propagates instead of proving a path skip", async () => {
  const state = {
    pullRequest: open({ changedFiles: 1 }),
    workflows: { "front.yml": "on:\n  pull_request:\n    paths: ['src/**']\n" },
    checkRuns: reviewersPassed(),
    runs: [],
  };
  for (const status of [401, 502]) {
    const result = await watch(
      [
        {
          ...state,
          fail: {
            endpoint: "/pulls/418/files",
            status,
            body: { message: status === 401 ? "Bad credentials" : "Bad Gateway" },
            stderr: `gh: HTTP ${status}`,
          },
        },
      ],
      { args: ["--once"] },
    );
    assert.equal(result.code, 7, result.out);
    assert.match(result.lines[0], /^BLOCKED: GitHub query failed/);
    assert.equal(result.calls.filter(({ argv }) => defined(argv[1]).includes("/pulls/418/files")).length, 1);
  }
});

nodeTest("Actions limits count files, not names; an old rename path alone cannot require a run", async () => {
  /**
   * @param {number} count
   * @param {{filename: string, previous_filename: string}} change
   */
  const checkFileLimit = async (count, change, host = "github.com") => {
    const result = await watch([
      {
        pullRequest: open({ changedFiles: count, url: `https://${host}/fitchmultz/pi/pull/418` }),
        workflows: { "ci.yml": "on:\n  pull_request:\n    paths-ignore: ['docs/**']\n" },
        checkRuns: reviewersPassed(),
        prFiles: [...Array.from({ length: count - 1 }, (_, i) => ({ filename: `docs/${i}` })), change],
      },
    ]);
    return result.code;
  };
  const source = { filename: "src/new.c", previous_filename: "src/old.c" };
  const docs = { filename: "docs/new", previous_filename: "docs/old" };
  assert.equal(await checkFileLimit(3000, source), 5);
  assert.equal(await checkFileLimit(3001, source), 9);
  assert.equal(await checkFileLimit(300, source, "github.example.com"), 5);
  assert.equal(await checkFileLimit(301, source, "github.example.com"), 9);
  assert.equal(await checkFileLimit(301, docs, "github.example.com"), 0);
});

nodeTest("a sibling PR run cannot establish that path-filtered workflows were skipped", async () => {
  const state = dispatchedCi("success");
  const manual = ciRun("workflow_dispatch");
  const sibling = { ...nextCiRun(manual, "success", [siblingPr]), event: "pull_request" };
  const result = await watch([{ ...state, runs: [manual, sibling] }]);
  assert.equal(result.code, 9, result.out);
  assert.equal(
    result.lines[0],
    "UNKNOWN: cannot tell whether env.yml, nix.yml were skipped by filters or have not started",
  );
});

/** @type {[string, string | null, Poll, number, string][]} */
const forkDiffs = [
  ["an irrelevant file", "README.md", {}, 0, "READY"],
  [
    "a matching path and missing required check",
    "flake.nix",
    { branch: { protection: { enabled: true, required_status_checks: { contexts: ["build-check"] } } } },
    5,
    "BLOCKED: not ready; waiting for: no run of 1 workflow (nix.yml); 1 required check not reported (build-check)",
  ],
  [
    "no file evidence",
    null,
    {},
    9,
    "UNKNOWN: cannot tell whether env.yml, nix.yml were skipped by filters or have not started (workflow run lacks PR association)",
  ],
  [
    "a matching extension",
    "src/index.js",
    { workflows: { "ci.yml": PI_WORKFLOWS["ci.yml"], "js.yml": "on:\n  pull_request:\n    paths: ['**.js']\n" } },
    5,
    "BLOCKED: not ready; waiting for: no run of 1 workflow (js.yml)",
  ],
];
for (const [name, filename, change, code, message] of forkDiffs) {
  nodeTest(`fork run without a PR association: ${name}`, async () => {
    const result = await watch([
      {
        ...dispatchedCi("success"),
        runs: [ciRun("pull_request", "success", [])],
        ...(filename === null ? {} : { pullRequest: open({ changedFiles: 1 }), prFiles: [{ filename }] }),
        ...change,
      },
    ]);
    assert.equal(result.code, code, result.out);
    assert.equal(result.lines[0], message);
  });
}

nodeTest("retargeting without a new SHA invalidates earlier changed-file evidence", async () => {
  // Retargeting a PR without changing head invalidates the cached changed-file list and blocks false READY.
  const multiBranchWorkflows = {
    "ci.yml": "name: CI\non:\n  pull_request:\n    branches: [main, release]\njobs: {}\n",
    "nix.yml": "name: Nix\non:\n  pull_request:\n    branches: [main, release]\n    paths: ['flake.nix']\njobs: {}\n",
  };
  const forkRetargeted = await watch(
    [
      {
        ...dispatchedCi("success"),
        workflows: multiBranchWorkflows,
        pullRequest: open({
          baseRefName: "main",
          baseRefOid: "1111111111111111111111111111111111111111",
          changedFiles: 1,
        }),
        confirmBaseRef: "release",
        confirmBaseHead: "2222222222222222222222222222222222222222",
        prFiles: [{ filename: "README.md" }],
        runs: [ciRun("pull_request", "success", [])],
      },
      {
        ...dispatchedCi("success"),
        workflows: multiBranchWorkflows,
        pullRequest: open({
          baseRefName: "release",
          baseRefOid: "2222222222222222222222222222222222222222",
          changedFiles: 1,
        }),
        prFiles: [{ filename: "flake.nix" }],
        runs: [ciRun("pull_request", "success", [])],
      },
    ],
    { args: ["--interval", "0.05", "--timeout", "20"] },
  );
  assert.equal(forkRetargeted.code, 5, forkRetargeted.out);
  assert.equal(
    verdict(forkRetargeted)[0],
    "BLOCKED: timed out after 20 s; waiting for: no run of 1 workflow (nix.yml)",
  );
});
