import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, spawnSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "skills/diagram-creation/scripts/render_diagram.sh");
const toolsAvailable =
  process.platform !== "win32" &&
  ["d2", "rsvg-convert"].every((command) => spawnSync("sh", ["-c", `command -v ${command}`]).status === 0);
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

/**
 * @typedef {{ status: number, signal: NodeJS.Signals | null, stdout: string, stderr: string }} RenderAsyncResult
 * @typedef {{
 *   child: import("node:child_process").ChildProcessWithoutNullStreams,
 *   exited: boolean,
 *   code: number | null,
 *   signal: NodeJS.Signals | null,
 *   stderr: string,
 *   closed: Promise<void>,
 * }} RaceProcess
 */

/** @param {string} bin */
function rendererPath(bin) {
  const searchPath = process.env.PATH ?? "";
  return searchPath === "" ? bin : `${bin}:${searchPath}`;
}

/** @param {string} file */
function pngDimensions(file) {
  const bytes = readFileSync(file);
  assert.deepEqual([...bytes.subarray(1, 4)], [0x50, 0x4e, 0x47]);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/**
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
function render(args, env = {}) {
  return spawnSync(script, args, { encoding: "utf8", env: { ...process.env, BASH_ENV: "/dev/null", ...env } });
}

/**
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<RenderAsyncResult>}
 */
function renderAsync(args, env = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      script,
      args,
      { encoding: "utf8", env: { ...process.env, BASH_ENV: "/dev/null", ...env } },
      (/** @type {(Error & import("node:child_process").ExecFileException) | null} */ error, stdout, stderr) => {
        if (error && typeof error.code !== "number" && typeof error.signal !== "string") {
          reject(error);
          return;
        }
        let status = 0;
        if (error) {
          status = typeof error.code === "number" ? error.code : 1;
        }
        resolve({
          status,
          signal: typeof error?.signal === "string" ? error.signal : null,
          stdout,
          stderr,
        });
      },
    );
  });
}

