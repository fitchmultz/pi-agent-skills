import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { discoverBundledSkills } from "../durable/index.mjs";
import {
  assertSkillsCatalog,
  isRecord,
  MANUAL_ONLY_SKILLS,
  packAndExtract,
  skillNames,
} from "../test-support/source-files.mjs";
import { hostImports, identifyHost, packageDir } from "../test-support/verify-6cell-matrix.mjs";

const roamDir = realpathSync(process.env.PI_ROAM_PACKAGE_DIR ?? packageDir("@earendil-works/pi-roam"));
const { host, version: roamVersion } = identifyHost(roamDir, "roam");
const roamPkgUrl = pathToFileURL(join(roamDir, "package.json")).href;
const chordPrefix = `${pathToFileURL(packageDir("@earendil-works/chord", join(roamDir, "package.json"))).href}/`;
// Chord declares `ws` as an optional peer; npm can nest `ws` under pi-roam when top-level `ws` is pruned.
const chordWsHook = registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (
        specifier === "ws" &&
        context.parentURL?.startsWith(chordPrefix) === true &&
        isRecord(error) &&
        error.code === "ERR_MODULE_NOT_FOUND"
      ) {
        return next(specifier, { ...context, parentURL: roamPkgUrl });
      }
      throw error;
    }
  },
});
test.after(() => chordWsHook.deregister());
const hook = hostImports(roamDir, import.meta.url);
await import("@earendil-works/pi-roam/v1/testing/register");
const { NodeExecutionEnv } = await import("@earendil-works/pi-durable/env/node");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
const { epochNow, epochPlus, PI_WORKSPACE, until, withAbortSignal } = await import("@earendil-works/pi-roam/v1");
const { Machine, ThisDevice } = await import("@earendil-works/pi-roam/v1/environments");
const promptApi = await import("@earendil-works/pi-roam/v1/prompt");
const { OneThing } = await import("@earendil-works/pi-roam/v1/server");
const { builtInPlugin, ids, owner, ROOT_CONVERSATION, TEST_MODEL_PROVIDER, testHarness, testPlugin, testServer } =
  await import("@earendil-works/pi-roam/v1/testing");
const { envPathsOn, fauxAssistantMessage } = await import("@earendil-works/pi-roam/v1/worker");
const { Expansion } = await import("@earendil-works/pi-roam/v1/worker/mentions");
hook.deregister();
const hasPluginSkills = "PluginSkills" in promptApi;
if (host === "fork") {
  assert.equal(hasPluginSkills, true, "Fitch Pi Roam must provide PluginSkills");
}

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
const packedHook = hostImports(packed, import.meta.url);
const { BUNDLED_SKILLS_DIR, loadBundledPluginSkills } = await import("@fitchmultz/pi-agent-skills/roam");
packedHook.deregister();
const bundle = loadBundledPluginSkills();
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

await test("Roam ignores coding-agent packages and skills under ~/.pi/agent", async (t) => {
  t.diagnostic(JSON.stringify({ host, roamDir, roamVersion }));
  const codingAgentSkill = join(agent, "skills", "coding-agent-only", "SKILL.md");
  mkdirSync(dirname(codingAgentSkill), { recursive: true });
  writeFileSync(codingAgentSkill, "---\nname: coding-agent-only\ndescription: Not a Roam skill\n---\n");
  const found = await foundSkills(location, ctx);
  assert.deepEqual(found.skills, []);
  assert.deepEqual(found.skipped, []);
});

await test("the packed Roam export supplies the full bundle without a Roam peer installed", () => {
  assert.equal(BUNDLED_SKILLS_DIR, join(packed, "skills"));
  assert.deepEqual(
    bundle.map(({ id }) => id),
    skillNames(resolve(import.meta.dirname, "../skills")),
  );
  const files = bundle.flatMap((skill) => skill.files ?? []);
  assert.equal(files.length, 93);
  assert.equal(files.filter(({ content }) => content instanceof Uint8Array).length, 8);
});

if (!hasPluginSkills) {
  for (const kind of /** @type {const} */ (["server", "worker"])) {
    await test(`Roam without PluginSkills loads the packed ${kind} facet as a no-op`, async () => {
      // testPlugin runs Chord's discoverPlugins, buildFacet, evaluateFacet, and
      // host.load with Roam's actual API, platform, and per-process modules.
      const facet = kind === "server" ? { kind } : { kind, session: ids.session("compat") };
      const runtime = await testPlugin(join(packed, "roam"), facet, ctx);
      try {
        assert.equal(runtime.plugin.name, "skills-pkg/roam");
        assert.deepEqual(runtime.unserved(), []);
        assert.deepEqual(runtime.errors, []);
      } finally {
        await runtime.close(ctx);
      }
    });
  }
} else {
  await test("Roam serves the packed plugin to the picker, prompt, and mentions without installing skills", async (t) => {
    await exercisePlugin(t);
  });
}

