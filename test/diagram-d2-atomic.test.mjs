import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  createTempWorkspace,
  HAS_POSIX_SHELL,
  hasCommand,
  installFastRenderTools,
  prependPath,
  RENDER_D2_SCRIPT,
  runScript,
  runScriptAsync,
} from "./fixtures/diagram-render.mjs";

const d2FastEnv = { skip: !(HAS_POSIX_SHELL && hasCommand("python3")) };

await test("temporary allocation failures stop cleanly at every site", d2FastEnv, async () => {
  using workspace = createTempWorkspace("diagram-d2-alloc-fail-");
  const fakeBin = path.join(workspace.path, "bin");
  mkdirSync(fakeBin);
  installFastRenderTools(fakeBin);
  writeFileSync(
    path.join(fakeBin, "mktemp"),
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
    { mode: 0o755 },
  );

  const expectedErrors = [
    /temporary review directory/,
    /render directory/,
    /output staging directory/,
    /output backup directory/,
  ];

  await Promise.all(
    [1, 2, 3, 4].map(async (boundary) => {
      const scenario = path.join(workspace.path, `failure-${boundary}`);
      mkdirSync(scenario);
      const input = path.join(scenario, "flow.d2");
      const output = path.join(scenario, "flow");
      writeFileSync(input, "a -> b\n");
      writeFileSync(`${output}.svg`, `old svg ${boundary}`);
      writeFileSync(`${output}.png`, `old png ${boundary}`);
      const result = await runScriptAsync(RENDER_D2_SCRIPT, [input, output], {
        env: {
          PATH: prependPath(fakeBin),
          TMPDIR: scenario,
          FAIL_AT: String(boundary),
          ALLOC_COUNT_FILE: path.join(scenario, "allocation-count"),
        },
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
});

await test("custom review allocation never claims a raced root", d2FastEnv, () => {
  using workspace = createTempWorkspace("diagram-d2-review-race-");
  const input = path.join(workspace.path, "flow.d2");
  const output = path.join(workspace.path, "flow");
  const racedRoot = path.join(workspace.path, "raced-root");
  const review = path.join(racedRoot, "nested", "review");
  writeFileSync(input, "a -> b\n");

  const fakeBin = path.join(workspace.path, "bin");
  mkdirSync(fakeBin);
  installFastRenderTools(fakeBin);
  writeFileSync(
    path.join(fakeBin, "mkdir"),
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
    { mode: 0o755 },
  );

  const result = runScript(RENDER_D2_SCRIPT, ["--review-dir", review, input, output], {
    env: {
      PATH: prependPath(fakeBin),
      RACED_ROOT: racedRoot,
      RACE_MARKER: path.join(workspace.path, "race-triggered"),
    },
  });
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(path.join(racedRoot, "outsider.txt"), "utf8"), "outsider\n");
  assert.equal(existsSync(`${output}.svg`), false);
  assert.equal(existsSync(`${output}.png`), false);
});

await test("a final-output race during backup allocation preserves outsider data", d2FastEnv, () => {
  using workspace = createTempWorkspace("diagram-d2-backup-race-");
  const input = path.join(workspace.path, "flow.d2");
  const output = path.join(workspace.path, "flow");
  writeFileSync(input, "a -> b\n");

  const fakeBin = path.join(workspace.path, "bin");
  mkdirSync(fakeBin);
  installFastRenderTools(fakeBin);
  writeFileSync(
    path.join(fakeBin, "mktemp"),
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
    { mode: 0o755 },
  );

  const result = runScript(RENDER_D2_SCRIPT, ["--no-review-images", input, output], {
    env: {
      PATH: prependPath(fakeBin),
      RACED_OUTPUT: `${output}.svg`,
    },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /changed during backup allocation/);
  assert.equal(readFileSync(path.join(`${output}.svg`, "outsider.txt"), "utf8"), "outsider\n");
  assert.equal(existsSync(`${output}.png`), false);
  assert.deepEqual(
    readdirSync(workspace.path).filter((file) => file.startsWith(".diagram-")),
    [],
  );
});

await test("allocation signals cannot strand temporary or review directories", d2FastEnv, async () => {
  using workspace = createTempWorkspace("diagram-d2-alloc-signal-");
  const fakeBin = path.join(workspace.path, "bin");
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
  writeFileSync(
    path.join(fakeBin, "mktemp"),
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
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(fakeBin, "mkdir"),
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
    { mode: 0o755 },
  );

  await Promise.all([
    ...[1, 2, 3, 4].map(async (boundary) => {
      const scenario = path.join(workspace.path, `temp-boundary-${boundary}`);
      mkdirSync(scenario);
      const input = path.join(scenario, "flow.d2");
      const output = path.join(scenario, "flow");
      writeFileSync(input, "a -> b\n");
      const result = await runScriptAsync(RENDER_D2_SCRIPT, [input, output], {
        env: {
          PATH: prependPath(fakeBin),
          TMPDIR: scenario,
          INTERRUPT_AT: String(boundary),
          ALLOC_COUNT_FILE: path.join(scenario, "allocation-count"),
          ALLOC_INTERRUPT_MARKER: path.join(scenario, "interrupted"),
        },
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
      const custom = path.join(workspace.path, "custom-review");
      mkdirSync(custom);
      const customInput = path.join(custom, "flow.d2");
      const customOutput = path.join(custom, "flow");
      const customReview = path.join(custom, "nested", "review");
      writeFileSync(customInput, "a -> b\n");
      const customResult = await runScriptAsync(
        RENDER_D2_SCRIPT,
        ["--review-dir", customReview, customInput, customOutput],
        {
          env: {
            PATH: prependPath(fakeBin),
            ALLOC_REVIEW_DIR: customReview,
            ALLOC_INTERRUPT_MARKER: path.join(custom, "interrupted"),
          },
        },
      );
      assert.equal(customResult.status, 0, `${customResult.stdout}\n${customResult.stderr}`);
      assert.equal(existsSync(path.join(custom, "interrupted")), true);
      assert.equal(existsSync(customReview), true);
    })(),
  ]);
});

await test("atomic publication preserves raced FIFOs and directories", d2FastEnv, async () => {
  using workspace = createTempWorkspace("diagram-d2-foreign-");
  const fakeBin = path.join(workspace.path, "bin");
  mkdirSync(fakeBin);
  installFastRenderTools(fakeBin);
  writeFileSync(
    path.join(fakeBin, "node"),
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
    { mode: 0o755 },
  );

  await Promise.all(
    ["fifo", "directory"].map(async (foreignType) => {
      const scenario = path.join(workspace.path, foreignType);
      mkdirSync(scenario);
      const input = path.join(scenario, "flow.d2");
      const output = path.join(scenario, "flow");
      const review = path.join(scenario, "review");
      writeFileSync(input, "a -> b\n");
      writeFileSync(`${output}.svg`, "old svg");
      writeFileSync(`${output}.png`, "old png");
      const result = await runScriptAsync(RENDER_D2_SCRIPT, ["--review-dir", review, input, output], {
        env: {
          PATH: prependPath(fakeBin),
          REAL_NODE: process.execPath,
          FOREIGN_TYPE: foreignType,
          FOREIGN_MARKER: path.join(scenario, "foreign-created"),
        },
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
});

await test("publication interruptions retain every old and new artifact", d2FastEnv, async () => {
  using workspace = createTempWorkspace("diagram-d2-interrupt-");
  const fakeBin = path.join(workspace.path, "bin");
  mkdirSync(fakeBin);
  installFastRenderTools(fakeBin);
  writeFileSync(
    path.join(fakeBin, "node"),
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
    { mode: 0o755 },
  );

  await Promise.all(
    [1, 2, 3, 4].map(async (boundary) => {
      const scenario = path.join(workspace.path, `boundary-${boundary}`);
      mkdirSync(scenario);
      const input = path.join(scenario, "flow.d2");
      const output = path.join(scenario, "flow");
      const review = path.join(scenario, "review");
      writeFileSync(input, "a -> b\n");
      writeFileSync(`${output}.svg`, `old svg ${boundary}`);
      writeFileSync(`${output}.png`, `old png ${boundary}`);
      const result = await runScriptAsync(RENDER_D2_SCRIPT, ["--review-dir", review, input, output], {
        env: {
          PATH: prependPath(fakeBin),
          REAL_NODE: process.execPath,
          INTERRUPT_AT: String(boundary),
          OP_COUNT_FILE: path.join(scenario, "operation-count"),
          OP_INTERRUPT_MARKER: path.join(scenario, "interrupted"),
        },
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
});

await test("a failed second publication restores both prior outputs and cleans absent targets", d2FastEnv, () => {
  using workspace = createTempWorkspace("diagram-d2-rollback-");
  const input = path.join(workspace.path, "flow.d2");
  const output = path.join(workspace.path, "flow");
  const review = path.join(workspace.path, "review");
  writeFileSync(input, "a -> b\n");
  writeFileSync(`${output}.svg`, "old svg");
  writeFileSync(`${output}.png`, "old png");

  const fakeBin = path.join(workspace.path, "bin");
  mkdirSync(fakeBin);
  installFastRenderTools(fakeBin);
  writeFileSync(
    path.join(fakeBin, "node"),
    `#!/bin/sh
case "$1:$2:$3" in
  *file_ops.mjs:link:*.diagram-publish.*/render.png) exit 73 ;;
esac
exec "$REAL_NODE" "$@"
`,
    { mode: 0o755 },
  );

  const env = { PATH: prependPath(fakeBin), REAL_NODE: process.execPath };
  const result = runScript(RENDER_D2_SCRIPT, ["--review-dir", review, input, output], { env });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /recovery retained/);
  assert.equal(existsSync(review), false);

  const backupName = readdirSync(workspace.path).find((file) => file.startsWith(".diagram-backup."));
  const publishName = readdirSync(workspace.path).find((file) => file.startsWith(".diagram-publish."));
  assert.ok(backupName !== undefined && backupName.length > 0);
  assert.ok(publishName !== undefined && publishName.length > 0);
  const backup = path.join(workspace.path, backupName);
  const publish = path.join(workspace.path, publishName);
  assert.equal(readFileSync(path.join(backup, "render.svg"), "utf8"), "old svg");
  assert.equal(readFileSync(path.join(backup, "render.png"), "utf8"), "old png");
  assert.equal(readFileSync(`${output}.png`, "utf8"), "old png");
  assert.equal(readFileSync(`${output}.svg`, "utf8"), "old svg");
  assert.equal(existsSync(path.join(publish, "render.svg")), true);
  assert.equal(existsSync(path.join(publish, "render.png")), true);

  const absentOutput = path.join(workspace.path, "absent");
  const absentResult = runScript(RENDER_D2_SCRIPT, ["--no-review-images", input, absentOutput], { env });
  assert.notEqual(absentResult.status, 0);
  assert.equal(existsSync(`${absentOutput}.svg`), false);
  assert.equal(existsSync(`${absentOutput}.png`), false);
});
