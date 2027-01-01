#!/usr/bin/env python3
"""Terminal recording setup, process identity, and cleanup."""

from __future__ import annotations

import argparse
import io
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path
from typing import Any, Literal

from vfr_run import (
    read_json,
    run_path,
    skill_root,
    terminal_metadata_path,
    utc_now,
    write_json,
    write_stderr,
)


def atomic_write_text(path: Path, content: str) -> None:
    fd, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as temp_file:
            temp_file.write(content)
            temp_file.flush()
            os.fsync(temp_file.fileno())
        os.replace(temp_name, path)
    except BaseException:
        with suppress(OSError):
            os.unlink(temp_name)
        raise


def available_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def ensure_port_available(port: int) -> bool:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", port))
            return True
    except OSError:
        return False


def port_is_listening(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.2):
            return True
    except OSError:
        return False


def wait_for_port(
    port: int,
    timeout: float,
    proc: subprocess.Popen[bytes] | None = None,
    *,
    check_abort: Callable[[], None] | None = None,
) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if check_abort is not None:
            check_abort()
        if proc is not None and proc.poll() is not None:
            return False
        if port_is_listening(port):
            return True
        time.sleep(0.025)
    return False


def ps_binary() -> str | None:
    found = shutil.which("ps")
    if found:
        return found
    for candidate in ("/bin/ps", "/usr/bin/ps"):
        if Path(candidate).is_file():
            return candidate
    return None


