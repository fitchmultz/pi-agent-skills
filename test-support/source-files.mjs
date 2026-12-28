import { readdirSync } from "node:fs";
import { join } from "node:path";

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
