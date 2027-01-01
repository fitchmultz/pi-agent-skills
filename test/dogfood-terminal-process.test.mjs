import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { jsonObject, python, runVfr, vfr, workspace } from "./fixtures/dogfood.mjs";

const unix = { skip: process.platform === "win32" && "POSIX process groups and shell fixtures" };

/** @param {number} pid @param {NodeJS.Signals} signal */
function signalProcess(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw error;
    }
  }
}

/** @param {string} dir @param {string} contents */
function ttydFixture(dir, contents) {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "ttyd"), `#!/bin/sh\n${contents}\n`, { mode: 0o755 });
  return { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, DOGFOOD_PYTHON: python };
}

/** @param {readonly string[]} args @param {string} script @param {NodeJS.ProcessEnv} [env] */
function withPython(args, script, env = process.env) {
  const result = spawnSync(python, ["-B", "-c", script, vfr, ...args], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.error?.message ?? `${result.stderr}${result.stdout}`);
}

for (const { name, args, error } of [
  { name: "missing command separator", args: [], error: /requires -- before the terminal command/ },
  { name: "invalid port", args: ["--port", "0", "--", "sh"], error: /port must be between 1 and 65535/ },
  { name: "missing working directory", args: ["--cwd", "absent", "--", "sh"], error: /cwd is not a directory/ },
  { name: "run path is a file", args: ["--", "sh"], error: /run path is not a directory/ },
]) {
  await test(`terminal-start rejects ${name} before writing logs`, (t) => {
    const cwd = workspace(t);
    const run = join(cwd, "run");
    if (name === "run path is a file") {
      writeFileSync(run, "file");
    }
    const result = runVfr(["terminal-start", run, ...args], { encoding: "utf8", cwd });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, error);
    assert.doesNotMatch(result.stderr, /Traceback/);
    assert.equal(existsSync(join(run, "logs")), false);
  });
}

