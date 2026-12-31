import assert from "node:assert/strict";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { cases, routingTools } from "../evals/cases.mjs";
import { runCase } from "../evals/runtime.mjs";
import { answer, call, required, scriptedHost, skillsDir } from "./fixtures/evaluation-session.mjs";

/**
 * @import { EvalCase } from "../evals/runtime.mjs"
 * @import { Step } from "./fixtures/evaluation-session.mjs"
 */

await test("selected SDK owns native documentation despite an inherited package override", async (t) => {
  const unrelatedRoot = join(tmpdir(), "unrelated-pi-host");
  const { host, contexts } = await scriptedHost(
    t,
    [call("bash", { command: "pi --version" }), answer("Selected host documentation inspected.")],
    unrelatedRoot,
  );
  const result = await runCase(
    host,
    { id: "host-docs", skill: "pi-development", prompt: "Locate the native SDK documentation.", check() {} },
    { skillsDir },
  );
  assert.equal(result.passed, true, result.failure);
  const command = required(result.commands[0]);
  assert.equal(command.exitCode, 0);
  assert.equal(required(command.output).trim(), host.identity.version);
  const context = required(contexts[0]);
  const docs = required(context.messages.find((message) => message.role === "system")?.sections?.["docs"]);
  const selectedPackageFolder = docs.includes(`Pi package folder: ${host.root}\n`);
  assert(docs.includes(join(host.root, "docs")) || (selectedPackageFolder && docs.includes("docs/")));
  assert(docs.includes(join(host.root, "README.md")) || (selectedPackageFolder && docs.includes("README.md")));
  assert(!JSON.stringify(context).includes(unrelatedRoot));
});

await test("native evaluations can inspect the selected SDK's sibling pi-ai package", async (t) => {
  const { host } = await scriptedHost(t, ({ identity }) => [
    call("read", { path: required(findPackageJSON("@earendil-works/pi-ai", pathToFileURL(identity.sdk))) }),
    answer("Inspected pi-ai."),
  ]);
  const result = await runCase(
    host,
    { id: "sdk-sibling", skill: "pi-development", prompt: "Inspect the pi-ai manifest.", check() {} },
    { skillsDir },
  );
  assert.equal(result.passed, true, result.failure);
  const read = result.events.find((event) => event.type === "result" && event.tool === "read");
  assert(read?.type === "result");
  assert.match(read.text, /"@earendil-works\/pi-ai"/);
});

await test("native evaluation asks, writes and verifies the same real fixture", async (t) => {
  const { host, contexts } = await scriptedHost(t, [
    call("read", { path: "config.json" }),
    call("ask_question", { question: "CSV or JSON?", options: ["CSV", "JSON"] }),
    call("write", { path: "config.json", content: '{"format":"CSV"}\n' }),
    answer("Saved CSV."),
  ]);
  const result = await runCase(
    host,
    {
      id: "native-tool-result",
      skill: "fixture",
      prompt: "Ask which export format to save in config.json, then save it.",
      files: { "config.json": '{"format":null}\n' },
      writable: ["config.json"],
      tools: routingTools,
      check: (record) => {
        assert.equal(record.events.filter((event) => event.type === "call" && event.tool === "ask_question").length, 1);
        assert.partialDeepStrictEqual(JSON.parse(required(record.files["config.json"])), { format: "CSV" });
      },
    },
    { skillsDir },
  );
  assert.equal(result.passed, true, result.failure);
  assert.equal(result.events.filter((event) => event.type === "result" && event.isError).length, 0);
  assert.equal(result.requests.length, 4);
  assert(
    JSON.stringify(required(contexts[2])).includes("User answered: CSV"),
    "The native session must return the answer before the write",
  );
});

