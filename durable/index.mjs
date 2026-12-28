import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BUNDLED_SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));

/**
 * @typedef {{ skillsDir?: string }} DiscoveryOptions
 * @typedef {{ name: string, description: string, filePath: string, baseDir: string, disableModelInvocation: boolean }} Skill
 */

const escapes = new Map([
  ["0", "\0"],
  ["a", "\x07"],
  ["b", "\b"],
  ["t", "\t"],
  ["n", "\n"],
  ["v", "\v"],
  ["f", "\f"],
  ["r", "\r"],
  ["e", "\x1b"],
  [" ", " "],
  ['"', '"'],
  ["/", "/"],
  ["\\", "\\"],
  ["N", "\u0085"],
  ["_", "\u00a0"],
  ["L", "\u2028"],
  ["P", "\u2029"],
]);

/**
 * @param {string} escape
 * @returns {string}
 */
function decodeEscape(escape) {
  if (escape.length === 2) {
    return escapes.get(escape.slice(1)) ?? escape;
  }
  const code = Number.parseInt(escape.slice(2), 16);
  return code <= 0x10ffff ? String.fromCodePoint(code) : escape;
}

/**
 * Read the scalar forms used by Roam's SKILL.md frontmatter, ignoring trailing comments.
 * @param {string} first
 * @param {string[]} continuation
 * @returns {string}
 */
function scalar(first, continuation) {
  const lines = continuation.map((line) => line.trim());
  if (/^[|>][+-]?\d*(?:\s+#.*)?$/.test(first)) {
    return lines.join(first.startsWith("|") ? "\n" : " ").trim();
  }
  const value = [first, ...lines].join(" ").trim();
  const quoted = /^"(?:[^"\\]|\\.)*"/.exec(value);
  if (quoted !== null) {
    return quoted[0].slice(1, -1).replace(/\\(?:x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|.)/g, decodeEscape);
  }
  const single = /^'((?:[^']|'')*)'/.exec(value);
  return single?.[1]?.replaceAll("''", "'") ?? value.replace(/(?:^|\s+)#.*$/, "").trim();
}

/**
 * Only read top-level skill fields. Nested metadata may use the same keys.
 * @param {string} filePath
 * @returns {{ fields: Map<string, string>, body: string }}
 */
function readSkill(filePath) {
  const text = readFileSync(filePath, "utf8")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n");
  const header = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/.exec(text);
  if (header === null) {
    throw new Error(
      /^---[ \t]*(?:\n|$)/.test(text)
        ? `Unterminated frontmatter in ${filePath}`
        : `Missing frontmatter in ${filePath}`,
    );
  }
  /** @type {Map<string, string>} */
  const fields = new Map();
  const yaml = header[1] ?? "";
  const field = /^(name|description|disable-model-invocation):([^\n]*)((?:\n(?:[ \t][^\n]*)?)*)/gm;
  for (const [, key, first, rest] of yaml.matchAll(field)) {
    if (key !== undefined) {
      fields.set(key, scalar((first ?? "").trim(), (rest ?? "").split("\n").slice(1)));
    }
  }
  return { fields, body: text.slice(header[0].length).trim() };
}

/**
 * @param {string} baseDir
 * @returns {boolean}
 */
function hasSkillFile(baseDir) {
  return (
    statSync(baseDir, { throwIfNoEntry: false })?.isDirectory() === true &&
    readdirSync(baseDir).includes("SKILL.md") &&
    statSync(join(baseDir, "SKILL.md"), { throwIfNoEntry: false })?.isFile() === true
  );
}

/**
 * @param {DiscoveryOptions} [options]
 * @returns {Skill[]}
 */
export function discoverBundledSkills({ skillsDir = BUNDLED_SKILLS_DIR } = {}) {
  /** @type {Skill[]} */
  const skills = [];
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || !(entry.isDirectory() || entry.isSymbolicLink())) {
      continue;
    }
    const baseDir = resolve(skillsDir, entry.name);
    if (!hasSkillFile(baseDir)) {
      continue;
    }
    const filePath = join(baseDir, "SKILL.md");
    const { fields } = readSkill(filePath);
    const description = (fields.get("description") ?? "").trim();
    if (description === "") {
      throw new Error(`Missing skill description in ${filePath}`);
    }
    const name = (fields.get("name") ?? "").trim();
    skills.push({
      name: name === "" ? entry.name : name,
      description,
      filePath,
      baseDir,
      disableModelInvocation: fields.get("disable-model-invocation")?.toLowerCase() === "true",
    });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeXml(text) {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * @param {readonly Skill[]} [skills]
 * @returns {string | undefined}
 */
export function formatBundledSkillsPrompt(skills = discoverBundledSkills()) {
  const visible = skills.filter((skill) => !skill.disableModelInvocation);
  if (visible.length === 0) {
    return;
  }
  return [
    "The following skills provide specialized instructions for specific tasks.",
    "Use the read tool to load a skill's file when the task matches its description.",
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
    "",
    "<available_skills>",
    ...visible.flatMap((skill) => [
      "  <skill>",
      `    <name>${escapeXml(skill.name)}</name>`,
      `    <description>${escapeXml(skill.description)}</description>`,
      `    <location>${escapeXml(skill.filePath)}</location>`,
      "  </skill>",
    ]),
    "</available_skills>",
  ].join("\n");
}

/**
 * Explicit invocation includes manual-only skills.
 * @param {string} name
 * @param {string} [args]
 * @param {DiscoveryOptions} [options]
 * @returns {{ name: string, filePath: string, baseDir: string, text: string }}
 */
export function expandBundledSkill(name, args = "", options) {
  const skill = discoverBundledSkills(options).find((candidate) => candidate.name === name);
  if (skill === undefined) {
    throw new Error(`Unknown bundled skill: ${name}`);
  }
  const { filePath, baseDir } = skill;
  const { body } = readSkill(filePath);
  const block = `<skill name="${name}" location="${filePath}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`;
  const extra = args.trim();
  return { name, filePath, baseDir, text: extra === "" ? block : `${block}\n\n${extra}` };
}

/**
 * @param {DiscoveryOptions & { name?: string, exclude?: readonly string[] }} [options]
 * @returns {{ name: string, sections: [{ key: "skills", tag: false, render: () => string | undefined }] }}
 */
export function createBundledSkillsExtension(options = {}) {
  const excluded = new Set(options.exclude?.map((name) => name.toLowerCase()));
  return {
    name: options.name ?? "pi-agent-skills",
    sections: [
      {
        key: "skills",
        tag: false,
        render() {
          const skills = discoverBundledSkills(options).filter((skill) => !excluded.has(skill.name.toLowerCase()));
          return formatBundledSkillsPrompt(skills);
        },
      },
    ],
  };
}
