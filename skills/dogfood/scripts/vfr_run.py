#!/usr/bin/env python3
"""Run directories, recorded actions, and evidence bundle validation."""

from __future__ import annotations

import argparse
import json
import platform
import shutil
import sys
import time
from contextlib import suppress
from pathlib import Path
from typing import Any


def wall_ms() -> int:
    return int(time.time() * 1000)


def run_path(value: str) -> Path:
    return Path(value).expanduser().resolve()


def append_ndjson(path: Path, row: dict[str, Any]) -> None:
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")


def write_stderr(message: str) -> None:
    sys.stderr.write(f"{message}\n")


def write_json(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, indent=2) + "\n")


def require_run_dir(run: Path) -> bool:
    if run.is_dir():
        return True
    write_stderr(f"error: run directory not found: {run}")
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
    write_json(row)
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
    write_json(row)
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


def command_available(command: str) -> str:
    path = shutil.which(command)
    return path or "missing"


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
    write_json({"run": str(run), "meta": str(run / "meta.txt")})
    return 0


def terminal_metadata_path(run: Path) -> Path:
    return run / "terminal.json"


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
    write_json(result)
    return 0 if result["ok"] else 2
