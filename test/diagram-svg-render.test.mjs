import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { verifyPng } from "../skills/diagram-creation/scripts/verify_png.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const renderer = path.join(root, "skills/diagram-creation/scripts/render_svg.sh");
const verifier = path.join(root, "skills/diagram-creation/scripts/verify_png.mjs");
const toolsAvailable = process.platform !== "win32" && spawnSync("sh", ["-c", "command -v rsvg-convert"]).status === 0;

await test("SVG renderer creates verified review images and rejects truncated PNGs", { skip: !toolsAvailable }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-svg-render-test-"));
  try {
    const input = path.join(tmp, "flow.svg");
    const output = path.join(tmp, "flow.png");
    const review = path.join(tmp, "review");
    writeFileSync(
      input,
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#111827"/><text x="12" y="44" fill="white">flow</text></svg>',
    );

    const rendered = spawnSync(renderer, ["--preview-width", "60", "--review-dir", review, input, output], {
      encoding: "utf8",
    });
    assert.equal(rendered.status, 0, `${rendered.stdout}\n${rendered.stderr}`);
    assert.ok(readFileSync(output).length > 8);
    assert.deepEqual(readdirSync(review).sort(), ["crop-r01-c01-x0-y0-240x160.png", "preview-60.png"]);
    assert.deepEqual(verifyPng(output), { width: 240, height: 160 });

    const badCrc = path.join(tmp, "bad-crc.png");
    const bytes = Buffer.from(readFileSync(output));
    const ihdrCrcOffset = 8 + 4 + 4 + 13;
    bytes.writeUInt8(bytes.readUInt8(ihdrCrcOffset) ^ 0xff, ihdrCrcOffset); // IHDR CRC byte
    writeFileSync(badCrc, bytes);
    assert.throws(() => verifyPng(badCrc), /CRC mismatch/);

    const truncated = path.join(tmp, "truncated.png");
    writeFileSync(truncated, readFileSync(output));
    truncateSync(truncated, readFileSync(truncated).length - 1);
    const rejected = spawnSync(process.execPath, [verifier, truncated], { encoding: "utf8" });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /truncated PNG chunk (?:data|header)/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test("SVG renderer rejects unsupported content split across lines", { skip: !toolsAvailable }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-svg-active-test-"));
  try {
    /** @type {readonly (readonly [string, string, RegExp?])[]} */
    const cases = [
      [
        "onload",
        `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"
onload="document.documentElement.setAttribute('data-executed','true')"></svg>`,
      ],
      [
        "onload-equals",
        `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"
onload
="document.documentElement.setAttribute('data-executed','true')"></svg>`,
      ],
      [
        "script",
        `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><script
type="application/ecmascript">document.documentElement.setAttribute('data-executed','true')</script></svg>`,
      ],
      [
        "foreignObject",
        `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><foreignObject
width="120" height="80"><div xmlns="http://www.w3.org/1999/xhtml">Essential label</div></foreignObject></svg>`,
        /foreignObject content is not portable/,
      ],
    ];
    for (const [name, svg, error = /active SVG content is not allowed/] of cases) {
      const input = path.join(tmp, `${name}.svg`);
      const output = path.join(tmp, `${name}.png`);
      writeFileSync(input, svg);
      const result = spawnSync(renderer, ["--no-review-images", input, output], { encoding: "utf8" });
      assert.notEqual(result.status, 0, name);
      assert.match(result.stderr, error, name);
      assert.equal(existsSync(output), false, name);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test("SVG review publication failure preserves the prior final PNG", { skip: !toolsAvailable }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-svg-publication-test-"));
  try {
    const input = path.join(tmp, "flow.svg");
    const output = path.join(tmp, "flow.png");
    const review = path.join(tmp, "review");
    const oldOutput = Buffer.from("old svg-native png\n");
    writeFileSync(
      input,
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#111827"/></svg>',
    );
    writeFileSync(output, oldOutput);

    const fakeBin = path.join(tmp, "bin");
    mkdirSync(fakeBin);
    const fakeInstall = path.join(fakeBin, "install");
    writeFileSync(
      fakeInstall,
      `#!/usr/bin/env bash
set -euo pipefail
destination=\${!#}
if [[ "$destination" == "$TEST_FAIL_REVIEW_DIR/"* ]]; then
  : > "$TEST_INSTALL_FAILURE_MARKER"
  exit 91
fi
exec "$REAL_INSTALL" "$@"
`,
    );
    chmodSync(fakeInstall, 0o755);

    const result = spawnSync("env", ["-u", "BASH_ENV", renderer, "--review-dir", review, input, output], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        REAL_INSTALL: spawnSync("sh", ["-c", "command -v install"], { encoding: "utf8" }).stdout.trim(),
        TEST_FAIL_REVIEW_DIR: review,
        TEST_INSTALL_FAILURE_MARKER: path.join(tmp, "install-failed"),
      },
    });
    assert.equal(result.status, 91, `${result.stdout}\n${result.stderr}`);
    assert.equal(existsSync(path.join(tmp, "install-failed")), true);
    assert.deepEqual(readFileSync(output), oldOutput);
    assert.equal(existsSync(review), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
