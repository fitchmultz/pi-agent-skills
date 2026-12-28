import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  BUNDLED_SKILLS_DIR,
  createBundledSkillsExtension,
  discoverBundledSkills,
  expandBundledSkill,
  formatBundledSkillsPrompt,
} from "@fitchmultz/pi-agent-skills/durable";
import { MANUAL_ONLY_SKILLS, skillNames } from "../test-support/source-files.mjs";

/**
 * @param {import("node:test").TestContext} t
 * @returns {string}
 */
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "durable-skills-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * @param {string} dir
 * @param {string} name
 * @param {string} header
 * @returns {string}
 */
function addSkill(dir, name, header) {
  const baseDir = join(dir, name);
  mkdirSync(baseDir, { recursive: true });
  const filePath = join(baseDir, "SKILL.md");
  writeFileSync(filePath, `\uFEFF---\r\n${header}\r\n---\r\n\r\nUse the helper.\r\n`);
  return filePath;
}

await test("the public Durable entry point imports only Node built-ins", () => {
  const source = readFileSync(new URL(import.meta.resolve("@fitchmultz/pi-agent-skills/durable")), "utf8");
  const { importedFiles } = ts.preProcessFile(source, true, true);
  assert.ok(importedFiles.length > 0);
  for (const { fileName } of importedFiles) {
    assert.ok(fileName.startsWith("node:") && isBuiltin(fileName), `Unexpected runtime import: ${fileName}`);
  }
});

await test("all bundled skills are discoverable, with manual-only skills available only by explicit request", () => {
  assert.ok(isAbsolute(BUNDLED_SKILLS_DIR));
  assert.equal(BUNDLED_SKILLS_DIR, fileURLToPath(new URL("../skills", import.meta.url)));
  const skills = discoverBundledSkills();
  assert.equal(skills.length, 13);
  assert.deepEqual(
    skills.map((skill) => skill.name),
    skillNames(BUNDLED_SKILLS_DIR),
  );
  for (const skill of skills) {
    assert.equal(skill.baseDir, join(BUNDLED_SKILLS_DIR, skill.name));
    assert.equal(skill.filePath, join(skill.baseDir, "SKILL.md"));
    assert.ok(skill.description.length > 0);
    assert.equal(skill.disableModelInvocation, MANUAL_ONLY_SKILLS.includes(skill.name));
  }
  const prompt = formatBundledSkillsPrompt();
  assert.ok(prompt !== undefined);
  assert.equal(prompt.match(/<skill>/g)?.length, skills.length - MANUAL_ONLY_SKILLS.length);
  for (const name of MANUAL_ONLY_SKILLS) {
    assert.doesNotMatch(prompt, new RegExp(`<name>${name}</name>`));
  }
  assert.equal(formatBundledSkillsPrompt(skills.filter((skill) => skill.disableModelInvocation)), undefined);
});

await test("only direct, visible skill directories count; names, nested fields, and folded descriptions parse correctly", (t) => {
  const skillsDir = fixture(t);
  writeFileSync(join(skillsDir, ".DS_Store"), "");
  addSkill(skillsDir, ".hidden", "");
  addSkill(skillsDir, "nested/child", "");
  addSkill(skillsDir, "a", "name: 'z'\ndescription: 'You''re here: #1' # comment\nmetadata:\n  name: ignored");
  addSkill(skillsDir, "b", 'name: "first"\ndescription: >-\n  Use this\n  for tasks.\ndisable-model-invocation: True');
  const skills = discoverBundledSkills({ skillsDir });
  assert.deepEqual(
    skills.map(({ name, description, disableModelInvocation }) => [name, description, disableModelInvocation]),
    [
      ["first", "Use this for tasks.", true],
      ["z", "You're here: #1", false],
    ],
  );
  addSkill(skillsDir, "blank", "description: '   '");
  assert.throws(() => discoverBundledSkills({ skillsDir }), /description.*blank/);
});

await test("skill discovery requires an exact-case SKILL.md entry", (t) => {
  const skillsDir = fixture(t);
  const baseDir = join(skillsDir, "lowercase");
  mkdirSync(baseDir);
  writeFileSync(join(baseDir, "skill.md"), "---\nname: lowercase\ndescription: Wrong case\n---\n");
  assert.deepEqual(discoverBundledSkills({ skillsDir }), []);
});

