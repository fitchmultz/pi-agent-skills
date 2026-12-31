import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { assertSkillsCatalog, packAndExtract } from "../test-support/source-files.mjs";
import { companionDir, hostImports, identifyHost } from "../test-support/verify-6cell-matrix.mjs";

const durableDir = realpathSync(process.env["PI_DURABLE_PACKAGE_DIR"] ?? companionDir("@earendil-works/pi-durable"));
const { host, version: durableVersion } = identifyHost(durableDir, "durable");
const hostHook = hostImports(durableDir, import.meta.url);
const { Harness, MemoryStorage, createRegistry, SystemEntry, ToolResultEntry } =
  await import("@earendil-works/pi-durable");
const { createCodingTools } = await import("@earendil-works/pi-durable/tools");
const { NodeExecutionEnv } = await import("@earendil-works/pi-durable/env/node");
const { CODEMODE_MODULE_VERSION: codemodeModuleVersion } = await import("@earendil-works/pi-durable/codemode");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
const { createModels } = await import("@earendil-works/pi-ai/models");
const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
hostHook.deregister();

/**
 * @param {string} cwd
 * @param {import("@earendil-works/pi-ai").FauxResponseStep[]} steps
 * @param {import("@earendil-works/pi-durable").Extension} extension
 */
async function run(cwd, steps, extension) {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses(steps);
  const registry = createRegistry();
  registry.install(createCodingTools());
  registry.install(extension);
  const env = new NodeExecutionEnv({ cwd });
  const harness = await Harness.open(new MemoryStorage(), { registry, models, env: () => env }, ctx);
  try {
    const { provider, id: modelId } = faux.getModel();
    const root = await harness.root(ctx, { agent: { cwd, model: { provider, modelId } } });
    const submission = await root.submit({ type: "input", content: "Check the skills." }, ctx);
    const settled = await submission.wait(ctx);
    assert.equal(settled.status, "done", JSON.stringify(settled));
    const { items } = await root.entries({}, 10, undefined, ctx);
    const system = items.find((entry) => SystemEntry.is(entry))?.model?.[0];
    assert.equal(system?.role, "system");
    return { system, results: items.filter((entry) => ToolResultEntry.is(entry)) };
  } finally {
    await harness.close(ctx);
  }
}

nodeTest("the selected Durable host can use the packed skills bridge", async (t) => {
  t.diagnostic(JSON.stringify({ host, durableDir, durableVersion, codemodeModuleVersion }));
  using workspace = mkdtempDisposableSync(join(realpathSync(tmpdir()), "pi-skills-durable-"));
  packAndExtract(workspace.path);
  const packed = join(workspace.path, "package");
  const skillsDir = join(packed, "skills");
  const packedHook = hostImports(packed, import.meta.url);
  let bridge;
  try {
    bridge = await import("@fitchmultz/pi-agent-skills/durable");
  } finally {
    packedHook.deregister();
  }

  await t.test("the catalog points to skills and helpers readable from an unrelated project", async () => {
    const cwd = join(workspace.path, "unrelated project");
    mkdirSync(cwd);
    const file = join(skillsDir, "watch-pr", "SKILL.md");
    const helper = join(skillsDir, "watch-pr", "scripts", "watch-pr.mjs");
    const { system, results } = await run(
      cwd,
      [
        fauxAssistantMessage(
          [
            fauxToolCall("read", { path: file }),
            fauxToolCall("bash", { command: `node '${helper.replaceAll("'", "'\\''")}' --help` }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("done"),
      ],
      bridge.createBundledSkillsExtension(),
    );
    const prompt = system.sections?.["skills"];
    assert(typeof prompt === "string");
    assertSkillsCatalog(prompt, skillsDir);
    const output = Object.fromEntries(
      results.map((entry) => {
        const message = entry.model?.[0];
        assert.equal(message?.role, "toolResult");
        assert.equal(message.isError, false, JSON.stringify(message.content));
        const block = message.content[0];
        assert.equal(block?.type, "text");
        return [message.toolName, block.text];
      }),
    );
    assert.equal(output["read"]?.trim(), readFileSync(file, "utf8").trim());
    assert.match(output["bash"] ?? "", /Usage: watch-pr\.mjs/);
  });

  await t.test("explicit invocation makes a manual-only skill available with its arguments", () => {
    const base = join(skillsDir, "lyrics");
    const file = join(base, "SKILL.md");
    const body = readFileSync(file, "utf8")
      .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
      .trim();
    const skill = bridge.expandBundledSkill("lyrics", "  check verse 1\n");
    assert.equal(skill.filePath, file);
    assert(skill.text.includes(body));
    assert.doesNotMatch(skill.text, /disable-model-invocation:/);
    assert.match(skill.text, /<\/skill>\n\ncheck verse 1$/);
  });
});
