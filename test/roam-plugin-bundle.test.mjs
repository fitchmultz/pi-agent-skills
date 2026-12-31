import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { compareStrings, filesUnder, isRecord, parseJson, skillNames } from "../test-support/source-files.mjs";

const linkType = process.platform === "win32" ? "junction" : "dir";

/**
 * @param {import("node:test").TestContext} t
 * @returns {{ temp: string, root: string, dir: string, file: string }}
 */
function fixture(t) {
  const workspace = mkdtempDisposableSync(join(tmpdir(), "roam-bundle-"));
  t.after(() => workspace.remove());
  const temp = workspace.path;
  const root = join(temp, "skills");
  const dir = join(root, "demo");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(file, "demo");
  return { temp, root, dir, file };
}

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
  const names = skillNames(BUNDLED_SKILLS_DIR);
  assert.ok(names.length > 0);
  assert.deepEqual(
    skills.map(({ id }) => id),
    names,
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
      assert.ok(compareStrings(previous, path) < 0, `${id}: ${previous} before ${path}`);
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
  assert.ok(companions > 0, "expected bundled companion files");
  assert.ok(fonts > 0, "expected bundled binary font companions");
});

await test("runtime filtering classifies checkout-only and runtime paths on both path styles", () => {
  const cases = /** @type {const} */ ([
    [".DS_Store", false],
    ["assets/fonts/.DS_Store", false],
    ["bundle.tgz", false],
    ["scripts/pkg-1.0.0.tgz", false],
    ["node_modules", false],
    ["scripts/node_modules/dep/index.js", false],
    ["__pycache__", false],
    ["scripts/__pycache__/resolve_pi.cpython-315.pyc", false],
    ["scripts/generated.pyc", false],
    ["evals", false],
    ["evals/evals.json", false],
    ["tests", false],
    ["tests/unit/fixture.md", false],
    ["assets/tsconfig.json", false],
    ["scripts/tsconfig.json", false],
    ["scripts/self-test.sh", false],
    ["scripts/test_helper.py", false],
    ["scripts/helper.test.mjs", false],
    ["references/tests/guide.md", true],
    ["references/tsconfig.json", true],
    ["scripts/helper.mjs", true],
  ]);
  for (const [path, expected] of cases) {
    assert.equal(isRuntimeSkillFile(path), expected, path);
    assert.equal(isRuntimeSkillFile(path.replaceAll("/", "\\")), expected, path);
  }
});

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

await test("companions preserve BOM text in path order while undecodable or NUL-bearing files stay binary", (t) => {
  const { root, dir } = fixture(t);
  writeFileSync(join(dir, "B-file"), Uint8Array.of(255));
  writeFileSync(join(dir, "a-file"), Uint8Array.of(0));
  writeFileSync(join(dir, "bom.txt"), "\uFEFFexample");
  assert.deepEqual(loadPluginSkillsFromDir(root)[0]?.files, [
    { path: "B-file", content: Uint8Array.of(255) },
    { path: "a-file", content: Uint8Array.of(0) },
    { path: "bom.txt", content: "\uFEFFexample" },
  ]);
});

await test("SKILL.md must be a regular UTF-8 file, and directories without it are ignored", (t) => {
  const { root, file } = fixture(t);
  writeFileSync(file, Uint8Array.of(255));
  assert.throws(() => loadPluginSkillsFromDir(root), /utf-8/i);
  rmSync(file);
  assert.deepEqual(loadPluginSkillsFromDir(root), []);
  mkdirSync(file);
  assert.throws(() => loadPluginSkillsFromDir(root), /regular SKILL\.md/);
});

await test("in-skill companion symlinks preserve their logical path", (t) => {
  const { root, dir } = fixture(t);
  const refs = join(dir, "refs");
  mkdirSync(refs);
  writeFileSync(join(refs, "example"), "text");
  symlinkSync(refs, join(dir, "alias"), linkType);
  assert.deepEqual(loadPluginSkillsFromDir(root)[0]?.files, [
    { path: "alias/example", content: "text" },
    { path: "refs/example", content: "text" },
  ]);
});

/** @type {readonly [string, (state: ReturnType<typeof fixture>) => void, RegExp][]} */
const rejectedBundleLinks = [
  [
    "an escaping skill directory",
    ({ root, temp }) => {
      const outside = join(temp, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "SKILL.md"), "external");
      symlinkSync(outside, join(root, "alias"), linkType);
    },
    /outside/,
  ],
  [
    "an escaping SKILL.md",
    ({ temp, file }) => {
      const outside = join(temp, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "SKILL.md"), "external");
      rmSync(file);
      symlinkSync(join(outside, "SKILL.md"), file);
    },
    /outside/,
  ],
  ["a cyclic skill directory", ({ root }) => symlinkSync(root, join(root, "loop"), linkType), /Cyclic symlink/],
  ["an escaping companion link", ({ root, dir }) => symlinkSync(root, join(dir, "alias"), linkType), /outside/],
  ["a broken companion link", ({ dir }) => symlinkSync(join(dir, "missing"), join(dir, "alias")), /Broken/],
  ["a cyclic companion link", ({ dir }) => symlinkSync(dir, join(dir, "alias"), linkType), /Cyclic symlink/],
];

for (const [label, setup, expectedError] of rejectedBundleLinks) {
  await test(`bundle loading rejects ${label}`, (t) => {
    const state = fixture(t);
    setup(state);
    assert.throws(() => loadPluginSkillsFromDir(state.root), expectedError);
  });
}