/**
 * The checker and picker contracts are internal to the selected Roam checkout.
 * @import {Contract, KindName} from "@earendil-works/pi-roam/v1"
 * @import {MentionTypeName} from "@earendil-works/pi-roam/v1/mentions"
 * @typedef {{ level: "warning" | "error", path: string, text: string }} Finding
 * @typedef {{
 *   checkPluginRepository: (dir: string, version: string, context: typeof ctx) => Promise<Finding[]>,
 *   harnessBuiltIns: (...names: string[]) => string[],
 *   SkillsList: Contract, BundledSkills: Contract, SkillMention: {name: MentionTypeName}
 * }} PluginApi
 * @param {Record<string, unknown>} api
 * @returns {asserts api is PluginApi}
 */
function checkPluginExports(api) {
  assert.equal(typeof api.checkPluginRepository, "function");
  assert.equal(typeof api.harnessBuiltIns, "function");
  for (const key of ["SkillsList", "BundledSkills", "SkillMention"]) {
    const value = api[key];
    assert.ok(isRecord(value) && typeof value.name === "string", `Missing Roam export: ${key}`);
  }
}

async function pluginApi() {
  // Initialize the source API before the checker's circular imports, as the Roam CLI does.
  await import(pathToFileURL(join(roamDir, "src/api/v1/index.ts")).href);
  /** @type {Record<string, unknown>} */
  const api = {};
  for (const file of [
    "src/plugin-kit/check.ts",
    "test/support.ts",
    "plugins/prompt/skills-list.ts",
    "plugins/prompt/skill-mention.ts",
  ]) {
    /** @type {unknown} */
    const mod = await import(pathToFileURL(join(roamDir, file)).href);
    assert.ok(isRecord(mod));
    Object.assign(api, mod);
  }
  checkPluginExports(api);
  return api;
}

