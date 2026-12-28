import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { assertSkillsCatalog, isRecord, packAndExtract, skillNames } from "../test-support/source-files.mjs";
import { hostImports, identifyHost, packageDir } from "../test-support/verify-6cell-matrix.mjs";

const roamDir = realpathSync(process.env.PI_ROAM_PACKAGE_DIR ?? packageDir("@earendil-works/pi-roam"));
const { host, version: roamVersion } = identifyHost(roamDir, "roam");
const hook = hostImports(roamDir, import.meta.url);
await import("@earendil-works/pi-roam/v1/testing/register");
const { NodeExecutionEnv } = await import("@earendil-works/pi-durable/env/node");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
hook.deregister();

using workspace = mkdtempDisposableSync(join(realpathSync(tmpdir()), "pi-skills-roam-"));
const home = join(workspace.path, "home");
const folder = join(workspace.path, "project");
const target = join(home, ".config", "pi", "skills");
const agent = join(home, ".pi", "agent");
const packed = join(agent, "skills-pkg");
mkdirSync(agent, { recursive: true });
mkdirSync(join(folder, ".git"), { recursive: true });
packAndExtract(workspace.path);
renameSync(join(workspace.path, "package"), packed);
const env = new NodeExecutionEnv({ cwd: folder });
const location = { env, home, folder };
const toolsAt = { tools: async () => ({ location, env }) };
const nearest = { ref: { granted: new Set(["read"]), user: { value: true }, project: { value: true } } };
const holding = { value: { things: new Map([["pi.prompt.skills", [nearest]]]) } };

/**
 * Roam ships prompt plugins as TypeScript source, outside its public declarations.
 * @import {Availability, Budget, Expanded} from "@earendil-works/pi-roam/v1/worker/mentions"
 * @typedef {{ name: string, path: string, source: "project" | "user", disableModelInvocation: boolean }} Skill
 * @typedef {{ location: () => Promise<typeof location>, at: () => Promise<Skill[]> }} Held
 * @typedef {{
 *   available: (subject: {name: string}, at: typeof toolsAt, context: typeof ctx) => Promise<Availability>,
 *   expand: (subject: {name: string}, at: typeof toolsAt, budget: Budget, context: typeof ctx) => Promise<Expanded>
 * }} Worker
 * @typedef {{ contribute: (registry: {name: string}, entries: {type: {name: string}, worker: Worker}[]) => void }} Facet
 * @typedef {{
 *   foundSkills: (where: typeof location, context: typeof ctx) => Promise<{ skills: Skill[], skipped: unknown[] }>,
 *   offered: (skills: Skill[], switches: {user: boolean, project: boolean}) => {offered: Skill[], taken: {path: string, by: string}[]},
 *   skillsSection: (thing: typeof nearest, held: Held) => {render: (input: {conversationId: number}, context: typeof ctx) => Promise<string | undefined>},
 *   skillMentionWorker: (self: Facet, held: Held, things: typeof holding) => void
 * }} Prompt
 */

/**
 * @param {Record<string, unknown>} api
 * @returns {asserts api is Prompt}
 */
function checkExports(api) {
  for (const name of ["foundSkills", "offered", "skillsSection", "skillMentionWorker"]) {
    assert.equal(typeof api[name], "function", `Missing Roam prompt export: ${name}`);
  }
}

/** @type {Record<string, unknown>} */
const prompt = {};
for (const file of ["skills-found", "offered", "skills-section", "skill-expansion"]) {
  /** @type {unknown} */
  const plugin = await import(pathToFileURL(join(roamDir, "plugins", "prompt", `${file}.ts`)).href);
  assert.ok(isRecord(plugin));
  Object.assign(prompt, plugin);
}
checkExports(prompt);
const { foundSkills, offered, skillsSection, skillMentionWorker } = prompt;

