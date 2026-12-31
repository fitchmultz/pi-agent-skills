import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createSshFixture, helperScript, unix } from "./fixtures/ssh-unix-ops-transport.mjs";

await test("bounded remote reads stream only the needed prefix while preserving splitlines semantics", unix, (t) => {
  const { env } = createSshFixture(t);
  const probe = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      `
import contextlib, io, pathlib, runpy, sys, tempfile

source = sys.argv[1]
payload = runpy.run_path(source, run_name="audit_import")["REMOTE_READ"]

def ref_read(path, encoding, start_line, max_lines):
    with path.open("r", encoding=encoding, errors="replace", newline="") as fh:
        lines = fh.read().splitlines(keepends=True)
    start_index = max(start_line - 1, 0)
    selected = lines[start_index:] if max_lines < 0 else lines[start_index:start_index + max_lines]
    return "".join(selected)

with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    large = root / "large.log"
    block = (b"x" * 127 + b"\\n") * 8192
    with large.open("wb") as fh:
        for _ in range(8):
            fh.write(block)
    orig_open = pathlib.Path.open
    read_chars = 0
    class CountedReader:
        def __init__(self, inner):
            self._inner = inner
        def read(self, size=-1):
            global read_chars
            chunk = self._inner.read(size)
            read_chars += len(chunk)
            return chunk
        def __enter__(self):
            self._inner.__enter__()
            return self
        def __exit__(self, *exc):
            return self._inner.__exit__(*exc)
    def counted_open(self, mode="r", *args, **kwargs):
        handle = orig_open(self, mode, *args, **kwargs)
        return CountedReader(handle) if self == large else handle
    pathlib.Path.open = counted_open
    try:
        sys.argv = ["-c", str(large), "utf-8", "1", "20", "0"]
        with contextlib.redirect_stdout(io.StringIO()) as out:
            exec(compile(payload, "<REMOTE_READ>", "exec"), {})
        assert out.getvalue() == ("x" * 127 + "\\n") * 20
        assert read_chars <= 16384, f"expected bounded read <= 16384 chars, got {read_chars}"

        read_chars = 0
        sys.argv = ["-c", str(large), "utf-8", "1", "0", "0"]
        with contextlib.redirect_stdout(io.StringIO()) as out:
            exec(compile(payload, "<REMOTE_READ>", "exec"), {})
        assert out.getvalue() == ""
        assert read_chars == 0, f"expected 0 chars read for max_lines=0, got {read_chars}"
    finally:
        pathlib.Path.open = orig_open

    sparse = root / "sparse.txt"
    sparse_payload = "z" * (512 * 1024)
    sparse.write_text(sparse_payload, encoding="utf-8")
    sys.argv = ["-c", str(sparse), "utf-8", "1", "10", "0"]
    with contextlib.redirect_stdout(io.StringIO()) as out:
        exec(compile(payload, "<REMOTE_READ>", "exec"), {})
    assert out.getvalue() == sparse_payload
    sys.argv = ["-c", str(sparse), "utf-8", "2", "10", "0"]
    with contextlib.redirect_stdout(io.StringIO()) as out:
        exec(compile(payload, "<REMOTE_READ>", "exec"), {})
    assert out.getvalue() == ""

    boundary_crlf = b"a" * 16383 + b"\\r\\nsecond\\nthird\\r4th"
    samples = [
        b"",
        b"unterminated",
        boundary_crlf,
        "a\\nb\\r\\nc\\rd\\ve\\ff\\x1cg\\x1dh\\x1ei\\u0085j\\u2028k\\u2029l".encode("utf-8"),
        "\\ufeffbom-first\\r\\nsecond\\nthird".encode("utf-8"),
        b"invalid\\xff\\xfeutf8\\r\\nnext\\nlast",
    ]
    for idx, sample in enumerate(samples):
        sample_path = root / f"sample-{idx}.bin"
        sample_path.write_bytes(sample)
        for encoding in ("utf-8", "utf-8-sig", "latin-1"):
            for start_line in (-2, 0, 1, 2, 4, 20):
                for max_lines in (-1, 0, 1, 2, 5, 20):
                    sys.argv = ["-c", str(sample_path), encoding, str(start_line), str(max_lines), "0"]
                    with contextlib.redirect_stdout(io.StringIO()) as out:
                        exec(compile(payload, "<REMOTE_READ>", "exec"), {})
                    expected = ref_read(sample_path, encoding, start_line, max_lines)
                    assert out.getvalue() == expected, (idx, encoding, start_line, max_lines)
`,
      helperScript,
    ],
    { env, encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(probe.status, 0, `${probe.error?.message ?? ""}\n${probe.stdout}\n${probe.stderr}`);
});