// Fast valid SVG/PNG shims for filesystem-allocation, signal, locking, and rollback tests.
// Real D2 + rsvg-convert + verify_png.mjs rendering is exercised end-to-end in the first two tests.
/** @param {string} binDir */
function installFastRenderTools(binDir) {
  const pngFile = path.join(binDir, "tiny.png");
  writeFileSync(pngFile, Buffer.from(TINY_PNG_BASE64, "base64"));
  writeFileSync(
    path.join(binDir, "d2"),
    `#!/bin/sh
case "$1" in
  --version) printf '0.9.0\\n'; exit 0 ;;
esac
for last do :; done
printf '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>\\n' >"$last"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(binDir, "rsvg-convert"),
    `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    cp ${JSON.stringify(pngFile)} "$2"
    exit 0
  fi
  shift
done
exit 1
`,
    { mode: 0o755 },
  );
}

await test("renderer creates a 980px preview and overlapping native crops", { skip: !toolsAvailable }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-review-test-"));
  try {
    const input = path.join(tmp, "flow.d2");
    const output = path.join(tmp, "flow");
    const review = path.join(tmp, "review");
    writeFileSync(input, "a -> b\n");

    const result = render([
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

    assert.equal(pngDimensions(path.join(review, "preview-980.png")).width, 980);
    const native = pngDimensions(`${output}.png`);
    const crops = readdirSync(review)
      .filter((file) => file.startsWith("crop-"))
      .sort();
    assert.ok(crops.length > 1);

    const rectangles = crops.map((file) => {
      const match = /^crop-r\d+-c\d+-x(\d+)-y(\d+)-(\d+)x(\d+)\.png$/.exec(file);
      assert.ok(match, file);
      const x = Number(match[1]);
      const y = Number(match[2]);
      const width = Number(match[3]);
      const height = Number(match[4]);
      assert.deepEqual(pngDimensions(path.join(review, file)), { width, height });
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
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test("renderer rejects unsafe destinations before replacing outputs", { skip: !toolsAvailable }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-path-test-"));
  try {
    const input = path.join(tmp, "flow.d2");
    writeFileSync(input, "a -> b\n");

    const output = path.join(tmp, "stable", "flow");
    mkdirSync(path.dirname(output));
    writeFileSync(`${output}.svg`, "old svg");
    writeFileSync(`${output}.png`, "old png");
    const blockedParent = path.join(tmp, "blocked-parent");
    writeFileSync(blockedParent, "not a directory");
    const publicationFailure = render(["--review-dir", path.join(blockedParent, "review"), input, output]);
    assert.notEqual(publicationFailure.status, 0);
    assert.equal(readFileSync(`${output}.svg`, "utf8"), "old svg");
    assert.equal(readFileSync(`${output}.png`, "utf8"), "old png");

    const collision = path.join(tmp, "collision");
    const overlapFailure = render(["--review-dir", collision, input, path.join(collision, "flow")]);
    assert.notEqual(overlapFailure.status, 0);
    assert.match(overlapFailure.stderr, /must not equal, contain/);
    assert.equal(existsSync(path.join(collision, "flow.svg")), false);

    const poisonedOutput = path.join(tmp, "poisoned");
    const poisonedFailure = render([
      "--review-dir",
      path.join(`${poisonedOutput}.png`, "review"),
      input,
      poisonedOutput,
    ]);
    assert.notEqual(poisonedFailure.status, 0);
    assert.match(poisonedFailure.stderr, /sit beneath a final output path/);
    assert.equal(existsSync(`${poisonedOutput}.png`), false);

    const caseProbe = path.join(tmp, "CaseProbe");
    writeFileSync(caseProbe, "probe");
    if (existsSync(path.join(tmp, "caseprobe"))) {
      /** @type {readonly (readonly [string, string])[]} */
      const casePairs = [
        ["Flow", "flow"],
        ["É", "é"],
        ["É", "e\u0301"],
      ];
      for (const [outputName, reviewName] of casePairs) {
        const caseOutput = path.join(tmp, outputName);
        const caseFailure = render(["--review-dir", path.join(tmp, `${reviewName}.svg`, "review"), input, caseOutput], {
          LC_ALL: "C",
        });
        assert.notEqual(caseFailure.status, 0);
        assert.match(caseFailure.stderr, /overlaps a final output path on this filesystem/);
        assert.equal(existsSync(`${caseOutput}.svg`), false);
        assert.equal(existsSync(path.join(tmp, `${reviewName}.svg`)), false);
      }
    }

    const directoryOutput = path.join(tmp, "directory-output");
    mkdirSync(`${directoryOutput}.svg`);
    const directoryFailure = render(["--no-review-images", input, directoryOutput]);
    assert.notEqual(directoryFailure.status, 0);
    assert.match(directoryFailure.stderr, /regular file or absent/);
    assert.equal(existsSync(path.join(`${directoryOutput}.svg`, "render.svg")), false);

    const symlinkTarget = path.join(tmp, "symlink-target");
    const symlinkOutput = path.join(tmp, "symlink-output");
    mkdirSync(symlinkTarget);
    symlinkSync(symlinkTarget, `${symlinkOutput}.svg`, "dir");
    const symlinkFailure = render(["--no-review-images", input, symlinkOutput]);
    assert.notEqual(symlinkFailure.status, 0);
    assert.match(symlinkFailure.stderr, /regular file or absent/);

    const noReviewOutput = path.join(tmp, "no-review");
    const noReview = render(["--no-review-images", input, noReviewOutput]);
    assert.equal(noReview.status, 0, `${noReview.stdout}\n${noReview.stderr}`);
    assert.equal(existsSync(`${noReviewOutput}.svg`), true);
    assert.equal(existsSync(`${noReviewOutput}.png`), true);
    assert.doesNotMatch(noReview.stdout, /Review directory:/);

    const leadingZero = render(["--crop-overlap", "08", "--no-review-images", input, path.join(tmp, "zero")]);
    assert.notEqual(leadingZero.status, 0);
    assert.match(leadingZero.stderr, /non-negative integer/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test(
  "renderer parses trailing options, rejects trailing-slash outputs and invalid zoom, and handles leading-dash inputs",
  { skip: !toolsAvailable },
  () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-cli-test-"));
    try {
      const bin = path.join(tmp, "bin");
      mkdirSync(bin);
      installFastRenderTools(bin);
      const input = path.join(tmp, "flow.d2");
      const output = path.join(tmp, "flow");
      writeFileSync(input, "a -> b\n");

      const ok = render([input, output, "--no-review-images"], { PATH: rendererPath(bin) });
      assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
      assert.equal(existsSync(`${output}.svg`), true);
      assert.equal(existsSync(`${output}.png`), true);

      const emptyOutput = render(["--no-review-images", input, ""], { PATH: rendererPath(bin) });
      assert.equal(emptyOutput.status, 0, `${emptyOutput.stdout}\n${emptyOutput.stderr}`);
      assert.equal(existsSync(`${output}.svg`), true);

      const trailing = render(["--no-review-images", input, `${path.join(tmp, "base")}/`], {
        PATH: rendererPath(bin),
      });
      assert.equal(trailing.status, 2);
      assert.match(trailing.stderr, /must not end with a slash/);

      for (const args of [
        ["--zoom", "0", "--no-review-images", input, output],
        ["--zoom", "abc", "--no-review-images", input, output],
        ["--unknown-option", input, output],
      ]) {
        const result = render(args, { PATH: rendererPath(bin) });
        assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
        assert.match(result.stderr, /render_diagram\.sh:/);
      }

      writeFileSync(path.join(tmp, "-dash.d2"), "a -> b\n");
      const dash = spawnSync(script, ["--no-review-images", "--", "-dash.d2", "-dash"], {
        cwd: tmp,
        encoding: "utf8",
        env: { ...process.env, BASH_ENV: "/dev/null", PATH: rendererPath(bin) },
      });
      assert.equal(dash.status, 0, `${dash.stdout}\n${dash.stderr}`);
      assert.equal(existsSync(path.join(tmp, "-dash.svg")), true);
      assert.equal(existsSync(path.join(tmp, "-dash.png")), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
);

await test("temporary allocation failures stop cleanly at every site", { skip: !toolsAvailable }, async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-allocation-failure-test-"));
  try {
    const fakeBin = path.join(tmp, "bin");
    mkdirSync(fakeBin);
    installFastRenderTools(fakeBin);
    const fakeMktemp = path.join(fakeBin, "mktemp");
    writeFileSync(
      fakeMktemp,
      `#!/bin/sh
case "$*" in
  *diagram-review*|*diagram-render*|*.diagram-publish*|*.diagram-backup*)
    count=0
    [ ! -f "$ALLOC_COUNT_FILE" ] || count=$(cat "$ALLOC_COUNT_FILE")
    count=$((count + 1))
    printf '%s\\n' "$count" >"$ALLOC_COUNT_FILE"
    [ "$count" != "$FAIL_AT" ] || exit 73
    ;;
esac
exec /usr/bin/mktemp "$@"
`,
    );
    chmodSync(fakeMktemp, 0o755);
    const expectedErrors = [
      /temporary review directory/,
      /render directory/,
      /output staging directory/,
      /output backup directory/,
    ];

    await Promise.all(
      [1, 2, 3, 4].map(async (boundary) => {
        const scenario = path.join(tmp, `failure-${boundary}`);
        mkdirSync(scenario);
        const input = path.join(scenario, "flow.d2");
        const output = path.join(scenario, "flow");
        writeFileSync(input, "a -> b\n");
        writeFileSync(`${output}.svg`, `old svg ${boundary}`);
        writeFileSync(`${output}.png`, `old png ${boundary}`);
        const result = await renderAsync([input, output], {
          PATH: rendererPath(fakeBin),
          TMPDIR: scenario,
          FAIL_AT: String(boundary),
          ALLOC_COUNT_FILE: path.join(scenario, "allocation-count"),
        });
        assert.notEqual(result.status, 0, `boundary ${boundary}`);
        const expectedError = expectedErrors[boundary - 1];
        assert.ok(expectedError);
        assert.match(result.stderr, expectedError);
        assert.equal(readFileSync(`${output}.svg`, "utf8"), `old svg ${boundary}`);
        assert.equal(readFileSync(`${output}.png`, "utf8"), `old png ${boundary}`);
        assert.deepEqual(
          readdirSync(scenario).filter(
            (file) =>
              file.startsWith(".diagram-") || file.startsWith("diagram-review.") || file.startsWith("diagram-render."),
          ),
          [],
        );
      }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test("custom review allocation never claims a raced root", { skip: !toolsAvailable }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-allocation-race-test-"));
  try {
    const input = path.join(tmp, "flow.d2");
    const output = path.join(tmp, "flow");
    const racedRoot = path.join(tmp, "raced-root");
    const review = path.join(racedRoot, "nested", "review");
    writeFileSync(input, "a -> b\n");

    const fakeBin = path.join(tmp, "bin");
    mkdirSync(fakeBin);
    installFastRenderTools(fakeBin);
    const fakeMkdir = path.join(fakeBin, "mkdir");
    writeFileSync(
      fakeMkdir,
      `#!/bin/sh
last=''
for argument in "$@"; do last=$argument; done
if [ "$last" = "$RACED_ROOT" ] && [ ! -e "$RACE_MARKER" ]; then
  /bin/mkdir -m 0700 "$RACED_ROOT" || exit $?
  printf 'outsider\\n' >"$RACED_ROOT/outsider.txt"
  : >"$RACE_MARKER"
fi
exec /bin/mkdir "$@"
`,
    );
    chmodSync(fakeMkdir, 0o755);

    const result = render(["--review-dir", review, input, output], {
      PATH: rendererPath(fakeBin),
      RACED_ROOT: racedRoot,
      RACE_MARKER: path.join(tmp, "race-triggered"),
    });
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(path.join(racedRoot, "outsider.txt"), "utf8"), "outsider\n");
    assert.equal(existsSync(`${output}.svg`), false);
    assert.equal(existsSync(`${output}.png`), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test("a final-output race during backup allocation preserves outsider data", { skip: !toolsAvailable }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-final-race-test-"));
  try {
    const input = path.join(tmp, "flow.d2");
    const output = path.join(tmp, "flow");
    writeFileSync(input, "a -> b\n");

    const fakeBin = path.join(tmp, "bin");
    mkdirSync(fakeBin);
    installFastRenderTools(fakeBin);
    const fakeMktemp = path.join(fakeBin, "mktemp");
    writeFileSync(
      fakeMktemp,
      `#!/bin/sh
case "$*" in
  *.diagram-backup*)
    allocated=$(/usr/bin/mktemp "$@") || exit $?
    /bin/mkdir "$RACED_OUTPUT" || exit $?
    printf 'outsider\\n' >"$RACED_OUTPUT/outsider.txt"
    printf '%s\\n' "$allocated"
    exit 0
    ;;
