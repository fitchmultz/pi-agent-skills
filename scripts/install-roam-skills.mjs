#!/usr/bin/env node
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { BUNDLED_SKILLS_DIR, discoverBundledSkills } from "../durable/index.mjs";
import { isRuntimeSkillFile } from "../roam/bundle.mjs";

const owner = "@fitchmultz/pi-agent-skills";
const marker = ".pi-agent-skills-managed.json";
const manifestName = ".pi-agent-skills-manifest.json";

/**
 * @typedef {"symlink" | "copy"} Mode
 * @typedef {{ mode: "symlink", target: string } | { mode: "copy" }} ManagedEntry
 * @typedef {Map<string, ManagedEntry>} Manifest
 * @typedef {{ source?: string, target?: string, mode?: Mode, replace?: readonly string[], dryRun?: boolean, uninstall?: boolean }} InstallOptions
 * @typedef {{ action: "install" | "uninstall", mode: Mode, target: string, source: string, installed: string[], updated: string[], removed: string[], skipped: string[], conflicts: string[], backups: string[] }} InstallResult
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} file
 * @returns {Record<string, unknown> | undefined}
 */
function ownedMetadata(file) {
  if (lstatSync(file, { throwIfNoEntry: false })?.isFile() !== true) {
    return;
  }
  try {
    /** @type {unknown} */
    const data = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(data) && data["managedBy"] === owner ? data : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || (isRecord(error) && error["code"] === "ENOENT")) {
      return;
    }
    throw error;
  }
}

/**
 * @typedef {{ entries: Manifest, present: boolean }} ManifestState
 * @param {string} file
 * @returns {ManifestState | undefined}
 */
function readManifest(file) {
  /** @type {Manifest} */
  const manifest = new Map();
  if (lstatSync(file, { throwIfNoEntry: false }) === undefined) {
    return { entries: manifest, present: false };
  }
  const entries = ownedMetadata(file)?.["entries"];
  if (!isRecord(entries)) {
    return;
  }
  for (const [name, entry] of Object.entries(entries)) {
    if (!isRecord(entry)) {
      return;
    }
    if (entry["mode"] === "symlink" && typeof entry["target"] === "string") {
      manifest.set(name, { mode: "symlink", target: entry["target"] });
    } else if (entry["mode"] === "copy") {
      manifest.set(name, { mode: "copy" });
    } else {
      return;
    }
  }
  return { entries: manifest, present: true };
}

/**
 * A link needs its own record: even a manual link to a bundled skill belongs to its creator.
 * Copies require a matching skill name and must not contradict an existing manifest.
 * @param {string} dest
 * @param {ManagedEntry | undefined} recorded
 * @param {boolean} hasManifest
 * @returns {Mode | "foreign" | "conflicting-copy" | "absent"}
 */
function existingEntry(dest, recorded, hasManifest) {
  const stat = lstatSync(dest, { throwIfNoEntry: false });
  if (stat === undefined) {
    return "absent";
  }
  if (stat.isSymbolicLink()) {
    const link = resolve(dirname(dest), readlinkSync(dest));
    return recorded?.mode === "symlink" && link === recorded.target ? "symlink" : "foreign";
  }
  if (!stat.isDirectory()) {
    return "foreign";
  }
  const meta = ownedMetadata(join(dest, marker));
  if (meta?.["skill"] !== basename(dest)) {
    return "foreign";
  }
  return !hasManifest || recorded?.mode === "copy" ? "copy" : "conflicting-copy";
}

/**
 * @param {string} target
 * @param {string} root
 * @returns {boolean}
 */
function within(target, root) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Validate nested symlinks before materializing a self-contained copy install.
 * @param {string} skillReal
 * @param {string} sourceReal
 * @param {string} [current]
 * @param {string} [logical]
 * @param {ReadonlySet<string>} [ancestors]
 * @returns {void}
 */
function validateCopyTree(
  skillReal,
  sourceReal,
  current = skillReal,
  logical = skillReal,
  ancestors = new Set([skillReal]),
) {
  for (const entry of readdirSync(current)) {
    const full = join(current, entry);
    const virtual = join(logical, entry);
    if (!included(skillReal, virtual)) {
      continue;
    }
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      const rel = relative(skillReal, virtual).split(sep).join("/");
      let resolved;
      try {
        resolved = realpathSync(full);
      } catch (error) {
        throw new Error(`Broken symlink "${rel}" in skill "${basename(skillReal)}"`, { cause: error });
      }
      if (!within(resolved, skillReal) && !within(resolved, sourceReal)) {
        throw new Error(`Symlink "${rel}" in skill "${basename(skillReal)}" points outside ${sourceReal}`);
      }
      if (lstatSync(resolved).isDirectory()) {
        if (ancestors.has(resolved)) {
          throw new Error(`Cyclic symlink "${rel}" in skill "${basename(skillReal)}"`);
        }
        validateCopyTree(skillReal, sourceReal, resolved, virtual, new Set([...ancestors, resolved]));
      }
    } else if (stat.isDirectory()) {
      const dirReal = realpathSync(full);
      if (!ancestors.has(dirReal)) {
        validateCopyTree(skillReal, sourceReal, full, virtual, new Set([...ancestors, dirReal]));
      }
    }
  }
}

