import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testDir = path.join(root, "test");

// Test suites that depend on the selected Pi host (PI_HOST_INDEX / PI_PACKAGE_DIR / PI_COMPAT_HOST).
export const RUNTIME_TESTS = [
  "code-smells-classify.test.mjs",
  "discovery.test.mjs",
  "evaluation-runtime.test.mjs",
  "pi-development-facts.test.mjs",
];

const runtimeSet = new Set(RUNTIME_TESTS);

export function allTestFiles() {
  return readdirSync(testDir)
    .filter((name) => name.endsWith(".test.mjs"))
    .sort();
}

export function laneFiles(lane) {
  const all = allTestFiles();
  if (lane === "runtime") {
    return RUNTIME_TESTS.map((name) => path.join("test", name));
  }
  if (lane === "static") {
    return all.filter((name) => !runtimeSet.has(name)).map((name) => path.join("test", name));
  }
  throw new Error(`Unknown test lane "${lane}"; expected "static" or "runtime"`);
}

if (import.meta.main) {
  const [lane, ...extraArgs] = process.argv.slice(2);
  const files = laneFiles(lane);
  const result = spawnSync(process.execPath, ["--test", ...files, ...extraArgs], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