await test("frontmatter errors distinguish missing and unterminated blocks from missing descriptions", (t) => {
  const skillsDir = fixture(t);
  const baseDir = join(skillsDir, "invalid");
  mkdirSync(baseDir);
  const filePath = join(baseDir, "SKILL.md");
  writeFileSync(filePath, "No frontmatter\n");
  assert.throws(() => discoverBundledSkills({ skillsDir }), /Missing frontmatter in .*SKILL\.md/);
  writeFileSync(filePath, "---\nname: invalid\n");
  assert.throws(() => discoverBundledSkills({ skillsDir }), /Unterminated frontmatter in .*SKILL\.md/);
  writeFileSync(filePath, "---\nname: invalid\n---\nBody\n");
  assert.throws(() => discoverBundledSkills({ skillsDir }), /Missing skill description in .*SKILL\.md/);
  writeFileSync(filePath, "---\n---\nBody\n");
  assert.throws(() => discoverBundledSkills({ skillsDir }), /Missing skill description in .*SKILL\.md/);
});

await test("double-quoted YAML escapes decode without losing unknown escapes or consuming trailing comments", (t) => {
  const skillsDir = fixture(t);
  addSkill(skillsDir, "escaped", String.raw`description: "\x41\u0042\U0001F600\\\"\n\r\t\0\/\ \q" # comment`);
  assert.equal(discoverBundledSkills({ skillsDir })[0]?.description, 'AB😀\\"\n\r\t\0/ \\q');
});

await test("YAML control escapes cannot produce forbidden XML characters in the prompt", (t) => {
  const skillsDir = fixture(t);
  addSkill(skillsDir, "control", String.raw`description: "a\0\b\v\f\e\x1f\ufffe\uffff\t\n\rb"`);
  const prompt = formatBundledSkillsPrompt(discoverBundledSkills({ skillsDir }));
  assert.ok(prompt !== undefined);
  assert.ok(prompt.includes("<description>a\t\n\rb</description>"));
});

await test("prompt escapes all XML fields and follows Pi's read-tool format", () => {
  const raw = `&<>"'`;
  const entity = "&amp;&lt;&gt;&quot;&apos;";
  assert.equal(
    formatBundledSkillsPrompt([
      { name: raw, description: raw, baseDir: "/", filePath: raw, disableModelInvocation: false },
    ]),
    [
      "The following skills provide specialized instructions for specific tasks.",
      "Use the read tool to load a skill's file when the task matches its description.",
      "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
      "",
      "<available_skills>",
      "  <skill>",
      `    <name>${entity}</name>`,
      `    <description>${entity}</description>`,
      `    <location>${entity}</location>`,
      "  </skill>",
      "</available_skills>",
    ].join("\n"),
  );
});

await test("expansion strips frontmatter, preserves the body, and appends trimmed arguments", (t) => {
  const skillsDir = fixture(t);
  const filePath = addSkill(skillsDir, "demo", "description: A test");
  const baseDir = join(skillsDir, "demo");
  assert.deepEqual(expandBundledSkill("demo", " \n", { skillsDir }), {
    name: "demo",
    filePath,
    baseDir,
    text: `<skill name="demo" location="${filePath}">\nReferences are relative to ${baseDir}.\n\nUse the helper.\n</skill>`,
  });
  const lyrics = expandBundledSkill("lyrics", "  example\n");
  assert.equal(lyrics.filePath, join(BUNDLED_SKILLS_DIR, "lyrics", "SKILL.md"));
  assert.match(lyrics.text, /^<skill name="lyrics" location="/);
  assert.doesNotMatch(lyrics.text, /disable-model-invocation: true/);
  assert.ok(lyrics.text.endsWith("</skill>\n\nexample"));
  assert.throws(() => expandBundledSkill("missing"), /Unknown bundled skill: missing/);
});

await test("Durable gets one untagged, repeatable prompt section with case-insensitive exclusions", () => {
  const extension = createBundledSkillsExtension();
  assert.equal(extension.name, "pi-agent-skills");
  assert.equal(extension.sections.length, 1);
  const [section] = extension.sections;
  assert.equal(section.key, "skills");
  assert.equal(section.tag, false);
  const prompt = section.render();
  assert.equal(prompt, formatBundledSkillsPrompt());
  assert.equal(section.render(), prompt);
  const custom = createBundledSkillsExtension({ name: "local", exclude: ["DoGfOOd"] });
  assert.equal(custom.name, "local");
  assert.equal(
    custom.sections[0].render(),
    formatBundledSkillsPrompt(discoverBundledSkills().filter((s) => s.name !== "dogfood")),
  );
});
