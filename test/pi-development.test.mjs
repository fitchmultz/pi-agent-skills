import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { compareStrings, filesUnder, isRecord, parseJson } from "../test-support/source-files.mjs";
import {
  piDevelopmentSkillDir,
  readPiDevelopmentSkill,
  readPiDevelopmentStamp,
  repoRoot,
} from "./fixtures/pi-development.mjs";

/**
 * @param {string} dir
 * @returns {string[]}
 */
function markdownUnder(dir) {
  return readdirSync(path.join(repoRoot, dir), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".md"))
    .map((file) => path.join(dir, file));
}

/**
 * @param {string} file
 * @returns {Array<{ at: string, text: string }>}
 */
function linesOf(file) {
  return readFileSync(path.join(repoRoot, file), "utf8")
    .split("\n")
    .map((text, index) => ({ at: `${file}:${index + 1}`, text }));
}

/**
 * @param {string} subdir
 * @param {(file: string) => boolean} predicate
 * @returns {string[]}
 */
function shippedSkillResources(subdir, predicate) {
  return filesUnder(path.join(piDevelopmentSkillDir, subdir))
    .filter(predicate)
    .map((file) => path.relative(piDevelopmentSkillDir, file).split(path.sep).join("/"))
    .sort(compareStrings);
}

await test("SKILL.md links every shipped reference and script", () => {
  const skill = readPiDevelopmentSkill();
  const references = shippedSkillResources("references", (file) => file.endsWith(".md"));
  const scripts = shippedSkillResources("scripts", (file) => /\.(?:py|sh|mjs|js)$/.test(file));
  assert.ok(references.length > 0, "pi-development must ship at least one reference");
  assert.ok(scripts.includes("scripts/resolve_pi.py"), "pi-development must ship scripts/resolve_pi.py");
  for (const resource of [...scripts, ...references]) {
    assert.ok(skill.includes(resource), `SKILL.md is missing an entry-point link for ${resource}`);
  }
});

await test("refresh procedure commands extract the SKILL.md stamp", { skip: process.platform === "win32" }, () => {
  const stamp = readPiDevelopmentStamp();
  const commands = readFileSync(path.join(repoRoot, "docs/refreshing-pi-development.md"), "utf8")
    .split("\n")
    .filter((line) => /^stamp_(official|fork)=/.test(line));
  assert.equal(commands.length, 2, "the refresh procedure must define both stamp commands");
  const result = spawnSync("sh", ["-c", `${commands.join("\n")}\nprintf '%s %s' "$stamp_official" "$stamp_fork"`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${stamp.official} ${stamp.fork}`);
});

await test("official versions and fork commits inside pi-development match the stamp", () => {
  const stamp = readPiDevelopmentStamp();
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

await test("development SDK pins and repo-wide Pi floors match the stamp", () => {
  const stamp = readPiDevelopmentStamp();
  const manifest = parseJson(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const lock = parseJson(readFileSync(path.join(repoRoot, "package-lock.json"), "utf8"));
  assert.ok(isRecord(manifest) && isRecord(manifest["devDependencies"]), "package.json must have devDependencies");
  assert.ok(isRecord(lock) && isRecord(lock["packages"]), "package-lock.json must have packages");

  for (const pkg of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-durable", "@earendil-works/pi-roam"]) {
    assert.equal(manifest["devDependencies"][pkg], stamp.official, `package.json ${pkg} pin`);
    /** @type {unknown} */
    const locked = lock["packages"][`node_modules/${pkg}`];
    assert.ok(isRecord(locked), `package-lock.json missing node_modules/${pkg}`);
    assert.equal(locked["version"], stamp.official, `package-lock.json ${pkg}`);
  }

  // Release history, evaluation reports and evaluation prompts keep the versions they describe.
  const files = ["README.md", "AGENTS.md", ...markdownUnder("docs"), ...markdownUnder("skills")].filter(
    (file) =>
      file !== path.join("docs", "evaluation-results.md") &&
      !file.startsWith(path.join("skills", "pi-development") + path.sep),
  );
  const floorPattern = /\bPi(?:\s+(?:Roam|CLI|and|or)){0,3}\s*(?:≥|>=)?\s*`?v?(\d+\.\d+\.\d+)/g;
  const wrong = files.flatMap(linesOf).flatMap(({ at, text }) => {
    const plain = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    return [...plain.matchAll(floorPattern)]
      .filter(([, found]) => found !== undefined && found !== stamp.official)
      .map(([match]) => `${at}: ${match}`);
  });
  assert.deepEqual(wrong, [], `These name a Pi version other than the stamp's official ${stamp.official}.`);
});
