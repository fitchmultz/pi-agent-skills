#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# dependencies = []
# ///
"""Small helpers for Visual Flight Recorder runs.

The helpers are intentionally browser-tool agnostic. They make the fragile parts
of VFR deterministic: action logging, sync markers, and bundle validation.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import suppress
from pathlib import Path
from typing import Any


class HelpFormatter(
    argparse.ArgumentDefaultsHelpFormatter, argparse.RawDescriptionHelpFormatter
):
    pass


def wall_ms() -> int:
    return int(time.time() * 1000)


def run_path(value: str) -> Path:
    return Path(value).expanduser().resolve()


def append_ndjson(path: Path, row: dict[str, Any]) -> None:
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")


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


def require_run_dir(run: Path) -> bool:
    if run.is_dir():
        return True
    print(f"error: run directory not found: {run}", file=sys.stderr)
    return False


def command_action(args: argparse.Namespace) -> int:
    run = run_path(args.run)
    if not require_run_dir(run):
        return 2
    row: dict[str, Any] = {
        "wall": wall_ms(),
        "kind": args.kind,
        "target": args.target,
    }
    if args.note:
        row["note"] = args.note
    append_ndjson(run / "actions.ndjson", row)
    print(json.dumps(row, indent=2))
    return 0


def command_sync(args: argparse.Namespace) -> int:
    run = run_path(args.run)
    if not require_run_dir(run):
        return 2
    row: dict[str, Any] = {
        "wall": wall_ms(),
        "kind": "sync",
        "target": args.target,
        "video_t": args.video_t,
    }
    if args.url:
        row["url"] = args.url
    if args.viewport:
        row["viewport"] = args.viewport
    if args.performance_now is not None:
        row["performance_now"] = args.performance_now
    append_ndjson(run / "actions.ndjson", row)
    print(json.dumps(row, indent=2))
    return 0


def file_info(path: Path) -> dict[str, Any]:
    exists = path.exists()
    is_file = path.is_file()
    return {
        "path": str(path),
        "exists": exists,
        "is_file": is_file,
        "size_bytes": path.stat().st_size if is_file else 0,
    }


def read_json(path: Path, follow_agent_browser_artifact: bool = True) -> Any | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError, RecursionError):
        return None
    if follow_agent_browser_artifact and isinstance(data, dict):
        full_output = data.get("fullOutputPath")
        if not isinstance(full_output, str):
            nested = data.get("data")
            if isinstance(nested, dict):
                full_output = nested.get("fullOutputPath")
        if isinstance(full_output, str):
            nested_path = Path(full_output).expanduser()
            if nested_path.exists() and nested_path.resolve() != path.resolve():
                nested_data = read_json(
                    nested_path, follow_agent_browser_artifact=False
                )
                if nested_data is not None:
                    return nested_data
    return data


def count_ndjson(path: Path) -> int:
    if not path.exists():
        return 0
    return sum(
        1
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines()
        if line.strip()
    )


def summarize_console(path: Path) -> dict[str, Any]:
    summary: dict[str, Any] = {
        "exists": path.exists(),
        "messages": 0,
        "types": {},
        "qa_events": {},
        "errors": 0,
        "warnings": 0,
        "non_qa_preview": [],
    }
    data = read_json(path)
    if not isinstance(data, dict):
        return summary
    messages = data.get("messages")
    if not isinstance(messages, list):
        return summary
    summary["messages"] = len(messages)
    non_qa: list[dict[str, str]] = []
    for message in messages:
        if not isinstance(message, dict):
            continue
        mtype = str(message.get("type") or "unknown")
        summary["types"][mtype] = summary["types"].get(mtype, 0) + 1
        text = str(message.get("text") or "")
        if mtype == "error":
            summary["errors"] += 1
        if mtype == "warning":
            summary["warnings"] += 1
        if text.startswith("__QA_EVENT__"):
            with suppress(ValueError, AttributeError, RecursionError):
                event = json.loads(text[len("__QA_EVENT__") :])
                if isinstance(event, dict):
                    kind = str(event.get("kind") or "unknown")
                    summary["qa_events"][kind] = summary["qa_events"].get(kind, 0) + 1
        elif mtype != "debug" and len(non_qa) < 10:
            non_qa.append({"type": mtype, "text": text[:240]})
    summary["non_qa_preview"] = non_qa
    return summary


def summarize_har(path: Path) -> dict[str, Any]:
    summary: dict[str, Any] = {
        "exists": path.exists(),
        "entries": 0,
        "statuses": {},
        "failed": [],
    }
    data = read_json(path)
    if not isinstance(data, dict):
        return summary
    entries = (
        data.get("log", {}).get("entries", [])
        if isinstance(data.get("log"), dict)
        else []
    )
    if not isinstance(entries, list):
        return summary
    summary["entries"] = len(entries)
    failed: list[dict[str, Any]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        response = (
            entry.get("response") if isinstance(entry.get("response"), dict) else {}
        )
        request = entry.get("request") if isinstance(entry.get("request"), dict) else {}
        status = response.get("status")
        key = str(status)
        summary["statuses"][key] = summary["statuses"].get(key, 0) + 1
        if isinstance(status, int) and status >= 400 and len(failed) < 20:
            failed.append(
                {
                    "status": status,
                    "method": request.get("method"),
                    "url": request.get("url"),
                }
            )
    summary["failed"] = failed
    return summary


def skill_root() -> Path:
    return Path(__file__).resolve().parents[1]


def command_observer_js(args: argparse.Namespace) -> int:
    script = skill_root() / "assets" / "browser-observer.js"
    if not script.exists():
        print(f"error: observer script not found: {script}", file=sys.stderr)
        return 2
    sys.stdout.write(script.read_text(encoding="utf-8"))
    return 0


def command_available(command: str) -> str:
    path = shutil.which(command)
    return path or "missing"


def ffmpeg_status() -> tuple[bool, str]:
    path = shutil.which("ffmpeg")
    if not path:
        return False, "missing"
    try:
        result = subprocess.run(
            [path, "-hide_banner", "-h", "full"],
            capture_output=True,
            check=False,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, f"{path}: {exc}"
    if result.returncode:
        detail = (
            result.stderr.strip()
            or result.stdout.strip()
            or f"exit {result.returncode}"
        )
        return False, f"{path}: {detail[:240]}"
    if "-fps_mode" not in result.stdout:
        return False, f"{path}: missing required -fps_mode support (FFmpeg 5.1+)"
    return True, path


def command_doctor(args: argparse.Namespace) -> int:
    checks: list[dict[str, Any]] = []

    def add(name: str, ok: bool, detail: str = "") -> None:
        checks.append({"name": name, "ok": ok, "detail": detail})

    add("python", sys.version_info >= (3, 9), platform.python_version())
    ffmpeg_ok, ffmpeg_detail = ffmpeg_status()
    add("ffmpeg", ffmpeg_ok, ffmpeg_detail)
    try:
        if args.run_dir:
            probe_root = Path(args.run_dir).expanduser()
            probe_root.mkdir(parents=True, exist_ok=True)
        else:
            probe_root = Path.cwd() / ".dogfood"
            if not probe_root.exists():
                probe_root = Path.cwd()
        with tempfile.NamedTemporaryFile(dir=probe_root, delete=True) as f:
            f.write(b"ok")
        add("run-dir-writable", True, str(probe_root))
    except OSError as exc:
        add("run-dir-writable", False, str(exc))

    errors = [check for check in checks if not check["ok"]]
    result = {
        "ok": not errors,
        "errors": errors,
        "checks": checks,
        "installHint": "recording requires FFmpeg 5.1+ with -fps_mode support on the Pi process PATH; otherwise use inspected screenshots and report low motion confidence",
    }
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print("# VFR Doctor")
        print(f"\nStatus: `{'PASS' if result['ok'] else 'FAIL'}`\n")
        for check in checks:
            print(f"- {'✓' if check['ok'] else '✗'} {check['name']}: {check['detail']}")
        if result["errors"]:
            print(f"\nDependency hint: {result['installHint']}")
    return 0 if result["ok"] else 2


def utc_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def command_init(args: argparse.Namespace) -> int:
    run = run_path(args.run)
    for name in ["logs", "frames", "reports"]:
        (run / name).mkdir(parents=True, exist_ok=True)
    meta_lines = [
        f"run_id={run.name}",
        f"started_utc={utc_now()}",
        f"repo={Path.cwd()}",
        f"target_url={args.target_url or ''}",
        f"session={args.session or ''}",
        f"viewport={args.viewport or ''}",
        f"skill_root={skill_root()}",
        f"python={platform.python_version()}",
        f"uv={command_available('uv')}",
        f"ffmpeg={command_available('ffmpeg')}",
        f"ttyd={command_available('ttyd')}",
    ]
    (run / "meta.txt").write_text("\n".join(meta_lines) + "\n", encoding="utf-8")
    print(json.dumps({"run": str(run), "meta": str(run / "meta.txt")}, indent=2))
    return 0


def command_contact_sheet(args: argparse.Namespace) -> int:
    run = run_path(args.run)
    video = run / "video.webm"
    if not video.is_file():
        print(f"error: video not found: {video}", file=sys.stderr)
        return 2
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        print("error: ffmpeg not found on PATH", file=sys.stderr)
        return 2
    reports = run / "reports"
    reports.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=reports) as stage:
        output = Path(stage) / "contact_ffmpeg_%03d.jpg"
        result = subprocess.run(
            [
                ffmpeg,
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                str(video),
                "-vf",
                "fps=2,scale=480:-1,tile=4x4:padding=4:margin=4:color=0xE879F9",
                "-fps_mode",
                "vfr",
                "-q:v",
                "3",
                str(output),
            ],
            capture_output=True,
            check=False,
            text=True,
        )
        if result.returncode:
            print(
                result.stderr.strip()
                or "error: ffmpeg contact-sheet generation failed",
                file=sys.stderr,
            )
            return 2
        sheets = sorted(Path(stage).glob("contact_ffmpeg_*.jpg"))
        if not sheets:
            print("error: ffmpeg produced no contact sheets", file=sys.stderr)
            return 2
        for old in reports.glob("contact_ffmpeg_*.jpg"):
            old.unlink()
        for sheet in sheets:
            sheet.replace(reports / sheet.name)
    print(
        json.dumps(
            {
                "video": str(video),
                "contactSheets": [str(reports / path.name) for path in sheets],
                "inspectWith": "read",
            },
            indent=2,
        )
    )
    return 0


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


def terminal_metadata_path(run: Path) -> Path:
    return run / "terminal.json"


def port_is_listening(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.2):
            return True
    except OSError:
        return False


def wait_for_port(
    port: int, timeout: float, proc: subprocess.Popen[bytes] | None = None
) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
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


def process_comm(pid: int) -> str | None:
    proc_comm = Path(f"/proc/{pid}/comm")
    try:
        comm = proc_comm.read_text(encoding="utf-8").strip()
    except OSError:
        comm = ""
    if comm:
        return Path(comm).name
    ps = ps_binary()
    if ps is None:
        return None
    try:
        result = subprocess.run(
            [ps, "-p", str(pid), "-o", "comm="],
            capture_output=True,
            check=False,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    value = result.stdout.strip()
    if result.returncode != 0 or not value:
        return None
    return Path(value).name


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
    ps = ps_binary()
    if ps is None:
        return None
    try:
        result = subprocess.run(
            [ps, "-p", str(pid), "-o", "lstart="],
            env={**os.environ, "TZ": "UTC", "LC_ALL": "C"},
            capture_output=True,
            check=False,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    value = result.stdout.strip()
    if result.returncode != 0 or not value:
        return None
    return f"ps:{value}"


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
    ps = ps_binary()
    if ps is None:
        return None
    try:
        result = subprocess.run(
            [ps, "-p", str(pid), "-o", "args="],
            capture_output=True,
            check=False,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    value = result.stdout.strip()
    if result.returncode != 0 or not value:
        return None
    return value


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
    ps = ps_binary()
    if ps is None:
        return None
    try:
        result = subprocess.run(
            [ps, "-p", str(pid), "-o", "stat="],
            capture_output=True,
            check=False,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    value = result.stdout.strip()
    if result.returncode != 0 or not value:
        return None
    return value.split()[0]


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
        print("error: terminal-start requires a command after --", file=sys.stderr)
        return 2
    run = run_path(args.run)
    if run.exists() and not run.is_dir():
        print(f"error: run path is not a directory: {run}", file=sys.stderr)
        return 2
    cwd = Path(args.cwd).expanduser().resolve()
    if not cwd.exists() or not cwd.is_dir():
        print(f"error: cwd is not a directory: {cwd}", file=sys.stderr)
        return 2
    port = int(args.port) if args.port is not None else None
    if port is not None and not 1 <= port <= 65535:
        print(f"error: port must be between 1 and 65535: {port}", file=sys.stderr)
        return 2
    if shutil.which("ttyd") is None:
        print(
            "error: ttyd not found; use brew install ttyd, your Linux package manager, "
            "or an upstream release (https://github.com/tsl0922/ttyd/releases)",
            file=sys.stderr,
        )
        return 2
    if port is None:
        port = available_port()
    if not ensure_port_available(port):
        print(f"error: port is not available on 127.0.0.1: {port}", file=sys.stderr)
        return 2
    try:
        (run / "logs").mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        print(f"error: cannot prepare run directory {run}: {exc}", file=sys.stderr)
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
    proc: subprocess.Popen[bytes] | None = None
    metadata: dict[str, Any] = {}
    stop_error: str | None = None
    early_exit: int | None = None

    def handle_abort(signum: int, _frame: Any) -> None:
        nonlocal abort_signal
        if abort_signal is not None:
            return
        abort_signal = signum
        # Defer interruption until we have the child handle and its cleanup metadata.
        if metadata:
            raise TerminalStartAborted(signum)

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

    try:
        for sig in (signal.SIGINT, signal.SIGTERM):
            with suppress(ValueError, OSError):
                previous_handlers[sig] = signal.signal(sig, handle_abort)

        try:
            with log_path.open("ab") as log_file:
                proc = subprocess.Popen(
                    ttyd_args,
                    stdout=log_file,
                    stderr=log_file,
                    start_new_session=True,
                )
        except OSError as exc:
            print(f"error: failed to start ttyd: {exc}", file=sys.stderr)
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
        if abort_signal is not None:
            raise TerminalStartAborted(abort_signal)
        atomic_write_text(run / "ttyd.pid", f"{pid}\n")
        start_marker = process_start_marker(pid)
        if start_marker is not None:
            metadata["process_lstart"] = start_marker
        write_terminal_state()
        metadata["ready"] = wait_for_port(port, args.ready_timeout, proc)
        if metadata["ready"]:
            comm = process_comm(pid)
            if comm is not None:
                metadata["process_comm"] = comm
        else:
            early_exit = proc.poll()
            stop_child()
        write_terminal_state()
    except TerminalStartAborted as exc:
        metadata["aborted"] = True
        stop_child()
        write_terminal_state()
        detail = (
            "ttyd stopped"
            if metadata["stopped"]
            else stop_error or "ttyd may still be running"
        )
        print(f"error: terminal-start {exc}; {detail}", file=sys.stderr)
        return 128 + exc.signum
    except BaseException:
        stop_child()
        if "pid" in metadata:
            write_terminal_state()
        if stop_error is not None:
            print(f"error: {stop_error}", file=sys.stderr)
        raise
    finally:
        for sig, handler in previous_handlers.items():
            with suppress(ValueError, OSError):
                signal.signal(sig, handler)

    print(json.dumps(metadata, indent=2))
    if metadata["ready"] is not True:
        if early_exit is not None:
            print(
                f"error: ttyd exited early with status {early_exit} before listening on {url}; see {log_path}",
                file=sys.stderr,
            )
        else:
            print(
                f"error: ttyd did not listen on {url} within {args.ready_timeout}s; see {log_path}",
                file=sys.stderr,
            )
        if stop_error is not None:
            print(f"error: {stop_error}", file=sys.stderr)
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
            print(json.dumps(result, indent=2))
            return 0
    elif (run / "ttyd.pid").exists():
        try:
            pid = int((run / "ttyd.pid").read_text(encoding="utf-8").strip())
        except ValueError:
            pid = None
    if not pid:
        print(f"error: no terminal pid found for {run}", file=sys.stderr)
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
        print(json.dumps(result, indent=2))
        return 0
    if not verify_terminal_identity(pid, data if isinstance(data, dict) else None):
        print(
            f"error: pid {pid} does not match recorded terminal process identity",
            file=sys.stderr,
        )
        return 2
    try:
        stopped = stop_terminal_group(pid)
    except PermissionError as exc:
        print(f"error: cannot stop terminal pid {pid}: {exc}", file=sys.stderr)
        return 2
    result = {"run": str(run), "pid": pid, "stopped": stopped}
    if stopped:
        result["stopped_utc"] = utc_now()
    if isinstance(data, dict):
        data.update(result)
        atomic_write_text(terminal_metadata_path(run), json.dumps(data, indent=2))
    print(json.dumps(result, indent=2))
    return 0 if stopped else 2


def command_terminal_capture_js(args: argparse.Namespace) -> int:
    script = skill_root() / "assets" / "terminal-capture.js"
    if not script.exists():
        print(f"error: terminal capture script not found: {script}", file=sys.stderr)
        return 2
    sys.stdout.write(script.read_text(encoding="utf-8"))
    return 0


def unwrap_terminal_snapshot(snapshot_data: Any) -> Any:
    if not isinstance(snapshot_data, dict):
        return snapshot_data
    result = snapshot_data.get("result")
    if not isinstance(result, dict):
        nested_data = snapshot_data.get("data")
        if isinstance(nested_data, dict):
            result = nested_data.get("result")
    return result if isinstance(result, dict) else snapshot_data


def command_validate(args: argparse.Namespace) -> int:
    run = run_path(args.run)
    if not require_run_dir(run):
        return 2
    reports = run / "reports"
    terminal = (
        read_json(terminal_metadata_path(run), follow_agent_browser_artifact=False)
        if terminal_metadata_path(run).exists()
        else None
    )
    terminal_mode = isinstance(terminal, dict) and terminal.get("mode") == "direct-ttyd"
    required = {
        "meta": run / "meta.txt",
        "video": run / "video.webm",
        "render-check": run / "frames" / "render-check.png",
        "final": run / "frames" / "final.png",
    }
    files = {name: file_info(path) for name, path in required.items()}
    screenshots = sorted((run / "frames").glob("*.png")) + sorted(
        (run / "frames").glob("*.jpg")
    )
    terminal_state_snapshots = sorted((run / "logs").glob("terminal-state*.json"))
    contact_sheets = sorted(
        path
        for path in reports.glob("contact*.jpg")
        if path.is_file() and path.stat().st_size > 0
    )
    console_candidates = sorted((run / "logs").glob("console*.json"))
    console = (
        summarize_console(console_candidates[-1])
        if console_candidates
        else summarize_console(run / "logs" / "console.final.json")
    )
    har = summarize_har(run / "network" / "network.har")

    warnings: list[str] = []
    errors: list[str] = []
    issues: list[dict[str, str]] = []
    invalid_terminal_states: list[str] = []
    for snapshot in terminal_state_snapshots:
        snapshot_data = unwrap_terminal_snapshot(read_json(snapshot))
        if not isinstance(snapshot_data, dict) or snapshot_data.get("ok") is not True:
            detail = ""
            if isinstance(snapshot_data, dict) and snapshot_data.get("stale") is True:
                detail = " (stale reconnect buffer)"
            invalid_terminal_states.append(f"{snapshot.name}{detail}")
    for snapshot_error in invalid_terminal_states:
        message = f"terminal-state snapshot is not ok: {snapshot_error}"
        errors.append(message)
        issues.append({"severity": "fatal", "message": message})
    for name, info in files.items():
        if not info["exists"]:
            message = f"missing required artifact: {name} ({info['path']})"
            errors.append(message)
            issues.append({"severity": "fatal", "message": message})
        elif not info["is_file"] or info["size_bytes"] == 0:
            message = f"required artifact is not a nonempty regular file: {name} ({info['path']})"
            errors.append(message)
            issues.append({"severity": "fatal", "message": message})
        elif name == "video" and info["size_bytes"] < 1024:
            message = "video exists but is suspiciously small"
            errors.append(message)
            issues.append({"severity": "fatal", "message": message})
    warning_messages: list[str] = []
    action_count = count_ndjson(run / "actions.ndjson")
    if action_count == 0:
        warning_messages.append("actions.ndjson has no action markers")
    if not contact_sheets:
        message = "no nonempty regular contact sheets found in reports/"
        errors.append(message)
        issues.append({"severity": "fatal", "message": message})
    if console["errors"]:
        warning_messages.append(
            f"console contains {console['errors']} error message(s)"
        )
    if not terminal_mode and har["exists"] and har["entries"] == 0:
        warning_messages.append(
            "HAR has 0 entries; start HAR before navigation or before the network-heavy scenario"
        )
    if not terminal_mode and har.get("failed"):
        warning_messages.append(
            f"HAR contains {len(har['failed'])} failed request sample(s)"
        )
    for message in warning_messages:
        warnings.append(message)
        issues.append({"severity": "warning", "message": message})
    readiness = {
        "status": "ready" if not errors else "incomplete",
        "reason": "required artifacts are ready for agent visual inspection"
        if not errors
        else "required visual artifacts are missing or invalid",
    }

    result = {
        "run": str(run),
        "ok": not errors,
        "errors": errors,
        "warnings": warnings,
        "issues": issues,
        "files": files,
        "counts": {
            "actions": action_count,
            "screenshots": len(screenshots),
            "contact_sheets": len(contact_sheets),
            "terminal_state_snapshots": len(terminal_state_snapshots),
        },
        "evidence_readiness": readiness,
        "console": console,
        "har": har,
        "terminal": terminal if terminal_mode else None,
    }
    reports.mkdir(parents=True, exist_ok=True)
    (reports / "validation.json").write_text(
        json.dumps(result, indent=2), encoding="utf-8"
    )
    lines = [
        "# VFR Bundle Validation",
        "",
        f"Run: `{run}`",
        f"Mode: `{'terminal' if terminal_mode else 'browser'}`",
        "",
        f"Status: `{'PASS' if result['ok'] else 'FAIL'}`",
        "",
    ]
    if issues:
        lines += (
            ["## Issues", ""]
            + [f"- `{issue['severity']}`: {issue['message']}" for issue in issues]
            + [""]
        )
    lines += [
        "## Counts",
        "",
        f"- Actions: `{result['counts']['actions']}`",
        f"- Screenshots: `{result['counts']['screenshots']}`",
        f"- Contact sheets: `{result['counts']['contact_sheets']}`",
        f"- Terminal buffer snapshots: `{result['counts']['terminal_state_snapshots']}`",
        f"- Console errors: `{console['errors']}`",
        f"- HAR entries: `{har['entries']}`",
        "",
        "## Evidence Readiness",
        "",
        f"- Status: `{readiness['status']}`",
        f"- Reason: {readiness['reason']}",
        "- Motion confidence remains unrated until the agent opens and inspects the images.",
        "",
    ]
    (reports / "validation.md").write_text("\n".join(lines), encoding="utf-8")
    print(json.dumps(result, indent=2))
    return 0 if result["ok"] else 2


TERMINAL_START_DESCRIPTION = (
    "Launch a localhost ttyd terminal/TUI session with VFR-safe defaults"
)


def add_terminal_start_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("run", help="VFR run directory")
    parser.add_argument(
        "--cwd", default=".", help="Working directory for the terminal command"
    )
    parser.add_argument(
        "--port", type=int, help="Localhost port. Defaults to an available random port"
    )
    parser.add_argument("--font-size", type=int, default=14, help="xterm.js font size")
    parser.add_argument(
        "--scrollback", type=int, default=2000, help="xterm.js scrollback lines"
    )
    parser.add_argument(
        "--max-clients",
        type=int,
        default=3,
        help="ttyd max browser clients; >1 survives browser automation reconnects",
    )
    parser.add_argument(
        "--theme",
        default='{"background":"#050505","foreground":"#f8fafc"}',
        help="xterm.js JSON theme",
    )
    parser.add_argument(
        "--ready-timeout",
        type=float,
        default=5.0,
        help="Seconds to wait for ttyd to listen before failing",
    )


def parse_terminal_start_cli(
    argv: list[str], parser: argparse.ArgumentParser | None = None
) -> argparse.Namespace | None:
    separator = argv.index("--") if "--" in argv else None
    left = argv[:separator] if separator is not None else argv
    if separator is None and not any(arg in {"-h", "--help"} for arg in left):
        print(
            "error: terminal-start requires -- before the terminal command",
            file=sys.stderr,
        )
        return None
    if parser is None:
        _, parser = build_parsers()
    parsed = parser.parse_args(left)
    if separator is None:
        return None
    command = argv[separator + 1 :]
    if not command:
        print("error: terminal-start requires a command after --", file=sys.stderr)
        return None
    parsed.command = command
    return parsed


def build_parsers() -> tuple[argparse.ArgumentParser, argparse.ArgumentParser]:
    parser = argparse.ArgumentParser(
        description="Helpers for Visual Flight Recorder evidence bundles.",
        formatter_class=HelpFormatter,
        epilog=(
            "examples:\n"
            "  scripts/vfr.py doctor\n"
            "  scripts/vfr.py init RUN --target-url http://localhost:3000 --viewport 1440x1000\n"
            '  scripts/vfr.py terminal-start RUN --cwd . -- pi --no-session "check terminal redraw"\n'
            "  scripts/vfr.py sync RUN --url http://localhost:3000 --viewport 1440x1000\n"
            '  scripts/vfr.py action RUN click "Submit" --note "start checkout"\n'
            "  scripts/vfr.py contact-sheet RUN\n"
            "  scripts/vfr.py validate RUN\n"
            "  scripts/vfr.py terminal-capture-js  # pass output to native agent_browser eval stdin\n"
            "  scripts/vfr.py observer-js  # pass output to native agent_browser eval stdin\n\n"
            "exit codes: 0 success, 2 validation/doctor failure or missing observer asset"
        ),
    )
    sub = parser.add_subparsers(dest="command", required=True)

    doctor = sub.add_parser(
        "doctor", help="Check local VFR dependencies and writable output paths"
    )
    doctor.add_argument(
        "--run-dir", help="Directory to probe for write access. Defaults to .dogfood"
    )
    doctor.add_argument(
        "--json", action="store_true", help="Print machine-readable JSON"
    )
    doctor.set_defaults(func=command_doctor)

    init = sub.add_parser(
        "init",
        help="Create a VFR run directory with standard subdirectories and meta.txt",
    )
    init.add_argument("run", help="VFR run directory")
    init.add_argument("--target-url", help="Target URL under test")
    init.add_argument("--session", help="Browser session label")
    init.add_argument("--viewport", help="Viewport label, e.g. 1440x1000")
    init.set_defaults(func=command_init)

    contact_sheet = sub.add_parser(
        "contact-sheet",
        help="Create image-tool-readable contact sheets from RUN/video.webm with ffmpeg",
    )
    contact_sheet.add_argument("run", help="VFR run directory")
    contact_sheet.set_defaults(func=command_contact_sheet)

    terminal_start = sub.add_parser(
        "terminal-start",
        usage="%(prog)s RUN [options] -- COMMAND [ARG ...]",
        help=TERMINAL_START_DESCRIPTION,
        description=TERMINAL_START_DESCRIPTION,
        epilog="Everything after -- is passed untouched to the terminal command.",
        formatter_class=HelpFormatter,
    )
    add_terminal_start_arguments(terminal_start)
    terminal_start.set_defaults(func=command_terminal_start)

    terminal_stop = sub.add_parser(
        "terminal-stop", help="Stop a ttyd terminal session launched by terminal-start"
    )
    terminal_stop.add_argument("run", help="VFR run directory")
    terminal_stop.set_defaults(func=command_terminal_stop)

    terminal_capture = sub.add_parser(
        "terminal-capture-js",
        help="Print xterm.js terminal buffer capture JS for agent_browser eval --stdin",
    )
    terminal_capture.set_defaults(func=command_terminal_capture_js)

    action = sub.add_parser(
        "action", help="Append an action marker to RUN/actions.ndjson"
    )
    action.add_argument("run", help="VFR run directory")
    action.add_argument("kind", help="Action kind, e.g. click, type, scroll, resize")
    action.add_argument("target", help="Human-readable target")
    action.add_argument("--note", help="Optional note")
    action.set_defaults(func=command_action)

    sync = sub.add_parser(
        "sync", help="Append a recording sync marker to RUN/actions.ndjson"
    )
    sync.add_argument("run", help="VFR run directory")
    sync.add_argument("--target", default="recording-start", help="Sync target label")
    sync.add_argument(
        "--video-t", type=float, default=0.0, help="Video timestamp in seconds"
    )
    sync.add_argument("--url", help="Current URL")
    sync.add_argument("--viewport", help="Current viewport label or JSON")
    sync.add_argument(
        "--performance-now", type=float, help="Browser performance.now() if known"
    )
    sync.set_defaults(func=command_sync)

    validate = sub.add_parser(
        "validate", help="Validate a VFR run bundle and summarize telemetry"
    )
    validate.add_argument("run", help="VFR run directory")
    validate.set_defaults(func=command_validate)

    observer = sub.add_parser(
        "observer-js",
        help="Print browser-observer.js to stdout for agent_browser eval --stdin",
    )
    observer.set_defaults(func=command_observer_js)

    return parser, terminal_start


def build_parser() -> argparse.ArgumentParser:
    return build_parsers()[0]


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == "terminal-start":
        parsed = parse_terminal_start_cli(sys.argv[2:])
        if parsed is None:
            return 2
        return command_terminal_start(parsed)
    parser = build_parser()
    args = parser.parse_args()
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
