import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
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
const starterSvg = path.join(root, "skills/diagram-creation/assets/modern-svg-starter.svg");
const workflowSvg = path.join(root, ".github/readme/skill-workflow.svg");
const workflowPng = path.join(root, ".github/readme/skill-workflow.png");
const toolsAvailable = process.platform !== "win32" && spawnSync("sh", ["-c", "command -v rsvg-convert"]).status === 0;
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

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
      [
        "multiline-external-href",
        `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><image
href
=
"https://example.invalid/label.png"/></svg>`,
        /external resource or link/,
      ],
      [
        "uppercase-external-url",
        `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="10" height="10" fill="URL(https://example.invalid/fill)"/></svg>`,
        /external CSS resource/,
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

await test(
  "SVG starter and README workflow render cleanly with valid dimensions, fonts, and connectors",
  { skip: !toolsAvailable },
  () => {
    for (const { label, svgPath } of [
      { label: "starter", svgPath: starterSvg },
      { label: "workflow", svgPath: workflowSvg },
    ]) {
      const svg = readFileSync(svgPath, "utf8");
      assert.match(svg, /<svg\b[^>]*\bviewBox="\d+ \d+ \d+ \d+"/, `${label} viewBox`);
      assert.match(svg, /font-family:[^;]*sans-serif/, `${label} sans-serif fallback`);
      assert.match(svg, /font-family:[^;]*monospace/, `${label} monospace fallback`);
      assert.match(svg, /stroke-linecap:\s*butt\b/, `${label} connector butt linecap`);
      assert.match(svg, /<marker\b[^>]*\borient="auto"/, `${label} arrow marker`);
      assert.match(svg, /marker-end="url\(#[^"]+\)"/, `${label} connector marker-end`);
    }
    assert.deepEqual(verifyPng(workflowPng), { width: 3200, height: 1120 });

    const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-starter-render-test-"));
    try {
      const starterOutput = path.join(tmp, "starter.png");
      const starterRendered = spawnSync(renderer, [starterSvg, starterOutput, "--no-review-images"], {
        encoding: "utf8",
      });
      assert.equal(starterRendered.status, 0, `${starterRendered.stdout}\n${starterRendered.stderr}`);
      assert.deepEqual(verifyPng(starterOutput), { width: 3200, height: 2000 });

      const workflowOutput = path.join(tmp, "workflow.png");
      const workflowRendered = spawnSync(renderer, [workflowSvg, workflowOutput, "--no-review-images"], {
        encoding: "utf8",
      });
      assert.equal(workflowRendered.status, 0, `${workflowRendered.stdout}\n${workflowRendered.stderr}`);
      assert.deepEqual(verifyPng(workflowOutput), { width: 3200, height: 1120 });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
);

await test(
  "SVG renderer supports multiline roots, data URLs, trailing options, nested reviews and usage exit codes",
  { skip: !toolsAvailable },
  () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-svg-options-test-"));
    try {
      const multiline = path.join(tmp, "multiline.svg");
      const multilineOutput = path.join(tmp, "multiline.png");
      writeFileSync(
        multiline,
        `<svg
 xmlns="http://www.w3.org/2000/svg" width="20" height="10"><image
 href
 =
 "DATA:image/png;base64,${TINY_PNG_BASE64}" width="20" height="10"/></svg>`,
      );
      const multilineResult = spawnSync(renderer, [multiline, multilineOutput, "--no-review-images"], {
        encoding: "utf8",
      });
      assert.equal(multilineResult.status, 0, `${multilineResult.stdout}\n${multilineResult.stderr}`);
      assert.deepEqual(verifyPng(multilineOutput), { width: 40, height: 20 });

      const input = path.join(tmp, "flow.svg");
      const output = path.join(tmp, "flow.png");
      const review = path.join(tmp, "nested", "review");
      writeFileSync(
        input,
        '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#111827"/></svg>',
      );
      const nested = spawnSync(renderer, [input, output, "--preview-width", "20", "--review-dir", review], {
        encoding: "utf8",
      });
      assert.equal(nested.status, 0, `${nested.stdout}\n${nested.stderr}`);
      assert.deepEqual(readdirSync(review).sort(), ["crop-r01-c01-x0-y0-40x20.png", "preview-20.png"]);
      if (process.platform !== "win32") {
        assert.equal(statSync(review).mode & 0o777, 0o700);
      }

      const dashInput = path.join(tmp, "-dash.svg");
      const dashOutput = path.join(tmp, "-dash.png");
      writeFileSync(
        dashInput,
        '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#111827"/></svg>',
      );
      const dash = spawnSync(renderer, ["--no-review-images", "--", "-dash.svg", "-dash.png"], {
        cwd: tmp,
        encoding: "utf8",
      });
      assert.equal(dash.status, 0, `${dash.stdout}\n${dash.stderr}`);
      assert.equal(existsSync(dashOutput), true);

      for (const args of [
        ["--zoom", "zero", "--no-review-images", input, output],
        ["--unknown-option", input, output],
        ["--zoom"],
      ]) {
        const result = spawnSync(renderer, args, { encoding: "utf8" });
        assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
        assert.match(result.stderr, /render_svg\.sh:/);
      }
      const badSuffix = spawnSync(renderer, [input, path.join(tmp, "flow.jpg")], { encoding: "utf8" });
      assert.equal(badSuffix.status, 2, badSuffix.stderr);
      assert.match(badSuffix.stderr, /output must have a \.png suffix/);
      const badInputSuffix = spawnSync(renderer, [path.join(tmp, "flow.txt"), output], { encoding: "utf8" });
      assert.equal(badInputSuffix.status, 2, badInputSuffix.stderr);
      assert.match(badInputSuffix.stderr, /input must have a \.svg suffix/);

      const invalidInput = path.join(tmp, "invalid.svg");
      writeFileSync(invalidInput, "<html></html>");
      const minimalPath = spawnSync(renderer, ["--no-review-images", invalidInput, path.join(tmp, "invalid.png")], {
        encoding: "utf8",
        env: { ...process.env, BASH_ENV: "/dev/null", PATH: "/usr/bin:/bin" },
      });
      assert.equal(minimalPath.status, 1);
      assert.match(minimalPath.stderr, /SVG root element/);
      assert.doesNotMatch(minimalPath.stderr, /rsvg-convert/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
);

await test("SVG renderer rejects a review directory beneath the final output path", { skip: !toolsAvailable }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-svg-poisoned-review-test-"));
  try {
    const input = path.join(tmp, "flow.svg");
    const output = path.join(tmp, "out.png");
    const review = path.join(output, "review");
    writeFileSync(
      input,
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#111827"/></svg>',
    );
    const result = spawnSync(renderer, ["--review-dir", review, input, output], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /equal, contain, or sit beneath the SVG source or final PNG/);
    assert.equal(existsSync(output), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test("SVG review publication failure preserves the prior final PNG", { skip: !toolsAvailable }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-svg-publication-test-"));
  try {
    const input = path.join(tmp, "flow.svg");
    const output = path.join(tmp, "flow.png");
    const parent = path.join(tmp, "parent");
    mkdirSync(parent);
    writeFileSync(path.join(parent, "keep.txt"), "keep");
    const review = path.join(parent, "nested", "review");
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
        PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
        REAL_INSTALL: spawnSync("sh", ["-c", "command -v install"], { encoding: "utf8" }).stdout.trim(),
        TEST_FAIL_REVIEW_DIR: review,
        TEST_INSTALL_FAILURE_MARKER: path.join(tmp, "install-failed"),
      },
    });
    assert.equal(result.status, 91, `${result.stdout}\n${result.stderr}`);
    assert.equal(existsSync(path.join(tmp, "install-failed")), true);
    assert.deepEqual(readFileSync(output), oldOutput);
    assert.equal(existsSync(review), false);
    assert.equal(readFileSync(path.join(parent, "keep.txt"), "utf8"), "keep");
    assert.equal(existsSync(path.join(parent, "nested")), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test(
  "SVG renderer preserves existing review directory contents when pre-existing or losing mkdir race",
  { skip: !toolsAvailable },
  () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-svg-review-race-test-"));
    try {
      const input = path.join(tmp, "flow.svg");
      const output = path.join(tmp, "flow.png");
      writeFileSync(
        input,
        '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#111827"/></svg>',
      );

      const existingReview = path.join(tmp, "existing-review");
      mkdirSync(existingReview);
      writeFileSync(path.join(existingReview, "keep.txt"), "keep\n");
      const existingResult = spawnSync(renderer, ["--review-dir", existingReview, input, output], {
        encoding: "utf8",
      });
      assert.notEqual(existingResult.status, 0);
      assert.match(existingResult.stderr, /review directory already exists/);
      assert.equal(readFileSync(path.join(existingReview, "keep.txt"), "utf8"), "keep\n");
      assert.equal(existsSync(output), false);

      const racedReview = path.join(tmp, "raced-review");
      const raceMarker = path.join(tmp, "mkdir-raced");
      const fakeBin = path.join(tmp, "bin");
      mkdirSync(fakeBin);
      const fakeMkdir = path.join(fakeBin, "mkdir");
      writeFileSync(
        fakeMkdir,
        `#!/usr/bin/env bash
set -euo pipefail
destination=\${!#}
if [[ "$destination" == "$TEST_RACE_REVIEW_DIR" ]]; then
  "$REAL_MKDIR" -p "$destination"
  printf 'winner\\n' > "$destination/winner.txt"
  : > "$TEST_MKDIR_RACE_MARKER"
  exit 1
fi
exec "$REAL_MKDIR" "$@"
`,
      );
      chmodSync(fakeMkdir, 0o755);

      const racedResult = spawnSync("env", ["-u", "BASH_ENV", renderer, "--review-dir", racedReview, input, output], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
          REAL_MKDIR: spawnSync("sh", ["-c", "command -v mkdir"], { encoding: "utf8" }).stdout.trim(),
          TEST_RACE_REVIEW_DIR: racedReview,
          TEST_MKDIR_RACE_MARKER: raceMarker,
        },
      });
      assert.notEqual(racedResult.status, 0, `${racedResult.stdout}\n${racedResult.stderr}`);
      assert.match(racedResult.stderr, /cannot create review directory/);
      assert.equal(existsSync(raceMarker), true);
      assert.equal(readFileSync(path.join(racedReview, "winner.txt"), "utf8"), "winner\n");
      assert.equal(existsSync(output), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
);

await test(
  "SVG renderer failure cleans only its own review leaf and keeps concurrent sibling reviews in a shared parent",
  { skip: !toolsAvailable },
  () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-svg-sibling-review-test-"));
    try {
      const input = path.join(tmp, "flow.svg");
      const output = path.join(tmp, "flow.png");
      const sharedParent = path.join(tmp, "reviews");
      const reviewA = path.join(sharedParent, "a");
      const siblingDir = path.join(sharedParent, "b");
      const siblingFile = path.join(siblingDir, "keep.png");
      writeFileSync(
        input,
        '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#111827"/></svg>',
      );

      const fakeBin = path.join(tmp, "bin");
      mkdirSync(fakeBin);
      const fakeInstall = path.join(fakeBin, "install");
      writeFileSync(
        fakeInstall,
        `#!/usr/bin/env bash
set -euo pipefail
destination=\${!#}
if [[ "$destination" == "$TEST_FAIL_REVIEW_DIR/"* ]]; then
  mkdir -p "$TEST_SIBLING_DIR"
  printf 'sibling-png\\n' > "$TEST_SIBLING_FILE"
  exit 91
fi
exec "$REAL_INSTALL" "$@"
`,
      );
      chmodSync(fakeInstall, 0o755);

      const result = spawnSync("env", ["-u", "BASH_ENV", renderer, "--review-dir", reviewA, input, output], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
          REAL_INSTALL: spawnSync("sh", ["-c", "command -v install"], { encoding: "utf8" }).stdout.trim(),
          TEST_FAIL_REVIEW_DIR: reviewA,
          TEST_SIBLING_DIR: siblingDir,
          TEST_SIBLING_FILE: siblingFile,
        },
      });
      assert.equal(result.status, 91, `${result.stdout}\n${result.stderr}`);
      assert.equal(existsSync(reviewA), false);
      assert.equal(readFileSync(siblingFile, "utf8"), "sibling-png\n");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
);