/** @param {import("node:test").TestContext} t */
async function exercisePlugin(t) {
  const { checkPluginRepository, harnessBuiltIns, SkillsList, BundledSkills, SkillMention } = await pluginApi();
  const findings = await checkPluginRepository(packed, roamVersion, ctx);
  for (const finding of findings.filter(({ level }) => level === "warning")) {
    t.diagnostic(`${finding.path}: ${finding.text}`);
  }
  assert.deepEqual(
    findings.filter(({ level }) => level === "error"),
    [],
  );

  // The server has its own home. The in-process worker resolves ~ from the test process.
  await using cleanup = new AsyncDisposableStack();
  for (const key of ["HOME", "USERPROFILE", "LOCALAPPDATA"]) {
    const previous = process.env[key];
    process.env[key] = home;
    cleanup.defer(() => {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    });
  }
  const context = withAbortSignal(AbortSignal.timeout(60_000), ctx);
  const server = await testServer(
    { plugins: [TEST_MODEL_PROVIDER, packed], leaveOut: harnessBuiltIns("prompt", "mentions"), bases: "installed" },
    context,
  );
  cleanup.defer(() => server.close(ctx));
  assert.ok(!existsSync(target) && !existsSync(join(server.home, ".config/pi/skills")));
  /** @param {KindName} kind */
  const one = (kind) =>
    server.host.root(async (c) => until((await c.get(OneThing, { kind })).thing, (id) => id !== "", c), context);
  const machine = ids.thing(await one(ThisDevice.name), Machine);
  const { SkillsKind } = promptApi;
  const thing = ids.thing(await one(SkillsKind.name), SkillsKind);
  const client = await server.client(await owner(server, context), context);
  const switches = await client.get(SkillsKind.contract, { workspace: PI_WORKSPACE, thing }, context);
  cleanup.defer(() => switches.release());
  assert.ok(switches.set);
  await switches.set({ user: false, project: false }, context);

  const work = ids.folder(join(server.home, "work"));
  const override = join(work, ".pi/skills/watch-pr/SKILL.md");
  mkdirSync(dirname(override), { recursive: true });
  writeFileSync(override, "---\nname: watch-pr\ndescription: Project review\n---\nProject review instructions.\n");
  const at = { machine, folder: work };
  const harness = await testHarness(
    server,
    {
      plugins: [...["prompt", "environments", "mentions"].map(builtInPlugin), packed],
      location: at,
    },
    context,
  );
  cleanup.defer(() => harness.close(ctx));
  const hints = discoverBundledSkills().map(({ name, description }) => ({ name, description }));
  const list = await client.get(SkillsList, { workspace: harness.workspace, ...at }, context);
  cleanup.defer(() => list.release());
  const worker = await harness.host.get(BundledSkills, { session: harness.session }, context);
  cleanup.defer(() => worker.release());
  /** @param {unknown} member */
  function assertHints(member) {
    assert.ok(isRecord(member));
    assert.deepEqual(member.value, hints);
  }
  assertHints(list.bundled);
  assertHints(worker.skills);

  const active = await harness.host.get(SkillsKind.contract, { workspace: harness.workspace, thing }, context);
  cleanup.defer(() => active.release());
  const { project, user } = active;
  assert.ok(project);
  assert.equal(user?.value, false);
  assert.equal(project.value, false);
  const section = async () => {
    harness.respond([fauxAssistantMessage("ok")]);
    assert.equal((await harness.ask("Show the available skills.", context)).status, "done");
    const text = harness.sections().get("skills");
    assert.ok(text !== undefined);
    return text;
  };
  const initial = await section();
  const { uploads } = envPathsOn(process.platform, process.env, home);
  const paths = checkMaterialized(uploads);
  /** @param {string} name */
  const pathOf = (name) => {
    const path = paths.get(name);
    assert.ok(path !== undefined, name);
    return path;
  };
  assertSkillsCatalog(initial, pathOf);
  /**
   * @param {string} name
   * @param {string} path
   * @param {"plugin"} [source]
   */
  const mention = async (name, path, source) => {
    const subject = source === undefined ? { name } : { name, source };
    const { mentions } = await harness.host.root(
      async (c) =>
        (await c.get(Expansion, {})).expand(
          {
            conversation: ROOT_CONVERSATION,
            text: `@${name}`,
            mentions: [{ type: SkillMention.name, subject, label: name, at: 0, end: name.length + 1 }],
            deadline: epochPlus(epochNow(), 30_000),
          },
          c,
        ),
      context,
    );
    const [expanded] = mentions;
    assert.equal(expanded?.mention.outcome, "expanded");
    const body = readFileSync(path, "utf8")
      .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
      .trim();
    const block = `<skill name="${name}" location="${path}">\nReferences are relative to ${dirname(path)}.\n\n${body}\n</skill>`;
    assert.ok(
      expanded.content.some((entry) => entry.type === "text" && entry.text === block),
      name,
    );
  };
  await mention("lyrics", pathOf("lyrics"), "plugin");
  await mention("handoff", pathOf("handoff"), "plugin");
  await mention("watch-pr", pathOf("watch-pr"));
  const script = join(dirname(pathOf("watch-pr")), "scripts/watch-pr.mjs");
  assert.match(
    execFileSync(process.execPath, [script, "--help"], { cwd: work, encoding: "utf8" }),
    /^Usage: watch-pr\.mjs/,
  );

  await switches.set({ project: true }, context);
  await until(project, (value) => value, context);
  assertSkillsCatalog(await section(), (name) => (name === "watch-pr" ? override : pathOf(name)));
  await mention("watch-pr", override);
  await mention("watch-pr", pathOf("watch-pr"), "plugin");
  await switches.set({ project: false }, context);
  await until(project, (value) => !value, context);
  assertSkillsCatalog(await section(), pathOf);
  await mention("watch-pr", pathOf("watch-pr"));
  assert.deepEqual(harness.errors, []);
  assert.deepEqual(server.errors, []);
}

/** @param {string} uploads */
function checkMaterialized(uploads) {
  // Roam uses the sanitized Chord path (skills-pkg/roam), not plugin.json's name.
  const root = join(uploads, ".plugin-skills", "skills-pkg_roam");
  /** @type {Map<string, string>} */
  const paths = new Map();
  for (const { id, files } of bundle) {
    const matches = globSync(`*/${id}/SKILL.md`, { cwd: root });
    assert.equal(matches.length, 1, id);
    const [match] = matches;
    assert.ok(match !== undefined);
    assert.match(match, /^[a-f0-9]{12}[/\\]/);
    const path = join(root, match);
    paths.set(id, path);
    for (const file of ["SKILL.md", ...(files ?? []).map((entry) => entry.path)]) {
      const source = resolve(import.meta.dirname, "../skills", id, file);
      assert.deepEqual(readFileSync(join(dirname(path), file)), readFileSync(source), `${id}/${file}`);
    }
  }
  return paths;
}

await test("the packaged installer's default target makes all skills available on Roam's execution machine", async () => {
  execFileSync(process.execPath, [join(packed, "scripts/install-roam-skills.mjs")], {
    cwd: folder,
    env: { ...process.env, HOME: home, USERPROFILE: home },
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
    assert.equal(skill.disableModelInvocation, MANUAL_ONLY_SKILLS.includes(skill.name));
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