await test("CRLF and CR line endings are preserved through write, read, replace, and diff", unix, (t) => {
  const { workdir, runHelper } = createSshFixture(t);
  const file = join(workdir, "app.conf");
  const content = "port=80\r\nmode=dev\r\n";

  const written = runHelper(["write", "--host", "fixture.invalid", "--path", file], { input: content });
  assert.equal(written.status, 0, written.stderr);

  const readBack = runHelper(["read", "--host", "fixture.invalid", "--path", file]);
  assert.equal(readBack.status, 0, readBack.stderr);
  assert.equal(readBack.stdout, content);

  const replacedCrlf = runHelper(["replace", "--host", "fixture.invalid", "--path", file], {
    input: JSON.stringify({ edits: [{ old: "port=80\r\n", new: "port=8080\r\n" }] }),
  });
  assert.equal(replacedCrlf.status, 0, replacedCrlf.stderr);
  assert.equal(readFileSync(file, "utf8"), "port=8080\r\nmode=dev\r\n");

  const crFile = join(workdir, "cr.conf");
  writeFileSync(crFile, "a\rb\r");
  const replacedCr = runHelper(["replace", "--host", "fixture.invalid", "--path", crFile], {
    input: JSON.stringify({ edits: [{ old: "a\r", new: "x\r" }] }),
  });
  assert.equal(replacedCr.status, 0, replacedCr.stderr);
  assert.equal(readFileSync(crFile, "utf8"), "x\rb\r");

  const remoteDiff = join(workdir, "remote-diff.conf");
  const localDiff = join(workdir, "local-diff.conf");
  writeFileSync(remoteDiff, content);
  writeFileSync(localDiff, content);
  const localResult = runHelper([
    "diff",
    "--host",
    "fixture.invalid",
    "--remote-path",
    remoteDiff,
    "--local-path",
    localDiff,
  ]);
  assert.equal(localResult.status, 0, localResult.stderr);

  const stdinResult = runHelper(["diff", "--host", "fixture.invalid", "--remote-path", remoteDiff, "--stdin"], {
    input: content,
  });
  assert.equal(stdinResult.status, 0, stdinResult.stderr);
});

await test(
  "diff honors explicit --encoding on stdin and separates lines lacking a trailing newline",
  unix,
  async (t) => {
    await t.test("latin-1 stdin diff matches remote bytes without falling back to Python locale", (sub) => {
      const { workdir, runHelper } = createSshFixture(sub);
      const file = join(workdir, "latin1.txt");
      const content = Buffer.from("café\n", "latin1");
      writeFileSync(file, content);
      const result = runHelper(
        ["diff", "--host", "fixture.invalid", "--remote-path", file, "--stdin", "--encoding", "latin-1"],
        { input: content },
      );
      assert.equal(result.status, 0, `${result.error?.message ?? ""}\n${result.stderr}`);
      assert.equal(result.stdout, "");
    });

    /** @type {readonly { label: string, remote: string, local: string }[]} */
    const missingNewlineCases = [
      { label: "neither side ends with newline", remote: "port=80", local: "port=81" },
      { label: "only local side ends with newline", remote: "port=80", local: "port=80\n" },
    ];
    for (const { label, remote, local } of missingNewlineCases) {
      await t.test(`unified diff separates lines when ${label}`, (sub) => {
        const { workdir, runHelper } = createSshFixture(sub);
        const remoteFile = join(workdir, "remote.conf");
        writeFileSync(remoteFile, remote);
        const result = runHelper(["diff", "--host", "fixture.invalid", "--remote-path", remoteFile, "--stdin"], {
          input: local,
        });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stdout, /-port=80\n/);
        assert.doesNotMatch(result.stdout, /-port=80\+/);
      });
    }
  },
);

