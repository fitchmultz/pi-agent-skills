#!/usr/bin/env python3
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Small helpers for Visual Flight Recorder runs.

The helpers are intentionally browser-tool agnostic. They make the fragile parts
of VFR deterministic: action logging, sync markers, and bundle validation.
"""

from __future__ import annotations

import argparse
import json
import platform
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

# runpy.run_path does not add the script directory to the import path.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from vfr_run import (
    command_action,
    command_init,
    command_sync,
    command_validate,
    run_path,
    skill_root,
)
from vfr_terminal import (
    command_terminal_capture_js,
    command_terminal_start,
    command_terminal_stop,
)
from vfr_terminal import process_start_marker as process_start_marker
from vfr_terminal import wait_for_port as wait_for_port


class HelpFormatter(
    argparse.ArgumentDefaultsHelpFormatter, argparse.RawDescriptionHelpFormatter
):
    pass


def command_observer_js(args: argparse.Namespace) -> int:
    script = skill_root() / "assets" / "browser-observer.js"
    if not script.exists():
        print(f"error: observer script not found: {script}", file=sys.stderr)
        return 2
    sys.stdout.write(script.read_text(encoding="utf-8"))
    return 0


def ffmpeg_status() -> tuple[bool, str]:
    path = shutil.which("ffmpeg")
    if not path:
        return False, "missing"
    try:
        result = subprocess.run(  # noqa: S603 -- PATH-resolved ffmpeg with fixed flags and list argv, no shell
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

    add("python", sys.version_info >= (3, 12), platform.python_version())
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
        result = subprocess.run(  # noqa: S603 -- PATH-resolved ffmpeg with fixed filter args and list argv, no shell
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
