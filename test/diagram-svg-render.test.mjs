import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { verifyPng } from "../skills/diagram-creation/scripts/verify_png.mjs";
import {
  createTempWorkspace,
  HAS_POSIX_SHELL,
  hasCommand,
  installFastRenderTools,
  prependPath,
  RENDER_SVG_SCRIPT,
  runScript,
  SVG_STARTER,
  TINY_PNG_BASE64,
} from "./fixtures/diagram-render.mjs";

const posixOnly = { skip: !HAS_POSIX_SHELL };
const rsvgLive = { skip: !hasCommand("rsvg-convert") };
const MINIMAL_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#111827"/></svg>';

/**
 * @param {string} command
 * @returns {string}
 */
function resolveSystemCommand(command) {
  return spawnSync("sh", ["-c", `command -v ${command}`], { encoding: "utf8" }).stdout.trim();
}

await test("SVG starter renders cleanly to a verified native PNG", rsvgLive, () => {
  using workspace = createTempWorkspace("diagram-svg-starter-");
  const starterOutput = path.join(workspace.path, "starter.png");
  const rendered = runScript(RENDER_SVG_SCRIPT, [SVG_STARTER, starterOutput, "--no-review-images"]);
  assert.equal(rendered.status, 0, `${rendered.stdout}\n${rendered.stderr}`);
  assert.deepEqual(verifyPng(starterOutput), { width: 3200, height: 2000 });
});

await test(
  "SVG renderer creates verified nested review images and supports multiline data URLs and leading-dash paths",
  rsvgLive,
  () => {
    using workspace = createTempWorkspace("diagram-svg-render-");
    const input = path.join(workspace.path, "flow.svg");
    const output = path.join(workspace.path, "flow.png");
    const review = path.join(workspace.path, "nested", "review");
    writeFileSync(
      input,
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#111827"/><text x="12" y="44" fill="white">flow</text></svg>',
    );

    const rendered = runScript(RENDER_SVG_SCRIPT, [input, output, "--preview-width", "60", "--review-dir", review]);
    assert.equal(rendered.status, 0, `${rendered.stdout}\n${rendered.stderr}`);
    assert.deepEqual(verifyPng(output), { width: 240, height: 160 });
    assert.deepEqual(
      readdirSync(review).sort((a, b) => a.localeCompare(b)),
      ["crop-r01-c01-x0-y0-240x160.png", "preview-60.png"],
    );
    assert.equal(verifyPng(path.join(review, "preview-60.png")).width, 60);
    assert.equal(statSync(review).mode & 0o777, 0o700);

    const dashInput = path.join(workspace.path, "-dash.svg");
    const dashOutput = path.join(workspace.path, "-dash.png");
    writeFileSync(
      dashInput,
      `<svg
 xmlns="http://www.w3.org/2000/svg" width="20" height="10"><image
 href
 =
 "DATA:image/png;base64,${TINY_PNG_BASE64}" width="20" height="10"/></svg>`,
    );
    const dash = runScript(RENDER_SVG_SCRIPT, ["--no-review-images", "--", "-dash.svg", "-dash.png"], {
      cwd: workspace.path,
    });
    assert.equal(dash.status, 0, `${dash.stdout}\n${dash.stderr}`);
    assert.deepEqual(verifyPng(dashOutput), { width: 40, height: 20 });
  },
);

