import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isRecord, parseJson } from "../test-support/source-files.mjs";

const skillDir = fileURLToPath(new URL("../skills/ssh-unix-ops/", import.meta.url));

await test(
  "SSH helper file workflows and refusals work through a local transport substitute",
  { skip: process.platform === "win32" },
  async (t) => {
    const transportDir = mkdtempSync(join(tmpdir(), "ssh-unix-ops-transport-"));
    const workdir = mkdtempSync(join(tmpdir(), "ssh-unix-ops-self-test-bundle-"));
    try {
      // Execute the actual remote payload locally; no SSH daemon, credentials, or network.
      writeFileSync(
        join(transportDir, "ssh"),
        `#!/bin/sh
set -eu
test "$#" -eq 5
test "$1" = "-o"
test "$2" = "BatchMode=yes"
test "$3" = "--"
test "$4" = "fixture.invalid"
exec /bin/sh -c "$5"
`,
        { mode: 0o755 },
      );
      const env = {
        ...process.env,
        PATH: `${transportDir}:${process.env["PATH"] ?? ""}`,
        HOME: transportDir,
        PYTHONIOENCODING: "utf-8",
      };
      const helper = join(skillDir, "scripts/ssh-unix-ops.py");
      /**
       * @param {string[]} args
       * @param {{ input?: string }} [options]
       */
      const runHelper = (args, options = {}) =>
        spawnSync("python3", [helper, ...args], {
          env,
          encoding: "utf8",
          timeout: 10_000,
          ...options,
        });
      await t.test("rejects a host that looks like an SSH option", () => {
        const result = runHelper(["exec", "--host=-V", "--command", "true"]);
        assert.equal(result.status, 2, result.stderr);
        assert.match(result.stderr, /Host must not start with '-'/);
      });
      await t.test("terminating the CLI reaps the running SSH transport", () => {
        const bin = join(transportDir, "interrupt");
        mkdirSync(bin);
        writeFileSync(
          join(bin, "ssh"),
          `#!/bin/sh
set -eu
echo $$ > "$HOME/transport.pid"
kill -TERM "$PPID"
exec sleep 10
`,
          { mode: 0o755 },
        );
        const result = spawnSync("python3", [helper, "doctor", "--host", "fixture.invalid"], {
          env: { ...env, PATH: `${bin}:${env.PATH}` },
          encoding: "utf8",
        });
        const pid = Number(readFileSync(join(transportDir, "transport.pid"), "utf8"));
        assert.ok(Number.isSafeInteger(pid) && pid > 0);
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        assert.equal(result.status, 143, result.stderr);
      });
      writeFileSync(join(transportDir, ".bash_profile"), "printf 'LOGIN_BANNER\\n'\n");
      await t.test("tree transfers are not corrupted by login-profile output", () => {
        const profile = spawnSync("bash", ["-lc", "true"], { env, encoding: "utf8" });
        assert.equal(profile.status, 0, profile.stderr);
        assert.match(profile.stdout, /LOGIN_BANNER/, "fixture must exercise an actual login profile");
        /** @type {readonly [string, readonly string[]][]} */
        const runs = [
          ["scripts/self-test.sh", ["--workdir", workdir]],
          ["tests/negative-tests.sh", []],
        ];
        for (const [script, args] of runs) {
          const result = spawnSync("bash", [join(skillDir, script), "--host", "fixture.invalid", ...args], {
            env,
            encoding: "utf8",
            timeout: 90_000,
          });
          assert.equal(
            result.status,
            0,
            `${script}\n${result.error?.message ?? ""}\n${result.stdout}\n${result.stderr}`,
          );
        }
      });
      await t.test("stdin diff honors the selected encoding rather than Python's locale", () => {
        const file = join(transportDir, "latin1.txt");
        const content = Buffer.from("café\n", "latin1");
        writeFileSync(file, content);
        const result = spawnSync(
          "python3",
          [
            join(skillDir, "scripts/ssh-unix-ops.py"),
            "diff",
            "--host",
            "fixture.invalid",
            "--remote-path",
            file,
            "--stdin",
            "--encoding",
            "latin-1",
          ],
          {
            env,
            input: content,
            encoding: "utf8",
            timeout: 10_000,
          },
        );
        assert.equal(result.status, 0, `${result.error?.message ?? ""}\n${result.stderr}`);
        assert.equal(result.stdout, "");
      });
      await t.test("bounded remote reads stream only the needed prefix while preserving splitlines semantics", () => {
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
    orig_read_text = pathlib.Path.read_text
    read_chars = 0
    read_text_calls = 0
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
    def counted_read_text(self, *args, **kwargs):
        global read_text_calls
        if self == large:
            read_text_calls += 1
        return orig_read_text(self, *args, **kwargs)
    pathlib.Path.open = counted_open
    pathlib.Path.read_text = counted_read_text
    try:
        sys.argv = ["-c", str(large), "utf-8", "1", "20", "0"]
        with contextlib.redirect_stdout(io.StringIO()) as out:
            exec(compile(payload, "<REMOTE_READ>", "exec"), {})
        assert out.getvalue() == ("x" * 127 + "\\n") * 20
        assert read_text_calls == 0, f"expected 0 read_text calls, got {read_text_calls}"
        assert read_chars <= 16384, f"expected bounded read <= 16384 chars, got {read_chars}"

        read_chars = 0
        sys.argv = ["-c", str(large), "utf-8", "1", "0", "0"]
        with contextlib.redirect_stdout(io.StringIO()) as out:
            exec(compile(payload, "<REMOTE_READ>", "exec"), {})
        assert out.getvalue() == ""
        assert read_chars == 0, f"expected 0 chars read for max_lines=0, got {read_chars}"
    finally:
        pathlib.Path.open = orig_open
        pathlib.Path.read_text = orig_read_text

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
            join(skillDir, "scripts/ssh-unix-ops.py"),
          ],
          { env, encoding: "utf8", timeout: 20_000 },
        );
        assert.equal(probe.status, 0, `${probe.error?.message ?? ""}\n${probe.stdout}\n${probe.stderr}`);
      });
      await t.test("CRLF and CR line endings are preserved through write, read, replace, and diff", () => {
        const dir = mkdtempSync(join(workdir, "crlf-"));
        const file = join(dir, "app.conf");
        const content = "port=80\r\nmode=dev\r\n";
        let result = runHelper(["write", "--host", "fixture.invalid", "--path", file], {
          input: content,
        });
        assert.equal(result.status, 0, result.stderr);
        result = runHelper(["read", "--host", "fixture.invalid", "--path", file]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, content);
        result = runHelper(["replace", "--host", "fixture.invalid", "--path", file], {
          input: JSON.stringify({ edits: [{ old: "port=80\r\n", new: "port=8080\r\n" }] }),
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(file, "utf8"), "port=8080\r\nmode=dev\r\n");

        const crFile = join(dir, "cr.conf");
        writeFileSync(crFile, "a\rb\r");
        result = runHelper(["replace", "--host", "fixture.invalid", "--path", crFile], {
          input: JSON.stringify({ edits: [{ old: "a\r", new: "x\r" }] }),
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(crFile, "utf8"), "x\rb\r");

        const remoteDiff = join(dir, "remote-diff.conf");
        writeFileSync(remoteDiff, "port=80\r\nmode=dev\r\n");
        const localDiff = join(dir, "local-diff.conf");
        writeFileSync(localDiff, "port=80\r\nmode=dev\r\n");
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
          input: "port=80\r\nmode=dev\r\n",
        });
        assert.equal(stdinResult.status, 0, stdinResult.stderr);
      });
      await t.test("download --verify-sha256 leaves the destination untouched on mismatch", () => {
        const dir = mkdtempSync(join(workdir, "download-verify-"));
        const binDir = join(dir, "bin");
        mkdirSync(binDir);
        writeFileSync(
          join(binDir, "ssh"),
          `#!/bin/sh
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
          { mode: 0o755 },
        );
        const source = join(dir, "remote.bin");
        writeFileSync(source, "original-content");
        const destDir = join(dir, "dest");
        mkdirSync(destDir);
        const destination = join(destDir, "artifact.bin");
        writeFileSync(destination, "keep-me");
        const mismatchEnv = { ...env, PATH: `${binDir}:${env.PATH}` };
        /** @param {string} localPath */
        const downloadArgs = (localPath) => [
          helper,
          "download",
          "--host",
          "fixture.invalid",
          "--remote-path",
          source,
          "--local-path",
          localPath,
          "--verify-sha256",
        ];
        const result = spawnSync("python3", downloadArgs(destination), {
          env: mismatchEnv,
          encoding: "utf8",
          timeout: 10_000,
        });
        assert.equal(result.status, 3, result.stderr);
        assert.match(result.stderr, /sha256 mismatch after download/);
        assert.equal(readFileSync(destination, "utf8"), "keep-me");
        assert.deepEqual(readdirSync(destDir), ["artifact.bin"]);

        const absentDestination = join(destDir, "absent.bin");
        const absentResult = spawnSync("python3", downloadArgs(absentDestination), {
          env: mismatchEnv,
          encoding: "utf8",
          timeout: 10_000,
        });
        assert.equal(absentResult.status, 3, absentResult.stderr);
        assert.equal(existsSync(absentDestination), false);
        assert.deepEqual(readdirSync(destDir), ["artifact.bin"]);
      });
      await t.test("out-of-range octal modes are rejected before touching the remote path", () => {
        const dir = mkdtempSync(join(workdir, "mode-"));
        for (const mode of ["-1", "777777"]) {
          const target = join(dir, "created.txt");
          const result = runHelper(["write", "--host", "fixture.invalid", "--path", target, "--mode", mode], {
            input: "data\n",
          });
          assert.equal(result.status, 2, `${mode}\n${result.stderr}`);
          assert.match(result.stderr, /invalid file mode/);
          assert.equal(existsSync(target), false);
        }
      });
      await t.test("unified diff separates lines when either side lacks a trailing newline", () => {
        const dir = mkdtempSync(join(workdir, "diff-eof-"));
        /** @type {readonly (readonly [string, string])[]} */
        const cases = [
          ["port=80", "port=81"],
          ["port=80", "port=80\n"],
        ];
        for (const [index, [remoteContent, localContent]] of cases.entries()) {
          const remoteFile = join(dir, `remote-${index}.conf`);
          writeFileSync(remoteFile, remoteContent);
          const result = runHelper(["diff", "--host", "fixture.invalid", "--remote-path", remoteFile, "--stdin"], {
            input: localContent,
          });
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stdout, /-port=80\n/);
          assert.doesNotMatch(result.stdout, /-port=80\+/);
        }
      });
      await t.test("doctor --json honors whitespace-separated BatchMode ssh options", () => {
        const dir = mkdtempSync(join(workdir, "batchmode-"));
        writeFileSync(
          join(dir, "ssh"),
          `#!/bin/sh
set -eu
test "$#" -eq 5
test "$1" = "-o"
case "$2" in
  "BatchMode no"|"BatchMode=no") ;;
  *) exit 97 ;;
esac
test "$3" = "--"
test "$4" = "fixture.invalid"
exec /bin/sh -c "$5"
`,
          { mode: 0o755 },
        );
        const batchEnv = { ...env, PATH: `${dir}:${env.PATH}` };
        for (const option of ["BatchMode no", "BatchMode=no"]) {
          const result = spawnSync(
            "python3",
            [helper, "doctor", "--host", "fixture.invalid", "--json", "--ssh-option", option],
            { env: batchEnv, encoding: "utf8", timeout: 10_000 },
          );
          assert.equal(result.status, 0, `${option}\n${result.stderr}`);
          const payload = parseJson(result.stdout);
          assert.ok(isRecord(payload), result.stdout);
          assert.equal(payload["noninteractive"], false);
          assert.deepEqual(payload["sshOptions"], [option]);
        }
      });
      await t.test("download-tree reports remote cd failure even when local tar exits 2 on empty stream", () => {
        const dir = mkdtempSync(join(workdir, "download-tree-gnu-tar-"));
        const binDir = join(dir, "bin");
        mkdirSync(binDir);
        writeFileSync(
          join(binDir, "tar"),
          `#!/bin/sh
set -eu
if [ "$(wc -c)" -eq 0 ]; then
  printf 'tar: This does not look like a tar archive\\n' >&2
  exit 2
fi
exit 0
`,
          { mode: 0o755 },
        );
        const missingRemote = join(dir, "missing-remote-dir");
        const localDest = join(dir, "dest");
        const gnuTarEnv = { ...env, PATH: `${binDir}:${env.PATH}` };
        const result = spawnSync(
          "python3",
          [
            helper,
            "download-tree",
            "--host",
            "fixture.invalid",
            "--remote-path",
            missingRemote,
            "--local-path",
            localDest,
          ],
          { env: gnuTarEnv, encoding: "utf8", timeout: 10_000 },
        );
        assert.equal(result.status, 3, `${result.error?.message ?? ""}\n${result.stderr}`);
        assert.match(result.stderr, /This does not look like a tar archive/);
      });
    } finally {
      rmSync(workdir, { recursive: true, force: true });
      rmSync(transportDir, { recursive: true, force: true });
    }
  },
);
