import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { embedFonts, findChrome } from "../skills/diagram-creation/scripts/html_setup.mjs";

const skill = path.resolve(import.meta.dirname, "../skills/diagram-creation");
const renderer = path.join(skill, "scripts/render_html.mjs");
const verifier = path.join(skill, "scripts/verify_png.mjs");
const fileOps = path.join(skill, "scripts/file_ops.mjs");
const starter = path.join(skill, "assets/html-starter.html");
const chrome = findChrome();
if (process.env["CI"] !== undefined && process.env["CI"].length > 0) {
  assert.ok(
    chrome !== undefined && chrome.length > 0,
    "CI requires Chrome or Chromium. Set DIAGRAM_CHROME to its executable.",
  );
}
const live = { skip: chrome !== undefined && chrome.length > 0 ? false : "No Chromium browser installed" };

/** @param {import("node:test").TestContext} t */
function workspace(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "diagram-html-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** @param {string[]} args */
function run(...args) {
  return spawnSync(process.execPath, [renderer, ...args], { encoding: "utf8" });
}

/** @param {string[]} args */
function render(...args) {
  const result = run(...args);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result;
}

/**
 * @param {string[]} files
 * @returns {string[]}
 */
function verify(...files) {
  const result = spawnSync(process.execPath, [verifier, ...files], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const dimensions = line.split("\t").at(0);
      assert.ok(dimensions !== undefined);
      return dimensions;
    });
}

await test("the standalone starter's inline JavaScript passes browser type and lint checks", (t) => {
  const dir = workspace(t);
  const root = path.resolve(skill, "../..");
  const html = readFileSync(starter, "utf8");
  const scripts = [...html.matchAll(/<script\b[^>]*>(.*?)<\/script>/gisu)];
  assert.equal(scripts.length, 1);
  const code = scripts[0]?.[1];
  assert.ok(code !== undefined && code.trim().length > 0);
  const file = path.join(dir, "starter.js");
  writeFileSync(file, code);
  writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({ extends: path.join(root, "tsconfig.browser.json"), include: ["starter.js"] }),
  );
  for (const args of [
    ["node_modules/@typescript/native/bin/tsc", "-p", dir],
    ["node_modules/oxlint/bin/oxlint", "--type-aware", "--deny-warnings", "-c", ".oxlintrc.json", file],
  ]) {
    const check = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
    assert.equal(check.status, 0, `${check.stdout}${check.stderr}`);
  }
});

await test("HTML renderer documents the CLI and rejects invalid arguments before launching", (t) => {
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
  /** @type {readonly (readonly [string, ...string[]])[]} */
  const invalidArgLists = [
    ["--scale", "0"],
    ["--scale", "4.1"],
    ["--scale", "NaN"],
    ["--preview-width", "3.5"],
    ["--timeout", "0"],
    ["--unknown"],
  ];
  for (const args of invalidArgLists) {
    const result = run(...args, starter, output);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(args[0]), result.stderr);
  }
});

await test("verify_png can be imported from node --input-type=module -", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-"], {
    input: `import { verifyPng } from ${JSON.stringify(pathToFileURL(verifier).href)}; console.log(typeof verifyPng);\n`,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "function");
});

await test("verify_png and file_ops document help on stdout and exit 2 on missing usage", () => {
  /** @type {readonly (readonly [string, readonly string[]])[]} */
  const helpCases = [
    [verifier, ["-h"]],
    [verifier, ["--help"]],
    [fileOps, ["-h"]],
    [fileOps, ["--help"]],
  ];
  for (const [script, args] of helpCases) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage:/);
  }
  const missingVerifyArgs = spawnSync(process.execPath, [verifier], { encoding: "utf8" });
  assert.equal(missingVerifyArgs.status, 2);
  assert.match(missingVerifyArgs.stderr, /Usage:/);
  const missingFileOpsArgs = spawnSync(process.execPath, [fileOps, "rename", "only-one"], { encoding: "utf8" });
  assert.equal(missingFileOpsArgs.status, 2);
  assert.match(missingFileOpsArgs.stderr, /Usage:/);
});

