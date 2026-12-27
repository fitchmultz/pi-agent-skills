import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { embedFonts, findChrome } from "../skills/diagram-creation/scripts/render_html.mjs";

const skill = path.resolve(import.meta.dirname, "../skills/diagram-creation");
const renderer = path.join(skill, "scripts/render_html.mjs");
const verifier = path.join(skill, "scripts/verify_png.mjs");
const starter = path.join(skill, "assets/html-starter.html");
const chrome = findChrome();
if (process.env.CI) assert.ok(chrome, "CI requires Chrome or Chromium. Set DIAGRAM_CHROME to its executable.");
const live = { skip: chrome ? false : "No Chromium browser installed" };

function workspace(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "diagram-html-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(...args) {
  return spawnSync(process.execPath, [renderer, ...args], { encoding: "utf8" });
}

function render(...args) {
  const result = run(...args);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result;
}

function verify(...files) {
  const result = spawnSync(process.execPath, [verifier, ...files], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split("\t")[0]);
}

test("HTML renderer documents the CLI and rejects invalid arguments before launching", (t) => {
  const output = path.join(workspace(t), "output.png");
  const { stdout } = render("--help");
  assert.equal(render("-h").stdout, stdout);
  for (const key of [
    "scale",
    "preview-width",
    "selector",
    "no-review-images",
    "embed-fonts",
    "allow-overflow",
    "timeout",
    "chrome",
  ]) {
    assert.ok(stdout.includes(`--${key}`), key);
  }
  assert.match(run().stderr, /Usage:/);
  for (const args of [
    ["--scale", "0"],
    ["--scale", "4.1"],
    ["--scale", "NaN"],
    ["--preview-width", "3.5"],
    ["--timeout", "0"],
    ["--unknown"],
  ]) {
    const result = run(...args, starter, output);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(args[0]), result.stderr);
  }
});

test("verify_png can be imported from node --input-type=module -", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-"], {
    input: `import { verifyPng } from ${JSON.stringify(pathToFileURL(verifier).href)}; console.log(typeof verifyPng);\n`,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "function");
});

test("an explicit missing browser gives browserless fallback guidance", (t) => {
  const dir = workspace(t);
  const result = run("--chrome", path.join(dir, "missing"), starter, path.join(dir, "out.png"));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /DIAGRAM_CHROME.*render_svg\.sh/);
});

