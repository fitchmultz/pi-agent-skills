import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import test from "node:test";
import {
  BUNDLED_SKILLS_DIR,
  isRuntimeSkillFile,
  loadBundledPluginSkills,
  loadPluginSkillsFromDir,
} from "@fitchmultz/pi-agent-skills/roam";
import { validateCompanionPaths } from "../roam/bundle.mjs";
import { filesUnder, isRecord, parseJson, skillNames } from "../test-support/source-files.mjs";

await test("the Roam plugin manifest matches the package that ships it", () => {
  const pkg = parseJson(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const plugin = parseJson(readFileSync(new URL("../roam/plugin.json", import.meta.url), "utf8"));
  assert.ok(isRecord(pkg));
  assert.deepEqual(pkg["chord"], { plugins: ["roam"] });
  assert.deepEqual(plugin, {
    name: "fitchmultz.skills",
    title: "Pi Agent Skills",
    version: pkg["version"],
    description: pkg["description"],
  });
});

await test("the public Roam bundle preserves every skill, text companion, and binary font in path order", () => {
  const skills = loadBundledPluginSkills();
  assert.equal(skills.length, 13);
  assert.deepEqual(
    skills.map(({ id }) => id),
    skillNames(BUNDLED_SKILLS_DIR),
  );
  let companions = 0;
  let fonts = 0;
  for (const { id, text, files } of skills) {
    assert.match(id, /^[a-z0-9][a-z0-9-]{0,63}$/);
    const dir = join(BUNDLED_SKILLS_DIR, id);
    assert.deepEqual(Buffer.from(text), readFileSync(join(dir, "SKILL.md")));
    const expected = filesUnder(dir)
      .map((file) => relative(dir, file).split(sep).join("/"))
      .filter((path) => path !== "SKILL.md" && isRuntimeSkillFile(path));
    assert.deepEqual(new Set(files?.map(({ path }) => path)), new Set(expected), id);
    let previous = "";
    for (const { path, content } of files ?? []) {
      assert.ok(previous < path, `${id}: ${previous} before ${path}`);
      previous = path;
      const source = readFileSync(join(dir, path));
      if (path.endsWith(".woff2")) {
        assert.ok(content instanceof Uint8Array && !Buffer.isBuffer(content), path);
        assert.equal(hash("sha256", content), hash("sha256", source), path);
        fonts++;
      } else {
        assert.ok(typeof content === "string", path);
        assert.deepEqual(Buffer.from(content), source, path);
      }
      companions++;
    }
  }
  assert.equal(companions, 113);
  assert.equal(fonts, 8);
});

await test("runtime filtering skips checkout-only directories and files on both path styles", () => {
  for (const path of [
    ".DS_Store",
    "assets/fonts/.DS_Store",
    "bundle.tgz",
    "scripts/pkg-1.0.0.tgz",
    "node_modules",
    "scripts/node_modules",
    "scripts/node_modules/dep/index.js",
    "__pycache__",
    "scripts/__pycache__",
    "scripts/__pycache__/resolve_pi.cpython-315.pyc",
    "scripts/generated.pyc",
    "evals",
    "evals/evals.json",
    "tests",
    "tests/unit/fixture.md",
    "assets/tsconfig.json",
    "scripts/tsconfig.json",
    "scripts/self-test.sh",
    "scripts/test_helper.py",
    "scripts/helper.test.mjs",
  ]) {
    assert.equal(isRuntimeSkillFile(path), false, path);
    assert.equal(isRuntimeSkillFile(path.replaceAll("/", "\\")), false, path);
  }
  assert.ok(isRuntimeSkillFile("references/tests/guide.md"));
});

/** @param {import("node:test").TestContext} t */
function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), "roam-bundle-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "skills");
  const dir = join(root, "demo");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(file, "demo");
  return { temp, root, dir, file };
}

