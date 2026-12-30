#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync, realpathSync, statSync } from "node:fs";
import { findPackageJSON, registerHooks } from "node:module";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import manifest from "../package.json" with { type: "json" };
import { isRecord, parseJson } from "./source-files.mjs";

const root = resolve(import.meta.dirname, "..");
const packages = /** @type {const} */ ({
  base: "@earendil-works/pi-coding-agent",
  durable: "@earendil-works/pi-durable",
  roam: "@earendil-works/pi-roam",
});
const tests = {
  base: ["test/discovery.test.mjs", "test/evaluation-runtime.test.mjs", "test/pi-development-facts.test.mjs"],
  durable: ["test/durable-compat.test.mjs"],
  roam: ["test/roam-compat.test.mjs"],
};

/**
 * Resolve dependencies relative to the selected host, including workspace links.
 * @param {string} name
 * @param {string} [fromFile]
 * @returns {string}
 */
export function packageDir(name, fromFile) {
  const file = findPackageJSON(name, fromFile === undefined ? import.meta.url : pathToFileURL(realpathSync(fromFile)));
  assert.ok(file !== undefined, `Cannot locate ${name}`);
  return realpathSync(dirname(file));
}

/**
 * Resolve the test's direct imports through the selected package's own exports and dependencies.
 * @param {string} dir
 * @param {string} testURL
 * @returns {ReturnType<typeof registerHooks>}
 */
export function hostImports(dir, testURL) {
  const parentURL = pathToFileURL(join(dir, "package.json")).href;
  return registerHooks({
    resolve(specifier, context, next) {
      return next(specifier, context.parentURL === testURL ? { ...context, parentURL } : context);
    },
  });
}

/**
 * Some coding-agent distributions don't depend on every companion package.
 * @param {string} name
 * @param {string} [index]
 * @returns {string}
 */
export function companionDir(name, index = process.env["PI_HOST_INDEX"]) {
  if (index !== undefined && index !== "") {
    try {
      return packageDir(name, index);
    } catch (error) {
      if (!isRecord(error) || error["code"] !== "ERR_MODULE_NOT_FOUND") {
        throw error;
      }
    }
  }
  return packageDir(name);
}

/**
 * The two distributions share package names and versions. Check the owner too.
 * @param {string} dir
 * @param {keyof typeof packages} layer
 * @returns {{ version: string, host: "official" | "fork" }}
 */
export function identifyHost(dir, layer) {
  const pkg = parseJson(readFileSync(join(dir, "package.json"), "utf8"));
  assert.ok(isRecord(pkg) && typeof pkg["version"] === "string" && isRecord(pkg["repository"]));
  assert.equal(pkg["name"], packages[layer]);
  const url = pkg["repository"]["url"];
  assert.ok(
    url === "git+https://github.com/earendil-works/pi.git" || url === "git+https://github.com/fitchmultz/pi.git",
  );
  return { version: pkg["version"], host: url.includes("fitchmultz") ? "fork" : "official" };
}

/** @returns {string | undefined} */
function globalAgent() {
  const result = spawnSync("npm", ["root", "-g"], { encoding: "utf8" });
  if (result.status !== 0 || result.stdout.trim() === "") {
    return;
  }
  const dir = join(result.stdout.trim(), packages.base);
  if (!existsSync(join(dir, "package.json"))) {
    return;
  }
  try {
    return identifyHost(dir, "base").host === "fork" ? dir : undefined;
  } catch {
    return;
  }
}

const roamIndex = "dist/src/api/v1/index.js";

/** @param {string} dir */
function isBuiltFork(dir) {
  if (!existsSync(join(dir, roamIndex))) {
    return false;
  }
  try {
    return identifyHost(dir, "roam").host === "fork";
  } catch {
    return false;
  }
}

/** @param {string | undefined} agent */
function* roamCandidates(agent) {
  if (agent !== undefined && existsSync(agent)) {
    yield resolve(realpathSync(agent), "../../apps/roam");
  }
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    const cli = join(dir, "pi-roam");
    if (existsSync(cli)) {
      yield resolve(dirname(realpathSync(cli)), "..");
    }
  }
  yield resolve(root, "../pi-fork/apps/roam");
  const common = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: root,
    encoding: "utf8",
  });
  if (common.status === 0) {
    yield resolve(common.stdout.trim(), "../../pi-fork/apps/roam");
  }
  const scratch = "/Volumes/Scratch";
  if (process.platform === "darwin" && existsSync(scratch)) {
    const builds = globSync(["*/apps/roam", "*/*/apps/roam"], { cwd: scratch })
      .map((dir) => join(scratch, dir))
      .filter((dir) => existsSync(join(dir, roamIndex)))
      .map((dir) => ({ dir, built: statSync(join(dir, roamIndex)).mtimeMs }))
      .sort((a, b) => b.built - a.built);
    for (const { dir } of builds) {
      yield dir;
    }
  }
}

/** @param {string | undefined} agent */
function builtRoam(agent) {
  for (const candidate of roamCandidates(agent)) {
    if (isBuiltFork(candidate)) {
      return candidate;
    }
  }
  return;
}

/**
 * @param {string} dir
 * @returns {string}
 */
function forkProvenance(dir) {
  const release = resolve(dir, "../../../source.commit");
  if (existsSync(release)) {
    return readFileSync(release, "utf8").trim();
  }
  if (!dir.includes(`${sep}node_modules${sep}`)) {
    const git = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" });
    if (git.status === 0) {
      return git.stdout.trim();
    }
  }
  return "fitchmultz/pi package";
}

