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
  "ask-clarifying-questions",
  "benchmark-checklist",
  "clef",
  "code-smells",
  "deslop",
  "diagram-creation",
  "dogfood",
  "handoff",
  "lyrics",
  "pi-development",
  "propose-then-ship-pi",
  "spin-off",
  "ssh-unix-ops",
  "test-audit",
  "thermo-nuclear-code-quality-review",
  "ux-review",
  "verification-before-completion",
  "visual-design",
  "watch-pr",
];

test("skill inventory ignores Finder metadata but retains other hidden assets", (t) => {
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

test("package exposes the source-managed skills and disjoint static/runtime test lanes", () => {
  assert.equal(existsSync(path.join(root, "AGENTS.md")), true);
  assert.equal(existsSync(path.join(root, "CLAUDE.md")), false, "CLAUDE.md must not shadow AGENTS.md");
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
  assert.deepEqual(manifest.pi.skills, ["./skills"]);
  assert.equal(manifest.private, true);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[""].version, manifest.version);
  assert.match(manifest.devDependencies["@earendil-works/pi-coding-agent"], /^\d+\.\d+\.\d+$/, "Pin the exact development SDK; test/pi-development.test.mjs keeps it equal to the pi-development stamp");
  assert.deepEqual(skillNames(skillsDir), expectedSkills);

  const allTests = allTestFiles().map((name) => path.join("test", name));
  const staticLane = laneFiles("static");
  const runtimeLane = laneFiles("runtime");
  assert.equal(runtimeLane.length, RUNTIME_TESTS.length);
  assert.ok(runtimeLane.every((file) => existsSync(path.join(root, file))), "every runtime lane test file must exist");
  assert.deepEqual(staticLane.filter((file) => runtimeLane.includes(file)), [], "static and runtime lanes must not overlap");
  assert.deepEqual([...staticLane, ...runtimeLane].sort(), allTests, "static and runtime lanes must cover all test/*.test.mjs files");
});

test("bundled skills and docs have valid source surfaces and unbroken local markdown links", () => {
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
        const data = JSON.parse(readFileSync(file, "utf8"));
        if (path.basename(file) === "evals.json") {
          assert.ok(Array.isArray(data.evals) && data.evals.length > 0, `${file}: expected non-empty evals array`);
          assert.equal(new Set(data.evals.map(({ id }) => id)).size, data.evals.length, `${file}: duplicate eval IDs`);
          for (const entry of data.evals) {
            assert.ok(entry.id?.trim(), `${file}: missing eval id`);
            assert.ok(entry.prompt?.trim(), `${file}: missing prompt: ${entry.id}`);
            assert.ok(entry.expected_output?.trim(), `${file}: missing expectation: ${entry.id}`);
          }
        }
        if (path.basename(file) === "trigger-evals.json") {
          assert.ok(Array.isArray(data) && data.length > 0, `${file}: expected non-empty array`);
          for (const [index, entry] of data.entries()) {
            assert.equal(typeof entry.query, "string", `${file}[${index}]: query must be a string`);
            assert.ok(entry.query.trim(), `${file}[${index}]: missing query`);
            assert.equal(typeof entry.should_trigger, "boolean", `${file}[${index}]: should_trigger must be boolean`);
            assert.equal(typeof entry.reason, "string", `${file}[${index}]: reason must be a string`);
            assert.ok(entry.reason.trim(), `${file}[${index}]: missing reason`);
          }
          assert.ok(data.some((entry) => entry.should_trigger === true), `${file}: expected positive routing triggers`);
          assert.ok(data.some((entry) => entry.should_trigger === false), `${file}: expected negative routing triggers`);
        }
      }
      if (/\.(?:py|sh)$/.test(file)) assert.notEqual(statSync(file).mode & 0o111, 0, `${file} must be executable`);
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
