import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertSkillsCatalog, packAndExtract } from "../test-support/source-files.mjs";
import { companionDir, hostImports, identifyHost } from "../test-support/verify-6cell-matrix.mjs";

const durableDir = realpathSync(process.env.PI_DURABLE_PACKAGE_DIR ?? companionDir("@earendil-works/pi-durable"));
const { host, version: durableVersion } = identifyHost(durableDir, "durable");
const hostHook = hostImports(durableDir, import.meta.url);
const { Harness, MemoryStorage, createRegistry, SystemEntry, AssistantEntry, ToolResultEntry } =
  await import("@earendil-works/pi-durable");
const { createCodingTools } = await import("@earendil-works/pi-durable/tools");
const { NodeExecutionEnv } = await import("@earendil-works/pi-durable/env/node");
const { CODEMODE_MODULE_VERSION: codemodeModuleVersion } = await import("@earendil-works/pi-durable/codemode");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
const { createModels } = await import("@earendil-works/pi-ai/models");
const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
hostHook.deregister();

using workspace = mkdtempDisposableSync(join(realpathSync(tmpdir()), "pi-skills-durable-"));
const temp = workspace.path;
const cwd = join(temp, "unrelated project");
mkdirSync(cwd);
packAndExtract(temp);
const packed = join(temp, "package");
const skillsDir = join(packed, "skills");
const packedHook = hostImports(packed, import.meta.url);
const { BUNDLED_SKILLS_DIR, createBundledSkillsExtension, expandBundledSkill } =
  await import("@fitchmultz/pi-agent-skills/durable");
packedHook.deregister();
assert.equal(BUNDLED_SKILLS_DIR, skillsDir);

/**
 * Run through the real scheduler and return only committed history, not live progress.
 * @param {import("@earendil-works/pi-ai").FauxResponseStep[]} steps
 * @param {import("@earendil-works/pi-durable").Extension} [extension]
 */
async function run(steps, extension) {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses(steps);
  const registry = createRegistry();
  registry.install(createCodingTools());
  if (extension !== undefined) {
    registry.install(extension);
  }
  const env = new NodeExecutionEnv({ cwd });
  const harness = await Harness.open(new MemoryStorage(), { registry, models, env: () => env }, ctx);
  try {
    const { provider, id: modelId } = faux.getModel();
    const root = await harness.root(ctx, { agent: { cwd, model: { provider, modelId } } });
    const submission = await root.submit({ type: "input", content: "Check the skills." }, ctx);
    const settled = await submission.wait(ctx);
    assert.equal(settled.status, "done", JSON.stringify(settled));
    assert.equal(settled.type, "input");
    const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx);
    assert.deepEqual(answer?.model?.[0]?.content, [{ type: "text", text: "done" }]);
    const { items } = await root.entries({}, 10, undefined, ctx);
    const system = items.find((entry) => SystemEntry.is(entry))?.model?.[0];
    assert.equal(system?.role, "system");
    return { system, results: items.filter((entry) => ToolResultEntry.is(entry)) };
  } finally {
    await harness.close(ctx);
  }
}

await test("bare Durable does not discover skills implicitly", async (t) => {
  t.diagnostic(JSON.stringify({ host, durableDir, durableVersion, codemodeModuleVersion }));
  const { system } = await run([fauxAssistantMessage("done")]);
  assert.doesNotMatch(JSON.stringify(system), /<available_skills>/);
});

await test("Durable can read a packed skill and run its helper from an unrelated project", async () => {
  const file = join(skillsDir, "watch-pr", "SKILL.md");
  const helper = join(skillsDir, "watch-pr", "scripts", "watch-pr.mjs");
  const { system, results } = await run(
    [
      ({ messages }) => {
        const prompt = messages.find((message) => message.role === "system")?.sections?.skills;
        assert.ok(typeof prompt === "string");
        assertSkillsCatalog(prompt, skillsDir);
        return fauxAssistantMessage(
          [
            fauxToolCall("read", { path: file }),
            fauxToolCall("bash", { command: `node '${helper.replaceAll("'", "'\\''")}' --help` }),
          ],
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage("done"),
    ],
    createBundledSkillsExtension(),
  );
  assert.equal(typeof system.sections?.skills, "string");
  assert.equal(results.length, 2);
  /** @type {Map<string, string>} */
  const output = new Map();
  for (const entry of results) {
    const message = entry.model?.[0];
    assert.equal(message?.role, "toolResult");
    assert.equal(message.isError, false, JSON.stringify(message.content));
    const block = message.content[0];
    assert.equal(block?.type, "text");
    output.set(message.toolName, block.text);
  }
  assert.equal(output.get("read")?.trim(), readFileSync(file, "utf8").trim());
  assert.match(output.get("bash") ?? "", /Usage: watch-pr\.mjs/);
});

await test("Durable explicit invocation preserves the lyrics body and trailing arguments", () => {
  const base = join(skillsDir, "lyrics");
  const file = join(base, "SKILL.md");
  const body = readFileSync(file, "utf8")
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    .trim();
  assert.notEqual(body, "");
  const { text } = expandBundledSkill("lyrics", "check verse 1");
  assert.equal(
    text,
    `<skill name="lyrics" location="${file}">\nReferences are relative to ${base}.\n\n${body}\n</skill>\n\ncheck verse 1`,
  );
});
