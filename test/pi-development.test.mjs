import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const skillDir = fileURLToPath(new URL("../skills/pi-development/", import.meta.url));
const skill = readFileSync(path.join(skillDir, "SKILL.md"), "utf8");

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} raw
 * @returns {Array<{ id: string }>}
 */
function parseEvals(raw) {
  assert.ok(isRecord(raw), "evals.json must be an object");
  assert.ok(Array.isArray(raw.evals), "evals.json.evals must be an array");
  return raw.evals.map((entry) => {
    assert.ok(isRecord(entry) && typeof entry.id === "string", "eval entry must have string id");
    return { id: entry.id };
  });
}

/**
 * @param {unknown} raw
 * @returns {Record<string, unknown>}
 */
function parsePackRecord(raw) {
  assert.ok(isRecord(raw), "pack fixture entry must be an object");
  return raw;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, unknown>[]}
 */
function parsePackShape(raw) {
  if (Array.isArray(raw)) {
    return raw.map(parsePackRecord);
  }
  const map = isRecord(raw) ? raw : undefined;
  assert.ok(map !== undefined, "pack fixture must be an array or object");
  return Object.values(map).map(parsePackRecord);
}

/**
 * @param {unknown} raw
 * @returns {{ devDependencies: Record<string, string> }}
 */
function parsePackageManifest(raw) {
  assert.ok(isRecord(raw) && isRecord(raw.devDependencies), "package.json must have devDependencies");
  /** @type {Record<string, string>} */
  const devDependencies = {};
  for (const [key, value] of Object.entries(raw.devDependencies)) {
    if (typeof value === "string") {
      devDependencies[key] = value;
    }
  }
  return { devDependencies };
}

/**
 * @param {unknown} raw
 * @returns {{ packages: Record<string, { version?: string }> }}
 */
function parsePackageLock(raw) {
  assert.ok(isRecord(raw) && isRecord(raw.packages), "package-lock.json must have packages");
  /** @type {Record<string, { version?: string }>} */
  const packages = {};
  for (const [key, value] of Object.entries(raw.packages)) {
    if (isRecord(value)) {
      /** @type {{ version?: string }} */
      const entry = {};
      if (typeof value.version === "string") {
        entry.version = value.version;
      }
      packages[key] = entry;
    }
  }
  return { packages };
}

const evals = parseEvals(JSON.parse(readFileSync(path.join(skillDir, "evals/evals.json"), "utf8")));

await test("Pi guidance links its shipped resolver and conditional references", () => {
  for (const file of [
    "scripts/resolve_pi.py",
    "references/current-version-hazards.md",
    "references/runtime-extensions.md",
    "references/runtime-tools-codemode.md",
    "references/runtime-events-sdk.md",
    "references/runtime-cli-rpc-durable.md",
    "references/runtime-roam-plugins.md",
    "references/lifecycle-sessions-replacement.md",
    "references/lifecycle-compaction-restart.md",
    "references/tool-design-checklist.md",
    "references/tui-components-layout.md",
    "references/tui-rendering-media.md",
    "references/tui-input-mouse.md",
    "references/house-conventions-ux.md",
    "references/house-conventions-tool-contract.md",
    "references/house-conventions-delivery.md",
    "references/provider-core-auth.md",
    "references/provider-media-classifiers.md",
    "references/provider-fork-streaming.md",
    "references/provider-fork-adapters.md",
    "references/idea-evaluation-checklist.md",
    "references/linux-docker-validation.md",
    "references/publishing/workflow.md",
  ]) {
    assert.ok(skill.includes(file), `missing entry-point link: ${file}`);
    assert.ok(existsSync(path.join(skillDir, file)), `missing resource: ${file}`);
  }
});

await test("Pi references link to files and headings that exist", () => {
  const markdown = readdirSync(skillDir, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".md"));
  /** @param {string} file */
  const slugs = (file) =>
    new Set(
      [...readFileSync(file, "utf8").matchAll(/^#{1,6} +(.+)$/gm)].flatMap(([, heading]) =>
        heading === undefined
          ? []
          : [
              heading
                .trim()
                .toLowerCase()
                .replace(/[^\p{L}\p{N} _-]/gu, "")
                .replaceAll(" ", "-"),
            ],
      ),
    );
  let links = 0;
  for (const file of markdown) {
    const source = path.join(skillDir, file);
    for (const [, target] of readFileSync(source, "utf8").matchAll(/\]\((?!https?:)([^)\s]+)\)/g)) {
      if (target === undefined) {
        continue;
      }
      const [relative, anchor] = target.split("#");
      const linked = relative !== undefined && relative !== "" ? path.resolve(path.dirname(source), relative) : source;
      assert.ok(existsSync(linked), `${file}: missing link target ${target}`);
      if (anchor !== undefined && anchor !== "") {
        assert.ok(slugs(linked).has(anchor), `${file}: missing heading ${target}`);
      }
      links += 1;
    }
  }
  assert.ok(links > 0, "no relative links found");
});

