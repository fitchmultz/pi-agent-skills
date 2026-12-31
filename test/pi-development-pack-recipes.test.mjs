import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { isRecord, parseJson } from "../test-support/source-files.mjs";
import { piDevelopmentSkillDir } from "./fixtures/pi-development.mjs";

const packageName = "@fixture/pi-pack-shapes";
const packageVersion = "1.2.3";
const tarballFilename = "fixture-pi-pack-shapes-1.2.3.tgz";
const tarballBody = "retained release artifact\n";
const tarballSha256 = createHash("sha256").update(tarballBody).digest("hex");
const nodeRequire = createRequire(import.meta.url);

/**
 * @typedef {{
 *   file: string,
 *   index: number,
 *   label: string,
 *   code: string,
 *   publication: boolean,
 *   checksVersion: boolean,
 *   checksFiles: boolean,
 *   printsManifest: boolean,
 * }} PackRecipe
 */

/** @returns {PackRecipe[]} */
function extractPackRecipes() {
  return ["references/publishing/workflow.md", "references/linux-docker-validation.md"].flatMap((file) =>
    [
      ...readFileSync(path.join(piDevelopmentSkillDir, file), "utf8").matchAll(
        /(?:node|"\$NODE_BIN") -e '([\s\S]*?)'\s+([^\n]*)/g,
      ),
    ]
      .flatMap(([, code, args]) => (code !== undefined && args !== undefined ? [{ code, args }] : []))
      .filter(({ args }) => args.includes('"$pack_json"'))
      .map(({ code, args }, index) => {
        const publication = args.includes('"$evidence_json"');
        const checksVersion = publication || args.includes('"$package_version"');
        const checksFiles = !publication && args.includes('"$package_version"');
        const printsManifest = !publication && code.includes("console.log(JSON.stringify(");
        return {
          file,
          index,
          label: `${file} parser ${index}`,
          code,
          publication,
          checksVersion,
          checksFiles,
          printsManifest,
        };
      }),
  );
}

/**
 * @param {unknown} raw
 * @returns {Record<string, unknown>[]}
 */
function parsePackShape(raw) {
  /** @type {unknown[] | undefined} */
  let entries;
  if (Array.isArray(raw)) {
    entries = raw;
  } else if (isRecord(raw)) {
    entries = Object.values(raw);
  }
  assert.ok(entries !== undefined, "pack fixture must be an array or object");
  return entries.map((entry) => {
    assert.ok(isRecord(entry), "pack fixture entry must be an object");
    return entry;
  });
}

// Captured from the same no-script package with npm 11.19.0 and 12.2.0.
const packShapes = ["npm11", "npm12"].map((npm) => {
  const raw = parseJson(readFileSync(new URL(`./fixtures/${npm}-pack.json`, import.meta.url), "utf8"));
  parsePackShape(raw);
  return { npm, raw };
});

const sampleRecord = parsePackShape(packShapes[0]?.raw)[0];
assert.ok(sampleRecord !== undefined, "npm11 fixture must contain a record");

const packRecipes = extractPackRecipes();

