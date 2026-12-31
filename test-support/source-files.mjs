import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { XMLParser } from "fast-xml-parser";

const root = fileURLToPath(new URL("..", import.meta.url));

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} text
 * @returns {unknown}
 */
export function parseJson(text) {
  /** @type {unknown} */
  const value = JSON.parse(text);
  return value;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareStrings(a, b) {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

/**
 * @param {string} temp
 * @returns {Set<string>}
 */
export function packAndExtract(temp) {
  // Real consumer-shaped pack, no host devDependencies inside it.
  // npm 11 returns an array; npm 12 keys the same records by package name.
  const npmCli = process.env["npm_execpath"];
  const hasNpmCli = npmCli !== undefined && npmCli.length > 0;
  if (process.platform === "win32" && !hasNpmCli) {
    throw new Error("Run discovery tests through npm (for example, npm test) on Windows so npm_execpath is set.");
  }
  const args = ["pack", "--ignore-scripts", "--json", "--pack-destination", temp];
  const [npm, npmArgs] = hasNpmCli ? [process.execPath, [npmCli, ...args]] : ["npm", args];
  const rawPack = parseJson(execFileSync(npm, npmArgs, { cwd: root, encoding: "utf8", windowsHide: true }));
  /** @type {unknown} */
  let packed;
  if (Array.isArray(rawPack)) {
    packed = rawPack[0];
  } else if (isRecord(rawPack)) {
    packed = Object.values(rawPack)[0];
  }
  assert.ok(
    isRecord(packed) && typeof packed["filename"] === "string" && Array.isArray(packed["files"]),
    "npm pack --json entry must include filename and files",
  );
  execFileSync("tar", ["-xzf", join(temp, packed["filename"]), "-C", temp]);
  return new Set(
    packed["files"].map((entry) => {
      assert.ok(isRecord(entry) && typeof entry["path"] === "string", "packed file entry must include string path");
      return entry["path"];
    }),
  );
}

/**
 * Finder writes .DS_Store in source directories; Git and npm both ignore it.
 * @param {string} dir
 */
function sourceEntries(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.name !== ".DS_Store");
}

/**
 * @param {string} skillsDir
 * @returns {string[]}
 */
export function skillNames(skillsDir) {
  return sourceEntries(skillsDir)
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

/** Skills marked `disable-model-invocation: true` in frontmatter. */
export const MANUAL_ONLY_SKILLS = ["code-smells", "handoff", "lyrics", "ux-review"];

/**
 * Check the model's catalog against the source inventory and the execution machine's paths.
 * @param {string} text
 * @param {string | ((name: string) => string)} skillsDir Shared root or individual SKILL.md paths.
 * @returns {void}
 */
export function assertSkillsCatalog(text, skillsDir) {
  const xml = /<available_skills>[\s\S]*?<\/available_skills>/.exec(text)?.[0];
  assert.ok(xml !== undefined, "Expected a model-visible skills catalog");
  /** @type {unknown} */
  const catalog = new XMLParser().parse(xml);
  assert.ok(
    isRecord(catalog) && isRecord(catalog["available_skills"]) && Array.isArray(catalog["available_skills"]["skill"]),
  );
  const names = skillNames(join(root, "skills")).filter((name) => !MANUAL_ONLY_SKILLS.includes(name));
  const listed = catalog["available_skills"]["skill"].map((entry) => {
    assert.ok(isRecord(entry) && typeof entry["name"] === "string");
    const expected =
      typeof skillsDir === "string" ? join(skillsDir, entry["name"], "SKILL.md") : skillsDir(entry["name"]);
    assert.equal(entry["location"], expected);
    return entry["name"];
  });
  listed.sort((a, b) => a.localeCompare(b));
  assert.ok(isDeepStrictEqual(listed, names), `Expected ${names.join(", ")}; catalog lists ${listed.join(", ")}`);
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
export function filesUnder(dir) {
  return sourceEntries(dir).flatMap((entry) => {
    const file = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(file) : [file];
  });
}