await test("SVG renderer rejects unsafe content and non-SVG roots before tool lookup", posixOnly, () => {
  using workspace = createTempWorkspace("diagram-svg-active-");
  /** @type {readonly (readonly [string, string, RegExp, NodeJS.ProcessEnv | undefined])[]} */
  const cases = [
    [
      "onload",
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"
onload="document.documentElement.setAttribute('data-executed','true')"></svg>`,
      /active SVG content is not allowed/,
      undefined,
    ],
    [
      "onload-equals",
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"
onload
="document.documentElement.setAttribute('data-executed','true')"></svg>`,
      /active SVG content is not allowed/,
      undefined,
    ],
    [
      "script",
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><script
type="application/ecmascript">document.documentElement.setAttribute('data-executed','true')</script></svg>`,
      /active SVG content is not allowed/,
      undefined,
    ],
    [
      "foreignObject",
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><foreignObject
width="120" height="80"><div xmlns="http://www.w3.org/1999/xhtml">Essential label</div></foreignObject></svg>`,
      /foreignObject content is not portable/,
      undefined,
    ],
    [
      "multiline-external-href",
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><image
href
=
"https://example.invalid/label.png"/></svg>`,
      /external resource or link/,
      undefined,
    ],
    [
      "uppercase-external-url",
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="10" height="10" fill="URL(https://example.invalid/fill)"/></svg>`,
      /external CSS resource/,
      undefined,
    ],
    ["non-svg-root", "<html></html>", /SVG root element/, { PATH: "/usr/bin:/bin" }],
  ];
  for (const [name, svg, error, env] of cases) {
    const input = path.join(workspace.path, `${name}.svg`);
    const output = path.join(workspace.path, `${name}.png`);
    writeFileSync(input, svg);
    const result = runScript(RENDER_SVG_SCRIPT, ["--no-review-images", input, output], { env });
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, error, name);
    if (name === "non-svg-root") {
      assert.doesNotMatch(result.stderr, /rsvg-convert/);
    }
    assert.equal(existsSync(output), false, name);
  }
});

await test("SVG renderer exits 2 on invalid CLI options and file suffixes", posixOnly, () => {
  using workspace = createTempWorkspace("diagram-svg-cli-");
  const input = path.join(workspace.path, "flow.svg");
  const output = path.join(workspace.path, "flow.png");
  writeFileSync(input, MINIMAL_SVG);

  /** @type {readonly (readonly [readonly string[], RegExp])[]} */
  const invalidCases = [
    [["--zoom", "zero", "--no-review-images", input, output], /render_svg\.sh:/],
    [["--unknown-option", input, output], /render_svg\.sh:/],
    [["--zoom"], /render_svg\.sh:/],
    [[input, path.join(workspace.path, "flow.jpg")], /output must have a \.png suffix/],
    [[path.join(workspace.path, "flow.txt"), output], /input must have a \.svg suffix/],
  ];
  for (const [args, expected] of invalidCases) {
    const result = runScript(RENDER_SVG_SCRIPT, args);
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, expected);
  }
});

await test(
  "SVG renderer rejects conflicting or pre-existing review directories before writing outputs",
  posixOnly,
  () => {
    using workspace = createTempWorkspace("diagram-svg-review-guard-");
    const fakeBin = path.join(workspace.path, "bin");
    mkdirSync(fakeBin);
    installFastRenderTools(fakeBin);
    const env = { PATH: prependPath(fakeBin) };

    const input = path.join(workspace.path, "flow.svg");
    writeFileSync(input, MINIMAL_SVG);

    const poisonedOutput = path.join(workspace.path, "out.png");
    const poisoned = runScript(
      RENDER_SVG_SCRIPT,
      ["--review-dir", path.join(poisonedOutput, "review"), input, poisonedOutput],
      {
        env,
      },
    );
    assert.notEqual(poisoned.status, 0);
    assert.match(poisoned.stderr, /equal, contain, or sit beneath the SVG source or final PNG/);
    assert.equal(existsSync(poisonedOutput), false);

    const existingReview = path.join(workspace.path, "existing-review");
    mkdirSync(existingReview);
    writeFileSync(path.join(existingReview, "keep.txt"), "keep\n");
    const existingOutput = path.join(workspace.path, "existing.png");
    const existing = runScript(RENDER_SVG_SCRIPT, ["--review-dir", existingReview, input, existingOutput], { env });
    assert.notEqual(existing.status, 0);
    assert.match(existing.stderr, /review directory already exists/);
    assert.equal(readFileSync(path.join(existingReview, "keep.txt"), "utf8"), "keep\n");
    assert.equal(existsSync(existingOutput), false);
  },
);

