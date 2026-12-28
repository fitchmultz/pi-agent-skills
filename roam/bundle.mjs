import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";

/**
 * @typedef {{ readonly path: string, readonly content: string | Uint8Array }} PluginSkillFile
 * @typedef {{ readonly id: string, readonly text: string, readonly files?: readonly PluginSkillFile[] }} PluginSkill
 */

/**
 * Match the skill exclusions in .npmignore for both directory and file entries.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isRuntimeSkillFile(relPath) {
  const path = relPath.replaceAll("\\", "/");
  const base = posix.basename(path);
  return (
    base !== ".DS_Store" &&
    !base.endsWith(".tgz") &&
    !base.endsWith(".pyc") &&
    !/(?:^|\/)(?:node_modules|__pycache__)(?:\/|$)/.test(path) &&
    !/^(?:evals|tests)(?:\/|$)/.test(path) &&
    !/^(?:assets|scripts)\/tsconfig\.json$/.test(path) &&
    !/^scripts\/(?:self-test\.[^/]+|test_[^/]+|[^/]+\.test\.[^/]+)$/.test(path)
  );
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compare(a, b) {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

/**
 * The parent directory is already canonical. Resolve links before reading their targets.
 * @param {string} root
 * @param {string} path
 */
function resolveEntry(root, path) {
  const stat = lstatSync(path);
  if (!stat.isSymbolicLink()) {
    return { path, stat };
  }
  let target;
  try {
    target = realpathSync.native(path);
  } catch (error) {
    throw new Error(`Broken or cyclic symlink: ${path}`, { cause: error });
  }
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Symlink ${path} points outside ${root}`);
  }
  return { path: target, stat: lstatSync(target) };
}

// Keep a leading BOM in the decoded text so writing it as UTF-8 reproduces the original bytes.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * @param {string} path
 * @returns {string | Uint8Array}
 */
function companionContent(path) {
  const bytes = readFileSync(path);
  if (!bytes.includes(0)) {
    try {
      return utf8.decode(bytes);
    } catch {
      // A binary asset need not contain a NUL byte.
    }
  }
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Roam rejects the entire skill if a file shadows another file or a directory
 * on a case-insensitive execution machine, regardless of the source filesystem.
 * @param {readonly Pick<PluginSkillFile, "path">[]} files
 * @returns {void}
 */
export function validateCompanionPaths(files) {
  const names = new Set(["skill.md"]);
  for (const { path } of files) {
    const name = path.toLowerCase();
    if (names.has(name)) {
      throw new Error(`Conflicting companion path: ${path}`);
    }
    names.add(name);
  }
  for (const { path } of files) {
    for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
      const dir = path.slice(0, end);
      if (names.has(dir.toLowerCase())) {
        throw new Error(`Conflicting companion path: ${path} uses file ${dir} as a directory`);
      }
    }
  }
}

/**
 * @param {string} root
 * @param {readonly string[]} entries
 * @returns {PluginSkillFile[]}
 */
function companionFiles(root, entries) {
  /** @type {PluginSkillFile[]} */
  const files = [];
  /** @type {Set<string>} */
  const ancestors = new Set();

  /**
   * @param {string} dir
   * @param {string} prefix
   * @param {readonly string[]} names
   * @returns {void}
   */
  function walk(dir, prefix, names) {
    if (ancestors.has(dir)) {
      throw new Error(`Cyclic symlink in ${root}: ${prefix}`);
    }
    ancestors.add(dir);
    for (const name of names) {
      const path = prefix + name;
      if (path === "SKILL.md" || !isRuntimeSkillFile(path)) {
        continue;
      }
      const entry = resolveEntry(root, join(dir, name));
      if (entry.stat.isDirectory()) {
        walk(entry.path, `${path}/`, readdirSync(entry.path));
      } else if (entry.stat.isFile()) {
        files.push({ path, content: companionContent(entry.path) });
      } else {
        throw new Error(`Expected a regular file: ${entry.path}`);
      }
    }
    ancestors.delete(dir);
  }

  walk(root, "", entries);
  validateCompanionPaths(files);
  return files.sort((a, b) => compare(a.path, b.path));
}

/**
 * @param {string} skillsDir
 * @returns {readonly PluginSkill[]}
 */
export function loadPluginSkillsFromDir(skillsDir) {
  const root = realpathSync.native(skillsDir);
  /** @type {PluginSkill[]} */
  const skills = [];
  for (const id of readdirSync(root).sort(compare)) {
    if (id.startsWith(".")) {
      continue;
    }
    const dir = resolveEntry(root, join(root, id));
    if (!dir.stat.isDirectory()) {
      continue;
    }
    if (dir.path === root) {
      throw new Error(`Cyclic symlink in ${root}: ${id}`);
    }
    const entries = readdirSync(dir.path);
    if (!entries.includes("SKILL.md")) {
      continue;
    }
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
      throw new Error(`Invalid skill id: ${id}`);
    }
    const skill = resolveEntry(dir.path, join(dir.path, "SKILL.md"));
    if (!skill.stat.isFile()) {
      throw new Error(`Expected a regular SKILL.md in ${dir.path}`);
    }
    const bytes = readFileSync(skill.path);
    let text;
    try {
      text = utf8.decode(bytes);
    } catch (error) {
      throw new Error(`Invalid UTF-8 in ${skill.path}`, { cause: error });
    }
    const files = companionFiles(dir.path, entries);
    skills.push({ id, text, ...(files.length > 0 ? { files } : {}) });
  }
  return skills;
}
