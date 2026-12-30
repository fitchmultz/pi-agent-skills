#!/usr/bin/env python3
"""Video review artifacts, action correlation, and recorded signals."""

from __future__ import annotations

import json
import math
from bisect import bisect_left, bisect_right
from collections.abc import Iterable
from contextlib import suppress
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any


@dataclass
class Anomaly:
    id: str
    kind: str
    score: int
    time: float
    frame_no: int
    details: dict[str, Any]
    evidence: dict[str, str]


@dataclass
class Action:
    t: float
    wall: int
    kind: str
    target: str


@dataclass
class ActionIndex:
    times: list[float]
    actions: list[Action]


def ensure_dirs(out: Path) -> None:
    for name in ["keyframes", "diffs", "reports"]:
        (out / name).mkdir(parents=True, exist_ok=True)


def timestamp(seconds: float) -> str:
    seconds = max(0.0, seconds)
    h = int(seconds // 3600)
    m = int((seconds % 3600) // 60)
    s = seconds % 60
    return f"{h:02d}:{m:02d}:{s:06.3f}"


def slug_time(seconds: float) -> str:
    return f"{int(seconds * 1000):09d}ms"


def load_actions(path: Path | None) -> list[Action]:
    if path is None or not path.exists():
        return []
    raw: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(row, dict) and isinstance(row.get("wall"), int):
            raw.append(row)
    if not raw:
        return []
    sync = next((row for row in raw if row.get("kind") == "sync"), None)
    if sync is None:
        sync = next(
            (row for row in raw if row.get("kind") == "start_recording"), raw[0]
        )
    sync_wall = int(sync["wall"])
    sync_video_t = 0.0
    video_t_value = sync.get("video_t")
    if isinstance(video_t_value, (int, float)) and not isinstance(video_t_value, bool):
        candidate = float(video_t_value)
        if math.isfinite(candidate) and candidate > 0:
            sync_video_t = candidate
    actions: list[Action] = []
    for row in raw:
        kind = str(row.get("kind") or "action")
        if kind == "sync":
            continue
        wall = int(row["wall"])
        actions.append(
            Action(
                t=max(0.0, sync_video_t + (wall - sync_wall) / 1000.0),
                wall=wall,
                kind=kind,
                target=str(row.get("target") or row.get("text") or ""),
            )
        )
    return actions


def index_actions(actions: list[Action]) -> ActionIndex:
    ordered = sorted(actions, key=lambda action: action.t)
    return ActionIndex([action.t for action in ordered], ordered)


def nearest_action(
    actions: list[Action] | ActionIndex, t: float
) -> dict[str, Any] | None:
    index = actions if isinstance(actions, ActionIndex) else index_actions(actions)
    position = bisect_right(index.times, t) - 1
    if position < 0:
        return None
    nearest_t = index.times[position]
    action = index.actions[bisect_left(index.times, nearest_t)]
    return {
        "t": action.t,
        "kind": action.kind,
        "target": action.target,
        "seconds_before": t - action.t,
    }


def write_ndjson(path: Path, rows: Iterable[dict[str, Any]]) -> None:
    with path.open("w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")


def rel(path: str, root: Path) -> str:
    try:
        return str(Path(path).resolve().relative_to(root.resolve()))
    except (OSError, ValueError):
        return path


def read_json_following_agent_browser_artifact(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError, RecursionError):
        return None
    if isinstance(data, dict):
        full_output = data.get("fullOutputPath")
        if not isinstance(full_output, str):
            nested = data.get("data")
            if isinstance(nested, dict):
                full_output = nested.get("fullOutputPath")
        if isinstance(full_output, str):
            nested_path = Path(full_output).expanduser()
            if nested_path.exists() and nested_path.resolve() != path.resolve():
                with suppress(OSError, ValueError, UnicodeDecodeError, RecursionError):
                    nested_data = json.loads(nested_path.read_text(encoding="utf-8"))
                    if isinstance(nested_data, dict):
                        return nested_data
    return data if isinstance(data, dict) else None


def summarize_run_signals(out: Path) -> dict[str, Any]:
    console_paths = sorted((out / "logs").glob("console*.json"))
    error_paths = sorted((out / "logs").glob("errors*.txt"))
    console_summary: dict[str, Any] = {
        "messages": 0,
        "errors": 0,
        "warnings": 0,
        "qa_events": {},
        "found": False,
    }
    if console_paths:
        with suppress(OSError, ValueError, UnicodeDecodeError, RecursionError):
            data = read_json_following_agent_browser_artifact(console_paths[-1])
            messages = data.get("messages", []) if isinstance(data, dict) else []
            if isinstance(messages, list):
                console_summary["found"] = True
                console_summary["messages"] = len(messages)
                for message in messages:
                    if not isinstance(message, dict):
                        continue
                    mtype = str(message.get("type") or "")
                    text = str(message.get("text") or "")
                    if mtype == "error":
                        console_summary["errors"] += 1
                    if mtype == "warning":
                        console_summary["warnings"] += 1
                    if text.startswith("__QA_EVENT__"):
                        with suppress(ValueError, AttributeError, RecursionError):
                            event = json.loads(text[len("__QA_EVENT__") :])
                            if isinstance(event, dict):
                                kind = str(event.get("kind") or "unknown")
                                console_summary["qa_events"][kind] = (
                                    console_summary["qa_events"].get(kind, 0) + 1
                                )

    page_errors_summary = {"found": bool(error_paths), "bytes": 0}
    if error_paths:
        with suppress(OSError):
            page_errors_summary["bytes"] = error_paths[-1].stat().st_size

    har_path = out / "network" / "network.har"
    har_summary: dict[str, Any] = {
        "found": har_path.exists(),
        "entries": 0,
        "statuses": {},
        "failed": 0,
    }
    if har_path.exists():
        with suppress(OSError, ValueError, UnicodeDecodeError, RecursionError):
            data = read_json_following_agent_browser_artifact(har_path)
            log = data.get("log") if isinstance(data, dict) else None
            entries = log.get("entries", []) if isinstance(log, dict) else []
            if isinstance(entries, list):
                har_summary["entries"] = len(entries)
                for entry in entries:
                    if not isinstance(entry, dict):
                        continue
                    response = (
                        entry.get("response")
                        if isinstance(entry.get("response"), dict)
                        else {}
                    )
                    status = response.get("status")
                    key = str(status)
                    har_summary["statuses"][key] = (
                        har_summary["statuses"].get(key, 0) + 1
                    )
                    if isinstance(status, int) and status >= 400:
                        har_summary["failed"] += 1

    warnings: list[str] = []
    if console_summary["errors"]:
        warnings.append(
            f"console contains {console_summary['errors']} error message(s)"
        )
    if har_summary["found"] and har_summary["entries"] == 0:
        warnings.append(
            "HAR has 0 entries; start HAR before navigation or before network-heavy actions"
        )
    if har_summary["failed"]:
        warnings.append(f"HAR contains {har_summary['failed']} failed request(s)")

    return {
        "console": console_summary,
        "page_errors": page_errors_summary,
        "har": har_summary,
        "warnings": warnings,
    }


def write_reports(
    out: Path,
    video: Path,
    meta: dict[str, Any],
    contact_sheets: list[str],
    anomalies: list[Anomaly],
    signals: dict[str, Any],
) -> None:
    rows = [asdict(a) for a in anomalies]
    write_ndjson(out / "anomalies.ndjson", rows)

    manifest = {
        "video": str(video),
        "summary": {
            "duration_seconds": meta.get("duration_seconds"),
            "fps": meta.get("fps"),
            "frame_count": meta.get("frame_count"),
            "initial_blank_samples_ignored": meta.get(
                "initial_blank_samples_ignored", 0
            ),
            "visual_anomalies": len(anomalies),
            "blank_frames": sum(1 for a in anomalies if "blank" in a.kind),
            "flickers": sum(1 for a in anomalies if a.kind == "flicker"),
            "major_changes": sum(1 for a in anomalies if a.kind == "major_change"),
        },
        "artifacts": {
            "contact_sheets": [rel(p, out) for p in contact_sheets],
            "anomalies": "anomalies.ndjson",
            "review": "reports/review.md",
        },
        "signals": signals,
        "top_findings": rows,
    }
    (out / "reports" / "manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8"
    )

    lines = [
        "# Visual Flight Recorder Review",
        "",
        f"Video: `{rel(str(video), out)}`",
        f"Duration: `{meta.get('duration_seconds', 0):.2f}s`",
        f"Sampled FPS: `{meta.get('sample_fps', 'unknown')}`",
        f"Initial blank samples ignored: `{meta.get('initial_blank_samples_ignored', 0)}`",
        "",
        "## Contact sheets",
        "",
    ]
    lines.extend(f"- `{rel(p, out)}`" for p in contact_sheets)
    lines += ["", "## Signal summary", ""]
    console = signals.get("console", {}) if isinstance(signals, dict) else {}
    page_errors = signals.get("page_errors", {}) if isinstance(signals, dict) else {}
    har = signals.get("har", {}) if isinstance(signals, dict) else {}
    signal_warnings = signals.get("warnings", []) if isinstance(signals, dict) else []
    lines += [
        f"- Console messages: `{console.get('messages', 0)}`",
        f"- Console errors: `{console.get('errors', 0)}`",
        f"- Console warnings: `{console.get('warnings', 0)}`",
        f"- QA telemetry event kinds: `{len(console.get('qa_events', {}) or {})}`",
        f"- Page error capture: `{'present' if page_errors.get('found') else 'missing'}`",
        f"- HAR entries: `{har.get('entries', 0)}`",
        f"- HAR failed requests: `{har.get('failed', 0)}`",
        "",
    ]
    if signal_warnings:
        lines += ["### Signal warnings", ""]
        lines += [f"- {warning}" for warning in signal_warnings]
        lines.append("")
    lines += [
        "## False-positive guidance",
        "",
        "Expected theme changes, viewport resizes, intentional scrolls, and route transitions can produce large visual diffs. Treat them as findings only when they also show blanking, flicker, lost input/focus, broken layout, unreadable transient states, console errors, or failed requests. Startup blank frames are suppressed when they occur before the first normal frame.",
        "",
        "## Top visual anomalies",
        "",
    ]
    if not anomalies:
        lines.append(
            "No high-confidence visual anomalies detected by the mechanical pass. Still inspect contact sheets for semantic UX issues."
        )
    for a in anomalies:
        ev = {k: rel(v, out) for k, v in a.evidence.items()}
        nearest = a.details.get("nearest_action")
        nearest_text = ""
        if isinstance(nearest, dict):
            nearest_text = f"Nearest action: `{nearest.get('kind')}` `{nearest.get('target')}` {float(nearest.get('seconds_before', 0)):.2f}s before\n"
        lines += [
            f"### {a.id}: {a.kind} at {timestamp(a.time)}",
            "",
            f"Score: `{a.score}`",
            f"Frame: `{a.frame_no}`",
            nearest_text,
            f"Details: `{json.dumps(a.details)}`",
            "",
            f"- Before: `{ev['before']}`",
            f"- During: `{ev['during']}`",
            f"- After: `{ev['after']}`",
            f"- Diff: `{ev['diff']}`",
            "",
            "Review note: first check whether the nearest action was an expected theme, resize, scroll, or route transition. Convert to a finding only if the frames or correlated signals show blanking, flicker, lost input/focus, broken layout, console errors, or failed requests.",
            "",
        ]
    (out / "reports" / "review.md").write_text(
        "\n".join(lines) + "\n", encoding="utf-8"
    )