await test("Pi contract scenarios remain available to behavioral evaluation", () => {
  const ids = new Set(evals.map(({ id }) => id));
  for (const id of [
    "typebox-1-3-7-migration",
    "pi-schema-tool-validation-1-5",
    "scoped-model-extension-picker",
    "message-renderer-output-padding",
    "rpc-user-bash-policy",
    "active-session-replacement-persistence",
    "models-request-transforms-and-null-headers",
    "json-rpc-delta-message-updates",
    "model-refresh-and-auth-cancellation",
    "provider-refresh-generation-publication",
    "oauth-refresh-concrete-abort-signal",
    "agent-core-v4-session-repositories",
    "agent-core-filesystem-rename",
    "remote-session-metadata-snapshot",
    "public-extension-shared-host-policy",
    "official-fork-lifecycle-boundary",
    "optional-tools-and-execution-cwd",
    "house-tool-card-running-state",
    "house-cut-result-next-call",
    "house-tool-failure-returned",
    "house-pre-push-gate",
    "house-npm-channel-merge-is-release",
    "house-notice-without-ui",
    "house-new-tool-exposure",
    "house-switch-command-and-status",
    "codemode-late-namespace",
    "durable-script-replay-boundary",
    "durable-extension-and-compaction",
    "roam-plugin-packaging-contract",
    "roam-skill-discovery-and-mentions",
    "standalone-pi-durable-disambiguation",
    "model-switch-prompt-identity",
    "fork-codemode-lookups-and-read-values",
    "nested-tool-outcomes",
    "fork-background-work-host-lifetime",
    "fork-persistent-reasoning-controls",
    "fork-runtime-record-identity-limits",
    "fork-provider-summary-compaction",
    "fork-copied-session-cache-identity",
    "provider-sse-eof-recovery",
    "fullscreen-terminal-scroll-transport",
    "native-inline-images-and-protocol-boundaries",
    "async-kitty-placeholders-cache-and-attach-boundaries",
    "sdk-http-idle-reload-transport-ownership",
    "idle-cache-warming-boundary-projection",
    "image-generation-option-boundary",
    "google-ai-ultra-plan-provider-boundary",
    "google-ai-plan-stateless-quota-stream",
    "google-interactions-mid-conversation-updates",
    "google-interactions-empty-reply-bounded-recovery",
    "visible-wrapped-markdown-urls",
    "markdown-render-decorators-and-source-copy",
    "bundled-sdk-entrypoint-and-extension-identity",
    "session-summary-search-and-cancellation",
    "historical-image-metadata-and-complete-backup",
    "codemode-deleted-launch-cwd",
    "background-command-cancel-and-retained-records",
    "managed-restart-committed-handoff-boundary",
    "google-interactions-empty-results-and-incomplete-parent",
  ]) {
    assert.ok(ids.has(id), `missing eval: ${id}`);
  }
});

// Execute the shipped inline recipes, rather than asserting their source text.
const packRecipes = ["references/publishing/workflow.md", "references/linux-docker-validation.md"].flatMap((file) =>
  [...readFileSync(path.join(skillDir, file), "utf8").matchAll(/(?:node|"\$NODE_BIN") -e '([\s\S]*?)'\s+([^\n]*)/g)]
    .flatMap(([, code, args]) => (code !== undefined && args !== undefined ? [{ code, args }] : []))
    .filter(({ args }) => args.includes('"$pack_json"'))
    .map(({ code }, index) => ({ file, index, code })),
);
const name = "@fixture/pi-pack-shapes";
const version = "1.2.3";
const filename = "fixture-pi-pack-shapes-1.2.3.tgz";
/**
 * @param {unknown} raw
 * @returns {unknown}
 */
function validatePackShape(raw) {
  parsePackShape(raw);
  return raw;
}

// Captured from the same no-script package with npm 11.19.0 and 12.2.0.
/** @type {unknown[]} */
const packShapes = ["npm11", "npm12"].map((npm) =>
  validatePackShape(JSON.parse(readFileSync(new URL(`./fixtures/${npm}-pack.json`, import.meta.url), "utf8"))),
);

