import assert from "node:assert/strict";
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { verifyPng } from "../skills/diagram-creation/scripts/verify_png.mjs";
import {
  createTempWorkspace,
  HTML_STARTER,
  htmlBrowserSkip,
  renderHtmlOk,
  runHtml,
} from "./fixtures/diagram-render.mjs";

const live = htmlBrowserSkip();

await test(
  "HTML starter renders reproducibly with native crops, refreshes stale crops, reuses single-crop bytes, and matches --embed-fonts offline",
  live,
  () => {
    using workspace = createTempWorkspace("diagram-html-render-");
    const output = path.join(workspace.path, "flow.png");
    const review = path.join(workspace.path, "flow-review");

    renderHtmlOk(["--preview-width", "937", HTML_STARTER, output]);
    if (process.platform !== "win32") {
      assert.equal(statSync(review).mode & 0o777, 0o700);
    }
    const images = readdirSync(review).sort((a, b) => a.localeCompare(b));
    assert.deepEqual(images, ["crop-r01-c01-x0-y0-1900x880.png", "crop-r01-c02-x500-y0-1900x880.png", "preview.png"]);
    assert.deepEqual(verifyPng(output), { width: 2400, height: 880 });
    assert.deepEqual(verifyPng(path.join(review, "crop-r01-c01-x0-y0-1900x880.png")), { width: 1900, height: 880 });
    assert.deepEqual(verifyPng(path.join(review, "crop-r01-c02-x500-y0-1900x880.png")), { width: 1900, height: 880 });
    assert.equal(verifyPng(path.join(review, "preview.png")).width, 937);
    const reference = readFileSync(output);

    writeFileSync(path.join(review, "notes.txt"), "Keep me");
    const detail = path.join(review, "crop-detail.png");
    copyFileSync(path.join(review, "crop-r01-c01-x0-y0-1900x880.png"), detail);
    const originalDetail = readFileSync(detail);

    renderHtmlOk(["--scale", "1", HTML_STARTER, output]);
    const singleCrop = "crop-r01-c01-x0-y0-1200x440.png";
    assert.deepEqual(
      readdirSync(review).sort((a, b) => a.localeCompare(b)),
      ["crop-detail.png", singleCrop, "notes.txt", "preview.png"],
    );
    assert.equal(readFileSync(path.join(review, "notes.txt"), "utf8"), "Keep me");
    assert.ok(originalDetail.equals(readFileSync(detail)));
    assert.deepEqual(verifyPng(output), { width: 1200, height: 440 });
    assert.ok(
      readFileSync(output).equals(readFileSync(path.join(review, singleCrop))),
      "single-crop review should reuse the rendered PNG bytes",
    );
    assert.equal(verifyPng(path.join(review, "preview.png")).width, 980);

    const standalone = path.join(workspace.path, "standalone.html");
    const clean = path.join(workspace.path, "clean.png");
    copyFileSync(HTML_STARTER, standalone);
    renderHtmlOk(["--embed-fonts", "--no-review-images", standalone, clean]);
    assert.deepEqual(verifyPng(clean), { width: 2400, height: 880 });
    assert.ok(reference.equals(readFileSync(clean)), "Same-host PNG changed with embedded fonts");
    assert.equal(existsSync(path.join(workspace.path, "clean-review")), false);
  },
);

await test("HTML review publication never follows a directory symlink or replaces a good PNG on failure", live, () => {
  using workspace = createTempWorkspace("diagram-html-symlink-");
  const input = path.join(workspace.path, "minimal.html");
  const output = path.join(workspace.path, "linked.png");
  writeFileSync(input, '<!doctype html><main class="canvas" style="width:80px;height:40px"></main>');
  writeFileSync(output, "previous export");
  symlinkSync(workspace.path, path.join(workspace.path, "linked-review"), "junction");

  const result = runHtml([input, output]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /real directory/);
  assert.equal(readFileSync(output, "utf8"), "previous export");
  assert.equal(existsSync(path.join(workspace.path, "preview.png")), false);
});