class ProcessExit extends Error {
  /** @param {number} code */
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

/**
 * @typedef {{
 *   artifactId: string,
 *   name: string,
 *   version: string,
 *   filename: string,
 *   sha256: string,
 *   registry: string,
 *   tag: string,
 *   access: string,
 *   gitCommit: string,
 *   gitTag: string,
 *   artifactDir: string,
 * }} ReleaseEvidence
 */

/**
 * @param {string} dir
 * @param {Partial<ReleaseEvidence>} [overrides]
 * @returns {ReleaseEvidence}
 */
function baseEvidence(dir, overrides = {}) {
  return {
    artifactId: "owned-artifact",
    name: packageName,
    version: packageVersion,
    filename: tarballFilename,
    sha256: tarballSha256,
    registry: "https://registry.npmjs.org",
    tag: "latest",
    access: "public",
    gitCommit: "approved-commit",
    gitTag: "v1.2.3",
    artifactDir: dir,
    ...overrides,
  };
}

/**
 * @param {string} dir
 */
function createPackWorkspace(dir) {
  const packPath = path.join(dir, "pack.json");
  const evidencePath = path.join(dir, "release-evidence.json");
  const markerPath = path.join(dir, ".pi-release-artifact");
  const evidence = baseEvidence(dir);
  writeFileSync(path.join(dir, tarballFilename), tarballBody);
  writeFileSync(evidencePath, JSON.stringify(evidence));
  writeFileSync(markerPath, "owned-artifact\n");

  /**
   * @param {PackRecipe} recipe
   * @returns {string[]}
   */
  const argvFor = (recipe) =>
    recipe.publication
      ? [
          evidencePath,
          markerPath,
          packPath,
          dir,
          packageName,
          packageVersion,
          evidence.registry,
          evidence.tag,
          evidence.access,
          evidence.gitCommit,
          evidence.gitTag,
          tarballSha256,
        ]
      : [packPath, packageName, packageVersion];

  return { packPath, evidencePath, argvFor };
}

/**
 * @param {PackRecipe} recipe
 * @param {string[]} args
 * @param {string} packPath
 * @param {unknown} value
 * @returns {{ status: number | null, stdout: string, stderr: string }}
 */
function runRecipeSubprocess(recipe, args, packPath, value) {
  writeFileSync(packPath, JSON.stringify(value));
  return spawnSync(process.execPath, ["-e", recipe.code, ...args], {
    encoding: "utf8",
    env: {},
    timeout: 30000,
  });
}

/**
 * @param {vm.Script} compiled
 * @param {string[]} args
 * @param {string} packPath
 * @param {unknown} value
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
function runRecipeInVm(compiled, args, packPath, value) {
  writeFileSync(packPath, JSON.stringify(value));
  let stdout = "";
  let stderr = "";
  let status = 0;
  const sandboxProcess = {
    argv: [process.execPath, ...args],
    env: {},
    stdout: {
      /** @param {unknown} chunk */
      write: (chunk) => {
        stdout += String(chunk);
      },
    },
    stderr: {
      /** @param {unknown} chunk */
      write: (chunk) => {
        stderr += String(chunk);
      },
    },
    /** @param {number} [exitCode] */
    exit: (exitCode) => {
      throw new ProcessExit(exitCode ?? 0);
    },
  };
  const sandboxConsole = {
    /** @param {unknown[]} parts */
    log: (...parts) => {
      stdout += `${parts.join(" ")}\n`;
    },
    /** @param {unknown[]} parts */
    error: (...parts) => {
      stderr += `${parts.join(" ")}\n`;
    },
  };
  try {
    compiled.runInNewContext({
      require: nodeRequire,
      process: sandboxProcess,
      console: sandboxConsole,
      Buffer,
    });
  } catch (error) {
    if (error instanceof ProcessExit) {
      status = error.code;
    } else {
      status = 1;
      const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
      stderr += `${detail}\n`;
    }
  }
  return { status, stdout, stderr };
}

await test("all documented pack recipes parse observed npm 11 and npm 12 shapes", () => {
  assert.equal(packRecipes.length, 5, "exercise every documented pack parser");
  assert.equal(packRecipes.filter((recipe) => recipe.publication).length, 1, "expect one publication verifier");
  assert.equal(packRecipes.filter((recipe) => recipe.printsManifest).length, 1, "expect one manifest summary printer");

  using dir = mkdtempDisposableSync(path.join(realpathSync(tmpdir()), "pi-pack-valid-"));
  const { packPath, argvFor } = createPackWorkspace(dir.path);

  for (const recipe of packRecipes) {
    const args = argvFor(recipe);
    const compiled = new vm.Script(recipe.code, { filename: `${recipe.file}#${recipe.index}` });
    for (const [shapeIndex, { npm, raw }] of packShapes.entries()) {
      // Exercise the real `node -e` subprocess boundary on npm 11 and in-process VM on npm 12.
      const result =
        shapeIndex === 0
          ? runRecipeSubprocess(recipe, args, packPath, raw)
          : runRecipeInVm(compiled, args, packPath, raw);
      assert.equal(result.status, 0, `${recipe.label} (${npm}): ${result.stderr}`);
      if (recipe.printsManifest) {
        assert.deepEqual(parseJson(result.stdout), {
          name: packageName,
          version: packageVersion,
          filename: tarballFilename,
          files: [
            { path: "index.js", size: 26, mode: 420 },
            { path: "package.json", size: 90, mode: 420 },
          ],
        });
      } else {
        const expected = recipe.publication ? path.join(dir.path, tarballFilename) : tarballFilename;
        assert.equal(result.stdout, expected, `${recipe.label} (${npm})`);
      }
    }
  }
});