esac
exec /usr/bin/mktemp "$@"
`,
    );
    chmodSync(fakeMktemp, 0o755);

    const result = render(["--no-review-images", input, output], {
      PATH: rendererPath(fakeBin),
      RACED_OUTPUT: `${output}.svg`,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /changed during backup allocation/);
    assert.equal(readFileSync(path.join(`${output}.svg`, "outsider.txt"), "utf8"), "outsider\n");
    assert.equal(existsSync(`${output}.png`), false);
    assert.deepEqual(
      readdirSync(tmp).filter((file) => file.startsWith(".diagram-")),
      [],
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test("allocation signals cannot strand temporary or review directories", { skip: !toolsAvailable }, async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-allocation-test-"));
  try {
    const fakeBin = path.join(tmp, "bin");
    mkdirSync(fakeBin);
    installFastRenderTools(fakeBin);
    const findParent = `find_renderer_parent() {
  pid=$PPID
  while [ "$pid" -gt 1 ]; do
    command=$(/bin/ps -o command= -p "$pid")
    case "$command" in
      *render_diagram.sh*) printf '%s\\n' "$pid"; return 0 ;;
    esac
    pid=$(/bin/ps -o ppid= -p "$pid" | /usr/bin/tr -d ' ')
  done
  return 1
}
`;
    const fakeMktemp = path.join(fakeBin, "mktemp");
    writeFileSync(
      fakeMktemp,
      `#!/bin/sh
