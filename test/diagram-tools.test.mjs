import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { embedFonts } from "../skills/diagram-creation/scripts/html_setup.mjs";
import { verifyPng } from "../skills/diagram-creation/scripts/verify_png.mjs";
import {
  createTempWorkspace,
  DIAGRAM_SKILL_DIR,
  FILE_OPS_SCRIPT,
  HTML_STARTER,
  REPO_ROOT,
  renderHtmlOk,
  runHtml,
  TINY_PNG_BASE64,
  VERIFY_PNG_SCRIPT,
} from "./fixtures/diagram-render.mjs";

await test("html-starter inline JavaScript passes browser type and lint checks", () => {
  using workspace = createTempWorkspace("diagram-starter-lint-");
  const html = readFileSync(HTML_STARTER, "utf8");
  const scripts = [...html.matchAll(/<script\b[^>]*>(.*?)<\/script>/gisu)];
  assert.equal(scripts.length, 1);
  const code = scripts[0]?.[1];
  assert.ok(code !== undefined && code.trim().length > 0);
  const file = path.join(workspace.path, "starter.js");
  writeFileSync(file, code);
  writeFileSync(
    path.join(workspace.path, "tsconfig.json"),
    JSON.stringify({ extends: path.join(REPO_ROOT, "tsconfig.browser.json"), include: ["starter.js"] }),
  );
  for (const args of [
    ["node_modules/@typescript/native/bin/tsc", "-p", workspace.path],
    ["node_modules/oxlint/bin/oxlint", "--type-aware", "--deny-warnings", "-c", ".oxlintrc.json", file],
  ]) {
    const check = spawnSync(process.execPath, args, { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(check.status, 0, `${check.stdout}${check.stderr}`);
  }
});

await test("verify_png decodes PNGs, rejects corrupted or truncated streams, and supports CLI and stdin ESM", () => {
  using workspace = createTempWorkspace("diagram-verify-png-");
  const valid = path.join(workspace.path, "valid.png");
  const validBytes = Buffer.from(TINY_PNG_BASE64, "base64");
  writeFileSync(valid, validBytes);
  assert.deepEqual(verifyPng(valid), { width: 1, height: 1 });

  const cliOk = spawnSync(process.execPath, [VERIFY_PNG_SCRIPT, valid], { encoding: "utf8" });
  assert.equal(cliOk.status, 0, cliOk.stderr);
  assert.equal(cliOk.stdout.trim(), `1 1\t${valid}`);

  const badCrc = path.join(workspace.path, "bad-crc.png");
  const corrupted = Buffer.from(validBytes);
  const ihdrCrcOffset = 8 + 4 + 4 + 13;
  corrupted.writeUInt8(corrupted.readUInt8(ihdrCrcOffset) ^ 0xff, ihdrCrcOffset);
  writeFileSync(badCrc, corrupted);
  assert.throws(() => verifyPng(badCrc), /CRC mismatch/);

  const truncated = path.join(workspace.path, "truncated.png");
  writeFileSync(truncated, validBytes);
  truncateSync(truncated, validBytes.length - 1);
  const rejected = spawnSync(process.execPath, [VERIFY_PNG_SCRIPT, truncated], { encoding: "utf8" });
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /truncated PNG chunk (?:data|header)/);

  const stdinImport = spawnSync(process.execPath, ["--input-type=module", "-"], {
    input: `import { verifyPng } from ${JSON.stringify(pathToFileURL(VERIFY_PNG_SCRIPT).href)}; console.log(typeof verifyPng);\n`,
    encoding: "utf8",
  });
  assert.equal(stdinImport.status, 0, stdinImport.stderr);
  assert.equal(stdinImport.stdout.trim(), "function");
});

await test("verify_png and file_ops document help on stdout and exit 2 on invalid CLI usage", () => {
  /** @type {readonly (readonly [string, readonly string[]])[]} */
  const helpCases = [
    [VERIFY_PNG_SCRIPT, ["-h"]],
    [VERIFY_PNG_SCRIPT, ["--help"]],
    [FILE_OPS_SCRIPT, ["-h"]],
    [FILE_OPS_SCRIPT, ["--help"]],
  ];
  for (const [script, args] of helpCases) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage:/);
  }
  /** @type {readonly (readonly [string, readonly string[]])[]} */
  const usageErrorCases = [
    [VERIFY_PNG_SCRIPT, []],
    [FILE_OPS_SCRIPT, ["rename", "only-one"]],
  ];
  for (const [script, args] of usageErrorCases) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage:/);
  }
});