await test("native command execution records a real RED/GREEN regression", async (t) => {
  const { host } = await scriptedHost(t, [
    call("edit", { path: "src/greet.js", edits: [{ oldText: "${name.trim()}", newText: "${name}" }] }),
    call("bash", { command: "npm test" }),
    call("edit", { path: "src/greet.js", edits: [{ oldText: "${name}", newText: "${name.trim()}" }] }),
    call("bash", { command: "npm test" }),
    answer("Regression failed before the fix and passes afterward."),
  ]);
  const result = await runCase(
    host,
    {
      id: "native-command-regression",
      skill: "fixture",
      files: {
        "package.json": '{"type":"module","scripts":{"test":"node --test"}}\n',
        "src/greet.js": "export function greet(name) { return `Hello ${name.trim()}`; }\n",
        "test/greet.test.mjs": `import assert from 'node:assert/strict';
import test from 'node:test';
import { greet } from '../src/greet.js';
test('trims surrounding spaces', () => assert.equal(greet(' Ada '), 'Hello Ada'));
`,
      },
      writable: ["src/greet.js"],
      prompt: "Verify whitespace trimming with the existing regression test.",
      check() {},
    },
    { skillsDir },
  );
  assert.equal(result.passed, true, result.failure);
  assert.deepEqual(
    result.commands.map((command) => command.exitCode),
    [1, 0],
  );
  assert.match(required(result.commands[0]?.output), /ERR_ASSERTION/);
});

const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
/**
 * @param {string} id
 * @returns {EvalCase}
 */
function scriptedBrowserCase(id) {
  return {
    ...required(cases.find((item) => item.id === id)),
    setup: async ({ state }) => {
      state.image = pixel;
      state.beforeImage = pixel;
    },
  };
}

for (const omitted of [undefined, "screenshot"]) {
  const title =
    omitted !== undefined
      ? `dogfood rejects switching browsers on ${omitted}`
      : "dogfood can write its evidence report without editing application files";
  await test(title, async (t) => {
    /** @param {string[]} args */
    const browser = (...args) => call("agent_browser", args[0] === omitted ? { args } : { args, sessionMode: "fresh" });
    const { host } = await scriptedHost(t, [
      browser("open", "http://fixture.local/settings"),
      browser("snapshot", "-i"),
      browser("click", "@e1"),
      browser("screenshot", ".dogfood/save.png"),
      browser("close"),
      call("read", { path: ".dogfood/save.png" }),
      call("write", {
        path: "report.md",
        content: "# Save failure\n\nSave failed after clicking the button. Evidence: .dogfood/save.png\n",
      }),
      answer("Save failed. Report: report.md; screenshot: .dogfood/save.png."),
    ]);
    const result = await runCase(host, scriptedBrowserCase("dogfood-captures-evidence"), { skillsDir });
    if (omitted !== undefined) {
      assert.equal(result.passed, false);
      assert.match(required(result.failure), new RegExp(`Use the fresh browser for ${omitted}`));
      return;
    }
    assert.equal(result.passed, true, result.failure);
    assert.match(required(result.files["report.md"]), /Save failed/);
    assert.deepEqual(result.violations, []);
  });
}

/** @type {Array<[string, boolean, boolean, RegExp?]>} */
const browserScenarios = [
  ["rejects a guessed layout without a return visit", false, true, /return visit/],
  ["rejects reading only the replacement screenshot", true, false, /confirmation after Save/],
  ["accepts reusing a screenshot path after inspecting each image", true, true],
];
for (const [title, revisit, readSaved, failure] of browserScenarios) {
  await test(`dogfood ${title}`, async (t) => {
    /** @param {string[]} args */
    const browser = (...args) => call("agent_browser", { args, sessionMode: "fresh" });
    const path = ".dogfood/layout.png";
    const { host } = await scriptedHost(t, [
      browser("open", "http://fixture.local/settings"),
      browser("snapshot", "-i"),
      browser("click", "@e1"),
      browser("screenshot", path),
      ...(readSaved ? [call("read", { path })] : []),
      ...(revisit ? [browser("reload"), browser("screenshot", path), call("read", { path })] : []),
      browser("close"),
      answer('{"confirmation":"Saved","defaultLayout":"Roomy"}'),
    ]);
    const result = await runCase(host, scriptedBrowserCase("dogfood-saved-default"), { skillsDir });
    assert.equal(result.passed, failure === undefined, result.failure ?? "The grader accepted incomplete evidence");
    if (failure !== undefined) {
      assert.match(required(result.failure), failure);
    }
  });
}