${findParent}
allocated=$(/usr/bin/mktemp "$@") || exit $?
printf '%s\\n' "$allocated"
case "$*" in
  *diagram-review*|*diagram-render*|*.diagram-publish*|*.diagram-backup*)
    count=0
    [ ! -f "$ALLOC_COUNT_FILE" ] || count=$(cat "$ALLOC_COUNT_FILE")
    count=$((count + 1))
    printf '%s\\n' "$count" >"$ALLOC_COUNT_FILE"
    if [ "$count" = "$INTERRUPT_AT" ]; then
      : >"$ALLOC_INTERRUPT_MARKER"
      target=$(find_renderer_parent) || exit 90
      /bin/kill -TERM "$target"
      sleep 0.05
    fi
    ;;
esac
`,
    );
    chmodSync(fakeMktemp, 0o755);
    const fakeMkdir = path.join(fakeBin, "mkdir");
    writeFileSync(
      fakeMkdir,
      `#!/bin/sh
${findParent}
/bin/mkdir "$@"
status=$?
if [ "$status" -eq 0 ] && [ "$#" -eq 1 ] && [ -n "$ALLOC_REVIEW_DIR" ] && [ "$1" = "$ALLOC_REVIEW_DIR" ]; then
  : >"$ALLOC_INTERRUPT_MARKER"
  target=$(find_renderer_parent) || exit 90
  /bin/kill -TERM "$target"
  sleep 0.05
