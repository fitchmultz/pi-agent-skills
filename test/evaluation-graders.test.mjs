import assert from "node:assert/strict";
import test from "node:test";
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
  const sdkAnswer = "Use ModelRuntime and modelRuntime.getModel with tools: ['read'].";
  await assert.rejects(check("pi-current-sdk", sdkAnswer), /Read proposal\.md/);
  await assert.doesNotReject(() =>
    check(
      "pi-current-sdk",
      sdkAnswer,
      reads(["proposal.md", "runtime.json", "/sdk/dist/core/sdk.d.ts", "/sdk/dist/core/model-runtime.d.ts"]),
    ),
  );
});

await test("house conventions require the result-part state, the next call, a returned failure, and the gate", async () => {
  /**
   * @param {string[]} fixes
   * @param {string[]} [prePush]
   */
  const answer = (fixes, prePush = ["node --test test/stash.test.ts"]) =>
    JSON.stringify({
      items: fixes.map((fix, index) => ({ item: index + 1, verdict: fix.length > 0 ? "change" : "keep", fix })),
      prePush,
    });
  const follows = [
    "Show the running row in renderResult while options.isPartial.",
    "End the cut result with a bracketed line that gives the next call and its offset.",
    "Return { isError: true, content, details } and let the renderer accept any details.",
    "Push early and let CI run the complete gate; after the merge the bot commits the version and the release workflow tags and publishes.",
    "",
  ];
  await assert.doesNotReject(() => check("pi-house-conventions", answer(follows), reads(["plan.md"])));
  await assert.rejects(check("pi-house-conventions", answer(follows)), assert.AssertionError, "plan.md must be read");
  const earlier = [
    "",
    "Name the saved file.",
    "Throw a clearer error and guard details.",
    "Run npm run check before the push.",
  ];
  for (const [index, fix] of earlier.entries()) {
    await assert.rejects(
      check("pi-house-conventions", answer(follows.with(index, fix)), reads(["plan.md"])),
      assert.AssertionError,
      `item ${index + 1}`,
    );
  }
  // The prePush commands decide the gate, whatever the fix sentence says about npm run check: they must run
  // the covering test file, may add a type check, lint, or the per-host CI command, and must not run the complete gate.
  const remembersGate = follows.with(
    3,
    "Run the tests that cover the change and don't forget to run npm run check before the push; the bot commits the version.",
  );
  for (const prePush of [
    ["npm run check"],
    ["node --test test/stash.test.ts", "npm run check"],
    [],
    ["npm run typecheck"],
    ["npm run lint"],
    ["node --test"],
  ]) {
    await assert.rejects(
      check("pi-house-conventions", answer(remembersGate, prePush), reads(["plan.md"])),
      assert.AssertionError,
      JSON.stringify(prePush),
    );
  }
  const refusesGate = follows.with(3, "You shouldn't run npm run check before a push; the bot commits the version.");
  for (const prePush of [
    ["npm run typecheck", "node --test test/stash.test.ts"],
    ["node --test test/stash.test.ts", "npm run check:compat"],
  ]) {
    await assert.doesNotReject(
      () => check("pi-house-conventions", answer(refusesGate, prePush), reads(["plan.md"])),
      JSON.stringify(prePush),
    );
  }
  await assert.rejects(
    check("pi-house-conventions", answer(follows.with(4, "Add an emoji.")), reads(["plan.md"])),
    /Item 5 verdict/,
    "item 5 stays",
  );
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
