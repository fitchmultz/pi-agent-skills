import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillsDir = path.join(root, "skills");
const expectedSkills = [
  "ask-clarifying-questions",
  "clef",
  "code-smells",
  "deslop",
  "diagram-creation",
  "dogfood",
  "handoff",
  "lyrics",
  "pi-development",
  "propose-then-ship-pi",
  "ssh-unix-ops",
  "test-audit",
  "thermo-nuclear-code-quality-review",
  "ux-review",
  "verification-before-completion",
  "visual-design",
];

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(file) : [file];
  });
}

function stripFencedCode(text) {
  return text.replace(/^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)\s*$/gm, "");
}

function headingSlugs(filePath) {
  const slugs = new Set();
  const text = stripFencedCode(readFileSync(filePath, "utf8"));
  for (const [, heading] of text.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const slug = heading
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, "")
      .replaceAll(" ", "-");
    slugs.add(slug);
  }
  return slugs;
}

function assertMarkdownLinksAndAnchors(filePath) {
  const rel = path.relative(root, filePath).replaceAll("\\", "/");
  const text = stripFencedCode(readFileSync(filePath, "utf8"));
  for (const [, href] of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("/")) continue;
    const [target, anchor] = href.split("#");
    const resolved = target ? path.resolve(path.dirname(filePath), target) : filePath;
    assert.ok(existsSync(resolved), `${rel} links to missing local path: ${href}`);
    if (anchor && resolved.endsWith(".md")) {
      assert.ok(headingSlugs(resolved).has(anchor), `${rel} links to missing heading anchor: ${href}`);
    }
  }
}

test("package exposes the source-managed skills", () => {
  assert.equal(existsSync(path.join(root, "AGENTS.md")), true);
  assert.equal(existsSync(path.join(root, "CLAUDE.md")), false, "CLAUDE.md must not shadow AGENTS.md");
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
  assert.deepEqual(manifest.pi.skills, ["./skills"]);
  assert.equal(manifest.private, true);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[""].version, manifest.version);
  assert.match(manifest.devDependencies["@earendil-works/pi-coding-agent"], /^\d+\.\d+\.\d+$/, "Pin the exact development SDK; test/pi-development.test.mjs keeps it equal to the pi-development stamp");
  assert.deepEqual(readdirSync(skillsDir).sort(), expectedSkills);
});

test("bundled skills and docs have valid source surfaces and unbroken local markdown links", () => {
  for (const skill of expectedSkills) {
    const dir = path.join(skillsDir, skill);
    const source = readFileSync(path.join(dir, "SKILL.md"), "utf8");
    assert.match(source, new RegExp(`^---\\nname: ${skill}\\n`));
    assert.match(source, /\ndescription: .+\n/);
    const lineCount = source.trimEnd().split("\n").length;
    assert.ok(lineCount < 500, `${skill}/SKILL.md exceeds 500 lines (${lineCount})`);

    for (const file of filesUnder(dir)) {
      assert.notEqual(path.basename(file), ".DS_Store");
      if (file.endsWith(".json")) {
        const data = JSON.parse(readFileSync(file, "utf8"));
        if (path.basename(file) === "evals.json") {
          assert.equal(new Set(data.evals.map(({ id }) => id)).size, data.evals.length, `${file}: duplicate eval IDs`);
          for (const entry of data.evals) {
            assert.ok(entry.prompt.trim(), `${file}: missing prompt: ${entry.id}`);
            assert.ok(entry.expected_output.trim(), `${file}: missing expectation: ${entry.id}`);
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
        }
      }
      if (/\.(?:py|sh)$/.test(file)) assert.notEqual(statSync(file).mode & 0o111, 0, `${file} must be executable`);
      if (/\.(?:js|json|md|mjs|py|sh|ya?ml)$/.test(file)) {
        const text = readFileSync(file, "utf8");
        assert.doesNotMatch(text, /\/Users\/mitchfultz/);
        assert.doesNotMatch(text, /~\/\.agents\/skills\//);
      }
      if (file.endsWith(".md")) {
        assertMarkdownLinksAndAnchors(file);
      }
    }
  }

  for (const docFile of [
    path.join(root, "README.md"),
    path.join(root, "AGENTS.md"),
    ...filesUnder(path.join(root, "docs")).filter((file) => file.endsWith(".md")),
  ]) {
    assertMarkdownLinksAndAnchors(docFile);
  }
});
