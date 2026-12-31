import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { isRecord, parseJson } from "../test-support/source-files.mjs";
import { piDevelopmentSkillDir } from "./fixtures/pi-development.mjs";

const packageName = "@fixture/pi-pack-shapes";
const packageVersion = "1.2.3";
const tarballFilename = "fixture-pi-pack-shapes-1.2.3.tgz";
const tarballBody = "retained release artifact\n";
const tarballSha256 = createHash("sha256").update(tarballBody).digest("hex");
const baseEvidence = {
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
};

// Captured from the same no-script package with npm 11.19.0 and 12.2.0.
const npm11 = parseJson(readFileSync(new URL("./fixtures/npm11-pack.json", import.meta.url), "utf8"));
const npm12 = parseJson(readFileSync(new URL("./fixtures/npm12-pack.json", import.meta.url), "utf8"));
assert.ok(Array.isArray(npm11) && isRecord(npm11[0]), "npm11-pack.json must contain a pack record");
const sampleRecord = npm11[0];
const packShapes = [
  ["npm11", npm11],
  ["npm12", npm12],
];

const packRecipes = ["references/publishing/workflow.md", "references/linux-docker-validation.md"].flatMap((file) =>
  [
    ...readFileSync(path.join(piDevelopmentSkillDir, file), "utf8").matchAll(
      /(?:node|"\$NODE_BIN") -e '([\s\S]*?)'\s+([^\n]*)/g,
    ),
  ]
    .flatMap(([, code, rawArgs]) => (code !== undefined && rawArgs !== undefined ? [{ code, rawArgs }] : []))
    .filter(({ rawArgs }) => rawArgs.includes('"$pack_json"'))
    .map(({ code, rawArgs }, index) => {
      const argTokens = [...rawArgs.matchAll(/"(\$\w+)"/g)].flatMap(([, token]) =>
        token !== undefined ? [token] : [],
      );
      const publication = argTokens.includes("$evidence_json");
      return {
        label: `${file} parser ${index}`,
        code,
        argTokens,
        publication,
        checksVersion: publication || argTokens.includes("$package_version"),
        checksFiles: !publication && argTokens.includes("$package_version"),
        capturesStdout: rawArgs.trimEnd().endsWith(')"'),
      };
    }),
);

/**
 * @param {string} dir
 * @param {Partial<typeof baseEvidence>} [overrides]
 */
function createWorkspace(dir, overrides = {}) {
  const packPath = path.join(dir, "pack.json");
  const evidencePath = path.join(dir, "release-evidence.json");
  const markerPath = path.join(dir, ".pi-release-artifact");
  const evidence = { ...baseEvidence, ...overrides };
  writeFileSync(path.join(dir, tarballFilename), tarballBody);
  writeFileSync(evidencePath, JSON.stringify(evidence));
  writeFileSync(markerPath, "owned-artifact\n");

  /** @type {Record<string, string>} */
  const vars = {
    $pack_json: packPath,
    $package_name: packageName,
    $package_version: packageVersion,
    $evidence_json: evidencePath,
    $marker_path: markerPath,
    $artifact_dir: dir,
    $AUTHORIZED_NPM_NAME: packageName,
    $AUTHORIZED_NPM_VERSION: packageVersion,
    $registry: evidence.registry,
    $AUTHORIZED_NPM_TAG: evidence.tag,
    $AUTHORIZED_NPM_ACCESS: evidence.access,
    $AUTHORIZED_GIT_COMMIT: evidence.gitCommit,
    $AUTHORIZED_GIT_TAG: evidence.gitTag,
    $RELEASE_TARBALL_SHA256: tarballSha256,
  };

  /**
   * @param {(typeof packRecipes)[number]} recipe
   * @param {unknown} payload
   */
  const run = (recipe, payload) => {
    writeFileSync(packPath, JSON.stringify(payload));
    const args = recipe.argTokens.map((token) => {
      const value = vars[token];
      assert.ok(value !== undefined, `${recipe.label}: unmapped documented arg ${token}`);
      return value;
    });
    const result = spawnSync(process.execPath, ["-e", recipe.code, ...args], { encoding: "utf8", env: {} });
    assert.ifError(result.error);
    assert.equal(result.signal, null, `${recipe.label} terminated by signal ${String(result.signal)}`);
    return result;
  };
  return { evidence, run };
}

