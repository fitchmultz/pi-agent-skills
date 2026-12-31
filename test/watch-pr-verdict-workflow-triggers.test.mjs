import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { classifyWorkflow } from "../skills/watch-pr/scripts/triggers.mjs";
import { PI_WORKFLOWS, open, reviewersPassed, watch } from "../test-support/watch-pr-verdict-fixtures.mjs";

nodeTest("flow collections below on identify pull request events and filters", () => {
  /** @param {string} events */
  const classify = (events) =>
    classifyWorkflow({ event: "pull_request", text: `on:\n  ${events}\n` }, "main", { changedFiles: ["README.md"] });
  assert.equal(classify("{pull_request: {paths: ['src/**']}}"), "never");
  assert.equal(classify("[push, workflow_dispatch]"), "never");
  assert.equal(classify("[push, pull_request]"), "always");
});

nodeTest("flow collections below trigger keys preserve branch and path filters", () => {
  const text = `on:
  pull_request:
    branches: [main]
    paths:
      ["src/**", "tools/*.js"]
  workflow_dispatch:
`;
  /**
   * @param {string} base
   * @param {string} file
   */
  const classify = (base, file) => classifyWorkflow({ event: "pull_request", text }, base, { changedFiles: [file] });
  assert.equal(classify("main", "README.md"), "never");
  assert.equal(classify("main", "tools/build.js"), "always");
  assert.equal(classify("release", "src/index.js"), "never");
  const mapping = "on:\n  pull_request:\n    {branches: [main],\n     paths: ['src/**']}\n";
  assert.equal(classifyWorkflow({ event: "pull_request", text: mapping }, "release"), "never");
});

const branchCases = /** @type {const} */ ([
  ["branches: [main]", "always"],
  ["branches-ignore: [release]", "always"],
  ["branches: [release]", "never"],
  ["branches-ignore: [main]", "never"],
  ["branches: [main, '!ma*']", "undetermined"],
  ["branches-ignore: ['ma*']", "undetermined"],
]);
for (const [branch, expected] of branchCases) {
  nodeTest(`a non-ignored file on main with ${branch} is ${expected}`, () => {
    const text = `on:\n  pull_request:\n    ${branch}\n    paths-ignore: ['docs/**']\n`;
    assert.equal(classifyWorkflow({ event: "pull_request", text }, "main", { changedFiles: ["src/main.c"] }), expected);
  });
}

nodeTest("a positive path match requires a run only within the Actions file limit", () => {
  const workflow = { event: "pull_request", text: "on:\n  pull_request:\n    paths: ['src/**']\n" };
  const changedFiles = [...Array.from({ length: 300 }, (_, i) => `docs/${i}`), "src/app.ts"];
  assert.equal(classifyWorkflow(workflow, "main", { changedFiles }), "filtered");
  assert.equal(classifyWorkflow(workflow, "main", { changedFiles, pathLimit: 3000 }), "always");
});

nodeTest("workflow triggers distinguish every PR push from filtered and unrelated events", async () => {
  /**
   * @param {string} text
   * @param {string} base
   */
  const classify = (text, base) => classifyWorkflow({ event: "pull_request", text }, base);
  /** @param {string} base */
  const kinds = (base) =>
    Object.fromEntries(Object.entries(PI_WORKFLOWS).map(([name, text]) => [name, classify(text, base)]));
  assert.deepEqual(kinds("main"), {
    "ci.yml": "always",
    "nix.yml": "filtered",
    "env.yml": "filtered",
    "pr-gate.yml": "never",
    "npm-audit.yml": "never",
  });
  // A stacked pull request targets a feature branch, which `branches: [main]` excludes.
  assert.deepEqual(kinds("feature"), {
    "ci.yml": "never",
    "nix.yml": "never",
    "env.yml": "never",
    "pr-gate.yml": "never",
    "npm-audit.yml": "never",
  });
  /** @type {[string, string][]} */
  const triggers = [
    ["on: pull_request\n", "always"],
    ["'on': [push, pull_request_target] # every change\n", "never"],
    ["on:\n- push\n- pull_request\njobs: {}\n", "always"],
    ["on:\n  pull_request:\n    types: [opened, reopened, synchronize, edited]\n", "always"],
    ["on:\n  pull_request:\n    branches:\n    - main\n    paths-ignore:\n    - 'docs/**'\n", "undetermined"],
    ["on:\n  pull_request:\n    branches: ['release/**']\n", "filtered"],
    ["on: {pull_request: {types: [labeled]}, push: {branches: [main]}}\n", "never"],
    [
      "on:\n  workflow_dispatch:\n    inputs:\n      pr:\n        description: |\n          Number: of the pull_request\n",
      "never",
    ],
    ["on:\n  pull_request: &filters\n    branches: [main]\n", "unreadable"],
    ["name: no triggers\njobs: {}\n", "unreadable"],
    // A tab counts only inside the `on:` section, not in a job's script.
    ["on:\n\tpull_request:\n", "unreadable"],
    [
      "on:\n  schedule:\n  - cron: '0 3 * * *'\njobs:\n  build:\n    steps:\n    - run: |\n        cat > Makefile <<'EOF'\n        all:\n        \tmake it\n        EOF\n",
      "never",
    ],
    ["on: pull_request\njobs:\n  build:\n    steps:\n    - run: |\n        \techo tab\n", "always"],
  ];
  for (const [text, kind] of triggers) {
    assert.equal(classify(text, "main"), kind, text);
  }

  /** @param {string} text @param {string[] | null} changedFiles */
  const classifyFiles = (text, changedFiles) =>
    classifyWorkflow({ event: "pull_request", text }, "main", { changedFiles });
  const pathsOnly = "on:\n  pull_request:\n    paths:\n      - 'src/**'\n";
  assert.equal(classifyFiles(pathsOnly, ["src/index.ts"]), "always");
  assert.equal(classifyFiles(pathsOnly, ["README.md"]), "never");
  assert.equal(
    classifyFiles("on:\n  pull_request:\n    paths:\n      - 'src/**'\n      - '!src/ignored.ts'\n", [
      "src/ignored.ts",
    ]),
    "filtered",
  );
  assert.equal(classify("on:\n  pull_request:\n    branches: [main]\n", "main"), "always");
  assert.equal(classify("on:\n  pull_request:\n    branches-ignore: [release]\n", "main"), "always");

  const unreadable = await watch([
    {
      pullRequest: open(),
      checkRuns: reviewersPassed(),
      workflows: { "ci.yml": "on:\n  pull_request: &filters\n    branches: [main]\n" },
    },
  ]);
  assert.equal(unreadable.code, 9);
  assert.equal(unreadable.lines[0], "UNKNOWN: cannot read the triggers of ci.yml");
});
