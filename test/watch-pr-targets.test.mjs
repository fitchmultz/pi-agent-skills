import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempDisposableSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parsePrTarget, resolveRepo } from "../skills/watch-pr/scripts/repo-config.mjs";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

await test("watch-run and pr-threads reject missing arguments through a symlinked package install", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "watch-pr-install-"));
  const installed = join(temp.path, "pi-agent-skills");
  symlinkSync(packageRoot, installed, "junction");

  for (const name of ["watch-run", "pr-threads"]) {
    const cli = join(installed, "skills", "watch-pr", "scripts", `${name}.mjs`);
    const result = spawnSync(process.execPath, [cli], { encoding: "utf8" });
    assert.equal(result.status, 64, `${name}: ${result.stderr}`);
    assert.ok(result.stderr.includes(`Usage: ${name}.mjs`), name);
  }
});

await test("resolveRepo requires an anchored GitHub remote host and rejects malformed repo slugs", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "repo-remote-test-"));
  const repoDir = join(temp.path, "repo");
  execFileSync("git", ["init", "--quiet", repoDir]);

  /** @type {Array<[string, { owner: string, repo: string } | null]>} */
  const remotes = [
    ["https://github.com/workos/tars.git", { owner: "workos", repo: "tars" }],
    ["ssh://git@github.com:22/workos/tars.git", { owner: "workos", repo: "tars" }],
    ["https://notgithub.com/workos/tars.git", null],
    ["git@evil-github.com:workos/tars.git", null],
  ];
  for (const [url, expected] of remotes) {
    execFileSync("git", ["-C", repoDir, "config", "remote.origin.url", url]);
    assert.deepEqual(await resolveRepo({ cwd: repoDir }), expected, url);
  }

  assert.equal(await resolveRepo({ repo: "acme/app?other" }), null);
});

await test("parsePrTarget keeps the repository and complete PR number across URL suffixes and rejects malformed targets", async () => {
  const url = "https://github.com/acme/.github/pull/123";
  for (const suffix of ["", "/files", "?diff=split", "#discussion_r42"]) {
    assert.deepEqual(
      (await parsePrTarget(url + suffix)).pr,
      {
        owner: "acme",
        repo: ".github",
        number: 123,
        host: "github.com",
      },
      suffix.length > 0 ? suffix : "(bare)",
    );
  }

  for (const invalid of [
    `${url}abc`,
    `${url}/../456`,
    `${url}/%2e%2e/1234`,
    "https://github.com/acme?x/app/pull/123",
    "https://github.com/acme/app#other/pull/123",
    "https://github.com/acme/../pull/123",
    "9007199254740993",
  ]) {
    assert.ok((await parsePrTarget(invalid, { repo: "acme/app" })).error !== undefined, invalid);
  }
});