/**
 * @param {import("node:child_process").SpawnSyncReturns<string>} result
 * @param {string} label
 * @param {RegExp} [pattern]
 */
function assertRejected(result, label, pattern) {
  assert.notEqual(result.status, 0, `${label}: expected non-zero exit`);
  assert.ok(result.stderr.trim().length > 0, `${label}: expected recipe rejection on stderr`);
  if (pattern !== undefined) {
    assert.match(result.stderr, pattern, label);
  }
}

await test("documented pack recipes parse observed npm 11 and npm 12 shapes", () => {
  assert.equal(packRecipes.length, 5, "exercise every documented pack parser");
  assert.equal(packRecipes.filter((recipe) => recipe.publication).length, 1, "expect one publication verifier");
  assert.equal(packRecipes.filter((recipe) => !recipe.capturesStdout).length, 1, "expect one manifest summary printer");

  using dir = mkdtempDisposableSync(path.join(realpathSync(tmpdir()), "pi-pack-valid-"));
  const { run } = createWorkspace(dir.path);
  for (const recipe of packRecipes) {
    for (const [npm, raw] of packShapes) {
      const result = run(recipe, raw);
      assert.equal(result.status, 0, `${recipe.label} (${String(npm)}): ${result.stderr}`);
      if (!recipe.capturesStdout) {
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
        assert.equal(result.stdout, expected, `${recipe.label} (${String(npm)})`);
      }
    }
  }
});

await test("documented pack recipes fail closed on malformed or ambiguous metadata", () => {
  using dir = mkdtempDisposableSync(path.join(realpathSync(tmpdir()), "pi-pack-invalid-"));
  const { run } = createWorkspace(dir.path);
  /** @type {Array<[string, unknown]>} */
  const sharedInvalid = [
    ["non-object/null", null],
    ["multiple array records", [sampleRecord, sampleRecord]],
    ["valid record under another package's key", { unexpected: sampleRecord }],
    ["ambiguous multi-key map", { unexpected: sampleRecord, [packageName]: sampleRecord }],
    ["mismatched package name", { [packageName]: { ...sampleRecord, name: "another-package" } }],
    ["empty filename", [{ ...sampleRecord, filename: "" }]],
  ];
  for (const recipe of packRecipes) {
    for (const [reason, payload] of sharedInvalid) {
      assertRejected(run(recipe, payload), `${recipe.label} (${reason})`);
    }
    if (recipe.checksVersion) {
      assertRejected(run(recipe, [{ ...sampleRecord, version: "9.9.9" }]), `${recipe.label} (wrong version)`);
    }
    if (recipe.checksFiles) {
      assertRejected(run(recipe, [{ ...sampleRecord, files: null }]), `${recipe.label} (missing files)`);
    }
  }
});

await test("publication recipe rejects tampered hash, path escape, and marker mismatch", () => {
  const publication = packRecipes.find((recipe) => recipe.publication);
  assert.ok(publication !== undefined, "missing publication verifier recipe");
  /** @type {Array<[string, Partial<typeof baseEvidence>, RegExp]>} */
  const tamperCases = [
    ["changed sha256", { sha256: "changed" }, /release tarball hash changed/],
    ["escaped artifact path", { filename: "../escaped.tgz" }, /escaped artifact directory/],
    ["marker mismatch", { artifactId: "not-owned" }, /artifact marker mismatch/],
  ];
  for (const [label, overrides, error] of tamperCases) {
    using dir = mkdtempDisposableSync(path.join(realpathSync(tmpdir()), "pi-pack-tamper-"));
    const { evidence, run } = createWorkspace(dir.path, overrides);
    assertRejected(run(publication, [{ ...sampleRecord, filename: evidence.filename }]), label, error);
  }
});
