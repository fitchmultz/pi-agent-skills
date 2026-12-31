import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  createBundledSkillsExtension,
  discoverBundledSkills,
  expandBundledSkill,
  formatBundledSkillsPrompt,
} from "@fitchmultz/pi-agent-skills/durable";

/** @param {string} file @param {string} text */
function write(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** @param {string} root @param {string} name @param {string} header */
function addSkill(root, name, header) {
  const file = join(root, name, "SKILL.md");
  write(file, `\uFEFF---\r\n${header}\r\n---\r\n\r\nUse the helper.\r\n`);
  return file;
}

await test("Durable discovers only direct, visible, exact-case skill files and reads their frontmatter", () => {
  using workspace = mkdtempDisposableSync(join(tmpdir(), "durable-skills-"));
  const skillsDir = workspace.path;
  addSkill(skillsDir, ".hidden", "");
  addSkill(skillsDir, "nested/child", "");
  write(join(skillsDir, "lowercase", "skill.md"), "---\ndescription: Wrong case\n---\n");
  addSkill(skillsDir, "a", "name: 'z'\ndescription: 'You''re here: #1' # comment\nmetadata:\n  name: ignored");
  addSkill(skillsDir, "b", 'name: "first"\ndescription: >-\n  Use this\n  for tasks.\ndisable-model-invocation: True');
  assert.deepEqual(
    discoverBundledSkills({ skillsDir }).map(({ name, description, disableModelInvocation }) => [
      name,
      description,
      disableModelInvocation,
    ]),
    [
      ["first", "Use this for tasks.", true],
      ["z", "You're here: #1", false],
    ],
  );
});

for (const [name, text, message] of /** @type {const} */ ([
  ["missing frontmatter", "No frontmatter\n", /Missing frontmatter/],
  ["unclosed frontmatter", "---\nname: invalid\n", /Unterminated frontmatter/],
  ["empty description", "---\ndescription: '   '\n---\nBody\n", /Missing skill description/],
])) {
  await test(`Durable identifies the invalid file for ${name}`, () => {
    using workspace = mkdtempDisposableSync(join(tmpdir(), "durable-skills-"));
    const file = join(workspace.path, "invalid", "SKILL.md");
    write(file, text);
    assert.throws(
      () => discoverBundledSkills({ skillsDir: workspace.path }),
      (error) => {
        assert(error instanceof Error);
        assert.match(error.message, message);
        assert(error.message.includes(file));
        return true;
      },
    );
  });
}

await test("Durable decodes YAML escapes without swallowing a trailing comment", () => {
  using workspace = mkdtempDisposableSync(join(tmpdir(), "durable-skills-"));
  const skillsDir = workspace.path;
  addSkill(skillsDir, "escaped", String.raw`description: "\x41\u0042\U0001F600\\\"\n\r\t\0\/\ \q" # comment`);
  assert.equal(discoverBundledSkills({ skillsDir })[0]?.description, 'AB😀\\"\n\r\t\0/ \\q');
});

await test("Durable escapes XML fields and strips forbidden characters from its read-tool catalog", () => {
  using workspace = mkdtempDisposableSync(join(tmpdir(), "durable-skills-"));
  const skillsDir = workspace.path;
  const file = addSkill(
    skillsDir,
    "name & path",
    String.raw`name: "a&<>\"'"
description: "a&<>\"'\0\b\v\f\e\x1f\ufffe\uffff\t\n\rb"`,
  );
  const prompt = formatBundledSkillsPrompt(discoverBundledSkills({ skillsDir }));
  assert(prompt !== undefined);
  assert.match(prompt, /Use the read tool/);
  const entity = "&amp;&lt;&gt;&quot;&apos;";
  assert(prompt.includes(`<name>a${entity}</name>`));
  assert(prompt.includes(`<description>a${entity}\t\n\rb</description>`));
  assert(prompt.includes(`<location>${file.replaceAll("&", "&amp;")}</location>`));
});

await test("Durable omits an empty catalog and reports unknown explicit skill names", () => {
  using workspace = mkdtempDisposableSync(join(tmpdir(), "durable-skills-"));
  const skillsDir = workspace.path;
  addSkill(skillsDir, "manual", "description: A manual-only skill\ndisable-model-invocation: true");
  assert.equal(formatBundledSkillsPrompt(discoverBundledSkills({ skillsDir })), undefined);
  assert.throws(() => expandBundledSkill("missing", "", { skillsDir }), /Unknown bundled skill: missing/);
});

await test("Durable can exclude skills from the untagged catalog case-insensitively", () => {
  const extension = createBundledSkillsExtension({ name: "local", exclude: ["DoGfOOd"] });
  assert.equal(extension.name, "local");
  const [section] = extension.sections;
  assert.equal(section.key, "skills");
  assert.equal(section.tag, false);
  const prompt = section.render();
  assert(prompt !== undefined);
  assert.doesNotMatch(prompt, /<name>dogfood<\/name>/);
  assert.match(prompt, /<name>watch-pr<\/name>/);
});