await test("SVG renderer preserves the winning review directory contents on a mkdir race", posixOnly, () => {
  using workspace = createTempWorkspace("diagram-svg-mkdir-race-");
  const input = path.join(workspace.path, "flow.svg");
  const output = path.join(workspace.path, "flow.png");
  const racedReview = path.join(workspace.path, "raced-review");
  const raceMarker = path.join(workspace.path, "mkdir-raced");
  writeFileSync(input, MINIMAL_SVG);

  const fakeBin = path.join(workspace.path, "bin");
  mkdirSync(fakeBin);
  installFastRenderTools(fakeBin);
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

  const result = runScript(RENDER_SVG_SCRIPT, ["--review-dir", racedReview, input, output], {
    env: {
      PATH: prependPath(fakeBin),
      REAL_MKDIR: resolveSystemCommand("mkdir"),
      TEST_RACE_REVIEW_DIR: racedReview,
      TEST_MKDIR_RACE_MARKER: raceMarker,
    },
  });
  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /cannot create review directory/);
  assert.equal(existsSync(raceMarker), true);
  assert.equal(readFileSync(path.join(racedReview, "winner.txt"), "utf8"), "winner\n");
  assert.equal(existsSync(output), false);
});

await test(
  "SVG review publication failure preserves prior PNG, cleans owned empty ancestors, and keeps concurrent siblings",
  posixOnly,
  async (t) => {
    const realInstall = resolveSystemCommand("install");

    await t.test("preserves prior PNG and removes owned empty ancestors", () => {
      using workspace = createTempWorkspace("diagram-svg-pub-fail-");
      const input = path.join(workspace.path, "flow.svg");
      const output = path.join(workspace.path, "flow.png");
      const parent = path.join(workspace.path, "parent");
      mkdirSync(parent);
      writeFileSync(path.join(parent, "keep.txt"), "keep");
      const review = path.join(parent, "nested", "review");
      const oldOutput = Buffer.from("old svg-native png\n");
      writeFileSync(input, MINIMAL_SVG);
      writeFileSync(output, oldOutput);

      const fakeBin = path.join(workspace.path, "bin");
      mkdirSync(fakeBin);
      installFastRenderTools(fakeBin);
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

      const result = runScript(RENDER_SVG_SCRIPT, ["--review-dir", review, input, output], {
        env: {
          PATH: prependPath(fakeBin),
          REAL_INSTALL: realInstall,
          TEST_FAIL_REVIEW_DIR: review,
          TEST_INSTALL_FAILURE_MARKER: path.join(workspace.path, "install-failed"),
        },
      });
      assert.equal(result.status, 91, `${result.stdout}\n${result.stderr}`);
      assert.equal(existsSync(path.join(workspace.path, "install-failed")), true);
      assert.deepEqual(readFileSync(output), oldOutput);
      assert.equal(existsSync(review), false);
      assert.equal(readFileSync(path.join(parent, "keep.txt"), "utf8"), "keep");
      assert.equal(existsSync(path.join(parent, "nested")), false);
    });

    await t.test("cleans only its own review leaf when a concurrent sibling shares the parent", () => {
      using workspace = createTempWorkspace("diagram-svg-sibling-");
      const input = path.join(workspace.path, "flow.svg");
      const output = path.join(workspace.path, "flow.png");
      const sharedParent = path.join(workspace.path, "reviews");
      const reviewA = path.join(sharedParent, "a");
      const siblingDir = path.join(sharedParent, "b");
      const siblingFile = path.join(siblingDir, "keep.png");
      writeFileSync(input, MINIMAL_SVG);

      const fakeBin = path.join(workspace.path, "bin");
      mkdirSync(fakeBin);
      installFastRenderTools(fakeBin);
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

      const result = runScript(RENDER_SVG_SCRIPT, ["--review-dir", reviewA, input, output], {
        env: {
          PATH: prependPath(fakeBin),
          REAL_INSTALL: realInstall,
          TEST_FAIL_REVIEW_DIR: reviewA,
          TEST_SIBLING_DIR: siblingDir,
          TEST_SIBLING_FILE: siblingFile,
        },
      });
      assert.equal(result.status, 91, `${result.stdout}\n${result.stderr}`);
      assert.equal(existsSync(reviewA), false);
      assert.equal(readFileSync(siblingFile, "utf8"), "sibling-png\n");
    });
  },
);
