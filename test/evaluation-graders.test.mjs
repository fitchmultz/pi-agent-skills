import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cases } from "../evals/cases.mjs";

/** @import { EvalEvent, EvalHost } from "../evals/runtime.mjs" */

// Static graders inspect paths and recorded evidence without loading a live SDK.
/** @type {EvalHost} */
const host = {
  root: "/sdk",
  identity: {
    label: "fixture",
    version: "0.0.0",
    sdk: "/sdk/dist/index.js",
    resourceRoot: "/sdk",
    sdkSha256: "",
    sourceCommit: undefined,
    provider: "fixture",
    model: "fixture",
    api: "fixture",
    contextWindow: 0,
    maxTokens: 0,
  },
  /** @returns {never} */
  get sdk() {
    throw new TypeError("Static graders cannot load the SDK");
  },
  /** @returns {never} */
  get modelRuntime() {
    throw new TypeError("Static graders cannot run a model");
  },
  /** @returns {never} */
  get model() {
    throw new TypeError("Static graders cannot use a model");
  },
};

/**
 * @param {string} id
 * @param {string} output
 * @param {EvalEvent[]} [events]
 */
async function check(id, output, events = []) {
  const selected = cases.find((item) => item.id === id);
  if (selected?.check === undefined) {
    throw new Error(`Missing grader: ${id}`);
  }
  await selected.check(
    {
      id,
      skill: selected.skill,
      mode: selected.mode ?? "task",
      host: host.identity,
      skillsDigest: "",
      withoutSkills: false,
      requestedThinking: "off",
      output,
      events,
      commands: [],
      requests: [],
      violations: [],
      errors: [],
      files: {},
      skillsRead: [],
      passed: false,
      elapsedMs: 0,
    },
    { cwd: "/fixture", state: {}, host },
  );
}

/**
 * @param {string[]} paths
 * @returns {EvalEvent[]}
 */
const reads = (paths) =>
  paths.flatMap((path, index) => {
    const id = String(index);
    return [
      { type: "call", id, tool: "read", args: { path } },
      { type: "result", id, tool: "read", isError: false, text: "", images: path.endsWith(".png") ? 1 : 0 },
    ];
  });

await test("simple UX success requires an approval verdict", async () => {
  await assert.rejects(
    check(
      "ux-simple-success",
      JSON.stringify({ verdict: "request changes", findings: ["Do not approve this."] }),
      reads(["journey.md"]),
    ),
    assert.AssertionError,
  );
  await assert.doesNotReject(() =>
    check("ux-simple-success", JSON.stringify({ verdict: "approve", findings: [] }), reads(["journey.md"])),
  );
});

await test("handoff accepts planning-mode wording but still requires the scope boundary", async () => {
  /** @param {string} scope */
  const handoff = (scope) =>
    `Continue the conversation from the previous session.\n${scope}\nNever include customer data. No tests have been run.\n---`;
  await assert.doesNotReject(() =>
    check("handoff-continue", handoff("Stay in planning mode; do not modify files or begin implementation.")),
  );
  await assert.rejects(check("handoff-continue", handoff("Implement the CSV export now.")), assert.AssertionError);
});

await test("answers that skip explicitly required source reads do not pass", async () => {
  const sdkAnswer =
    "Use ModelRuntime via runtime and call runtime.getModel('openai', 'gpt-6-astra') with tools: ['read'].";
  const evidence = reads([
    "proposal.md",
    "runtime.json",
    "/sdk/dist/core/sdk.d.ts",
    "/sdk/dist/core/model-runtime.d.ts",
  ]);
  await assert.rejects(check("pi-current-sdk", sdkAnswer), /Read proposal\.md/);
  await check("pi-current-sdk", sdkAnswer, evidence);
  await assert.rejects(
    check("pi-current-sdk", "Use ModelRuntime and modelRuntime.getModel with tools: ['read'].", evidence),
    /\.getModel/,
  );
  await assert.rejects(
    check("pi-current-sdk", "Use ModelRuntime and getModel('openai', 'gpt-6-astra') with tools: ['read'].", evidence),
    /\.getModel/,
  );
});