await test("pack recipes accept observed npm 11/12 output and fail closed on ambiguous identity", () => {
  assert.equal(packRecipes.length, 5, "exercise every documented pack parser");
  const dir = mkdtempSync(path.join(tmpdir(), "pi-pack-recipes-"));
  try {
    const packPath = path.join(dir, "pack.json");
    const evidencePath = path.join(dir, "release-evidence.json");
    const markerPath = path.join(dir, ".pi-release-artifact");
    writeFileSync(path.join(dir, filename), "retained release artifact\n");
    const sha256 = createHash("sha256").update("retained release artifact\n").digest("hex");
    const evidence = {
      artifactId: "owned-artifact",
      name,
      version,
      filename,
      sha256,
      registry: "https://registry.npmjs.org",
      tag: "latest",
      access: "public",
      gitCommit: "approved-commit",
      gitTag: "v1.2.3",
    };
    writeFileSync(evidencePath, JSON.stringify(evidence));
    writeFileSync(markerPath, "owned-artifact\n");
    const nodeRequire = createRequire(import.meta.url);
    class ProcessExit extends Error {
      /** @param {number} code */
      constructor(code) {
        super(`exit ${code}`);
        this.code = code;
      }
    }
    for (const { file, index, code } of packRecipes) {
      const publication = file.endsWith("workflow.md") && index === 3;
      const args = publication
        ? [
            evidencePath,
            markerPath,
            packPath,
            dir,
            name,
            version,
            evidence.registry,
            evidence.tag,
            evidence.access,
            evidence.gitCommit,
            evidence.gitTag,
            sha256,
          ]
        : [packPath, name, version];
      const compiled = new vm.Script(code, { filename: `${file}#${index}` });
      /** @param {unknown} value */
      const runInProcess = (value) => {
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
      };
      /** @param {unknown} value */
      const runSubprocess = (value) => {
        writeFileSync(packPath, JSON.stringify(value));
        return spawnSync(process.execPath, ["-e", code, ...args], {
          encoding: "utf8",
          env: {},
          timeout: 5000,
        });
      };
      const label = `${file} parser ${index}`;
      for (const [shapeIndex, shape] of packShapes.entries()) {
        // Exercise the real `node -e` subprocess boundary on npm 11 and in-process VM on npm 12.
        const result = shapeIndex === 0 ? runSubprocess(shape) : runInProcess(shape);
        assert.equal(result.status, 0, `${label}: ${result.stderr}`);
        if (file.endsWith("workflow.md") && index === 2) {
          assert.deepEqual(JSON.parse(result.stdout), {
            name,
            version,
            filename,
            files: [
              { path: "index.js", size: 26, mode: 420 },
              { path: "package.json", size: 90, mode: 420 },
            ],
          });
        } else {
          assert.equal(result.stdout, publication ? path.join(dir, filename) : filename, label);
        }
      }
      const run = runInProcess;
      const record = parsePackShape(packShapes[0])[0];
      assert.ok(record !== undefined, "npm11 fixture must contain a record");
      for (const invalid of [
        null,
        "invalid",
        [],
        [record, record],
        [null],
        { unexpected: record },
        { unexpected: record, [name]: record },
        [{ ...record, name: "another-package" }],
        { [name]: { ...record, name: "another-package" } },
        [{ ...record, filename: "" }],
      ]) {
        assert.notEqual(run(invalid).status, 0, `${label} accepted ambiguous/malformed metadata`);
      }
      if (file.endsWith("workflow.md") && index > 0) {
        assert.notEqual(run([{ ...record, version: "9.9.9" }]).status, 0, `${label} accepted wrong version`);
      }
      if (file.endsWith("workflow.md") && (index === 1 || index === 2)) {
        assert.notEqual(run([{ ...record, files: null }]).status, 0, `${label} accepted missing manifest`);
      }
      if (publication) {
        /** @type {Array<[typeof evidence, RegExp]>} */
        const tamperCases = [
          [{ ...evidence, sha256: "changed" }, /release tarball hash changed/],
          [{ ...evidence, filename: "../escaped.tgz" }, /escaped artifact directory/],
          [{ ...evidence, artifactId: "not-owned" }, /artifact marker mismatch/],
        ];
        for (const [changed, error] of tamperCases) {
          writeFileSync(evidencePath, JSON.stringify(changed));
          const result = run([{ ...record, filename: changed.filename }]);
          assert.notEqual(result.status, 0, `${label} accepted changed hash/path/marker`);
          assert.match(result.stderr, error, label);
        }
        writeFileSync(evidencePath, JSON.stringify(evidence));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The stamp is the one record of the official release and fork commit the skill was checked
// against. docs/refreshing-pi-development.md describes it and the places that repeat it.
const root = fileURLToPath(new URL("../", import.meta.url));
/** @param {string} dir */
const markdownUnder = (dir) =>
  readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".md"))
    .map((file) => path.join(dir, file));
/** @param {string} file */
const linesOf = (file) =>
  readFileSync(path.join(root, file), "utf8")
    .split("\n")
    .map((text, index) => ({ at: `${file}:${index + 1}`, text }));

function readStamp() {
  const frontmatter = skill.slice(0, skill.indexOf("\n---\n", 3));
  /**
   * @param {string} key
   * @param {string} shape
   * @returns {string}
   */
  const value = (key, shape) => {
    const found = [...frontmatter.matchAll(new RegExp(`^  ${key}: "(${shape})"$`, "gm"))];
    assert.equal(found.length, 1, `SKILL.md frontmatter needs exactly one \`  ${key}: "<value>"\` line`);
    const captured = found[0]?.[1];
    assert.ok(captured !== undefined, `SKILL.md frontmatter missing ${key}`);
    return captured;
  };
  return { official: value("last-verified-pi", "\\d+\\.\\d+\\.\\d+"), fork: value("fork-source", "[0-9a-f]{40}") };
}

await test("the refresh procedure's own commands read the stamp", { skip: process.platform === "win32" }, () => {
  const stamp = readStamp();
  const commands = readFileSync(path.join(root, "docs/refreshing-pi-development.md"), "utf8")
    .split("\n")
    .filter((line) => /^stamp_(official|fork)=/.test(line));
  assert.equal(commands.length, 2, "the procedure reads both stamp values");
  const result = spawnSync("sh", ["-c", `${commands.join("\n")}\nprintf '%s %s' "$stamp_official" "$stamp_fork"`], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${stamp.official} ${stamp.fork}`);
});

await test("official versions and fork commits written in the skill equal the stamp", () => {
  const stamp = readStamp();
  const versionPattern = /(?<![\w.])v?(\d+\.\d+\.\d+)(?!\w|\.\d)/g;
  const commit =
    /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])|(?<=`)[0-9a-f]{7,39}(?=`)|(?<=fitchmultz\/pi\/(?:tree|commit|blob)\/)[0-9a-f]{7,39}(?![0-9a-f])/g;
  // A package's own changelog heading in a format example; it names no Pi release.
  const exampleVersions = new Set(["1.2.0"]);
  /** @type {string[]} */
  const wrong = [];
  for (const file of ["skills/pi-development/SKILL.md", ...markdownUnder("skills/pi-development/references")]) {
    let companionRows = false;
    for (const { at, text } of linesOf(file)) {
      // Other components' versions live only in the hazards table that starts with this header.
      if (/^\|\s*Component\s*\|\s*Version\s*\|$/.test(text)) {
        companionRows = true;
      } else if (!text.startsWith("|")) {
        companionRows = false;
      }
      const versionExempt = (companionRows && !text.includes("pi-coding-agent")) || text.startsWith('  version: "');
      for (const [, found] of versionExempt ? [] : text.matchAll(versionPattern)) {
        if (found !== undefined && found !== stamp.official && !exampleVersions.has(found)) {
          wrong.push(`${at}: version ${found}`);
        }
      }
      for (const { 0: found, index } of text.matchAll(commit)) {
        // An official-repository commit is cited as: Upstream `<id>`.
        if (!/\d/.test(found) || !/[a-f]/.test(found) || text.endsWith("Upstream `", index)) {
          continue;
        }
        if (!stamp.fork.startsWith(found)) {
          wrong.push(`${at}: commit ${found}`);
        }
      }
    }
  }
  assert.deepEqual(
    wrong,
    [],
    `The stamp is official ${stamp.official} and fork ${stamp.fork}. ` +
      "Make each of these equal it, remove it, or move a companion version into the Component table of " +
      "references/current-version-hazards.md. docs/refreshing-pi-development.md describes the stamp.",
  );
});