/**
 * Match the package's skill asset exclusions, including when installing from a checkout.
 * @param {string} source
 * @param {string} file
 * @returns {boolean}
 */
function included(source, file) {
  const path = relative(source, file);
  return path !== marker && isRuntimeSkillFile(path);
}

/**
 * @param {Manifest} entries
 * @returns {string}
 */
function serializeManifest(entries) {
  return `${JSON.stringify({ managedBy: owner, entries: Object.fromEntries(entries) })}\n`;
}

/**
 * Stage before replacing anything. Hidden siblings stay out of Roam's recursive scan.
 * @param {string} source
 * @param {string} sourceRoot
 * @param {string} dest
 * @param {Mode} mode
 * @param {string | undefined} backup
 * @param {boolean} managed
 * @param {Manifest} manifest
 * @returns {void}
 */
function installEntry(source, sourceRoot, dest, mode, backup, managed, manifest) {
  const dir = dirname(dest);
  mkdirSync(dir, { recursive: true });
  const stage = mkdtempSync(join(dir, ".pi-agent-skills-"));
  const next = join(stage, "next");
  try {
    if (mode === "symlink") {
      symlinkSync(source, next, process.platform === "win32" ? "junction" : "dir");
    } else {
      const real = realpathSync(source);
      validateCopyTree(real, sourceRoot);
      cpSync(real, next, { recursive: true, dereference: true, filter: (file) => included(real, file) });
      writeFileSync(join(next, marker), JSON.stringify({ managedBy: owner, skill: basename(dest), source }) + "\n");
    }
    const metadata = join(stage, manifestName);
    writeFileSync(metadata, serializeManifest(manifest));
    const previous = managed ? backupPath(dest) : backup;
    if (previous !== undefined) {
      renameSync(dest, previous);
    }
    let published = false;
    try {
      renameSync(next, dest);
      published = true;
      renameSync(metadata, join(dir, manifestName));
    } catch (error) {
      if (published) {
        renameSync(dest, next);
      }
      if (previous !== undefined) {
        renameSync(previous, dest);
      }
      throw error;
    }
    if (managed && previous !== undefined) {
      rmSync(previous, { recursive: true });
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * @param {string} dest
 * @returns {string}
 */
function backupPath(dest) {
  const prefix = join(dirname(dest), `.${basename(dest)}.backup-${Date.now()}`);
  let path = prefix;
  for (let n = 1; lstatSync(path, { throwIfNoEntry: false }) !== undefined; n++) {
    path = `${prefix}-${n}`;
  }
  return path;
}

/**
 * @param {ReturnType<typeof existingEntry>} entry
 * @returns {boolean}
 */
function isManagedEntry(entry) {
  return entry === "copy" || entry === "symlink";
}

/**
 * @param {ReturnType<typeof existingEntry>} entry
 * @returns {boolean}
 */
function isConflictEntry(entry) {
  return entry === "foreign" || entry === "conflicting-copy";
}

/**
 * @param {string} dir
 * @param {Manifest} entries
 * @returns {void}
 */
function writeManifestFile(dir, entries) {
  const stage = mkdtempSync(join(dir, ".pi-agent-skills-"));
  try {
    const metadata = join(stage, manifestName);
    writeFileSync(metadata, serializeManifest(entries));
    renameSync(metadata, join(dir, manifestName));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * @param {InstallResult} result
 * @param {boolean} dryRun
 * @param {ManifestState | undefined} manifestState
 * @returns {void}
 */
function uninstallEntries(result, dryRun, manifestState) {
  if (!existsSync(result.target)) {
    return;
  }
  const hasManifest = manifestState?.present === true;
  let retainManifest = false;
  const entries = readdirSync(result.target).sort((a, b) => a.localeCompare(b, "en"));
  for (const name of entries) {
    if (name.startsWith(".")) {
      continue;
    }
    const dest = join(result.target, name);
    const entry = existingEntry(dest, manifestState?.entries.get(name), hasManifest);
    if (entry === "conflicting-copy") {
      retainManifest = true;
    }
    if (!isManagedEntry(entry)) {
      result.skipped.push(dest);
      continue;
    }
    if (!dryRun) {
      rmSync(dest, { recursive: true });
    }
    result.removed.push(dest);
  }
  if (!dryRun && manifestState !== undefined) {
    if (retainManifest) {
      writeManifestFile(result.target, new Map());
    } else {
      rmSync(join(result.target, manifestName), { force: true });
    }
  }
}

/**
 * @param {InstallResult} result
 * @param {boolean} dryRun
 * @param {ReadonlySet<string>} replace
 * @param {ManifestState} manifestState
 * @returns {void}
 */
function installEntries(result, dryRun, replace, manifestState) {
  const { source, target, mode } = result;
  const { entries: manifest, present: hasManifest } = manifestState;
  const sourceRoot = realpathSync(source);
  for (const { baseDir } of discoverBundledSkills({ skillsDir: source })) {
    const name = basename(baseDir);
    const dest = join(target, name);
    const recorded = manifest.get(name);
    const entry = existingEntry(dest, recorded, hasManifest);
    const conflict = isConflictEntry(entry);
    if (conflict && !replace.has(name)) {
      result.conflicts.push(dest);
      continue;
    }
    if (entry === "symlink" && mode === "symlink" && recorded?.mode === "symlink" && recorded.target === baseDir) {
      result.skipped.push(dest);
      continue;
    }
    const backup = conflict ? backupPath(dest) : undefined;
    if (backup !== undefined) {
      result.backups.push(backup);
    }
    if (!dryRun) {
      manifest.set(name, mode === "symlink" ? { mode, target: baseDir } : { mode });
      installEntry(baseDir, sourceRoot, dest, mode, backup, isManagedEntry(entry), manifest);
    }
    (entry === "absent" ? result.installed : result.updated).push(dest);
  }
}

/**
 * @param {string} target
 * @param {string} source
 * @param {"install" | "uninstall"} action
 * @returns {void}
 */
function validateDirectories(target, source, action) {
  const targetStat = statSync(target, { throwIfNoEntry: false });
  if (targetStat !== undefined && !targetStat.isDirectory()) {
    throw new Error(`Target is not a directory: ${target}`);
  }
  if (action !== "install") {
    return;
  }
  const sourceStat = statSync(source, { throwIfNoEntry: false });
  if (sourceStat === undefined) {
    throw new Error(`Source directory does not exist: ${source}`);
  }
  if (!sourceStat.isDirectory()) {
    throw new Error(`Source is not a directory: ${source}`);
  }
  if (existsSync(target) && realpathSync(target) === realpathSync(source)) {
    throw new Error("Source and target must be different directories");
  }
}

/**
 * Install or refresh the bundle, leaving other skills alone unless selected for backup and replacement.
 * @param {InstallOptions} [options]
 * @returns {InstallResult}
 */
export function installRoamSkills(options = {}) {
  const target = resolve(options.target ?? join(homedir(), ".config", "pi", "skills"));
  const source = resolve(options.source ?? BUNDLED_SKILLS_DIR);
  const action = options.uninstall === true ? "uninstall" : "install";
  const mode = options.mode ?? "symlink";
  const dryRun = options.dryRun ?? false;
  validateDirectories(target, source, action);
  /** @type {InstallResult} */
  const result = {
    action,
    mode,
    target,
    source,
    installed: [],
    updated: [],
    removed: [],
    skipped: [],
    conflicts: [],
    backups: [],
  };
  const file = join(target, manifestName);
  const manifest = readManifest(file);
  if (result.action === "uninstall") {
    if (manifest === undefined) {
      throw new Error(`Cannot uninstall managed skills with an unreadable or unrecognized manifest: ${file}`);
    }
    uninstallEntries(result, dryRun, manifest);
    return result;
  }
  if (manifest === undefined) {
    throw new Error(`Cannot record installed skills without overwriting unrecognized metadata: ${file}`);
  }
  installEntries(result, dryRun, new Set(options.replace), manifest);
  return result;
}

const usage = `Usage: node scripts/install-roam-skills.mjs [options]
  --target <dir>           Install into this directory (default: ~/.config/pi/skills)
  --source <dir>           Read skills from here (default: bundled skills)
  --mode <symlink|copy>    Link skills (default) or copy runtime files
  --replace <name[,name]>  Back up and replace selected conflicts (repeatable)
  --uninstall              Remove only managed skills
  --dry-run                Preview changes without writing
  --json                   Print the result as JSON
  -h, --help               Show this help

Examples:
  node scripts/install-roam-skills.mjs
  node scripts/install-roam-skills.mjs --replace watch-pr,dogfood`;

/** @returns {void} */
function main() {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      source: { type: "string" },
      mode: { type: "string", default: "symlink" },
      replace: { type: "string", multiple: true },
      uninstall: { type: "boolean" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help === true) {
    console.log(usage);
    return;
  }
  if (values.mode !== "symlink" && values.mode !== "copy") {
    throw new Error("--mode must be symlink or copy");
  }
  const dryRun = values["dry-run"] ?? false;
  const result = installRoamSkills({
    ...values,
    mode: values.mode,
    dryRun,
    replace: (values.replace ?? []).flatMap((names) => names.split(",").map((name) => name.trim())),
  });
  if (values.json === true) {
    console.log(JSON.stringify(result));
    return;
  }
  const heading = result.action === "uninstall" ? result.action : `${result.action} (${result.mode})`;
  console.log(`${dryRun ? "Dry run: " : ""}${heading} at ${result.target}`);
  for (const [key, paths] of Object.entries(result)) {
    if (typeof paths !== "string" && paths.length > 0) {
      console.log(`${key}: ${paths.join(", ")}`);
    }
  }
  if (result.conflicts.length > 0) {
    const names = result.conflicts.map((path) => basename(path)).join(",");
    console.log(`Conflicting skills were preserved. Re-run with --replace ${names} to back up and replace them.`);
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