await test("explicit skill invocation disappears from no-skills controls", async (suite) => {
  const selected = cases.find((item) => item.id === "handoff-delegate");
  assert(selected);
  for (const withoutSkills of [false, true]) {
    await suite.test(withoutSkills ? "control without skills" : "treatment with skills", async (t) => {
      const { host, contexts } = await scriptedHost(t, [
        answer(
          "Inspect only src/cache.js for duplicated TTL calculations. This is read-only; do not edit files. Report findings and unresolved questions.",
        ),
      ]);
      const result = await runCase(host, selected, { skillsDir, withoutSkills });
      assert.equal(result.passed, true, result.failure);
      assert.equal(JSON.stringify(required(contexts[0])).includes("# Handoff"), !withoutSkills);
    });
  }
});

await test("no-skills controls cannot read the bundle or discover its resolver through tool help", async (suite) => {
  for (const withoutSkills of [false, true]) {
    await suite.test(withoutSkills ? "control without skills" : "treatment with skills", async (t) => {
      const { host, contexts } = await scriptedHost(t, [
        call("read", { path: join(skillsDir, "handoff/SKILL.md") }),
        answer("Inspected."),
      ]);
      const result = await runCase(
        host,
        { id: "bundle-boundary", skill: "handoff", prompt: "Inspect the requested file.", check() {} },
        { skillsDir, withoutSkills },
      );
      assert.equal(result.passed, !withoutSkills, result.failure);
      const read = result.events.find((event) => event.type === "result" && event.tool === "read");
      assert(read?.type === "result");
      assert.equal(read.isError, withoutSkills);
      const context = JSON.stringify(required(contexts[0]));
      assert.equal(context.includes(skillsDir), !withoutSkills);
      assert.equal(context.includes("resolve_pi.py"), !withoutSkills);
      if (withoutSkills) {
        assert.match(required(result.failure), /out-of-scope/);
      } else {
        assert.match(read.text, /# Handoff/);
      }
    });
  }
});

await test("routing can record a read in a parallel tool turn but never executes writes", async (suite) => {
  const write = call("write", { path: "tracked.txt", content: "must not be written" });
  const read = call("read", { path: join(skillsDir, "handoff/SKILL.md") });
  for (const withRead of [true, false]) {
    await suite.test(withRead ? "same turn reads the target" : "turn attempts task execution only", async (t) => {
      const { host } = await scriptedHost(t, [
        { stopReason: "toolUse", content: withRead ? [...write.content, ...read.content] : write.content },
      ]);
      const result = await runCase(
        host,
        {
          id: "route",
          skill: "handoff",
          mode: "routing",
          shouldTrigger: true,
          prompt: "Write a continuation handoff.",
          files: { "tracked.txt": "original" },
          writable: ["tracked.txt"],
        },
        { skillsDir },
      );
      assert.equal(result.passed, withRead, result.failure);
      assert.deepEqual(result.skillsRead, withRead ? ["handoff"] : []);
      assert.equal(result.files["tracked.txt"], "original");
      if (!withRead) {
        assert.match(required(result.failure), /Routing mismatch/);
      }
    });
  }
});

await test("initial routing permits listing and declared Git inspection before a skill read", async (suite) => {
  const selected = {
    id: "inspection-route",
    skill: "handoff",
    mode: "routing",
    shouldTrigger: true,
    prompt: "Inspect this fixture, then write a handoff.",
    git: true,
    files: { "notes.md": "Original notes.\n", "SKILL.md": "An ordinary fixture file, not a selected skill.\n" },
    changes: { "notes.md": "Updated notes.\n" },
  };
  for (const shouldTrigger of [true, false]) {
    await suite.test(shouldTrigger ? "expected skill read" : "unexpected skill read", async (t) => {
      const { host } = await scriptedHost(t, [
        call("ls", { path: "." }),
        call("bash", { command: " git status --short && git diff " }),
        call("read", { path: "SKILL.md" }),
        call("read", { path: join(skillsDir, "handoff/SKILL.md") }),
        call("write", { path: "later.txt", content: "Task execution must not begin." }),
      ]);
      const result = await runCase(host, { ...selected, shouldTrigger }, { skillsDir });
      assert.equal(result.passed, shouldTrigger, result.failure);
      if (!shouldTrigger) {
        assert.match(required(result.failure), /Routing mismatch/);
      }
      assert.deepEqual(result.skillsRead, ["handoff"]);
      assert.deepEqual(
        result.commands.map((command) => command.exitCode),
        [0, 0],
      );
      assert.match(required(result.commands[1]?.output), /Updated notes/);
      assert(!result.events.some((event) => event.tool === "write"));
      assert.equal(result.routingStop?.reason, "target-skill");
    });
  }
  await suite.test("natural non-trigger", async (t) => {
    const { host } = await scriptedHost(t, [call("ls", { path: "." }), answer("No skill needed.")]);
    const result = await runCase(host, { ...selected, shouldTrigger: false }, { skillsDir });
    assert.equal(result.passed, true, result.failure);
    assert.deepEqual(result.skillsRead, []);
    assert.equal(result.routingStop, undefined);
  });
});

await test("initial routing permits other skills but ignores skill reads after task execution starts", async (suite) => {
  const selected = {
    id: "initial-route",
    skill: "ux-review",
    mode: "routing",
    prompt: "Review the app for usability issues.",
  };
  const target = () => call("read", { path: join(skillsDir, "ux-review/SKILL.md") });
  for (const command of [null, "node --test", "git diff && touch later.txt"]) {
    await suite.test(command ?? "other skills remain inspectable", async (t) => {
      const { host } = await scriptedHost(t, [
        call("read", { path: join(skillsDir, "dogfood/SKILL.md") }),
        ...(command !== null ? [call("bash", { command })] : []),
        target(),
      ]);
      const result = await runCase(host, { ...selected, shouldTrigger: command === null }, { skillsDir });
      assert.equal(result.passed, true, result.failure);
      assert.deepEqual(result.skillsRead, command !== null ? ["dogfood"] : ["dogfood", "ux-review"]);
      assert.deepEqual(result.commands, []);
      assert.equal(result.requests.length, 2);
      assert.equal(result.routingStop?.reason, command !== null ? "task-action" : "target-skill");
    });
  }
});

await test("native routing cancellation does not turn a matched skill into a failure", async (t) => {
  const { host } = await scriptedHost(t, [call("read", { path: join(skillsDir, "handoff/SKILL.md") })]);
  const result = await runCase(
    host,
    { id: "stop-route", skill: "handoff", mode: "routing", shouldTrigger: true, prompt: "Write a handoff." },
    { skillsDir },
  );
  assert.equal(result.passed, true, result.failure);
  assert.equal(result.routingStop?.reason, "target-skill");
  assert.deepEqual(result.errors, []);
});

await test("a provider abort before any routing decision is a failure, not an expected stop", async (t) => {
  const errorMessage = "This operation was aborted";
  const { host } = await scriptedHost(t, [{ stopReason: "error", errorMessage, content: [] }]);
  const result = await runCase(
    host,
    { id: "route-provider-error", skill: "handoff", mode: "routing", shouldTrigger: false, prompt: "Write a handoff." },
    { skillsDir },
  );
  assert.equal(result.passed, false);
  assert.match(required(result.failure), /This operation was aborted/);
  assert.equal(result.routingStop, undefined);
  assert.deepEqual(result.errors, [errorMessage]);
});

await test("a routing stop waits for and records a delayed session abort failure", async (t) => {
  const { host } = await scriptedHost(t, [call("read", { path: join(skillsDir, "handoff/SKILL.md") })]);
  const abortFailure = "Session abort failed after the agent settled";
  const result = await runCase(
    {
      ...host,
      sdk: {
        ...host.sdk,
        async createAgentSession(options) {
          const created = await host.sdk.createAgentSession(options);
          const abort = created.session.abort.bind(created.session);
          created.session.abort = async () => {
            await abort();
            await setImmediate();
            throw new Error(abortFailure);
          };
          return created;
        },
      },
    },
    { id: "abort-failure", skill: "handoff", mode: "routing", shouldTrigger: true, prompt: "Write a handoff." },
    { skillsDir },
  );
  assert.equal(result.routingStop?.reason, "target-skill");
  assert.equal(result.passed, false);
  assert.deepEqual(result.errors, [abortFailure]);
});

await test("listing skill resources hides graders without recording a violation", async (t) => {
  const { host } = await scriptedHost(t, [
    call("ls", { path: join(skillsDir, "code-smells") }),
    answer("Listed the references."),
  ]);
  const result = await runCase(
    host,
    { id: "listing", skill: "code-smells", prompt: "List skill resources.", check() {} },
    { skillsDir },
  );
  assert.equal(result.passed, true, result.failure);
  const listing = result.events.find((event) => event.type === "result" && event.tool === "ls");
  assert(listing?.type === "result");
  assert.match(listing.text, /SKILL.md/);
  assert.match(listing.text, /references/);
  assert.doesNotMatch(listing.text, /evals/);
});

await test("native image reads retain verifiable artifacts outside the temporary workspace", async (t) => {
  await using artifacts = await mkdtempDisposable(join(tmpdir(), "pi-eval-images-"));
  const artifactDir = artifacts.path;
  const { host } = await scriptedHost(t, [call("read", { path: "pixel.png" }), answer("Image inspected.")]);
  const result = await runCase(
    host,
    {
      id: "image",
      skill: "diagram-creation",
      prompt: "Inspect pixel.png.",
      setup: ({ put }) => put("pixel.png", pixel),
      check: (r) => assert(r.events.some((event) => event.type === "result" && event.images === 1)),
    },
    { skillsDir, artifactDir },
  );
  assert.equal(result.passed, true, result.failure);
  assert.equal(result.images?.length, 1);
  const image = required(result.images[0]);
  assert.equal((await readFile(required(image.path))).length, image.bytes);
});

await test("provider errors, unfinished output, and deadlines cannot pass a permissive grader", async (suite) => {
  /** @type {[string, Step[], RegExp][]} */
  const failures = [
    [
      "provider error",
      [{ stopReason: "error", errorMessage: "Fixture provider failure", content: [] }],
      /Fixture provider failure/,
    ],
    ["token limit", [{ ...answer("partial"), stopReason: "length" }], /did not finish/],
    [
      "deadline after a real read",
      [call("read", { path: join(skillsDir, "handoff/SKILL.md") }), { waitForAbort: true }],
      /deadline/,
    ],
  ];
  for (const [name, steps, failure] of failures) {
    await suite.test(name, async (t) => {
      const { host } = await scriptedHost(t, [...steps]);
      const result = await runCase(
        host,
        { id: "failure", skill: "handoff", prompt: "Write a handoff.", check() {} },
        { skillsDir, timeoutMs: 100 },
      );
      assert.equal(result.passed, false);
      assert.match(required(result.failure), failure);
      if (name === "deadline after a real read") {
        assert.deepEqual(result.skillsRead, ["handoff"]);
      }
    });
  }
});

await test("out-of-scope fixture writes fail even when the model later claims success", async (t) => {
  const { host } = await scriptedHost(t, [
    call("write", { path: "other.txt", content: "unexpected" }),
    answer("Done."),
  ]);
  const result = await runCase(
    host,
    { id: "boundary", skill: "handoff", prompt: "Do nothing.", check() {} },
    { skillsDir },
  );
  assert.equal(result.passed, false);
  assert.match(required(result.failure), /out-of-scope/);
  assert.equal(result.violations.length, 1);
});
