#!/usr/bin/env node
// Collect evidence only: no smell thresholds, ranking, or presentation limits.
import { realpathSync } from "node:fs";
import { mkdir, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { duplicateEvidence, parseCpdOverrides } from "./structure-cpd.mjs";
import {
  detectSourceChanges,
  errorMessage,
  isRecord,
  parseInventory,
  readSnapshotFile,
  within,
  writeJson,
} from "./structure-evidence.mjs";
import { graphEvidence } from "./structure-graph.mjs";
import { loadTools } from "./structure-tools.mjs";

export { windowsInvocation } from "./structure-tools.mjs";

/** @import { DuplicateEvidence } from "./structure-cpd.mjs" */
/** @import { Inventory, StructureFile } from "./structure-evidence.mjs" */
/** @import { GraphEvidence } from "./structure-graph.mjs" */
/** @import { ToolModules } from "./structure-tools.mjs" */

/**
 * @typedef {{
 *   schema_version: number,
 *   root: string,
 *   scopes: unknown,
 *   inventory: string,
 *   files: StructureFile[],
 *   sourceChanges: string[],
 *   tools: { directory: string, versions: Record<string, string> },
 *   status: string,
 *   graph?: GraphEvidence,
 *   duplicates?: DuplicateEvidence,
 *   error?: string,
 *   coverage?: Record<string, number>,
 * }} StructureReport
 */

/**
 * @param {StructureReport} report
 * @param {Inventory} inventory
 * @param {string} root
 * @param {string} output
 * @param {ToolModules} modules
 * @param {string | undefined} tsConfig
 * @param {Map<string, string>} overrides
 */
async function populateReport(report, inventory, root, output, modules, tsConfig, overrides) {
  for (const input of inventory.files) {
    report.files.push(await readSnapshotFile(input, root, modules.iconv));
  }
  report.graph = await graphEvidence(report.files, root, tsConfig, modules);
  report.duplicates = await duplicateEvidence(report.files, output, modules, overrides);
  // Dependency resolution still consults the live tree. Flag changes since the snapshot.
  report.sourceChanges = await detectSourceChanges(report.files, root);
  if (
    report.graph.status === "complete" &&
    report.duplicates.status === "complete" &&
    report.sourceChanges.length === 0 &&
    report.files.every((file) => file.status === "ready") &&
    inventory.inventoryComplete
  ) {
    report.status = "complete";
  }
}

/** @param {string} output */
async function createOutputDirectory(output) {
  try {
    await mkdir(output);
  } catch (error) {
    if (isRecord(error) && error["code"] === "EEXIST") {
      throw new Error(`Report directory already exists: ${output}`, { cause: error });
    }
    throw error;
  }
}

/** @returns {Promise<void>} */
async function main() {
  const { values } = parseArgs({
    options: {
      inventory: { type: "string" },
      output: { type: "string" },
      "tools-dir": { type: "string" },
      tsconfig: { type: "string" },
      "cpd-language": { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help === true) {
    console.log(
      "Usage: node structure.mjs --inventory inventory.json --output NEW_REPORT_DIR [--tools-dir REUSABLE_NPM_TOOLS] [--tsconfig PATH] [--cpd-language h=cpp]\nReport directory must have an existing parent outside the project root. Exit 2 means evidence was saved with coverage gaps.",
    );
    return;
  }
  const inventoryArg = values.inventory ?? "";
  const outputArg = values.output ?? "";
  if (inventoryArg.length === 0 || outputArg.length === 0) {
    throw new Error("--inventory and --output are required");
  }
  /** @type {unknown} */
  const rawInventory = JSON.parse(await readFile(inventoryArg, "utf8"));
  const inventory = parseInventory(rawInventory);
  const root = await realpath(inventory.root);
  const output = path.join(await realpath(path.dirname(path.resolve(outputArg))), path.basename(outputArg));
  if (within(output, root)) {
    throw new Error("Report directory must be outside the project root");
  }
  const overrides = parseCpdOverrides(values["cpd-language"]);
  const toolsDirectory = path.resolve(values["tools-dir"] ?? path.join(output, "tooling"));
  await createOutputDirectory(output);
  try {
    const tools = await loadTools(toolsDirectory, output, root);
    /** @type {StructureReport} */
    const report = {
      schema_version: 1,
      root,
      scopes: inventory.scopes,
      inventory: path.resolve(inventoryArg),
      files: [],
      sourceChanges: [],
      tools: { directory: toolsDirectory, versions: tools.versions },
      status: "partial",
    };
    try {
      await populateReport(report, inventory, root, output, tools.modules, values.tsconfig, overrides);
    } catch (error) {
      report.error = errorMessage(error);
    }
    for (const file of report.files) {
      delete file.text;
    }
    report.coverage = {
      inventoryFiles: inventory.files.length,
      ready: report.files.filter((file) => file.status === "ready").length,
      excluded: report.files.filter((file) => file.status === "excluded").length,
      inputErrors: report.files.filter((file) => file.status === "input_error").length,
      sourceChanges: report.sourceChanges.length,
    };
    await writeJson(path.join(output, "structure.json"), report);
    console.log(path.join(output, "structure.json"));
    if (report.status !== "complete") {
      process.exitCode = 2;
    }
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

/** @param {string} file */
function canonicalPath(file) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

if (process.argv[1] !== undefined && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))) {
  main().catch((/** @type {unknown} */ error) => {
    console.error(`structure: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
}
