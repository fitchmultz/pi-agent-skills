import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testDir = path.join(root, "test");

// Test suites that depend on the selected Pi host (PI_HOST_INDEX / PI_PACKAGE_DIR / PI_COMPAT_HOST).
export const RUNTIME_TESTS = [
  "discovery.test.mjs",
  "durable-compat.test.mjs",
  "evaluation-runtime.test.mjs",
  "pi-development-facts.test.mjs",
  "roam-compat.test.mjs",
];

const runtimeSet = new Set(RUNTIME_TESTS);

/** @returns {string[]} */
export function allTestFiles() {
  return readdirSync(testDir)
    .filter((name) => name.endsWith(".test.mjs"))
    .sort((a, b) => a.localeCompare(b));
}

/**
 * @param {string | undefined} lane
 * @returns {string[]}
 */
export function laneFiles(lane) {
  const all = allTestFiles();
  if (lane === "runtime") {
    return RUNTIME_TESTS.map((name) => path.join("test", name));
  }
  if (lane === "static") {
    return all.filter((name) => !runtimeSet.has(name)).map((name) => path.join("test", name));
  }
  throw new Error(`Unknown test lane "${String(lane)}"; expected "static" or "runtime"`);
}

const usage = `Usage: node test-support/run-lane.mjs <static|runtime> [node --test options...]
  static      Run host-independent tests
  runtime     Run Pi-host-coupled tests
  -h, --help  Show this help`;

if (import.meta.main) {
  const [lane, ...extraArgs] = process.argv.slice(2);
  if (lane === "-h" || lane === "--help") {
    console.log(usage);
  } else if (lane === undefined) {
    console.error(usage);
    process.exitCode = 1;
  } else {
    /** @type {string[] | undefined} */
    let files;
    try {
      files = laneFiles(lane);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
    if (files !== undefined) {
      const result = spawnSync(process.execPath, ["--test", ...extraArgs, ...files], {
        cwd: root,
        stdio: "inherit",
      });
      if (result.error) {
        console.error(result.error.message);
        process.exitCode = 1;
      } else {
        process.exit(result.status ?? 1);
      }
    }
  }
}
