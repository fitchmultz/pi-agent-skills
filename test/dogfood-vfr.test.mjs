import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { isRecord } from "../test-support/source-files.mjs";
import { jsonObject, runVfr, workspace } from "./fixtures/dogfood.mjs";

const posix = process.platform !== "win32";

for (const { name, ffmpeg, diagnostic } of [
  { name: "missing", ffmpeg: null, diagnostic: "missing" },
  { name: "fails to run", ffmpeg: "exit 127", diagnostic: "exit 127" },
  { name: "lacks VFR support", ffmpeg: "echo 'old FFmpeg help'", diagnostic: "-fps_mode" },
  { name: "supports VFR", ffmpeg: "echo -fps_mode", diagnostic: null },
]) {
  await test(`doctor in a clean cwd: FFmpeg ${name}`, { skip: ffmpeg !== null && !posix }, (t) => {
    const dir = workspace(t);
    const cwd = join(dir, "project");
    mkdirSync(cwd);
    if (ffmpeg !== null) {
      writeFileSync(join(dir, "ffmpeg"), `#!/bin/sh\n${ffmpeg}\n`, { mode: 0o755 });
    }
    const result = runVfr(["doctor", "--json"], {
      encoding: "utf8",
      cwd,
      env: { ...process.env, PATH: dir },
    });
    const ok = diagnostic === null;
    assert.equal(result.status, ok ? 0 : 2, result.stderr);
    const report = jsonObject(result.stdout);
    assert.equal(report["ok"], ok);
    assert.deepEqual(readdirSync(cwd), []);
    const checks = report["checks"];
    assert.ok(Array.isArray(checks));
    assert.ok(
      checks.some((check) => isRecord(check) && check["name"] === "run-dir-writable" && check["detail"] === cwd),
    );
    if (!ok) {
      const errors = report["errors"];
      assert.ok(Array.isArray(errors));
      assert.ok(
        errors.some(
          (error) =>
            isRecord(error) &&
            error["name"] === "ffmpeg" &&
            typeof error["detail"] === "string" &&
            error["detail"].includes(diagnostic),
        ),
      );
    }
  });
}

for (const [command, ...args] of /** @type {const} */ ([["action", "click", "Save"], ["sync"], ["validate"]])) {
  await test(`${command} does not create an absent run directory`, (t) => {
    const missing = join(workspace(t), "missing");
    const result = runVfr([command, missing, ...args]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /run directory not found/);
    assert.equal(existsSync(missing), false);
  });
}

// The bundle validator checks file type and size; decoding is covered by the video suite.
/** @param {import("node:test").TestContext} t */
function runBundle(t) {
  const dir = workspace(t);
  for (const subdir of ["frames", "reports", "logs"]) {
    mkdirSync(join(dir, subdir));
  }
  writeFileSync(join(dir, "meta.txt"), "target=test\n");
  writeFileSync(join(dir, "video.webm"), Buffer.alloc(2048));
  writeFileSync(join(dir, "frames/render-check.png"), "image");
  writeFileSync(join(dir, "frames/final.png"), "image");
  writeFileSync(join(dir, "reports/contact_001.jpg"), "contact sheet");
  return dir;
}

for (const { name, change, errors } of [
  { name: "complete visual evidence without optional telemetry", change: () => {}, errors: [] },
  {
    name: "unusable render check and contact sheet",
    /** @param {string} dir */
    change: (dir) => {
      writeFileSync(join(dir, "frames/render-check.png"), "");
      writeFileSync(join(dir, "reports/contact_001.jpg"), "");
    },
    errors: [/nonempty regular file: render-check/, /no nonempty regular contact sheets/],
  },
]) {
  await test(`validate readiness: ${name}`, (t) => {
    const dir = runBundle(t);
    change(dir);
    const ok = errors.length === 0;
    const result = runVfr(["validate", dir]);
    assert.equal(result.status, ok ? 0 : 2, result.stderr);
    const report = jsonObject(result.stdout);
    assert.equal(report["ok"], ok);
    const readiness = report["evidence_readiness"];
    assert.ok(isRecord(readiness));
    assert.equal(readiness["status"], ok ? "ready" : "incomplete");
    assert.equal("confidence" in report, false);
    const actual = report["errors"];
    assert.ok(Array.isArray(actual));
    assert.equal(actual.length, errors.length);
    for (const expected of errors) {
      assert.ok(actual.some((error) => typeof error === "string" && expected.test(error)));
    }
  });
}

/** @typedef {{ ok: boolean, text?: string, stale?: boolean }} Snapshot */
for (const { name, wrap } of [
  { name: "raw", wrap: (/** @type {Snapshot} */ result) => result },
  {
    name: "browser evaluation",
    wrap: (/** @type {Snapshot} */ result) => ({ origin: "http://127.0.0.1:7681", result }),
  },
  { name: "browser command receipt", wrap: (/** @type {Snapshot} */ result) => ({ success: true, data: { result } }) },
]) {
  for (const ok of [true, false]) {
    await test(`validate ${ok ? "accepts" : "rejects"} ${name} terminal capture`, (t) => {
      const dir = runBundle(t);
      const snapshot = wrap(ok ? { ok, text: "ready" } : { ok, stale: true });
      writeFileSync(join(dir, "logs/terminal-state.final.json"), JSON.stringify(snapshot));
      const result = runVfr(["validate", dir]);
      assert.equal(result.status, ok ? 0 : 2, result.stderr);
      const report = jsonObject(result.stdout);
      assert.equal(report["ok"], ok);
      if (!ok) {
        assert.deepEqual(report["errors"], [
          "terminal-state snapshot is not ok: terminal-state.final.json (stale reconnect buffer)",
        ]);
      }
    });
  }
}