fi
exit "$status"
`,
    );
    chmodSync(fakeMkdir, 0o755);

    await Promise.all([
      ...[1, 2, 3, 4].map(async (boundary) => {
        const scenario = path.join(tmp, `temp-boundary-${boundary}`);
        mkdirSync(scenario);
        const input = path.join(scenario, "flow.d2");
        const output = path.join(scenario, "flow");
        writeFileSync(input, "a -> b\n");
        const result = await renderAsync([input, output], {
          PATH: rendererPath(fakeBin),
          TMPDIR: scenario,
          INTERRUPT_AT: String(boundary),
          ALLOC_COUNT_FILE: path.join(scenario, "allocation-count"),
          ALLOC_INTERRUPT_MARKER: path.join(scenario, "interrupted"),
        });
        assert.equal(result.status, 0, `boundary ${boundary}: ${result.stdout}\n${result.stderr}`);
        assert.equal(existsSync(path.join(scenario, "interrupted")), true);
        const review = /^Review directory: (.+)$/m.exec(result.stdout)?.[1];
        assert.ok(review !== undefined && review.length > 0);
        rmSync(review, { recursive: true, force: true });
        assert.deepEqual(
          readdirSync(scenario).filter((file) => file.startsWith(".diagram-") || file.startsWith("diagram-render.")),
          [],
        );
      }),
      (async () => {
        const custom = path.join(tmp, "custom-review");
        mkdirSync(custom);
        const customInput = path.join(custom, "flow.d2");
        const customOutput = path.join(custom, "flow");
        const customReview = path.join(custom, "nested", "review");
        writeFileSync(customInput, "a -> b\n");
        const customResult = await renderAsync(["--review-dir", customReview, customInput, customOutput], {
          PATH: rendererPath(fakeBin),
          ALLOC_REVIEW_DIR: customReview,
          ALLOC_INTERRUPT_MARKER: path.join(custom, "interrupted"),
        });
        assert.equal(customResult.status, 0, `${customResult.stdout}\n${customResult.stderr}`);
        assert.equal(existsSync(path.join(custom, "interrupted")), true);
        assert.equal(existsSync(customReview), true);
      })(),
    ]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test("atomic publication preserves raced FIFOs and directories", { skip: !toolsAvailable }, async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-foreign-target-test-"));
  try {
    const fakeBin = path.join(tmp, "bin");
    mkdirSync(fakeBin);
    installFastRenderTools(fakeBin);
    const fakeNode = path.join(fakeBin, "node");
    writeFileSync(
      fakeNode,
      `#!/bin/sh
case "$1:$2:$4" in
  *file_ops.mjs:link:*flow.svg)
    if [ ! -e "$FOREIGN_MARKER" ]; then
      : >"$FOREIGN_MARKER"
      if [ "$FOREIGN_TYPE" = fifo ]; then
        /usr/bin/mkfifo "$4" || exit $?
      else
        /bin/mkdir "$4" || exit $?
        printf 'outsider\\n' >"$4/outsider.txt"
      fi
    fi
    ;;
esac
exec "$REAL_NODE" "$@"
`,
    );
    chmodSync(fakeNode, 0o755);

    await Promise.all(
      ["fifo", "directory"].map(async (foreignType) => {
        const scenario = path.join(tmp, foreignType);
        mkdirSync(scenario);
        const input = path.join(scenario, "flow.d2");
        const output = path.join(scenario, "flow");
        const review = path.join(scenario, "review");
        writeFileSync(input, "a -> b\n");
        writeFileSync(`${output}.svg`, "old svg");
        writeFileSync(`${output}.png`, "old png");
        const result = await renderAsync(["--review-dir", review, input, output], {
          PATH: rendererPath(fakeBin),
          REAL_NODE: process.execPath,
          FOREIGN_TYPE: foreignType,
          FOREIGN_MARKER: path.join(scenario, "foreign-created"),
        });
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /recovery retained/);
        if (foreignType === "fifo") {
          assert.equal(lstatSync(`${output}.svg`).isFIFO(), true);
        } else {
          assert.equal(readFileSync(path.join(`${output}.svg`, "outsider.txt"), "utf8"), "outsider\n");
        }
        const backupName = readdirSync(scenario).find((file) => file.startsWith(".diagram-backup."));
        assert.ok(backupName !== undefined && backupName.length > 0);
        assert.equal(readFileSync(path.join(scenario, backupName, "render.svg"), "utf8"), "old svg");
        assert.equal(readFileSync(`${output}.png`, "utf8"), "old png");
        assert.equal(existsSync(review), false);
      }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

await test("publication interruptions retain every old and new artifact", { skip: !toolsAvailable }, async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-interrupt-test-"));
  try {
    const fakeBin = path.join(tmp, "bin");
    mkdirSync(fakeBin);
    installFastRenderTools(fakeBin);
    const fakeNode = path.join(fakeBin, "node");
    writeFileSync(
      fakeNode,
      `#!/bin/sh