await test("render_html documents CLI usage and rejects invalid arguments and bad browser paths before launch", () => {
  using workspace = createTempWorkspace("diagram-html-cli-");
  const output = path.join(workspace.path, "output.png");
  const { stdout } = renderHtmlOk(["--help"]);
  assert.equal(renderHtmlOk(["-h"]).stdout, stdout);
  for (const flag of [
    "--scale",
    "--preview-width",
    "--selector",
    "--no-review-images",
    "--embed-fonts",
    "--allow-overflow",
    "--timeout",
    "--chrome",
  ]) {
    assert.ok(stdout.includes(flag), flag);
  }
  assert.match(runHtml([]).stderr, /Usage:/);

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
    const result = runHtml([...args, HTML_STARTER, output]);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(args[0]), result.stderr);
  }

  const missingCli = path.join(workspace.path, "missing-cli");
  const missingEnv = path.join(workspace.path, "missing-env");
  /** @type {readonly (readonly [readonly string[], NodeJS.ProcessEnv | undefined, string])[]} */
  const badBrowserCases = [
    [["--chrome", missingCli, HTML_STARTER, output], undefined, missingCli],
    [[HTML_STARTER, output], { DIAGRAM_CHROME: missingEnv }, missingEnv],
  ];
  for (const [args, env, expectedPath] of badBrowserCases) {
    const result = runHtml(args, env);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(expectedPath), result.stderr);
    assert.match(result.stderr, /DIAGRAM_CHROME.*render_svg\.sh/);
  }
});

await test("embedFonts inlines all eight bundled fonts idempotently and guides recovery when assets are missing", () => {
  using workspace = createTempWorkspace("diagram-embed-fonts-");
  const copy = path.join(workspace.path, "copy.html");
  copyFileSync(HTML_STARTER, copy);
  embedFonts(copy);
  const html = readFileSync(copy, "utf8");
  assert.match(html, /<style data-diagram-fonts>/);
  assert.match(html, /SIL OPEN FONT LICENSE Version 1\.1/);
  assert.doesNotMatch(html, /<link\b|(?:href|src)\s*=|url\((?!["']?(?:data:|#))/i);

  const fontDir = path.join(DIAGRAM_SKILL_DIR, "assets/fonts");
  const fonts = readdirSync(fontDir).filter((file) => file.endsWith(".woff2"));
  const encoded = [...html.matchAll(/data:font\/woff2;base64,([\w+/=]+)/g)].map((match) => match[1]);
  assert.equal(fonts.length, 8);
  assert.equal(encoded.length, 8);
  assert.ok(fonts.every((file) => encoded.includes(readFileSync(path.join(fontDir, file), "base64"))));
  embedFonts(copy);
  assert.equal(readFileSync(copy, "utf8"), html);

  const isolatedDir = path.join(workspace.path, "isolated");
  const isolatedScripts = path.join(isolatedDir, "scripts");
  const isolatedFonts = path.join(isolatedDir, "assets/fonts");
  mkdirSync(isolatedScripts, { recursive: true });
  mkdirSync(isolatedFonts, { recursive: true });
  const isolatedSetup = path.join(isolatedScripts, "html_setup.mjs");
  copyFileSync(path.join(DIAGRAM_SKILL_DIR, "scripts/html_setup.mjs"), isolatedSetup);
  const isolatedHtml = path.join(isolatedDir, "copy.html");
  copyFileSync(HTML_STARTER, isolatedHtml);

  const runIsolatedEmbed = () =>
    spawnSync(process.execPath, ["--input-type=module", "-"], {
      input: `import { embedFonts } from ${JSON.stringify(pathToFileURL(isolatedSetup).href)}; embedFonts(${JSON.stringify(isolatedHtml)});\n`,
      encoding: "utf8",
    });

  /** @type {readonly (readonly [string | null, RegExp])[]} */
  const stages = [
    [null, /OFL\.txt/],
    ["OFL.txt", /fonts\.css/],
    ["fonts.css", /\.woff2/],
  ];
  for (const [assetToCopy, missingPattern] of stages) {
    if (assetToCopy !== null) {
      copyFileSync(path.join(fontDir, assetToCopy), path.join(isolatedFonts, assetToCopy));
    }
    const result = runIsolatedEmbed();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, missingPattern);
    assert.match(result.stderr, /--embed-fonts/);
    assert.match(result.stderr, /SVG-native/);
  }
});
