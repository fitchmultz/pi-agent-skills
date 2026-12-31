import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { compareStrings } from "./source-files.mjs";

const root = path.resolve(import.meta.dirname, "..");

// The host matrix runs these same files one host at a time.
export const hostTests = {
  base: ["test/discovery.test.mjs", "test/evaluation-runtime.test.mjs", "test/pi-development-facts.test.mjs"],
  durable: ["test/durable-compat.test.mjs"],
  roam: ["test/roam-compat.test.mjs"],
};

/**
 * @param {string | undefined} lane
 * @returns {string[]}
 */
export function laneFiles(lane) {
  const runtime = Object.values(hostTests).flat();
  if (lane !== "static" && lane !== "runtime" && lane !== "all") {
    throw new Error(`Unknown test lane "${String(lane)}"; expected "static", "runtime", or "all"`);
  }
  if (lane === "runtime") {
    return runtime.sort(compareStrings);
  }
  // Node assigns shards by file index. Use the same order regardless of OS locale.
  return readdirSync(path.join(root, "test"))
    .filter((name) => name.endsWith(".test.mjs"))
    .map((name) => `test/${name}`)
    .filter((file) => lane === "all" || !runtime.includes(file))
    .sort(compareStrings);
}

const usage = `Usage: node test-support/run-lane.mjs <all|static|runtime> [node --test options...]
  all         Run all test files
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
    try {
      const result = spawnSync(process.execPath, ["--test", ...extraArgs, ...laneFiles(lane)], {
        cwd: root,
        stdio: "inherit",
      });
      if (result.error) {
        throw result.error;
      }
      process.exitCode = result.status ?? 1;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
