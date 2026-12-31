import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
export const piDevelopmentSkillDir = path.join(repoRoot, "skills", "pi-development");

/** @returns {string} */
export function readPiDevelopmentSkill() {
  return readFileSync(path.join(piDevelopmentSkillDir, "SKILL.md"), "utf8");
}

/** @returns {{ official: string, fork: string }} */
export function readPiDevelopmentStamp() {
  const skill = readPiDevelopmentSkill();
  const frontmatter = skill.slice(0, skill.indexOf("\n---\n", 3));
  /**
   * @param {string} key
   * @param {string} shape
   * @returns {string}
   */
  const value = (key, shape) => {
    const found = [...frontmatter.matchAll(new RegExp(`^  ${key}: "(${shape})"$`, "gm"))];
    assert.equal(found.length, 1, `SKILL.md frontmatter needs exactly one \`  ${key}: "<value>"\` line`);
    const captured = found[0]?.[1];
    assert.ok(captured !== undefined, `SKILL.md frontmatter missing ${key}`);
    return captured;
  };
  return { official: value("last-verified-pi", "\\d+\\.\\d+\\.\\d+"), fork: value("fork-source", "[0-9a-f]{40}") };
}
