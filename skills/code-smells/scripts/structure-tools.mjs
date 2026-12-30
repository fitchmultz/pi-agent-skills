import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { isRecord, within } from "./structure-evidence.mjs";

/** @import { SourceDecoder } from "./structure-evidence.mjs" */

/**
 * @typedef {{
 *   command: string,
 *   args: string[],
 *   exitCode?: number | null,
 *   signal?: NodeJS.Signals | null,
 *   error?: string,
 * }} CommandResult
 * @typedef {{
 *   precinct: (input: unknown, options: Record<string, unknown>) => unknown,
 *   moduleType: { fromSource: (ast: unknown) => string },
 *   ts: typeof import("typescript"),
 *   cabinet: ((options: Record<string, unknown>) => unknown) & {
 *     getLookup: (ext: string) => unknown,
 *     register: (ext: string, fn: unknown) => void,
 *   },
 *   Walker: new (options?: Record<string, unknown>) => { parse: (source: string) => unknown },
 *   Graph: new (options: { directed: boolean }) => {
 *     setNode: (name: string) => void,
 *     setEdge: (from: string, to: string) => void,
 *     nodes: () => string[],
 *     successors: (name: string) => string[] | undefined,
 *   },
 *   XMLParser: new (options: Record<string, unknown>) => { parse: (xml: string) => unknown },
 *   XMLValidator: { validate: (xml: string) => unknown },
 *   iconv: SourceDecoder,
 * }} ToolModules
 */

const packages = [
  "precinct",
  "@dagrejs/graphlib",
  "node-source-walk",
  "filing-cabinet",
  "fast-xml-parser",
  "iconv-lite",
];

/**
 * @param {"npm" | "pmd"} command
 * @param {string[]} args
 */