test("embedding the eight bundled fonts makes a standalone, idempotent HTML source", (t) => {
  const input = path.join(workspace(t), "copy.html");
  copyFileSync(starter, input);
  embedFonts(input);
  const html = readFileSync(input, "utf8");
  assert.match(html, /<style data-diagram-fonts>/);
  assert.match(html, /SIL OPEN FONT LICENSE Version 1\.1/);
  assert.doesNotMatch(html, /<link\b|(?:href|src)\s*=|url\((?!["']?(?:data:|#))/i);
  const encoded = [...html.matchAll(/data:font\/woff2;base64,([\w+/=]+)/g)].map((match) => match[1]);
  const dir = path.join(skill, "assets/fonts");
  const fonts = readdirSync(dir).filter((file) => file.endsWith(".woff2"));
  assert.equal(fonts.length, 8);
  assert.ok(
    encoded.length === 8 && fonts.every((file) => encoded.includes(readFileSync(path.join(dir, file), "base64"))),
  );
  embedFonts(input);
  assert.ok(readFileSync(input, "utf8") === html);
});

test("HTML starter renders reproducibly with native crops, refreshes stale crops and embeds offline", live, (t) => {
  const dir = workspace(t);
  const output = path.join(dir, "flow.png");
  const review = path.join(dir, "flow-review");
  render("--preview-width", "937", starter, output);
  const images = readdirSync(review).sort();
  assert.deepEqual(images, ["crop-r01-c01-x0-y0-1900x880.png", "crop-r01-c02-x500-y0-1900x880.png", "preview.png"]);
  const sizes = verify(output, ...images.map((name) => path.join(review, name)));
  assert.deepEqual(sizes.slice(0, 3), ["2400 880", "1900 880", "1900 880"]);
  assert.match(sizes[3], /^937 /);
  const reference = readFileSync(output);

  writeFileSync(path.join(review, "notes.txt"), "Keep me");
  const detail = path.join(review, "crop-detail.png");
  copyFileSync(path.join(review, images[0]), detail);
  const original = readFileSync(detail);
  render("--scale", "1", starter, output);
  assert.deepEqual(readdirSync(review).sort(), [
    "crop-detail.png",
    "crop-r01-c01-x0-y0-1200x440.png",
    "notes.txt",
    "preview.png",
  ]);
  assert.equal(readFileSync(path.join(review, "notes.txt"), "utf8"), "Keep me");
  assert.ok(original.equals(readFileSync(detail)));
  assert.match(verify(path.join(review, "preview.png"))[0], /^980 /);

  const copy = path.join(dir, "standalone.html");
  const clean = path.join(dir, "clean.png");
  copyFileSync(starter, copy);
  for (let i = 0; i < 2; i++) {
    render("--embed-fonts", "--no-review-images", copy, clean);
    assert.deepEqual(verify(clean), ["2400 880"]);
    assert.ok(reference.equals(readFileSync(clean)), "Same-host PNG changed on rerender");
    assert.equal(existsSync(path.join(dir, "clean-review")), false);
  }
});

test("review publication never follows a directory symlink or replaces a good PNG on failure", live, (t) => {
  const dir = workspace(t);
  const output = path.join(dir, "linked.png");
  writeFileSync(output, "previous export");
  symlinkSync(dir, path.join(dir, "linked-review"), "junction");
  const result = run(starter, output);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /real directory/);
  assert.equal(readFileSync(output, "utf8"), "previous export");
  assert.equal(existsSync(path.join(dir, "preview.png")), false);
});

test("HTML geometry checks wait for the diagram and distinguish overflow from overlaps", live, (t) => {
  const dir = workspace(t);
  const input = path.join(dir, "flow.html");
  const output = path.join(dir, "flow.png");
  const args = ["--selector", "#flow", "--no-review-images", input, output];
  const style = `<style>#flow { position:relative; width:200px; height:90px }
    .node, .edge { position:absolute; top:10px; left:10px; width:80px; height:30px }</style>`;
  writeFileSync(
    input,
    `${style}<main id="flow"><div class="node" id="wide"></div></main>
    <script>window.__DIAGRAM_READY = false; setTimeout(() => {
      document.querySelector('#wide').style.left = '160px'; window.__DIAGRAM_READY = true;
    }, 150)</script>`,
  );
  const overflow = run(...args);
  assert.notEqual(overflow.status, 0);
  assert.match(overflow.stderr, /overflow.*#wide outside canvas/);
  assert.match(render("--allow-overflow", ...args).stderr, /Warning: Canvas overflow/);
  assert.deepEqual(verify(output), ["400 180"]);

  writeFileSync(
    input,
    `${style}<main id="flow"><div class="node" id="one"></div>
    <div class="node" id="two"></div><span class="edge">Send job</span></main>`,
  );
  const overlap = run("--allow-overflow", ...args);
  assert.notEqual(overlap.status, 0);
  assert.match(overlap.stderr, /#one overlaps #two/);
  assert.match(overlap.stderr, /#one overlaps "Send job"/);
});

test("a node clipping its own content fails even when it fits inside the canvas", live, (t) => {
  const dir = workspace(t);
  const input = path.join(dir, "clipped.html");
  const output = path.join(dir, "clipped.png");
  writeFileSync(
    input,
    `<!doctype html><main class="canvas" style="width:200px;height:90px">
    <div class="node" id="worker" style="width:100px;height:20px;overflow:hidden">
      <div style="height:60px">Worker</div>
    </div>
  </main>`,
  );
  const result = run("--no-review-images", input, output);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /overflow: #worker \(100x60 content in 100x20 box\)/);
  assert.equal(existsSync(output), false);
  const allowed = render("--allow-overflow", "--no-review-images", input, output);
  assert.match(allowed.stderr, /Warning: Canvas overflow: #worker/);
  assert.deepEqual(verify(output), ["400 180"]);
});

test("single-crop HTML review reuses the rendered PNG bytes without another capture", live, (t) => {
  const dir = workspace(t);
  const input = path.join(dir, "small.html");
  const output = path.join(dir, "small.png");
  const review = path.join(dir, "small-review");
  writeFileSync(
    input,
    '<!doctype html><main class="canvas" style="width:120px;height:80px;background:#123456"></main>',
  );
  render("--preview-width", "120", input, output);
  const crop = "crop-r01-c01-x0-y0-240x160.png";
  assert.deepEqual(readdirSync(review).sort(), [crop, "preview.png"]);
  assert.ok(readFileSync(output).equals(readFileSync(path.join(review, crop))));
  assert.deepEqual(verify(output, path.join(review, crop), path.join(review, "preview.png")), [
    "240 160",
    "240 160",
    "120 80",
  ]);
});

test("page exceptions, console errors, broken fonts and network resources fail before export", live, (t) => {
  const dir = workspace(t);
  const input = path.join(dir, "bad.html");
  const output = path.join(dir, "bad.png");
  for (const [markup, expected] of [
    ["<script>window.__DIAGRAM_READY = false; throw Error('broken wire')</script>", /broken wire/],
    ["<script>console.error('missing port')</script>", /missing port/],
    [
      "<style>@font-face {font-family:Bad; src:url(data:font/woff2;base64,abc)} body {font-family:Bad}</style>",
      /Font failed to load|Failed to decode|OTS parsing error/,
    ],
    ['<img src="https://example.invalid/unavailable.png">', /Blocked external|ERR_BLOCKED_BY_CLIENT/],
  ]) {
    writeFileSync(input, `<!doctype html><main class="canvas">Diagram${markup}</main>`);
    const result = run(input, output);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
    assert.equal(existsSync(output), false);
  }
});