await test("terminal-start help describes the command separator", () => {
  const result = runVfr(["terminal-start", "--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /-- COMMAND \[ARG \.\.\.\]/);
});

await test(
  "terminal-start passes cwd and command arguments; terminal-stop owns the PID across time zones",
  unix,
  (t) => {
    const dir = workspace(t);
    const cwd = join(dir, "project with spaces");
    mkdirSync(cwd);
    // Run the passed command under ttyd's working-directory contract, then expose a real readiness socket.
    const env = ttydFixture(
      dir,
      `exec "$DOGFOOD_PYTHON" -B - "$@" <<'PY'
import socket, subprocess, sys, time
args = sys.argv[1:]
i = args.index("-w")
subprocess.run(args[i + 2:], cwd=args[i + 1], check=True)
with socket.socket() as server:
    server.bind((args[args.index("-i") + 1], int(args[args.index("-p") + 1])))
    server.listen()
    time.sleep(10)
PY`,
    );
    withPython(
      [dir, cwd],
      `
import json, os, runpy, signal, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
from pathlib import Path

script, run, cwd = sys.argv[1:]
os.environ["TZ"] = "UTC"
# Execute the public entry point with a parent that can reap its own ttyd child.
sys.argv = [script, "terminal-start", run, "--cwd", cwd, "--", sys.executable, "-c",
            "import os, sys; print(os.getcwd()); print(sys.argv[1]); print(os.environ['TERM'])", "--help"]
sys.path.insert(0, str(Path(script).parent))
with tempfile.TemporaryFile(mode="w+", encoding="utf-8", dir=run) as stdout:
    try:
        with redirect_stdout(stdout):
            runpy.run_path(script, run_name="__main__")
    except SystemExit as exc:
        assert exc.code == 0, exc.code
    stdout.seek(0)
    record = json.load(stdout)
pid = record["pid"]
with ThreadPoolExecutor() as pool:
    reaper = pool.submit(os.waitpid, pid, 0)
    try:
        assert record["ready"] is True and record["process_lstart"], record
        assert Path(run, "logs", "ttyd.log").read_text().splitlines() == [cwd, "--help", "xterm-256color"]
        stop = subprocess.run(
            [sys.executable, "-B", script, "terminal-stop", run],
            env={**os.environ, "TZ": "America/New_York"}, capture_output=True, text=True, timeout=5,
        )
        assert stop.returncode == 0, (stop.stdout, stop.stderr)
        assert json.loads(stop.stdout)["stopped"] is True
        assert os.waitstatus_to_exitcode(reaper.result(timeout=5)[1]) == -signal.SIGTERM
    finally:
        if not reaper.done():
            try:
                os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
`,
      env,
    );
  },
);

for (const cause of ["readiness timeout", "SIGTERM"]) {
  await test(`terminal-start reaps unready ttyd after ${cause}`, unix, async (t) => {
    const dir = workspace(t);
    const env = ttydFixture(dir, "trap '' TERM\nexec /bin/sleep 10");
    const useSignal = cause === "SIGTERM";
    const child = spawn(
      python,
      ["-B", vfr, "terminal-start", dir, "--ready-timeout", useSignal ? "10" : "0.5", "--", "sh"],
      { env },
    );
    const closed = once(child, "close");
    let stderr = "";
    child.stdout.resume();
    child.stderr.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
      stderr += chunk;
    });
    const metadata = join(dir, "terminal.json");
    const pidFile = join(dir, "ttyd.pid");
    const readPid = () => Number(readFileSync(pidFile, "utf8"));
    try {
      if (useSignal) {
        const deadline = performance.now() + 5000;
        while (!existsSync(metadata)) {
          assert.ok(
            child.exitCode === null && child.signalCode === null && performance.now() < deadline,
            stderr.length > 0 ? stderr : "cleanup metadata not written before readiness wait",
          );
          await delay(10);
        }
        assert.equal(jsonObject(readFileSync(metadata, "utf8"))["pid"], readPid());
        assert.equal(child.kill("SIGTERM"), true);
      }
      await closed;
      assert.equal(child.exitCode, useSignal ? 143 : 2, stderr);
      assert.match(stderr, useSignal ? /interrupted by signal/ : /ttyd did not listen/);
      const state = jsonObject(readFileSync(metadata, "utf8"));
      const pid = readPid();
      assert.equal(state["pid"], pid);
      assert.equal(state["ready"], false);
      assert.equal(state["stopped"], true);
      if (useSignal) {
        assert.equal(state["aborted"], true);
      }
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      await closed;
      if (existsSync(pidFile)) {
        const pid = readPid();
        if (pid > 0 && (!existsSync(metadata) || jsonObject(readFileSync(metadata, "utf8"))["stopped"] !== true)) {
          signalProcess(-pid, "SIGKILL");
        }
      }
    }
  });
}

const listeningTtyd = `exec "$DOGFOOD_PYTHON" -B - "$@" <<'PY'
import signal, socket, sys
with socket.socket() as server:
    server.bind(("127.0.0.1", int(sys.argv[sys.argv.index("-p") + 1])))
    server.listen()
    signal.alarm(10)
    signal.pause()
PY`;