def read_ps_field(
    pid: int, field: Literal["comm", "lstart", "args", "stat"]
) -> str | None:
    if pid <= 0:
        return None
    ps = ps_binary()
    if ps is None:
        return None
    # A start marker must compare equal even after a timezone or locale change.
    env = {**os.environ, "TZ": "UTC", "LC_ALL": "C"} if field == "lstart" else None
    try:
        result = subprocess.run(  # noqa: S603 -- resolved ps binary with integer pid and Literal field, no shell
            [ps, "-p", str(pid), "-o", f"{field}="],
            env=env,
            capture_output=True,
            check=False,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return (result.stdout.strip() or None) if result.returncode == 0 else None


def process_comm(pid: int) -> str | None:
    proc_comm = Path(f"/proc/{pid}/comm")
    try:
        comm = proc_comm.read_text(encoding="utf-8").strip()
    except OSError:
        comm = ""
    if comm:
        return Path(comm).name
    value = read_ps_field(pid, "comm")
    return Path(value).name if value is not None else None


def process_start_marker(pid: int) -> str | None:
    proc_stat = Path(f"/proc/{pid}/stat")
    try:
        stat_text = proc_stat.read_text(encoding="utf-8")
    except OSError:
        stat_text = ""
    if stat_text:
        closing = stat_text.rfind(")")
        if closing != -1:
            fields = stat_text[closing + 1 :].split()
            if len(fields) > 19:
                return f"proc:{fields[19]}"
    value = read_ps_field(pid, "lstart")
    return f"ps:{value}" if value is not None else None


def process_command_line(pid: int) -> str | None:
    proc_cmdline = Path(f"/proc/{pid}/cmdline")
    try:
        raw_cmdline = proc_cmdline.read_bytes()
    except OSError:
        raw_cmdline = b""
    if raw_cmdline:
        parts = [
            part.decode("utf-8", "replace") for part in raw_cmdline.split(b"\0") if part
        ]
        command_line = " ".join(parts)
        if command_line:
            return command_line
    return read_ps_field(pid, "args")


def looks_like_ttyd(pid: int) -> bool:
    comm = process_comm(pid)
    args = process_command_line(pid)
    if isinstance(comm, str) and Path(comm).name.lower() == "ttyd":
        return True
    if isinstance(args, str) and args:
        tokens = args.split()
        if tokens and Path(tokens[0]).name.lower() == "ttyd":
            return True
    return False


def process_exists(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def verify_terminal_identity(pid: int, metadata: dict[str, Any] | None) -> bool:
    if not process_exists(pid):
        return process_group_exists(pid)
    expected_lstart = (
        metadata.get("process_lstart") if isinstance(metadata, dict) else None
    )
    expected_comm = metadata.get("process_comm") if isinstance(metadata, dict) else None
    has_expected = False
    if isinstance(expected_lstart, str) and expected_lstart:
        has_expected = True
        current_lstart = process_start_marker(pid)
        if current_lstart is not None:
            return current_lstart == expected_lstart
    if process_is_zombie(pid):
        return process_group_exists(pid)
    if isinstance(expected_comm, str) and expected_comm:
        has_expected = True
        current_comm = process_comm(pid)
        if current_comm is not None:
            return current_comm == expected_comm
    if has_expected:
        return False
    return looks_like_ttyd(pid)


def process_group_exists(pid: int) -> bool:
    try:
        os.killpg(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def process_state(pid: int) -> str | None:
    proc_stat = Path(f"/proc/{pid}/stat")
    try:
        stat_text = proc_stat.read_text(encoding="utf-8")
    except OSError:
        stat_text = ""
    if stat_text:
        closing = stat_text.rfind(")")
        if closing != -1:
            fields = stat_text[closing + 1 :].split()
            if fields:
                return fields[0]
    value = read_ps_field(pid, "stat")
    return value.split()[0] if value is not None else None


def process_is_zombie(pid: int) -> bool:
    state = process_state(pid)
    return state is not None and state.upper().startswith("Z")


def stop_terminal_group(pid: int) -> bool:
    signalled = False
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(pid, sig)
            signalled = True
        except ProcessLookupError:
            pass
        except PermissionError:
            # macOS reports EPERM for a zombie group leader; only treat that as
            # stopped after a prior signal succeeded or ps confirms state Z.
            if signalled or process_is_zombie(pid):
                return True
            raise
        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline:
            # Reap our own leader without mistaking its exit for the group's.
            child_running = False
            with suppress(ChildProcessError):
                child_running = os.waitpid(pid, os.WNOHANG)[0] == 0
            try:
                os.killpg(pid, 0)
            except PermissionError:
                if signalled or process_is_zombie(pid):
                    return True
                raise
            except ProcessLookupError:
                if not child_running:
                    return True
                # The readiness timeout can expire before the child calls setsid.
                with suppress(ProcessLookupError):
                    os.kill(pid, sig)
            time.sleep(0.025)
    return False


class TerminalStartAborted(Exception):
    def __init__(self, signum: int) -> None:
        super().__init__(f"interrupted by signal {signum}")
        self.signum = signum


def command_terminal_start(args: argparse.Namespace) -> int:
    command = list(args.command)
    if command and command[0] == "--":
        command = command[1:]
    if not command:
        write_stderr("error: terminal-start requires a command after --")
        return 2
    run = run_path(args.run)
    if run.exists() and not run.is_dir():
        write_stderr(f"error: run path is not a directory: {run}")
        return 2
    cwd = Path(args.cwd).expanduser().resolve()
    if not cwd.exists() or not cwd.is_dir():
        write_stderr(f"error: cwd is not a directory: {cwd}")
        return 2
    port = int(args.port) if args.port is not None else None
    if port is not None and not 1 <= port <= 65535:
        write_stderr(f"error: port must be between 1 and 65535: {port}")
        return 2
    if shutil.which("ttyd") is None:
        write_stderr(
            "error: ttyd not found; use brew install ttyd, your Linux package manager, "
            "or an upstream release (https://github.com/tsl0922/ttyd/releases)"
        )
        return 2
    if port is None:
        port = available_port()
    if not ensure_port_available(port):
        write_stderr(f"error: port is not available on 127.0.0.1: {port}")
        return 2
    try:
        (run / "logs").mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        write_stderr(f"error: cannot prepare run directory {run}: {exc}")
        return 2
    log_path = run / "logs" / "ttyd.log"
    url = f"http://127.0.0.1:{port}/"
    ttyd_args = [
        "ttyd",
        "-i",
        "127.0.0.1",
        "-p",
        str(port),
        "-W",
        "-O",
        "-m",
        str(args.max_clients),
        "-q",
        "-t",
        f"fontSize={args.font_size}",
        "-t",
        "cursorBlink=false",
        "-t",
        f"scrollback={args.scrollback}",
        "-t",
        f"theme={args.theme}",
        "-w",
        str(cwd),
        "env",
        "TERM=xterm-256color",
        "COLORTERM=truecolor",
        *command,
    ]
    previous_handlers: dict[int, Any] = {}
    abort_signal: int | None = None
    publishing = False
    proc: subprocess.Popen[bytes] | None = None
    metadata: dict[str, Any] = {}
    stop_error: str | None = None
    early_exit: int | None = None

    def handle_abort(signum: int, _frame: Any) -> None:
        nonlocal abort_signal
        # Exceptions raised in weakref callbacks do not propagate.
        if abort_signal is None:
            abort_signal = signum
            # A blocked stdout write is restarted unless the handler raises.
            # The recorded signal remains authoritative if an exception is ignored.
            if publishing:
                raise TerminalStartAborted(signum)

    def check_abort() -> None:
        if abort_signal is not None:
            raise TerminalStartAborted(abort_signal)

    def stop_child() -> None:
        nonlocal stop_error
        if proc is None or metadata.get("stopped"):
            return
        metadata["ready"] = False
        try:
            metadata["stopped"] = stop_terminal_group(proc.pid)
        except PermissionError as exc:
            metadata["stopped"] = False
            stop_error = f"cannot stop terminal pid {proc.pid}: {exc}"
        if metadata["stopped"]:
            with suppress(subprocess.TimeoutExpired, ChildProcessError):
                proc.wait(timeout=0.5)
            metadata["stopped_utc"] = utc_now()

    def write_terminal_state() -> None:
        atomic_write_text(terminal_metadata_path(run), json.dumps(metadata, indent=2))

    def publish_terminal_state() -> None:
        nonlocal publishing
        stdout = sys.stdout
        text = json.dumps(metadata, indent=2) + "\n"
        raw = None
        if type(stdout) is io.TextIOWrapper:
            with suppress(io.UnsupportedOperation):
                fd = stdout.fileno()
                encoding = stdout.encoding or "utf-8"
                errors = stdout.errors or "strict"
                raw = fd, memoryview(text.encode(encoding, errors))
        try:
            publishing = True
            check_abort()
            if raw is None:
                stdout.write(text)
                check_abort()
                stdout.flush()
            else:
                # Do not leave a partial report buffered for CPython to flush on exit.
                stdout.flush()
                fd, pending = raw
                while pending:
                    check_abort()
                    pending = pending[os.write(fd, pending) :]
        finally:
            publishing = False

    def abort_start(exc: TerminalStartAborted) -> int:
        metadata["aborted"] = True
        stop_child()
        write_terminal_state()
        detail = (
            "ttyd stopped"
            if metadata["stopped"]
            else stop_error or "ttyd may still be running"
        )
        write_stderr(f"error: terminal-start {exc}; {detail}")
        return 128 + exc.signum

    try:
        for sig in (signal.SIGINT, signal.SIGTERM):
            with suppress(ValueError, OSError):
                previous_handlers[sig] = signal.signal(sig, handle_abort)

        try:
            with log_path.open("ab") as log_file:
                proc = subprocess.Popen(  # noqa: S603 -- fixed ttyd binary with user-requested command list argv, no shell
                    ttyd_args,
                    stdout=log_file,
                    stderr=log_file,
                    start_new_session=True,
                )
        except OSError as exc:
            write_stderr(f"error: failed to start ttyd: {exc}")
            return 2
        pid = proc.pid
        metadata = {
            "mode": "direct-ttyd",
            "started_utc": utc_now(),
            "pid": pid,
            "url": url,
            "port": port,
            "cwd": str(cwd),
            "command": command,
            "log": str(log_path),
            "fontSize": args.font_size,
            "scrollback": args.scrollback,
            "maxClients": args.max_clients,
            "term": "xterm-256color",
            "colorterm": "truecolor",
            "ready": False,
            "readyTimeoutSeconds": args.ready_timeout,
            "renderCheckRequired": True,
            "notes": [
                "Use agent_browser to open the URL, set the viewport, then take and inspect frames/render-check.png before recording.",
                "If render-check shows duplicated panes, crushed spacing, missing colors, or a reconnect page, run terminal-stop and fix setup before capture.",
            ],
        }
        check_abort()
        atomic_write_text(run / "ttyd.pid", f"{pid}\n")
        check_abort()
        start_marker = process_start_marker(pid)
        if start_marker is not None:
            metadata["process_lstart"] = start_marker
        write_terminal_state()
        metadata["ready"] = wait_for_port(
            port, args.ready_timeout, proc, check_abort=check_abort
        )
        check_abort()
        if metadata["ready"]:
            comm = process_comm(pid)
            if comm is not None:
                metadata["process_comm"] = comm
        else:
            early_exit = proc.poll()
            stop_child()
        check_abort()
        write_terminal_state()
        check_abort()
        try:
            publish_terminal_state()
        except BrokenPipeError:
            stop_child()
            write_terminal_state()
            check_abort()
            write_stderr(
                "error: terminal-start could not publish its report: stdout pipe closed"
            )
            if stop_error is not None:
                write_stderr(f"error: {stop_error}")
            return 2
        check_abort()
    except TerminalStartAborted as exc:
        return abort_start(exc)
    except BaseException:
        stop_child()
        if "pid" in metadata:
            write_terminal_state()
        if stop_error is not None:
            write_stderr(f"error: {stop_error}")
        raise
    finally:
        for sig, handler in previous_handlers.items():
            with suppress(ValueError, OSError):
                signal.signal(sig, handler)

    if metadata["ready"] is not True:
        if early_exit is not None:
            write_stderr(
                f"error: ttyd exited early with status {early_exit} before listening on {url}; see {log_path}"
            )
        else:
            write_stderr(
                f"error: ttyd did not listen on {url} within {args.ready_timeout}s; see {log_path}"
            )
        if stop_error is not None:
            write_stderr(f"error: {stop_error}")
        return 2
    return 0


def command_terminal_stop(args: argparse.Namespace) -> int:
    run = run_path(args.run)
    data = read_json(terminal_metadata_path(run), follow_agent_browser_artifact=False)
    pid = None
    if isinstance(data, dict) and isinstance(data.get("pid"), int):
        pid = int(data["pid"])
        if data.get("stopped") is True:
            result = {
                "run": str(run),
                "pid": pid,
                "alreadyStopped": True,
                "stopped": True,
            }
            write_json(result)
            return 0
    elif (run / "ttyd.pid").exists():
        try:
            pid = int((run / "ttyd.pid").read_text(encoding="utf-8").strip())
        except ValueError:
            pid = None
    if not pid:
        write_stderr(f"error: no terminal pid found for {run}")
        return 2
    if not process_group_exists(pid):
        result = {
            "run": str(run),
            "pid": pid,
            "alreadyStopped": True,
            "stopped": True,
        }
        if isinstance(data, dict):
            data.update(result)
            data["stopped_utc"] = utc_now()
            atomic_write_text(terminal_metadata_path(run), json.dumps(data, indent=2))
        write_json(result)
        return 0
    if not verify_terminal_identity(pid, data if isinstance(data, dict) else None):
        write_stderr(
            f"error: pid {pid} does not match recorded terminal process identity"
        )
        return 2
    try:
        stopped = stop_terminal_group(pid)
    except PermissionError as exc:
        write_stderr(f"error: cannot stop terminal pid {pid}: {exc}")
        return 2
    result = {"run": str(run), "pid": pid, "stopped": stopped}
    if stopped:
        result["stopped_utc"] = utc_now()
    if isinstance(data, dict):
        data.update(result)
        atomic_write_text(terminal_metadata_path(run), json.dumps(data, indent=2))
    write_json(result)
    return 0 if stopped else 2


def command_terminal_capture_js(args: argparse.Namespace) -> int:
    script = skill_root() / "assets" / "terminal-capture.js"
    if not script.exists():
        write_stderr(f"error: terminal capture script not found: {script}")
        return 2
    sys.stdout.write(script.read_text(encoding="utf-8"))
    return 0