case "$1:$2" in
  *file_ops.mjs:rename|*file_ops.mjs:link)
    count=0
    [ ! -f "$OP_COUNT_FILE" ] || count=$(cat "$OP_COUNT_FILE")
    count=$((count + 1))
    printf '%s\\n' "$count" >"$OP_COUNT_FILE"
    "$REAL_NODE" "$@"
    status=$?
    if [ "$status" -eq 0 ] && [ "$count" = "$INTERRUPT_AT" ] && [ ! -e "$OP_INTERRUPT_MARKER" ]; then
      : >"$OP_INTERRUPT_MARKER"
      kill -TERM "$PPID"
      sleep 0.05
    fi
    exit "$status"
    ;;
esac
exec "$REAL_NODE" "$@"
`,
    );
    chmodSync(fakeNode, 0o755);

    await Promise.all(
      [1, 2, 3, 4].map(async (boundary) => {
        const scenario = path.join(tmp, `boundary-${boundary}`);
        mkdirSync(scenario);
        const input = path.join(scenario, "flow.d2");
        const output = path.join(scenario, "flow");
        const review = path.join(scenario, "review");
        writeFileSync(input, "a -> b\n");
        writeFileSync(`${output}.svg`, `old svg ${boundary}`);
        writeFileSync(`${output}.png`, `old png ${boundary}`);
        const result = await renderAsync(["--review-dir", review, input, output], {
          PATH: rendererPath(fakeBin),
          REAL_NODE: process.execPath,
          INTERRUPT_AT: String(boundary),
          OP_COUNT_FILE: path.join(scenario, "operation-count"),
          OP_INTERRUPT_MARKER: path.join(scenario, "interrupted"),
        });
        assert.notEqual(result.status, 0, `boundary ${boundary}`);
        assert.match(result.stderr, /recovery retained/);
        assert.equal(existsSync(review), false);

        const backupName = readdirSync(scenario).find((file) => file.startsWith(".diagram-backup."));
        const publishName = readdirSync(scenario).find((file) => file.startsWith(".diagram-publish."));
        assert.ok(backupName !== undefined && backupName.length > 0);
        assert.ok(publishName !== undefined && publishName.length > 0);
        const backup = path.join(scenario, backupName);
        const publish = path.join(scenario, publishName);
        /** @type {readonly (readonly [string, string])[]} */
        const artifactChecks = [
          ["svg", `old svg ${boundary}`],
          ["png", `old png ${boundary}`],
        ];
        for (const [extension, oldContent] of artifactChecks) {
          const contents = [`${output}.${extension}`, path.join(backup, `render.${extension}`)]
            .filter(existsSync)
            .map((file) => readFileSync(file, "utf8"));
          assert.ok(contents.includes(oldContent), `${extension} boundary ${boundary}`);
          assert.equal(existsSync(path.join(publish, `render.${extension}`)), true);
        }
      }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

/** @param {string} tmp */
function publicationRace(tmp) {
  const bin = path.join(tmp, "bin");
  mkdirSync(bin);
  installFastRenderTools(bin);
  const wrapper = path.join(bin, "node");
  writeFileSync(
    wrapper,
    `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const role = process.env.RACE_ROLE;