await test("an explicit or environment browser path reports the bad path and fallback guidance", (t) => {
  const dir = workspace(t);
  const missing = path.join(dir, "missing");
  const result = run("--chrome", missing, starter, path.join(dir, "out.png"));
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(missing), result.stderr);
  assert.match(result.stderr, /DIAGRAM_CHROME.*render_svg\.sh/);

  const envMissing = path.join(dir, "env-missing");
  const envResult = spawnSync(process.execPath, [renderer, starter, path.join(dir, "env.png")], {
    encoding: "utf8",
    env: { ...process.env, DIAGRAM_CHROME: envMissing },
  });
  assert.notEqual(envResult.status, 0);
  assert.ok(envResult.stderr.includes(envMissing), envResult.stderr);
  assert.match(envResult.stderr, /DIAGRAM_CHROME.*render_svg\.sh/);
});

await test("embedding the eight bundled fonts makes a standalone, idempotent HTML source", (t) => {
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

await test("embedFonts throws actionable guidance when bundled font assets are missing", (t) => {
  const dir = workspace(t);
  const isolatedScripts = path.join(dir, "scripts");
  const isolatedFonts = path.join(dir, "assets/fonts");
  mkdirSync(isolatedScripts, { recursive: true });
  mkdirSync(isolatedFonts, { recursive: true });
  const isolatedSetup = path.join(isolatedScripts, "html_setup.mjs");
  copyFileSync(path.join(skill, "scripts/html_setup.mjs"), isolatedSetup);
  const input = path.join(dir, "copy.html");
  copyFileSync(starter, input);

  const runEmbed = () =>
    spawnSync(process.execPath, ["--input-type=module", "-"], {
      input: `import { embedFonts } from ${JSON.stringify(pathToFileURL(isolatedSetup).href)}; embedFonts(${JSON.stringify(input)});\n`,
      encoding: "utf8",
    });

  const missingLicense = runEmbed();
  assert.notEqual(missingLicense.status, 0);
  assert.match(missingLicense.stderr, /OFL\.txt/);
  assert.match(missingLicense.stderr, /--embed-fonts/);
  assert.match(missingLicense.stderr, /SVG-native/);

  copyFileSync(path.join(skill, "assets/fonts/OFL.txt"), path.join(isolatedFonts, "OFL.txt"));
  const missingFontCss = runEmbed();
  assert.notEqual(missingFontCss.status, 0);
  assert.match(missingFontCss.stderr, /fonts\.css/);
  assert.match(missingFontCss.stderr, /--embed-fonts/);
  assert.match(missingFontCss.stderr, /SVG-native/);
  copyFileSync(path.join(skill, "assets/fonts/fonts.css"), path.join(isolatedFonts, "fonts.css"));
  const missingWoff2 = runEmbed();
  assert.notEqual(missingWoff2.status, 0);
  assert.match(missingWoff2.stderr, /\.woff2/);
  assert.match(missingWoff2.stderr, /--embed-fonts/);
  assert.match(missingWoff2.stderr, /SVG-native/);
});

await test(
  "HTML starter renders reproducibly with native crops, refreshes stale crops and embeds offline",
  live,
  (t) => {
    const dir = workspace(t);
    const output = path.join(dir, "flow.png");
    const review = path.join(dir, "flow-review");
    render("--preview-width", "937", starter, output);
    if (process.platform !== "win32") {
      assert.equal(statSync(review).mode & 0o777, 0o700);
    }
    const images = readdirSync(review).sort();
    assert.deepEqual(images, ["crop-r01-c01-x0-y0-1900x880.png", "crop-r01-c02-x500-y0-1900x880.png", "preview.png"]);
    const sizes = verify(output, ...images.map((name) => path.join(review, name)));
    assert.deepEqual(sizes.slice(0, 3), ["2400 880", "1900 880", "1900 880"]);
    const previewSize = sizes.at(3);
    assert.ok(previewSize !== undefined);
    assert.match(previewSize, /^937 /);
    const reference = readFileSync(output);

    writeFileSync(path.join(review, "notes.txt"), "Keep me");
    const detail = path.join(review, "crop-detail.png");
    const firstImage = images.at(0);
    assert.ok(firstImage !== undefined);
    copyFileSync(path.join(review, firstImage), detail);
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
    const updatedPreviewSize = verify(path.join(review, "preview.png")).at(0);
    assert.ok(updatedPreviewSize !== undefined);
    assert.match(updatedPreviewSize, /^980 /);

    const copy = path.join(dir, "standalone.html");
    const clean = path.join(dir, "clean.png");
    copyFileSync(starter, copy);
    for (let i = 0; i < 2; i++) {
      render("--embed-fonts", "--no-review-images", copy, clean);
      assert.deepEqual(verify(clean), ["2400 880"]);
      assert.ok(reference.equals(readFileSync(clean)), "Same-host PNG changed on rerender");
      assert.equal(existsSync(path.join(dir, "clean-review")), false);
    }
  },
);

await test("review publication never follows a directory symlink or replaces a good PNG on failure", live, (t) => {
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

await test("HTML geometry checks wait for the diagram and distinguish overflow from overlaps", live, (t) => {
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

await test("a node clipping its own content fails even when it fits inside the canvas", live, (t) => {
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

await test("HTML geometry rejects invalid selectors, negative origins and clipped left or top children", live, (t) => {
  const dir = workspace(t);
  const input = path.join(dir, "geom.html");
  const output = path.join(dir, "geom.png");
  const base = "<!doctype html><style>body { margin: 0 }</style>";

  writeFileSync(input, `${base}<main class="canvas" style="width:120px;height:80px"></main>`);
  let result = run("--selector", "[", "--no-review-images", input, output);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid selector/);

  writeFileSync(
    input,
    `${base}<main class="canvas" style="width:120px;height:80px;margin-left:-10px;margin-top:-10px"></main>`,
  );
  result = run("--no-review-images", input, output);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /negative page coordinates/);

  writeFileSync(
    input,
    `${base}<main class="canvas" style="position:relative;width:200px;height:120px">
    <div class="node" id="clipped" style="position:absolute;left:40px;top:40px;width:100px;height:60px;overflow:hidden">
      <span style="display:block;margin-left:-12px">Label</span>
    </div></main>`,
  );
  result = run("--no-review-images", input, output);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /#clipped clips content at its left or top edge/);

  writeFileSync(
    input,
    `${base}<main class="canvas" style="position:relative;width:200px;height:120px">
    <div class="node" id="flat" style="position:absolute;left:40px;top:40px;width:100px;height:60px">
      <span style="display:block;margin-left:-12px">Badge</span>
    </div></main>`,
  );
  result = run("--no-review-images", input, output);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  writeFileSync(
    input,
    `${base}<main class="canvas" style="position:relative;width:200px;height:120px">
    <div class="node" id="nonpainted" style="position:absolute;left:40px;top:40px;width:100px;height:60px;overflow:hidden">
      <span style="display:block;margin-left:-12px;visibility:hidden">Hidden</span>
      <span style="display:block;margin-left:-12px;opacity:0">Transparent</span>
      <div style="opacity:0"><span style="display:block;margin-left:-12px">Nested</span></div>
    </div></main>`,
  );
  result = run("--no-review-images", input, output);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  writeFileSync(
    input,
    `${base}<main class="canvas" style="position:relative;width:200px;height:120px">
    <div class="node" id="aria-clipped" style="position:absolute;left:40px;top:40px;width:100px;height:60px;overflow:hidden">
      <span aria-hidden="true" style="display:block;margin-left:-12px">Icon</span>
    </div></main>`,
  );
  result = run("--no-review-images", input, output);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /#aria-clipped clips content at its left or top edge/);
});

await test("single-crop HTML review reuses the rendered PNG bytes without another capture", live, (t) => {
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

await test("page exceptions, console errors, broken fonts and network resources fail before export", live, (t) => {
  const dir = workspace(t);
  const input = path.join(dir, "bad.html");
  const output = path.join(dir, "bad.png");
  /** @type {readonly (readonly [string, RegExp])[]} */
  const failureCases = [
    ["<script>window.__DIAGRAM_READY = false; throw Error('broken wire')</script>", /broken wire/],
    ["<script>console.error('missing port')</script>", /missing port/],
    [
      "<style>@font-face {font-family:Bad; src:url(data:font/woff2;base64,abc)} body {font-family:Bad}</style>",
      /Font failed to load|Failed to decode|OTS parsing error/,
    ],
    ['<img src="https://example.invalid/unavailable.png">', /Blocked external|ERR_BLOCKED_BY_CLIENT/],
  ];
  for (const [markup, expected] of failureCases) {
    writeFileSync(input, `<!doctype html><main class="canvas">Diagram${markup}</main>`);
    const result = run(input, output);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, expected);
    assert.equal(existsSync(output), false);
  }
});
