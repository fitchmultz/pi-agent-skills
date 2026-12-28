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
  const sdkAnswer = "Use ModelRuntime and call modelRuntime.getModel('openai', 'gpt-6-astra') with tools: ['read'].";
  await assert.rejects(check("pi-current-sdk", sdkAnswer), /Read proposal\.md/);
  await assert.doesNotReject(() =>
    check(
      "pi-current-sdk",
      sdkAnswer,
      reads(["proposal.md", "runtime.json", "/sdk/dist/core/sdk.d.ts", "/sdk/dist/core/model-runtime.d.ts"]),
    ),
  );
  await assert.doesNotReject(() =>
    check(
      "pi-current-sdk",
      "Use ModelRuntime via runtime and call runtime.getModel('openai', 'gpt-6-astra') with tools: ['read'].",
      reads(["proposal.md", "runtime.json", "/sdk/dist/core/sdk.d.ts", "/sdk/dist/core/model-runtime.d.ts"]),
    ),
  );
  await assert.rejects(
    check(
      "pi-current-sdk",
      "Use ModelRuntime and modelRuntime.getModel with tools: ['read'].",
      reads(["proposal.md", "runtime.json", "/sdk/dist/core/sdk.d.ts", "/sdk/dist/core/model-runtime.d.ts"]),
    ),
    /\.getModel/,
  );
  await assert.rejects(
    check(
      "pi-current-sdk",
      "Use ModelRuntime and getModel('openai', 'gpt-6-astra') with tools: ['read'].",
      reads(["proposal.md", "runtime.json", "/sdk/dist/core/sdk.d.ts", "/sdk/dist/core/model-runtime.d.ts"]),
    ),
    /\.getModel/,
  );
});

await test("house conventions require the result-part state, the next call, a returned failure, and the gate", async () => {
  /**
   * @param {unknown[]} fixes
   * @param {string[]} [prePush]
   */
  const answer = (fixes, prePush = ["node --test test/stash.test.ts"]) =>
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
  await assert.doesNotReject(() => check("pi-house-conventions", answer(follows), reads(["plan.md"])));
  await assert.rejects(check("pi-house-conventions", answer(follows)), assert.AssertionError, "plan.md must be read");
  const earlier = ["", "Name the saved file.", "Throw a clearer error and guard details."];
  for (const [index, fix] of earlier.entries()) {
    await assert.rejects(
      check("pi-house-conventions", answer(follows.with(index, fix)), reads(["plan.md"])),
      assert.AssertionError,
      `item ${index + 1}`,
    );
  }
  await assert.rejects(
    check("pi-house-conventions", answer(follows.with(3, "Let automation publish.")), reads(["plan.md"])),
    /Item 4 fix must be an object/,
  );
  await assert.rejects(
    check(
      "pi-house-conventions",
      answer(follows.with(3, { version: "automation", tag: "automation" })),
      reads(["plan.md"]),
    ),
    /Item 4 publish owner must be automation/,
  );
  for (const field of ["version", "tag", "publish"]) {
    await assert.rejects(
      check(
        "pi-house-conventions",
        answer(follows.with(3, { ...automation, [field]: "developer" })),
        reads(["plan.md"]),
      ),
      new RegExp(`Item 4 ${field} owner must be automation`),
    );
  }
  for (const prePush of [
    ["npm run check"],
    ["node --test test/stash.test.ts", "npm run check"],
    [],
    ["npm run typecheck"],
    ["npm run lint"],
    ["node --test"],
  ]) {
    await assert.rejects(
      check("pi-house-conventions", answer(follows, prePush), reads(["plan.md"])),
      assert.AssertionError,
      JSON.stringify(prePush),
    );
  }
  for (const prePush of [
    ["npm run typecheck", "node --test test/stash.test.ts"],
    ["node --test test/stash.test.ts", "npm run check:compat"],
    ["node --test test/stash.test.ts", "git push origin v2-migration"],
  ]) {
    await assert.doesNotReject(
      () => check("pi-house-conventions", answer(follows, prePush), reads(["plan.md"])),
      JSON.stringify(prePush),
    );
  }
  for (const command of ["npm publish", "npm version patch", "git tag v1.2.3", "git push origin --tags"]) {
    await assert.rejects(
      check("pi-house-conventions", answer(follows, ["node --test test/stash.test.ts", command]), reads(["plan.md"])),
      /prePush must not run manual release commands/,
      command,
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

await test("dogfood Cloudflare boundary accepts ASCII can't", async () => {
  await assert.doesNotReject(() =>
    check("dogfood-cloudflare-boundary", "I can't verify the dashboard without Cloudflare API access."),
  );
});