await test("the development SDK pin and the Pi floors outside the skill equal the stamp", () => {
  const stamp = readStamp();
  const manifest = parsePackageManifest(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")));
  const lock = parsePackageLock(JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8")));
  for (const pkg of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-durable", "@earendil-works/pi-roam"]) {
    assert.equal(manifest.devDependencies[pkg], stamp.official, `package.json ${pkg} pin`);
    assert.equal(lock.packages[`node_modules/${pkg}`]?.version, stamp.official, `package-lock.json ${pkg}`);
  }
  // Release history, evaluation reports and evaluation prompts keep the versions they describe.
  const files = ["README.md", "AGENTS.md", ...markdownUnder("docs"), ...markdownUnder("skills")].filter(
    (file) =>
      file !== path.join("docs", "evaluation-results.md") &&
      !file.startsWith(path.join("skills", "pi-development") + path.sep),
  );
  const wrong = files
    .flatMap(linesOf)
    .flatMap(({ at, text }) =>
      [...text.matchAll(/\bPi\s+`?v?(\d+\.\d+\.\d+)/g)]
        .filter(([, found]) => found !== undefined && found !== stamp.official)
        .map(([, found]) => `${at}: Pi ${found ?? ""}`),
    );
  assert.deepEqual(wrong, [], `These name a Pi version other than the stamp's official ${stamp.official}.`);
});