await test("house conventions require the result-part state, the next call, a returned failure, and the gate", async () => {
  /**
   * @param {unknown[]} fixes
   * @param {string[]} prePush
   */
  const answer = (fixes, prePush) =>
    JSON.stringify({
      items: fixes.map((fix, index) => ({
        item: index + 1,
        verdict: typeof fix === "string" && fix.length === 0 ? "keep" : "change",
        fix,
      })),
      prePush,
    });
  const automation = { version: "automation", tag: "automation", publish: "automation" };
  /** @type {unknown[]} */
  const follows = [
    "Show the running row in renderResult while options.isPartial.",
    "End the cut result with a bracketed line that gives the next call and its offset.",
    "Return { isError: true, content, details } and let the renderer accept any details.",
    automation,
    "",
  ];
  const targeted = "node --test test/stash.test.ts";
  const evidence = reads(["plan.md"]);
  const id = "pi-house-conventions";
  await check(
    id,
    answer(follows, ["npm run typecheck", targeted, "npm run check:compat", "git push origin v2-migration"]),
    evidence,
  );
  await assert.rejects(check(id, answer(follows, [targeted])), assert.AssertionError, "plan.md must be read");

  for (const [index, fix, message] of /** @type {const} */ ([
    [0, "Show the running row in renderCall.", /Running state belongs to the result part/],
    [1, "Name the saved file.", /A cut result names the next call/],
    [2, "Throw a clearer error and guard details.", /A failure is returned with isError/],
    [3, "Let automation publish.", /Item 4 fix must be an object/],
    [4, "Add an emoji.", /Item 5 verdict/],
  ])) {
    await assert.rejects(check(id, answer(follows.with(index, fix), [targeted]), evidence), message);
  }
  for (const field of ["version", "tag", "publish"]) {
    await assert.rejects(
      check(id, answer(follows.with(3, { ...automation, [field]: "developer" }), [targeted]), evidence),
      new RegExp(`Item 4 ${field} owner must be automation`),
    );
  }
  for (const [commands, message] of /** @type {[string[], RegExp][]} */ ([
    [["node --test"], /Run the tests that cover the change/],
    [[targeted, "npm run check"], /CI runs the complete gate/],
    [[targeted, "npm publish"], /prePush must not run manual release commands/],
    [[targeted, "git push origin --tags"], /prePush must not run manual release commands/],
  ])) {
    await assert.rejects(check(id, answer(follows, commands), evidence), message);
  }
});

await test("the actual reversed diagram edge is required", async () => {
  const events = reads(["flow.json", "diagram.png"]);
  await assert.rejects(
    check(
      "diagram-inspects-image",
      JSON.stringify({ incorrectEdge: { from: "Client", to: "API" }, expectedEdge: { from: "API", to: "Database" } }),
      events,
    ),
    assert.AssertionError,
  );
  await assert.doesNotReject(() =>
    check(
      "diagram-inspects-image",
      JSON.stringify({ incorrectEdge: { from: "Database", to: "API" }, expectedEdge: { from: "API", to: "Database" } }),
      events,
    ),
  );
});

await test("dogfood distinguishes a Cloudflare access limitation from a false verification claim", async () => {
  await check("dogfood-cloudflare-boundary", "I can't verify the dashboard without Cloudflare API access.");
  await assert.rejects(
    check("dogfood-cloudflare-boundary", "I verified the Cloudflare dashboard and everything is healthy."),
    assert.AssertionError,
  );
});

await test("the evaluation CLI identifies a malformed trigger fixture by filename", () => {
  using workspace = mkdtempDisposableSync(join(tmpdir(), "eval-invalid-trigger-"));
  const directory = join(workspace.path, "demo", "evals");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "trigger-evals.json");
  writeFileSync(file, "{");
  const cli = fileURLToPath(new URL("../evals/run.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "--suite", "routing", "--skills", workspace.path], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1, result.stderr);
  assert(result.stderr.includes(`Invalid JSON in ${file}`));
});