await test("download --verify-sha256 leaves existing and absent destinations untouched on mismatch", unix, (t) => {
  const { workdir, runHelper } = createSshFixture(t, {
    sshScript: `#!/bin/sh
set -eu
test "$#" -eq 5
test "$1" = "-o"
test "$2" = "BatchMode=yes"
test "$3" = "--"
test "$4" = "fixture.invalid"
case "$5" in
  *read_bytes*)
    status=0
    /bin/sh -c "$5" || status=$?
    printf 'tampered'
    exit "$status"
    ;;
  *)
    exec /bin/sh -c "$5"
    ;;
esac
`,
  });
  const source = join(workdir, "remote.bin");
  writeFileSync(source, "original-content");
  const destDir = join(workdir, "dest");
  mkdirSync(destDir);
  const existing = join(destDir, "artifact.bin");
  writeFileSync(existing, "keep-me");

  /** @param {string} localPath */
  const download = (localPath) =>
    runHelper([
      "download",
      "--host",
      "fixture.invalid",
      "--remote-path",
      source,
      "--local-path",
      localPath,
      "--verify-sha256",
    ]);

  const existingResult = download(existing);
  assert.equal(existingResult.status, 3, existingResult.stderr);
  assert.match(existingResult.stderr, /sha256 mismatch after download/);
  assert.equal(readFileSync(existing, "utf8"), "keep-me");
  assert.deepEqual(readdirSync(destDir), ["artifact.bin"]);

  const absent = join(destDir, "absent.bin");
  const absentResult = download(absent);
  assert.equal(absentResult.status, 3, absentResult.stderr);
  assert.equal(existsSync(absent), false);
  assert.deepEqual(readdirSync(destDir), ["artifact.bin"]);
});

await test("out-of-range octal modes are rejected before touching the remote path", unix, async (t) => {
  for (const mode of ["-1", "777777"]) {
    await t.test(`mode ${mode}`, (sub) => {
      const { workdir, runHelper } = createSshFixture(sub);
      const target = join(workdir, "created.txt");
      const result = runHelper(["write", "--host", "fixture.invalid", "--path", target, "--mode", mode], {
        input: "data\n",
      });
      assert.equal(result.status, 2, `${mode}\n${result.stderr}`);
      assert.match(result.stderr, /invalid file mode/);
      assert.equal(existsSync(target), false);
    });
  }
});

await test("download-tree reports remote cd failure even when local tar exits 2 on an empty stream", unix, (t) => {
  const { workdir, runHelper } = createSshFixture(t, {
    tarScript: `#!/bin/sh
set -eu
if [ "$(wc -c)" -eq 0 ]; then
  printf 'tar: This does not look like a tar archive\\n' >&2
  exit 2
fi
exit 0
`,
  });
  const missingRemote = join(workdir, "missing-remote-dir");
  const localDest = join(workdir, "dest");
  const result = runHelper([
    "download-tree",
    "--host",
    "fixture.invalid",
    "--remote-path",
    missingRemote,
    "--local-path",
    localDest,
  ]);
  assert.equal(result.status, 3, `${result.error?.message ?? ""}\n${result.stderr}`);
  assert.match(result.stderr, /This does not look like a tar archive/);
});
