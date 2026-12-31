import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { laneFiles } from "../test-support/run-lane.mjs";
import { compareStrings, filesUnder, isRecord, parseJson, skillNames } from "../test-support/source-files.mjs";

const root = path.resolve(import.meta.dirname, "..");
const skillsDir = path.join(root, "skills");

/** @param {string} file */
function readJson(file) {
  return parseJson(readFileSync(file, "utf8"));
}

await test("the Git-only package exposes the bundled skills to Pi", () => {
  const manifest = readJson(path.join(root, "package.json"));
  assert.ok(isRecord(manifest) && isRecord(manifest["pi"]), "package.json must declare a Pi package");
  assert.equal(manifest["private"], true, "the bundle must not be publishable to npm");
  assert.deepEqual(manifest["pi"]["skills"], ["./skills"]);
  assert.deepEqual(skillNames(skillsDir), [
    "benchmark-checklist",
    "code-smells",
    "deslop",
    "diagram-creation",
    "dogfood",
    "handoff",
    "lyrics",
    "pi-development",
    "spin-off",
    "ssh-unix-ops",
    "ux-review",
    "visual-design",
    "watch-pr",
  ]);
});

await test("static and runtime lanes cover every flat suite exactly once", () => {
  const discovered = globSync("test/*.test.mjs", { cwd: root })
    .map((file) => file.split(path.sep).join("/"))
    .sort(compareStrings);
  const staticLane = laneFiles("static");
  const runtimeLane = laneFiles("runtime");
  assert.ok(staticLane.includes("test/package.test.mjs"), "package checks do not need a Pi host");
  assert.ok(runtimeLane.includes("test/discovery.test.mjs"), "native discovery needs the selected Pi host");
  assert.deepEqual([...staticLane, ...runtimeLane].sort(compareStrings), discovered);
  assert.deepEqual(laneFiles("all"), discovered);
});

await test("skill entry points have valid discovery metadata and fit the instruction budget", () => {
  for (const skill of skillNames(skillsDir)) {
    const file = `${skill}/SKILL.md`;
    const source = readFileSync(path.join(skillsDir, file), "utf8");
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(source)?.[1];
    assert.ok(frontmatter !== undefined, `${file}: missing YAML frontmatter`);
    /** @type {unknown} */
    const metadata = parse(frontmatter);
    assert.ok(isRecord(metadata), `${file}: expected a YAML mapping`);
    assert.equal(metadata["name"], skill, `${file}: name must match the skill directory`);
    assert.ok(
      typeof metadata["description"] === "string" && metadata["description"].trim().length > 0,
      `${file}: missing description`,
    );
    const lines = source.trimEnd().split("\n").length;
    assert.ok(lines < 500, `${file}: expected fewer than 500 lines, got ${String(lines)}`);
  }
});

await test("bundled files use portable paths and executable shell and Python entry points", () => {
  for (const file of filesUnder(skillsDir)) {
    if (/\.(?:[cm]?[jt]sx?|json|md|py|sh|ya?ml)$/u.test(file)) {
      const name = path.relative(root, file);
      const source = readFileSync(file, "utf8");
      assert.doesNotMatch(source, /\/Users\/mitchfultz(?:\/|['"\s]|$)/u, `${name}: author-local home path`);
      if (/\.(?:py|sh)$/u.test(file) && source.startsWith("#!")) {
        assert.notEqual(statSync(file).mode & 0o111, 0, `${name} must be executable`);
      }
    }
  }
});

await test("skill evaluation fixtures have usable cases and routing controls", () => {
  for (const file of globSync("skills/*/evals/evals.json", { cwd: root })) {
    const data = readJson(path.join(root, file));
    assert.ok(isRecord(data) && Array.isArray(data["evals"]) && data["evals"].length > 0, `${file}: expected cases`);
    const ids = new Set();
    for (const entry of data["evals"]) {
      assert.ok(isRecord(entry), `${file}: expected a case object`);
      const id = entry["id"];
      assert.ok(typeof id === "string" && id.trim().length > 0, `${file}: missing case ID`);
      assert.ok(!ids.has(id), `${file}: duplicate case ${id}`);
      ids.add(id);
      for (const key of ["prompt", "expected_output"]) {
        /** @type {unknown} */
        const value = entry[key];
        assert.ok(typeof value === "string" && value.trim().length > 0, `${file}: case ${id} has no ${key}`);
      }
    }
  }

  for (const file of globSync("skills/*/evals/trigger-evals.json", { cwd: root })) {
    const data = readJson(path.join(root, file));
    assert.ok(Array.isArray(data), `${file}: expected routing cases`);
    const outcomes = new Set();
    for (const [index, entry] of data.entries()) {
      const label = `${file}[${String(index)}]`;
      assert.ok(isRecord(entry), `${label}: expected a routing case object`);
      assert.ok(typeof entry["query"] === "string" && entry["query"].trim().length > 0, `${label}: missing query`);
      const outcome = entry["should_trigger"];
      assert.ok(typeof outcome === "boolean", `${label}: should_trigger must be boolean`);
      outcomes.add(outcome);
    }
    assert.deepEqual(outcomes, new Set([true, false]), `${file}: expected positive and negative routing controls`);
  }
});

await test("local Markdown links resolve in the bundle and contributor docs", () => {
  const markdown = [
    ...globSync(["*.md", "roam/*.md"], { cwd: root }),
    ...[skillsDir, path.join(root, "docs")].flatMap(filesUnder).filter((file) => file.endsWith(".md")),
  ];
  const remark = path.join(root, "node_modules/remark-cli/cli.js");
  execFileSync(
    process.execPath,
    [remark, "--no-stdout", "--frail", "--quiet", "--use", "remark-validate-links=repository:false", ...markdown],
    { cwd: root, encoding: "utf8" },
  );
});