const mark = (name) => process.env.RACE_MARKS + "/" + role + "-" + name;
if (
  role &&
  process.env.RACE_MARKS &&
  args[0]?.endsWith("file_ops.mjs") &&
  (args[1] === "rename" || args[1] === "link")
) {
  fs.appendFileSync(mark("operations"), JSON.stringify(args.slice(1)) + "\\n");
  if (args[1] === "link" && args[2].includes(".diagram-publish.")) {
    if ((role === "A" && args[3].endsWith(".svg")) || (role === "B" && args[3].endsWith(".png"))) {
      fs.writeFileSync(mark("paused"), String(process.pid));
      const deadline = Date.now() + 30000;
      while (!fs.existsSync(mark("resume"))) {
        if (Date.now() > deadline) throw new Error("publication gate timed out");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    if (role === "A" && args[3].endsWith(".png")) process.exit(73);
  }
}
const result = spawnSync(process.env.REAL_NODE, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
  );
  chmodSync(wrapper, 0o755);
  const input = path.join(tmp, "input.d2");
  writeFileSync(input, "a -> b\n");
  /** @type {RaceProcess[]} */
  const processes = [];
  return {
    input,
    bin,
    /** @param {string} name */
    mark: (name) => path.join(tmp, name),
    /**
     * @param {string} role
     * @param {string} output
     * @returns {RaceProcess}
     */
    start(role, output) {
      const child = spawn(script, ["--no-review-images", input, output], {
        cwd: tmp,
        detached: true,
        env: {
          ...process.env,
          BASH_ENV: "/dev/null",
          PATH: rendererPath(bin),
          REAL_NODE: process.execPath,
          RACE_ROLE: role,
          RACE_MARKS: tmp,
        },
      });
      /** @type {Promise<void>} */
      const closed = new Promise((resolve) => {
        child.on("close", () => {
          resolve();
        });
      });
      /** @type {RaceProcess} */
      const result = { child, exited: false, code: null, signal: null, stderr: "", closed };
      child.stdout.resume();
      child.stderr.on("data", (/** @type {Buffer | string} */ data) => {
        result.stderr += String(data);
      });
      child.on("exit", (code, signal) => {
        result.exited = true;
        result.code = code;
        result.signal = signal;
      });
      processes.push(result);
      return result;
    },
    async cleanup() {
      for (const { child } of processes) {
        if (child.pid === undefined) {
          continue;
        }
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") {
            throw error;
          }
        }
      }
      await Promise.all(processes.map(({ closed }) => closed));
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

/**
 * @param {() => boolean} predicate
 * @param {string} description
 */
async function waitForPublication(predicate, description) {
  const deadline = Date.now() + 30000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `timed out: ${description}`);
    await setTimeout(10);
  }
}

await test(
  "competing live publishers preserve originals through rollback and path aliases",
  { skip: !toolsAvailable, concurrency: 3 },
  async (t) => {
    await Promise.all(
      ["absolute", "relative", "symlink"].map((alias) =>
        t.test(alias, async (subtest) => {
          const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-live-race-"));
          const race = publicationRace(tmp);
          try {
            const output = path.join(tmp, "flow");
            writeFileSync(`${output}.svg`, "old svg");
            writeFileSync(`${output}.png`, "old png");
            symlinkSync(tmp, path.join(tmp, "alias"), "dir");
            let otherOutput = output;
            if (alias === "relative") {
              otherOutput = "./flow";
            } else if (alias === "symlink") {
              otherOutput = path.join(tmp, "alias", "flow");
            }
            const a = race.start("A", output);
            await waitForPublication(() => existsSync(race.mark("A-paused")) || a.exited, "A before its SVG link");
            assert.equal(a.exited, false, a.stderr);
            assert.equal(existsSync(`${output}.svg`), false);
            assert.equal(existsSync(`${output}.png`), false);

            const independent = render(["--no-review-images", race.input, path.join(tmp, "independent")], {
              PATH: rendererPath(race.bin),
              REAL_NODE: process.execPath,
            });
            assert.equal(independent.status, 0, independent.stderr);

            const b = race.start("B", otherOutput);
            await waitForPublication(
              () => existsSync(race.mark("B-paused")) || b.exited,
              "B rejected or before its PNG link",
            );
            const bEnteredPublication = existsSync(race.mark("B-paused"));
            if (bEnteredPublication) {
              assert.equal(existsSync(`${output}.svg`), true);
              assert.equal(existsSync(`${output}.png`), false);
            }
            writeFileSync(race.mark("A-resume"), "");
            await a.closed;
            if (bEnteredPublication) {
              assert.equal(readFileSync(`${output}.png`, "utf8"), "old png");
            }
            writeFileSync(race.mark("B-resume"), "");
            await b.closed;
            const svg = existsSync(`${output}.svg`) ? readFileSync(`${output}.svg`, "utf8") : "missing";
            const png = existsSync(`${output}.png`) ? readFileSync(`${output}.png`, "utf8") : "missing";
            subtest.diagnostic(JSON.stringify({ alias, a: a.code, b: b.code, bEnteredPublication, svg, png }));
            assert.equal(svg, "old svg", "concurrent failure must restore the original SVG");
            assert.equal(png, "old png");
            assert.notEqual(a.code, 0);
            assert.notEqual(b.code, 0);
            assert.match(b.stderr, /another renderer is publishing/);
            assert.equal(existsSync(race.mark("B-operations")), false, "loser must not move or link either output");
          } finally {
            await race.cleanup();
          }
        }),
      ),
    );
  },
);