for (const { name, trigger, signum } of [
  { name: "handles SIGTERM from a weakref during a readiness probe", trigger: "socket.getaddrinfo", signum: "SIGTERM" },
  { name: "handles SIGINT from a weakref during the ready-state write", trigger: "os.rename", signum: "SIGINT" },
  { name: "handles SIGINT during stdout publication", trigger: "stdout", signum: "SIGINT" },
  { name: "handles SIGINT while native stdout is blocked", trigger: "blocked", signum: "SIGINT" },
  { name: "reaps ttyd when buffered stdout is a closed pipe", trigger: "pipe", signum: "" },
]) {
  await test(`terminal-start ${name}`, unix, (t) => {
    const dir = workspace(t);
    withPython(
      [dir, trigger, signum],
      `
import io, json, os, runpy, signal, socket, sys, threading, weakref
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr, redirect_stdout, suppress
from pathlib import Path

script, run, trigger, signal_name = sys.argv[1:]
sys.path.insert(0, str(Path(script).parent))
pid_file = Path(run, "ttyd.pid")
metadata = Path(run, "terminal.json")
signum = getattr(signal, signal_name) if signal_name else None
delivered = []

class Target:
    pass

def interrupt(_ref):
    signal.raise_signal(signum)

def audit(event, args):
    if event != trigger:
        return
    if event == "socket.getaddrinfo":
        assert not delivered, "readiness probed again after cancellation"
    else:
        source, dest, *_ = args
        if delivered or dest != str(metadata) or not json.loads(Path(source).read_text())["ready"]:
            return
    pid = int(pid_file.read_text())
    assert os.getpgid(pid) == pid
    delivered.append(pid)
    target = Target()
    ref = weakref.ref(target, interrupt)
    del target
    assert ref() is None

class InterruptedStdout(io.StringIO):
    def write(self, text):
        assert not delivered
        delivered.append(json.loads(metadata.read_text())["pid"])
        signal.raise_signal(signum)
        return super().write(text)

sys.argv = [script, "terminal-start", run, "--ready-timeout", "5", "--", "sh"]
if trigger == "pipe":
    reader, writer = os.pipe()
    os.close(reader)
    stdout = os.fdopen(writer, "w")
elif trigger == "blocked":
    # A single read proves publication started, but cannot drain the large report.
    reader, writer = socket.socketpair()
    reader.settimeout(10)
    writer.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
    stdout = writer.makefile("w")
    writer.close()
    sys.argv.append("x" * 65536)
    main_thread = threading.get_ident()
    finished = threading.Event()

    def interrupt_blocked_write():
        with reader:
            assert reader.recv(1) == b"{"
            delivered.append(json.loads(metadata.read_text())["pid"])
            signal.pthread_kill(main_thread, signum)
            # Release a broken implementation's writer so this test cannot hang.
            assert finished.wait(10), "stdout stayed blocked after SIGINT"

    pool = ThreadPoolExecutor()
    interruption = pool.submit(interrupt_blocked_write)
else:
    stdout = InterruptedStdout() if trigger == "stdout" else io.StringIO()
stderr = io.StringIO()
handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGINT, signal.SIGTERM)}
sys.addaudithook(audit)
try:
    status = None
    with redirect_stdout(stdout), redirect_stderr(stderr):
        try:
            runpy.run_path(script, run_name="__main__")
        except SystemExit as exc:
            status = exc.code
        except KeyboardInterrupt:
            status = "KeyboardInterrupt"
    pid = int(pid_file.read_text())
    state = json.loads(metadata.read_text())
    assert status == (128 + signum if signum else 2), (status, state["ready"], stderr.getvalue())
    assert state["pid"] == pid and not state["ready"] and state["stopped"], state
    if signum:
        assert delivered == [pid] and state["aborted"], (delivered, state)
        assert f"interrupted by signal {signum}" in stderr.getvalue(), stderr.getvalue()
    else:
        stdout.flush()  # CPython's final flush must not rediscover the closed pipe.
        assert "stdout pipe closed" in stderr.getvalue(), stderr.getvalue()
    if trigger in ("socket.getaddrinfo", "os.rename"):
        assert not stdout.getvalue(), stdout.getvalue()
    assert "Exception ignored" not in stderr.getvalue(), stderr.getvalue()
    assert {sig: signal.getsignal(sig) for sig in handlers} == handlers
    for target_pid in (pid, -pid):
        try:
            os.kill(target_pid, 0)
        except ProcessLookupError:
            pass
        else:
            raise AssertionError(f"tty process or group still exists: {target_pid}")
finally:
    if trigger == "blocked":
        finished.set()
        pool.shutdown()
    # Reap only this fixture's own child if the CLI failed to do so.
    if pid_file.is_file():
        pid = int(pid_file.read_text())
        with suppress(ChildProcessError):
            if os.waitpid(pid, os.WNOHANG)[0] == 0:
                with suppress(ProcessLookupError):
                    os.killpg(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
    with suppress(BrokenPipeError):
        stdout.close()
    if trigger == "blocked":
        interruption.result()
`,
      ttydFixture(dir, trigger === "socket.getaddrinfo" ? "exec /bin/sleep 10" : listeningTtyd),
    );
  });
}