await test("only visible skill directories contribute, with files omitted for an empty bundle", (t) => {
  const { root, dir } = fixture(t);
  mkdirSync(join(root, ".hidden"));
  writeFileSync(join(root, "README.md"), "ignored");
  mkdirSync(join(dir, "scripts", "node_modules", "dep"), { recursive: true });
  writeFileSync(join(dir, "scripts", "node_modules", "dep", "index.js"), "ignored");
  symlinkSync(join(root, "README.md"), join(dir, "scripts", "node_modules", "outside-link"));
  writeFileSync(join(dir, "package.tgz"), Uint8Array.of(0x1f, 0x8b));
  assert.deepEqual(loadBundledPluginSkills(root), [{ id: "demo", text: "demo" }]);
  mkdirSync(join(root, "Bad_Name"));
  writeFileSync(join(root, "Bad_Name", "SKILL.md"), "invalid id");
  assert.throws(() => loadPluginSkillsFromDir(root), /Invalid skill id: Bad_Name/);
});

await test("skill discovery requires an exact SKILL.md entry even on case-insensitive filesystems", (t) => {
  const { root, dir, file } = fixture(t);
  rmSync(file);
  writeFileSync(join(dir, "skill.md"), "wrong case");
  assert.deepEqual(loadPluginSkillsFromDir(root), []);
});

await test("Roam reserves SKILL.md and rejects case-insensitive file and directory collisions", () => {
  // These layouts cannot be created on a case-insensitive source volume.
  for (const paths of [
    ["skill.md"],
    ["Skill.md/example"],
    ["refs/Foo.md", "refs/foo.md"],
    ["sub", "SUB/a.txt"],
    ["SUB/a.txt", "sub"],
  ]) {
    assert.throws(() => validateCompanionPaths(paths.map((path) => ({ path }))), /Conflicting companion path/);
  }
});

await test("SKILL.md must be a regular UTF-8 file, while undecodable or NUL-bearing companions stay binary", (t) => {
  const { root, dir, file } = fixture(t);
  writeFileSync(join(dir, "B-file"), Uint8Array.of(255));
  writeFileSync(join(dir, "a-file"), Uint8Array.of(0));
  writeFileSync(join(dir, "bom.txt"), "\uFEFFexample");
  assert.deepEqual(loadPluginSkillsFromDir(root)[0]?.files, [
    { path: "B-file", content: Uint8Array.of(255) },
    { path: "a-file", content: Uint8Array.of(0) },
    { path: "bom.txt", content: "\uFEFFexample" },
  ]);
  writeFileSync(file, Uint8Array.of(255));
  assert.throws(() => loadPluginSkillsFromDir(root), /utf-8/i);
  rmSync(file);
  assert.deepEqual(loadPluginSkillsFromDir(root), []);
  mkdirSync(file);
  assert.throws(() => loadPluginSkillsFromDir(root), /regular SKILL\.md/);
});

const linkType = process.platform === "win32" ? "junction" : "dir";

await test("skill directories and SKILL.md cannot link outside the bundle", (t) => {
  const { root, temp, file } = fixture(t);
  const outside = join(temp, "outside");
  mkdirSync(outside);
  const external = join(outside, "SKILL.md");
  writeFileSync(external, "external");
  const link = join(root, "alias");
  symlinkSync(outside, link, linkType);
  assert.throws(() => loadPluginSkillsFromDir(root), /outside/);
  rmSync(link);
  rmSync(file);
  symlinkSync(external, file);
  assert.throws(() => loadPluginSkillsFromDir(root), /outside/);
});

await test("companion links keep their logical path but cannot leave the skill, dangle, or loop", (t) => {
  const { root, dir } = fixture(t);
  const refs = join(dir, "refs");
  mkdirSync(refs);
  writeFileSync(join(refs, "example"), "text");
  const link = join(dir, "alias");
  symlinkSync(refs, link, linkType);
  assert.deepEqual(loadPluginSkillsFromDir(root)[0]?.files, [
    { path: "alias/example", content: "text" },
    { path: "refs/example", content: "text" },
  ]);
  rmSync(link);
  symlinkSync(root, link, linkType);
  assert.throws(() => loadPluginSkillsFromDir(root), /outside/);
  rmSync(link);
  symlinkSync(join(dir, "missing"), link);
  assert.throws(() => loadPluginSkillsFromDir(root), /Broken/);
  rmSync(link);
  symlinkSync(dir, link, linkType);
  assert.throws(() => loadPluginSkillsFromDir(root), /Cyclic symlink/);
});