/**
 * @param {"official" | "fork"} host
 * @param {keyof typeof packages} layer
 * @param {Record<keyof typeof packages, () => string>} dirs
 * @param {string} [roamForFacts]
 * @param {string} [durableForFacts]
 */
function qualify(host, layer, dirs, roamForFacts, durableForFacts) {
  const row = {
    cell: `${host === "fork" ? "fitch" : "official"}-${layer}`,
    status: "FAIL",
    version: "",
    provenance: "",
    path: "",
  };
  try {
    row.path = dirs[layer]();
    row.path = realpathSync(row.path);
    const selected = identifyHost(row.path, layer);
    row.version = selected.version;
    assert.equal(selected.host, host, `Wrong distribution at ${row.path}`);
    if (host === "official") {
      row.provenance = `npm:${packages[layer]}`;
      assert.equal(row.version, manifest.devDependencies[packages[layer]]);
    } else {
      row.provenance = forkProvenance(row.path);
    }
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env, PI_COMPAT_HOST: host, PI_OFFLINE: "1" };
    for (const key of [
      "PI_HOST_INDEX",
      "PI_PACKAGE_DIR",
      "PI_COMPAT_EXPECTED_VERSION",
      "PI_COMPAT_EXPECTED_PACKAGE_DIR",
      "PI_ROAM_PACKAGE_DIR",
      "PI_DURABLE_PACKAGE_DIR",
    ]) {
      delete env[key];
    }
    if (layer === "base") {
      env["PI_HOST_INDEX"] = join(row.path, "dist/index.js");
      env["PI_COMPAT_EXPECTED_PACKAGE_DIR"] = row.path;
      env["PI_COMPAT_EXPECTED_VERSION"] = row.version;
    }
    if (layer === "durable") {
      env["PI_DURABLE_PACKAGE_DIR"] = row.path;
    }
    if (layer === "roam") {
      env["PI_ROAM_PACKAGE_DIR"] = row.path;
    }
    if (layer === "base" && roamForFacts !== undefined) {
      env["PI_ROAM_PACKAGE_DIR"] = roamForFacts;
    }
    if (layer === "base" && durableForFacts !== undefined) {
      env["PI_DURABLE_PACKAGE_DIR"] = realpathSync(durableForFacts);
    }
    const result = spawnSync(process.execPath, ["--test", ...tests[layer]], { cwd: root, env, encoding: "utf8" });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      const output = `${result.stdout}\n${result.stderr}`.trim();
      throw new Error(output === "" ? `Terminated by ${result.signal ?? "unknown signal"}` : output);
    }
    row.status = "PASS";
    return row;
  } catch (error) {
    return { ...row, error: error instanceof Error ? error.message : String(error) };
  }
}

const usage = `Usage: node test-support/verify-6cell-matrix.mjs [options]
  --json                     Print results as JSON
  --fitch-coding <dir>       Built Fitch Pi coding-agent package directory
  --fitch-coding-agent <dir> Built Fitch Pi coding-agent package directory
  --fitch-durable <dir>      Built Fitch Pi Durable package directory
  --fitch-roam <dir>         Built Fitch Pi Roam package directory
  -h, --help                 Show this help`;

function main() {
  const { values } = parseArgs({
    options: {
      json: { type: "boolean" },
      "fitch-coding": { type: "string" },
      "fitch-coding-agent": { type: "string" },
      "fitch-durable": { type: "string" },
      "fitch-roam": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help === true) {
    console.log(usage);
    return;
  }
  const official = {
    base: () => packageDir(packages.base),
    durable: () => packageDir(packages.durable),
    roam: () => packageDir(packages.roam),
  };
  const agent = values["fitch-coding"] ?? values["fitch-coding-agent"] ?? globalAgent();
  const requireAgent = () => {
    assert.ok(
      agent !== undefined,
      "No global coding agent found. Set --fitch-coding-agent to a built Fitch Pi package.",
    );
    return agent;
  };
  const nonEmpty = (/** @type {string | undefined} */ value) =>
    value === undefined || value === "" ? undefined : value;
  const roam =
    values["fitch-roam"] ??
    nonEmpty(process.env["PI_FITCH_ROAM_PACKAGE_DIR"]) ??
    nonEmpty(process.env["PI_ROAM_PACKAGE_DIR"]) ??
    builtRoam(agent);
  const roamForFacts = roam !== undefined && isBuiltFork(roam) ? realpathSync(roam) : undefined;
  const fork = {
    base: requireAgent,
    durable: () => values["fitch-durable"] ?? packageDir(packages.durable, join(requireAgent(), "package.json")),
    roam: () => {
      assert.ok(
        roamForFacts !== undefined,
        roam === undefined
          ? "No built Fitch Pi apps/roam directory found. Pass --fitch-roam or set PI_FITCH_ROAM_PACKAGE_DIR."
          : `Expected a built Fitch Pi apps/roam directory at ${roam}`,
      );
      return roamForFacts;
    },
  };
  const layers = /** @type {const} */ (["base", "durable", "roam"]);
  const results = layers.flatMap((layer) => [
    qualify("official", layer, official),
    qualify("fork", layer, fork, roamForFacts, values["fitch-durable"]),
  ]);
  if (values.json === true) {
    console.log(JSON.stringify(results));
  } else {
    console.table(
      results.map(({ cell, status, version, provenance, path }) => ({ cell, status, version, provenance, path })),
    );
    for (const row of results) {
      if ("error" in row) {
        console.error(`${row.cell}: ${String(row.error)}`);
      }
    }
  }
  if (results.some(({ status }) => status !== "PASS")) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    if (isRecord(error) && typeof error["code"] === "string" && error["code"].startsWith("ERR_PARSE_ARGS")) {
      console.error(usage);
    }
    process.exitCode = 1;
  }
}
