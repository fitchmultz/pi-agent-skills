import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { verifyPng } from "../skills/diagram-creation/scripts/verify_png.mjs";
import {
  createTempWorkspace,
  HAS_POSIX_SHELL,
  hasCommand,
  installFastRenderTools,
  prependPath,
  RENDER_D2_SCRIPT,
  runScript,
} from "./fixtures/diagram-render.mjs";

const d2Live = { skip: !(hasCommand("d2") && hasCommand("rsvg-convert") && hasCommand("python3")) };
const d2FastEnv = { skip: !(HAS_POSIX_SHELL && hasCommand("python3")) };

await test("D2 renderer creates a 980px preview and overlapping native crops", d2Live, () => {
  using workspace = createTempWorkspace("diagram-d2-review-");
  const input = path.join(workspace.path, "flow.d2");
  const output = path.join(workspace.path, "flow");
  const review = path.join(workspace.path, "review");
  writeFileSync(input, "a -> b\n");

  const result = runScript(RENDER_D2_SCRIPT, [
    "--zoom",
    "1.5",
    "--crop-size",
    "100",
    "--crop-overlap",
    "20",
    "--review-dir",
    review,
    input,
    output,
  ]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

  assert.equal(verifyPng(path.join(review, "preview-980.png")).width, 980);
  const native = verifyPng(`${output}.png`);
  const crops = readdirSync(review)
    .filter((file) => file.startsWith("crop-"))
    .sort((a, b) => a.localeCompare(b));
  assert.ok(crops.length > 1);

  const rectangles = crops.map((file) => {
    const match = /^crop-r\d+-c\d+-x(\d+)-y(\d+)-(\d+)x(\d+)\.png$/.exec(file);
    assert.ok(match, file);
    const x = Number(match[1]);
    const y = Number(match[2]);
    const width = Number(match[3]);
    const height = Number(match[4]);
    assert.deepEqual(verifyPng(path.join(review, file)), { width, height });
    assert.ok(width <= 100 && height <= 100);
    return { x, y, width, height };
  });
  assert.ok(rectangles.some(({ x, y }) => x === 0 && y === 0));
  assert.equal(Math.max(...rectangles.map(({ x, width }) => x + width)), native.width);
  assert.equal(Math.max(...rectangles.map(({ y, height }) => y + height)), native.height);

  const xs = [...new Set(rectangles.map(({ x }) => x))].sort((a, b) => a - b);
  const ys = [...new Set(rectangles.map(({ y }) => y))].sort((a, b) => a - b);
  assert.ok(
    xs.slice(1).every((x, index) => {
      const previous = xs[index];
      return previous !== undefined && x - previous < 100;
    }),
  );
  assert.ok(
    ys.slice(1).every((y, index) => {
      const previous = ys[index];
      return previous !== undefined && y - previous < 100;
    }),
  );
  assert.match(result.stdout, /Preview \(980px\):/);
  assert.match(result.stdout, /Native crops:/);
});

await test(
  "D2 renderer parses trailing options, empty output base, --no-review-images, and leading-dash inputs, and rejects invalid CLI options",
  d2FastEnv,
  () => {
    using workspace = createTempWorkspace("diagram-d2-cli-");
    const bin = path.join(workspace.path, "bin");
    mkdirSync(bin);
    installFastRenderTools(bin);
    const env = { PATH: prependPath(bin) };
    const input = path.join(workspace.path, "flow.d2");
    const output = path.join(workspace.path, "flow");
    writeFileSync(input, "a -> b\n");

    const ok = runScript(RENDER_D2_SCRIPT, [input, output, "--no-review-images"], { env });
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    assert.equal(existsSync(`${output}.svg`), true);
    assert.equal(existsSync(`${output}.png`), true);
    assert.doesNotMatch(ok.stdout, /Review directory:/);

    const emptyOutput = runScript(RENDER_D2_SCRIPT, ["--no-review-images", input, ""], { env });
    assert.equal(emptyOutput.status, 0, `${emptyOutput.stdout}\n${emptyOutput.stderr}`);
    assert.equal(existsSync(`${output}.svg`), true);

    /** @type {readonly (readonly [readonly string[], RegExp])[]} */
    const invalidCliCases = [
      [["--no-review-images", input, `${path.join(workspace.path, "base")}/`], /must not end with a slash/],
      [["--zoom", "0", "--no-review-images", input, output], /render_diagram\.sh:/],
      [["--zoom", "abc", "--no-review-images", input, output], /render_diagram\.sh:/],
      [
        ["--crop-overlap", "08", "--no-review-images", input, path.join(workspace.path, "zero")],
        /non-negative integer/,
      ],
      [["--unknown-option", input, output], /render_diagram\.sh:/],
    ];
    for (const [args, expected] of invalidCliCases) {
      const result = runScript(RENDER_D2_SCRIPT, args, { env });
      assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
      assert.match(result.stderr, expected);
    }

    writeFileSync(path.join(workspace.path, "-dash.d2"), "a -> b\n");
    const dash = runScript(RENDER_D2_SCRIPT, ["--no-review-images", "--", "-dash.d2", "-dash"], {
      cwd: workspace.path,
      env,
    });
    assert.equal(dash.status, 0, `${dash.stdout}\n${dash.stderr}`);
    assert.equal(existsSync(path.join(workspace.path, "-dash.svg")), true);
    assert.equal(existsSync(path.join(workspace.path, "-dash.png")), true);
  },
);

await test("D2 renderer rejects unsafe destinations before replacing existing outputs", d2FastEnv, () => {
  using workspace = createTempWorkspace("diagram-d2-paths-");
  const bin = path.join(workspace.path, "bin");
  mkdirSync(bin);
  installFastRenderTools(bin);
  const env = { PATH: prependPath(bin) };
  const input = path.join(workspace.path, "flow.d2");
  writeFileSync(input, "a -> b\n");

  const stableOutput = path.join(workspace.path, "stable", "flow");
  mkdirSync(path.dirname(stableOutput));
  writeFileSync(`${stableOutput}.svg`, "old svg");
  writeFileSync(`${stableOutput}.png`, "old png");
  const blockedParent = path.join(workspace.path, "blocked-parent");
  writeFileSync(blockedParent, "not a directory");
  const blocked = runScript(
    RENDER_D2_SCRIPT,
    ["--review-dir", path.join(blockedParent, "review"), input, stableOutput],
    {
      env,
    },
  );
  assert.notEqual(blocked.status, 0);
  assert.equal(readFileSync(`${stableOutput}.svg`, "utf8"), "old svg");
  assert.equal(readFileSync(`${stableOutput}.png`, "utf8"), "old png");

  const collision = path.join(workspace.path, "collision");
  const poisonedOutput = path.join(workspace.path, "poisoned");
  const directoryOutput = path.join(workspace.path, "directory-output");
  mkdirSync(`${directoryOutput}.svg`);
  const symlinkTarget = path.join(workspace.path, "symlink-target");
  const symlinkOutput = path.join(workspace.path, "symlink-output");
  mkdirSync(symlinkTarget);
  symlinkSync(symlinkTarget, `${symlinkOutput}.svg`, "dir");

  /** @type {readonly (readonly [string, readonly string[], RegExp, string])[]} */
  const rejectedDestinations = [
    [
      "review-contains-output",
      ["--review-dir", collision, input, path.join(collision, "flow")],
      /must not equal, contain/,
      path.join(collision, "flow.svg"),
    ],
    [
      "review-beneath-output",
      ["--review-dir", path.join(`${poisonedOutput}.png`, "review"), input, poisonedOutput],
      /sit beneath a final output path/,
      `${poisonedOutput}.png`,
    ],
    [
      "directory-output",
      ["--no-review-images", input, directoryOutput],
      /regular file or absent/,
      path.join(`${directoryOutput}.svg`, "render.svg"),
    ],
    ["symlink-output", ["--no-review-images", input, symlinkOutput], /regular file or absent/, `${symlinkOutput}.png`],
  ];
  for (const [label, args, expectedError, absentPath] of rejectedDestinations) {
    const result = runScript(RENDER_D2_SCRIPT, args, { env });
    assert.notEqual(result.status, 0, label);
    assert.match(result.stderr, expectedError, label);
    assert.equal(existsSync(absentPath), false, label);
  }

  const caseProbe = path.join(workspace.path, "CaseProbe");
  writeFileSync(caseProbe, "probe");
  if (existsSync(path.join(workspace.path, "caseprobe"))) {
    /** @type {readonly (readonly [string, string])[]} */
    const casePairs = [
      ["Flow", "flow"],
      ["É", "é"],
      ["É", "e\u0301"],
    ];
    for (const [outputName, reviewName] of casePairs) {
      const caseOutput = path.join(workspace.path, outputName);
      const caseFailure = runScript(
        RENDER_D2_SCRIPT,
        ["--review-dir", path.join(workspace.path, `${reviewName}.svg`, "review"), input, caseOutput],
        { env: { ...env, LC_ALL: "C" } },
      );
      assert.notEqual(caseFailure.status, 0);
      assert.match(caseFailure.stderr, /overlaps a final output path on this filesystem/);
      assert.equal(existsSync(`${caseOutput}.svg`), false);
      assert.equal(existsSync(path.join(workspace.path, `${reviewName}.svg`)), false);
    }
  }
});
