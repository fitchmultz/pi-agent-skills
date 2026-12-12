import { readdirSync } from "node:fs";
import { join } from "node:path";

// Finder writes .DS_Store in source directories; Git and npm both ignore it.
function sourceEntries(dir, recursive = false) {
  return readdirSync(dir, { recursive, withFileTypes: true }).filter((entry) => entry.name !== ".DS_Store");
}

export function skillNames(skillsDir) {
  return sourceEntries(skillsDir).map((entry) => entry.name).sort();
}

export function filesUnder(dir) {
  return sourceEntries(dir, true)
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name));
}