await test("terminal-start reports an exited ttyd instead of waiting for readiness", unix, (t) => {
  const dir = workspace(t);
  const result = runVfr(["terminal-start", dir, "--ready-timeout", "5", "--", "sh"], {
    encoding: "utf8",
    timeout: 3000,
    env: ttydFixture(dir, "exit 7"),
  });
  assert.equal(result.status, 2, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /ttyd exited early with status 7/);
});

for (const leaderAlreadyExited of [false, true]) {
  await test(
    `terminal-stop escalates with ${leaderAlreadyExited ? "an orphaned" : "a live"} process group`,
    unix,
    (t) => {
      withPython(
        [workspace(t), String(leaderAlreadyExited)],
        `
import json, os, signal, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

script, run, orphaned = sys.argv[1:]
with subprocess.Popen(["/bin/sleep", "10"], preexec_fn=os.setpgrp) as leader:
    def join_group():
        os.setpgid(0, leader.pid)
        signal.signal(signal.SIGTERM, signal.SIG_IGN)

    with subprocess.Popen(["/bin/sleep", "10"], preexec_fn=join_group) as member:
        if orphaned == "true":
            leader.terminate()
            assert leader.wait(timeout=5) == -signal.SIGTERM
            assert member.poll() is None
        metadata = Path(run, "terminal.json")
        metadata.write_text(json.dumps({"pid": leader.pid, "process_comm": "sleep"}))
        # Reap both as they exit so the CLI can observe an empty group even in containers.
        with ThreadPoolExecutor() as pool:
            reapers = [pool.submit(child.wait) for child in (leader, member)]
            try:
                stop = subprocess.run([sys.executable, "-B", script, "terminal-stop", run],
                                      capture_output=True, text=True, timeout=5)
                assert stop.returncode == 0, (stop.stdout, stop.stderr)
                assert [wait.result(timeout=5) for wait in reapers] == [-signal.SIGTERM, -signal.SIGKILL]
                assert json.loads(stop.stdout)["stopped"] is True
                assert json.loads(metadata.read_text())["stopped"] is True
            finally:
                for child in (leader, member):
                    child.kill()
`,
      );
    },
  );
}

for (const { name, metadata, stopped } of [
  { name: "a completed run with a reused PID", metadata: { stopped: true }, stopped: true },
  { name: "a legacy record without ttyd identity", metadata: {}, stopped: false },
  {
    name: "a mismatched start marker despite a matching executable",
    metadata: { process_comm: "sleep", process_lstart: "different-start" },
    stopped: false,
  },
]) {
  await test(`terminal-stop leaves the live process untouched: ${name}`, unix, async (t) => {
    const dir = workspace(t);
    const child = spawn("/bin/sleep", ["10"], { detached: true, stdio: "ignore" });
    const closed = once(child, "close");
    t.after(async () => {
      child.kill("SIGKILL");
      await closed;
    });
    assert.ok(child.pid !== undefined);
    writeFileSync(join(dir, "terminal.json"), JSON.stringify({ pid: child.pid, ...metadata }));
    const result = runVfr(["terminal-stop", dir]);
    assert.equal(result.status, stopped ? 0 : 2, result.stderr);
    if (stopped) {
      assert.equal(jsonObject(result.stdout)["alreadyStopped"], true);
    } else {
      assert.match(result.stderr, /does not match recorded terminal process identity/);
    }
    process.kill(child.pid, 0);
  });
}
