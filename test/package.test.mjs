import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RUNTIME_TESTS, allTestFiles, laneFiles } from "../test-support/run-lane.mjs";
import { filesUnder, skillNames } from "../test-support/source-files.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillsDir = path.join(root, "skills");
const remarkBin = path.join(root, "node_modules", ".bin", "remark");
const expectedSkills = [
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
];

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} text
 * @returns {unknown}
 */
function parseJson(text) {
  /** @type {unknown} */
  const value = JSON.parse(text);
  return value;
}

/**
 * @param {string} a
 * @param {string} b
 */
function compareStrings(a, b) {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

await test("skill inventory ignores Finder metadata but retains other hidden assets", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "skill-inventory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "example"));
  mkdirSync(path.join(dir, "example", ".DS_Store"));
  for (const file of [".DS_Store", "example/.DS_Store/asset.md", "example/.config"]) {
    writeFileSync(path.join(dir, file), "");
  }
  assert.deepEqual(skillNames(dir), ["example"]);
  assert.deepEqual(filesUnder(dir), [path.join(dir, "example", ".config")]);
});

await test("package exposes the source-managed skills and disjoint static/runtime test lanes", () => {
  assert.equal(existsSync(path.join(root, "AGENTS.md")), true);
  assert.equal(existsSync(path.join(root, "CLAUDE.md")), false, "CLAUDE.md must not shadow AGENTS.md");
  const manifest = parseJson(readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = parseJson(readFileSync(path.join(root, "package-lock.json"), "utf8"));
  assert.ok(isRecord(manifest), "package.json must be an object");
  assert.ok(isRecord(lock), "package-lock.json must be an object");
  assert.ok(isRecord(manifest.pi), "package.json must declare a pi object");
  assert.deepEqual(manifest.pi.skills, ["./skills"]);
  assert.equal(manifest.private, true);
  assert.equal(lock.version, manifest.version);
  assert.ok(isRecord(lock.packages) && isRecord(lock.packages[""]), "package-lock.json must include root package");
  assert.equal(lock.packages[""].version, manifest.version);
  assert.ok(isRecord(manifest.devDependencies), "package.json must declare devDependencies");
  const piDep = manifest.devDependencies["@earendil-works/pi-coding-agent"];
  assert.ok(typeof piDep === "string", "package.json must declare @earendil-works/pi-coding-agent");
  assert.match(
    piDep,
    /^\d+\.\d+\.\d+$/,
    "Pin the exact development SDK; test/pi-development.test.mjs keeps it equal to the pi-development stamp",
  );
  assert.deepEqual(skillNames(skillsDir), expectedSkills);

  const allTests = allTestFiles().map((name) => path.join("test", name));
  const staticLane = laneFiles("static");
  const runtimeLane = laneFiles("runtime");
  assert.equal(runtimeLane.length, RUNTIME_TESTS.length);
  assert.ok(
    runtimeLane.every((file) => existsSync(path.join(root, file))),
    "every runtime lane test file must exist",
  );
  assert.deepEqual(
    staticLane.filter((file) => runtimeLane.includes(file)),
    [],
    "static and runtime lanes must not overlap",
  );
  assert.deepEqual(
    [...staticLane, ...runtimeLane].sort(compareStrings),
    allTests,
    "static and runtime lanes must cover all test/*.test.mjs files",
  );
});

/**
 * @param {string} file
 * @param {unknown} data
 */
function validateEvalsFile(file, data) {
  assert.ok(
    isRecord(data) && Array.isArray(data.evals) && data.evals.length > 0,
    `${file}: expected non-empty evals array`,
  );
  /** @type {string[]} */
  const ids = [];
  for (const entry of data.evals) {
    assert.ok(isRecord(entry), `${file}: eval entry must be an object`);
    const id = typeof entry.id === "string" ? entry.id : "";
    assert.ok(id.trim().length > 0, `${file}: missing eval id`);
    ids.push(id);
    assert.ok(typeof entry.prompt === "string" && entry.prompt.trim().length > 0, `${file}: missing prompt: ${id}`);
    assert.ok(
      typeof entry.expected_output === "string" && entry.expected_output.trim().length > 0,
      `${file}: missing expectation: ${id}`,
    );
  }
  assert.equal(new Set(ids).size, data.evals.length, `${file}: duplicate eval IDs`);
}

/**
 * @param {string} file
 * @param {unknown} data
 */
function validateTriggerEvalsFile(file, data) {
  assert.ok(Array.isArray(data) && data.length > 0, `${file}: expected non-empty array`);
  let hasPositive = false;
  let hasNegative = false;
  for (const [index, entry] of data.entries()) {
    assert.ok(isRecord(entry), `${file}[${index}]: entry must be an object`);
    assert.ok(typeof entry.query === "string", `${file}[${index}]: query must be a string`);
    assert.ok(entry.query.trim().length > 0, `${file}[${index}]: missing query`);
    assert.ok(typeof entry.should_trigger === "boolean", `${file}[${index}]: should_trigger must be boolean`);
    assert.ok(typeof entry.reason === "string", `${file}[${index}]: reason must be a string`);
    assert.ok(entry.reason.trim().length > 0, `${file}[${index}]: missing reason`);
    if (entry.should_trigger) {
      hasPositive = true;
    } else {
      hasNegative = true;
    }
  }
  assert.ok(hasPositive, `${file}: expected positive routing triggers`);
  assert.ok(hasNegative, `${file}: expected negative routing triggers`);
}

await test("bundled skills and docs have valid source surfaces and unbroken local markdown links", () => {
  const markdownFiles = ["README.md", "AGENTS.md"];

  for (const skill of expectedSkills) {
    const dir = path.join(skillsDir, skill);
    const source = readFileSync(path.join(dir, "SKILL.md"), "utf8");
    assert.match(source, new RegExp(`^---\\nname: ${skill}\\n`));
    assert.match(source, /\ndescription: .+\n/);
    const lineCount = source.trimEnd().split("\n").length;
    assert.ok(lineCount < 500, `${skill}/SKILL.md exceeds 500 lines (${lineCount})`);

    for (const file of filesUnder(dir)) {
      if (file.endsWith(".json")) {
        const data = parseJson(readFileSync(file, "utf8"));
        if (path.basename(file) === "evals.json") {
          validateEvalsFile(file, data);
        }
        if (path.basename(file) === "trigger-evals.json") {
          validateTriggerEvalsFile(file, data);
        }
      }
      if (/\.(?:py|sh)$/.test(file)) {
        assert.notEqual(statSync(file).mode & 0o111, 0, `${file} must be executable`);
      }
      if (/\.(?:js|json|md|mjs|py|sh|ya?ml)$/.test(file)) {
        const text = readFileSync(file, "utf8");
        assert.doesNotMatch(text, /\/Users\/mitchfultz/);
        assert.doesNotMatch(text, /~\/\.agents\/skills\//);
      }
      if (file.endsWith(".md")) {
        markdownFiles.push(path.relative(root, file));
      }
    }
  }

  for (const docFile of filesUnder(path.join(root, "docs")).filter((file) => file.endsWith(".md"))) {
    markdownFiles.push(path.relative(root, docFile));
  }

  execFileSync(
    remarkBin,
    ["--no-stdout", "--frail", "--quiet", "--use", "remark-validate-links=repository:false", ...markdownFiles],
    { cwd: root, encoding: "utf8" },
  );
});