export function windowsInvocation(command, args) {
  if (command === "npm") {
    const bundled = path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
    const npmCli = [process.env["npm_execpath"], bundled].find(
      (file) => file !== undefined && path.basename(file) === "npm-cli.js" && existsSync(file),
    );
    if (npmCli !== undefined) {
      return { executable: process.execPath, argv: [npmCli, ...args], options: {} };
    }
  }
  if (args.some((arg) => /["\r\n]/.test(arg))) {
    throw new Error("Windows batch arguments cannot contain quotes or line breaks");
  }
  // cmd expands the variable once, keeping literal %NAME% and (with /v:off) ! in paths.
  const wrapper = command === "npm" ? "npm.cmd" : "pmd.bat";
  const quoted = args.map((arg) => `"${arg}"`).join(" ");
  return {
    executable: process.env["ComSpec"] ?? "cmd.exe",
    argv: ["/d", "/s", "/v:off", "/c", `"${wrapper} %CODE_SMELLS_ARGS%"`],
    options: { windowsVerbatimArguments: true, env: { ...process.env, CODE_SMELLS_ARGS: quoted } },
  };
}

/**
 * Stream subprocess output to disk, without exec's buffer limit or an invented timeout.
 * @param {"npm" | "pmd"} command
 * @param {string[]} args
 * @param {string} directory
 * @param {string} prefix
 * @returns {Promise<CommandResult>}
 */
export async function run(command, args, directory, prefix) {
  const { executable, argv, options } =
    process.platform === "win32" ? windowsInvocation(command, args) : { executable: command, argv: args, options: {} };
  const stdout = await open(`${prefix}.stdout.log`, "wx");
  const stderr = await open(`${prefix}.stderr.log`, "wx");
  try {
    return await new Promise((resolve) => {
      const child = spawn(executable, argv, {
        cwd: directory,
        stdio: ["ignore", stdout.fd, stderr.fd],
        ...options,
      });
      child.on("error", (error) => resolve({ command, args, error: error.message }));
      child.on("close", (exitCode, signal) => resolve({ command, args, exitCode, signal }));
    });
  } finally {
    await stdout.close();
    await stderr.close();
  }
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {Record<string, unknown>}
 */
function requireRecord(value, label) {
  if (!isRecord(value)) {
    throw new Error(`Invalid ${label} module`);
  }
  return value;
}

/** @param {unknown} cabinet */
function isCabinet(cabinet) {
  return (
    typeof cabinet === "function" &&
    "getLookup" in cabinet &&
    typeof cabinet.getLookup === "function" &&
    "register" in cabinet &&
    typeof cabinet.register === "function"
  );
}

/**
 * @param {Record<keyof ToolModules, unknown>} tools
 * @returns {asserts tools is ToolModules}
 */
function assertToolModules(tools) {
  const { precinct, cabinet, moduleType, ts, Walker, Graph, XMLParser, XMLValidator, iconv } = tools;
  if (typeof precinct !== "function" || typeof Walker !== "function") {
    throw new Error("Invalid precinct or node-source-walk module");
  }
  if (!isCabinet(cabinet)) {
    throw new Error("Invalid filing-cabinet module");
  }
  if (
    typeof moduleType !== "function" ||
    !("fromSource" in moduleType) ||
    typeof moduleType.fromSource !== "function"
  ) {
    throw new Error("Invalid module-definition module");
  }
  if (!isRecord(ts)) {
    throw new Error("Invalid TypeScript module");
  }
  if (typeof Graph !== "function") {
    throw new Error("Invalid @dagrejs/graphlib module");
  }
  if (typeof XMLParser !== "function" || !isRecord(XMLValidator) || typeof XMLValidator["validate"] !== "function") {
    throw new Error("Invalid fast-xml-parser module");
  }
  if (!isRecord(iconv) || typeof iconv["encodingExists"] !== "function" || typeof iconv["decode"] !== "function") {
    throw new Error("Invalid iconv-lite module");
  }
}

/**
 * @param {Record<string, unknown>} raw
 * @returns {ToolModules}
 */
function validateTools(raw) {
  const graphlib = requireRecord(raw["@dagrejs/graphlib"], "@dagrejs/graphlib");
  const xml = requireRecord(raw["fast-xml-parser"], "fast-xml-parser");
  const tools = {
    precinct: raw["precinct"],
    cabinet: raw["filing-cabinet"],
    moduleType: raw["module-definition"],
    ts: raw["typescript"],
    Graph: graphlib["Graph"],
    Walker: raw["node-source-walk"],
    XMLParser: xml["XMLParser"],
    XMLValidator: xml["XMLValidator"],
    iconv: raw["iconv-lite"],
  };
  assertToolModules(tools);
  return tools;
}

/**
 * Some packages do not export package.json. Walk up from their real entry point.
 * @param {NodeJS.Require} require
 * @param {string} name
 * @returns {Promise<string>}
 */
async function readPackageVersion(require, name) {
  let currentDir = path.dirname(require.resolve(name));
  for (;;) {
    try {
      /** @type {unknown} */
      const metadata = JSON.parse(await readFile(path.join(currentDir, "package.json"), "utf8"));
      if (isRecord(metadata) && metadata["name"] === name && typeof metadata["version"] === "string") {
        return metadata["version"];
      }
    } catch (error) {
      if (!isRecord(error) || error["code"] !== "ENOENT") {
        throw error;
      }
    }
    const parent = path.dirname(currentDir);
    if (parent === currentDir) {
      throw new Error(`Cannot find version for ${name}`);
    }
    currentDir = parent;
  }
}

/**
 * @param {string} directory
 * @param {string} output
 * @param {string} root
 * @returns {Promise<{ modules: ToolModules, versions: Record<string, string> }>}
 */
export async function loadTools(directory, output, root) {
  let require = createRequire(path.join(directory, "package.json"));
  try {
    for (const name of packages) {
      require.resolve(name);
    }
  } catch {
    if (within(directory, root)) {
      throw new Error("Install tooling outside the source root (or supply an already installed --tools-dir)");
    }
    await mkdir(directory, { recursive: true });
    const install = await run(
      "npm",
      ["install", "--prefix", directory, "--ignore-scripts", "--no-audit", "--no-fund", ...packages],
      output,
      path.join(output, "npm-install"),
    );
    if (install.exitCode !== 0) {
      const stderr = (await readFile(path.join(output, "npm-install.stderr.log"), "utf8")).trim();
      const detail = install.error ?? (stderr.length > 0 ? stderr : `exit code ${String(install.exitCode)}`);
      throw new Error(`Tool installation failed: ${detail}`);
    }
    require = createRequire(path.join(directory, "package.json"));
  }
  /** @type {Record<string, unknown>} */
  const loaded = {};
  for (const name of packages) {
    /** @type {unknown} */
    const imported = require(name);
    loaded[name] = isRecord(imported) && "default" in imported ? imported["default"] : imported;
  }
  const cabinetRequire = createRequire(require.resolve("filing-cabinet"));
  loaded["typescript"] = cabinetRequire("typescript");
  loaded["module-definition"] = requireRecord(cabinetRequire("module-definition"), "module-definition")["default"];
  const modules = validateTools(loaded);
  /** @type {Record<string, string>} */
  const versions = {};
  for (const name of packages) {
    versions[name] = await readPackageVersion(require, name);
  }
  return { modules, versions };
}