/** Capture the expander Roam registers for its skill mention type. @param {Held} held */
function mentionWorker(held) {
  /** @type {Worker[]} */
  const workers = [];
  skillMentionWorker(
    {
      contribute(registry, entries) {
        assert.equal(registry.name, "pi.mentions.expanders");
        for (const entry of entries) {
          if (entry.type.name === "pi.prompt.skill") {
            workers.push(entry.worker);
          }
        }
      },
    },
    held,
    holding,
  );
  assert.equal(workers.length, 1);
  const [worker] = workers;
  assert.ok(worker);
  return worker;
}

await test("Roam ignores coding-agent packages under ~/.pi/agent", async (t) => {
  t.diagnostic(JSON.stringify({ host, roamDir, roamVersion }));
  const found = await foundSkills(location, ctx);
  assert.deepEqual(found.skills, []);
  assert.deepEqual(found.skipped, []);
});

await test("the packaged installer makes all skills available on Roam's execution machine", async () => {
  execFileSync(process.execPath, [join(packed, "scripts/install-roam-skills.mjs"), "--target", target], {
    cwd: folder,
  });
  const found = await foundSkills(location, ctx);
  assert.deepEqual(found.skipped, []);
  const expected = skillNames(resolve(import.meta.dirname, "../skills"));
  assert.deepEqual(
    found.skills.map(({ name }) => name),
    expected,
  );
  for (const skill of found.skills) {
    assert.equal(skill.source, "user");
    assert.equal(skill.disableModelInvocation, skill.name === "lyrics");
  }
  const both = { user: true, project: true };
  const selected = offered(found.skills, both);
  assert.deepEqual(selected.taken, []);
  const held = { location: async () => location, at: async () => found.skills };
  const section = await skillsSection(nearest, held).render({ conversationId: 1 }, ctx);
  assert.ok(section !== undefined);
  assertSkillsCatalog(section, target);
  const worker = mentionWorker(held);
  const siblings = { lyrics: "references/phonetic-rewriting.md", "watch-pr": "scripts/watch-pr.mjs" };
  for (const [name, sibling] of Object.entries(siblings)) {
    const skill = selected.offered.find((item) => item.name === name);
    assert.ok(skill);
    const file = await env.readTextFile(skill.path, ctx);
    assert.ok(file.ok);
    const body = file.value.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
    assert.notEqual(body, "");
    assert.doesNotMatch(body, /^---/);
    assert.deepEqual(await worker.available({ name }, toolsAt, ctx), { kind: "readable" });
    const budget = { bytes: 100_000, lines: 2000, images: 0 };
    const expanded = await worker.expand({ name }, toolsAt, budget, ctx);
    assert.equal(expanded.kind, "expanded");
    assert.deepEqual(expanded.attributes, [["path", skill.path]]);
    assert.deepEqual(expanded.content, [
      {
        type: "text",
        text: `<skill name="${name}" location="${skill.path}">\nReferences are relative to ${join(target, name)}.\n\n${body}\n</skill>`,
      },
    ]);
    const path = await env.joinPath([skill.path, "..", ...sibling.split("/")], ctx);
    assert.ok(path.ok);
    const asset = await env.readTextFile(path.value, ctx);
    assert.ok(asset.ok && asset.value.length > 0);
  }

  const handoff = join(folder, ".pi/skills/handoff");
  mkdirSync(handoff, { recursive: true });
  const override = join(handoff, "SKILL.md");
  writeFileSync(override, "---\nname: handoff\ndescription: Project instructions\n---\nUse the project handoff.\n");
  const next = await foundSkills(location, ctx);
  const merged = offered(next.skills, both);
  assert.deepEqual(
    merged.offered.filter(({ name }) => name === "handoff").map(({ path }) => path),
    [override],
  );
  assert.deepEqual(merged.taken, [{ path: join(target, "handoff/SKILL.md"), source: "user", by: override }]);
  const project = offered(next.skills, { user: false, project: true });
  assert.deepEqual(
    project.offered.map(({ path }) => path),
    [override],
  );
});