await test("pack recipes fail closed on malformed or ambiguous metadata", () => {
  using dir = mkdtempDisposableSync(path.join(realpathSync(tmpdir()), "pi-pack-invalid-"));
  const { packPath, argvFor } = createPackWorkspace(dir.path);

  /** @type {Array<{ reason: string, payload: unknown }>} */
  const sharedInvalidPayloads = [
    { reason: "null payload", payload: null },
    { reason: "non-object payload", payload: "invalid" },
    { reason: "empty array", payload: [] },
    { reason: "multiple array records", payload: [sampleRecord, sampleRecord] },
    { reason: "null array entry", payload: [null] },
    { reason: "unmatched keyed record", payload: { unexpected: sampleRecord } },
    { reason: "extra keyed record", payload: { unexpected: sampleRecord, [packageName]: sampleRecord } },
    { reason: "mismatched package name in array", payload: [{ ...sampleRecord, name: "another-package" }] },
    {
      reason: "mismatched package name in keyed map",
      payload: { [packageName]: { ...sampleRecord, name: "another-package" } },
    },
    { reason: "empty filename", payload: [{ ...sampleRecord, filename: "" }] },
  ];

  for (const recipe of packRecipes) {
    const args = argvFor(recipe);
    const compiled = new vm.Script(recipe.code, { filename: `${recipe.file}#${recipe.index}` });
    for (const { reason, payload } of sharedInvalidPayloads) {
      assert.notEqual(runRecipeInVm(compiled, args, packPath, payload).status, 0, `${recipe.label} accepted ${reason}`);
    }
    if (recipe.checksVersion) {
      assert.notEqual(
        runRecipeInVm(compiled, args, packPath, [{ ...sampleRecord, version: "9.9.9" }]).status,
        0,
        `${recipe.label} accepted wrong version`,
      );
    }
    if (recipe.checksFiles) {
      assert.notEqual(
        runRecipeInVm(compiled, args, packPath, [{ ...sampleRecord, files: null }]).status,
        0,
        `${recipe.label} accepted missing files manifest`,
      );
    }
  }
});

await test("publication recipe rejects tampered hash, path escape, and marker mismatch", () => {
  const publication = packRecipes.find((recipe) => recipe.publication);
  assert.ok(publication !== undefined, "missing publication verifier recipe");
  const compiled = new vm.Script(publication.code, { filename: `${publication.file}#${publication.index}` });

  /** @type {Array<{ label: string, overrides: Partial<ReleaseEvidence>, error: RegExp }>} */
  const tamperCases = [
    { label: "changed sha256", overrides: { sha256: "changed" }, error: /release tarball hash changed/ },
    {
      label: "escaped artifact path",
      overrides: { filename: "../escaped.tgz" },
      error: /escaped artifact directory/,
    },
    { label: "marker mismatch", overrides: { artifactId: "not-owned" }, error: /artifact marker mismatch/ },
  ];

  for (const { label, overrides, error } of tamperCases) {
    using dir = mkdtempDisposableSync(path.join(realpathSync(tmpdir()), "pi-pack-tamper-"));
    const { packPath, evidencePath, argvFor } = createPackWorkspace(dir.path);
    const tampered = baseEvidence(dir.path, overrides);
    writeFileSync(evidencePath, JSON.stringify(tampered));
    const result = runRecipeInVm(compiled, argvFor(publication), packPath, [
      { ...sampleRecord, filename: tampered.filename },
    ]);
    assert.notEqual(result.status, 0, `${publication.label} accepted ${label}`);
    assert.match(result.stderr, error, `${publication.label} (${label})`);
  }
});