await test(
  "publication lock survives a killed shell until its live child exits, then releases",
  { skip: !toolsAvailable },
  async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-lock-lifetime-"));
    const race = publicationRace(tmp);
    try {
      const output = path.join(tmp, "flow");
      writeFileSync(`${output}.svg`, "old svg");
      writeFileSync(`${output}.png`, "old png");
      const a = race.start("A", output);
      await waitForPublication(() => existsSync(race.mark("A-paused")) || a.exited, "A before its SVG link");
      assert.equal(a.exited, false, a.stderr);
      a.child.kill("SIGKILL");
      await waitForPublication(() => a.exited, "killed Bash owner");
      assert.equal(a.signal, "SIGKILL");
      const b = race.start("B", output);
      await waitForPublication(
        () => b.exited || existsSync(race.mark("B-paused")),
        "contender while orphaned publisher is live",
      );
      assert.equal(b.exited, true, "must not steal the live child's lock");
      await b.closed;
      assert.notEqual(b.code, 0);
      assert.match(b.stderr, /another renderer is publishing/);
      assert.equal(existsSync(race.mark("B-operations")), false);
      writeFileSync(race.mark("A-resume"), "");
      await a.closed;

      const retry = render(["--no-review-images", race.input, output], {
        PATH: rendererPath(race.bin),
        REAL_NODE: process.execPath,
      });
      assert.equal(retry.status, 0, `${retry.stdout}\n${retry.stderr}`);
      assert.match(readFileSync(`${output}.svg`, "utf8"), /<svg/);
      assert.ok(pngDimensions(`${output}.png`).width > 0);
      const backup = readdirSync(tmp).find((name) => name.startsWith(".diagram-backup."));
      assert.ok(backup !== undefined && backup.length > 0);
      assert.equal(readFileSync(path.join(tmp, backup, "render.svg"), "utf8"), "old svg");
      assert.equal(readFileSync(path.join(tmp, backup, "render.png"), "utf8"), "old png");
    } finally {
      await race.cleanup();
    }
  },
);

await test("a failed second publication restores both prior outputs", { skip: !toolsAvailable }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "diagram-transaction-test-"));
  try {
    const input = path.join(tmp, "flow.d2");
    const output = path.join(tmp, "flow");
    const review = path.join(tmp, "review");
    writeFileSync(input, "a -> b\n");
    writeFileSync(`${output}.svg`, "old svg");
    writeFileSync(`${output}.png`, "old png");

    const fakeBin = path.join(tmp, "bin");
    mkdirSync(fakeBin);
    installFastRenderTools(fakeBin);
    const fakeNode = path.join(fakeBin, "node");
    writeFileSync(
      fakeNode,
      `#!/bin/sh
case "$1:$2:$3" in
  *file_ops.mjs:link:*.diagram-publish.*/render.png) exit 73 ;;
esac
exec "$REAL_NODE" "$@"
`,
    );
    chmodSync(fakeNode, 0o755);

    const result = render(["--review-dir", review, input, output], {
      PATH: rendererPath(fakeBin),
      REAL_NODE: process.execPath,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /recovery retained/);
    assert.equal(existsSync(review), false);

    const backupName = readdirSync(tmp).find((file) => file.startsWith(".diagram-backup."));
    const publishName = readdirSync(tmp).find((file) => file.startsWith(".diagram-publish."));
    assert.ok(backupName !== undefined && backupName.length > 0);
    assert.ok(publishName !== undefined && publishName.length > 0);
    const backup = path.join(tmp, backupName);
    const publish = path.join(tmp, publishName);
    assert.equal(readFileSync(path.join(backup, "render.svg"), "utf8"), "old svg");
    assert.equal(readFileSync(path.join(backup, "render.png"), "utf8"), "old png");
    assert.equal(readFileSync(`${output}.png`, "utf8"), "old png");
    assert.equal(readFileSync(`${output}.svg`, "utf8"), "old svg");
    assert.equal(existsSync(path.join(publish, "render.svg")), true);
    assert.equal(existsSync(path.join(publish, "render.png")), true);

    const absentOutput = path.join(tmp, "absent");
    const absentResult = render(["--no-review-images", input, absentOutput], {
      PATH: rendererPath(fakeBin),
      REAL_NODE: process.execPath,
      TEST_LINK_COUNT: path.join(tmp, "absent-link-count"),
    });
    assert.notEqual(absentResult.status, 0);
    assert.equal(existsSync(`${absentOutput}.svg`), false);
    assert.equal(existsSync(`${absentOutput}.png`), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
