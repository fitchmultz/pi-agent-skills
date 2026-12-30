#!/usr/bin/env python3
# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "opencv-python-headless>=4.10",
#   "numpy>=2",
#   "pillow>=10",
# ]
# ///
"""Analyze a browser recording for transient visual anomalies.

Creates contact sheets, anomaly triptychs, diff heatmaps, anomalies.ndjson,
reports/manifest.json, and reports/review.md.
"""

from __future__ import annotations

import argparse
import json
import math
import shutil
import subprocess
import sys
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING, Any

# runpy.run_path does not add the script directory to the import path.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from analyze_video_report import (
    Action,
    Anomaly,
    ensure_dirs,
    index_actions,
    load_actions,
    nearest_action,
    slug_time,
    summarize_run_signals,
    timestamp,
    write_reports,
)

if TYPE_CHECKING:
    import numpy as np


class HelpFormatter(
    argparse.ArgumentDefaultsHelpFormatter, argparse.RawDescriptionHelpFormatter
):
    pass


cv2: Any = None
Image: Any = None
ImageDraw: Any = None
ImageFont: Any = None


def load_dependencies() -> int:
    """Import heavy CV dependencies after argparse can handle --help."""
    global cv2, Image, ImageDraw, ImageFont
    try:
        import cv2 as cv2_module
    except (ImportError, OSError) as exc:  # pragma: no cover
        print(f"error: OpenCV import failed: {exc}", file=sys.stderr)
        print(
            "run with: uv run --script scripts/analyze-video.py --video RUN/video.webm --out-dir RUN",
            file=sys.stderr,
        )
        return 4
    try:
        from PIL import Image as Image_module
        from PIL import ImageDraw as ImageDraw_module
        from PIL import ImageFont as ImageFont_module
    except (ImportError, OSError) as exc:  # pragma: no cover
        print(f"error: Pillow import failed: {exc}", file=sys.stderr)
        print(
            "run with: uv run --script scripts/analyze-video.py --video RUN/video.webm --out-dir RUN",
            file=sys.stderr,
        )
        return 4
    cv2 = cv2_module
    Image = Image_module
    ImageDraw = ImageDraw_module
    ImageFont = ImageFont_module
    return 0


@dataclass
class Sample:
    idx: int
    frame_no: int
    t: float
    mean: float
    stddev: float
    changed_ratio: float
    two_back_ratio: float
    frame: np.ndarray


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Create visual QA evidence from a browser/session video.",
        formatter_class=HelpFormatter,
        epilog=(
            "examples:\n"
            "  uv run scripts/analyze-video.py --video RUN/video.webm --out-dir RUN\n"
            "  uv run scripts/analyze-video.py --video RUN/video.webm --out-dir RUN --actions RUN/actions.ndjson --max-anomalies 12\n\n"
            "exit codes: 0 success, 2 input or argument error, 3 video decode or artifact generation failure, 4 missing Python dependency"
        ),
    )
    parser.add_argument(
        "--video", required=True, help="Input video path, usually RUN/video.webm"
    )
    parser.add_argument(
        "--out-dir", required=True, help="Run/output directory to populate"
    )
    parser.add_argument(
        "--sample-fps", type=float, default=6.0, help="FPS used for anomaly analysis"
    )
    parser.add_argument(
        "--contact-fps", type=float, default=1.0, help="FPS used for contact sheets"
    )
    parser.add_argument(
        "--max-anomalies", type=int, default=20, help="Maximum anomaly cards to write"
    )
    parser.add_argument(
        "--actions",
        help="Optional actions.ndjson path. Defaults to OUT_DIR/actions.ndjson when present",
    )
    parser.add_argument(
        "--analysis-width",
        type=int,
        default=320,
        help="Resize width for frame-diff analysis",
    )
    parser.add_argument(
        "--contact-width",
        type=int,
        default=360,
        help="Tile width for contact sheet frames",
    )
    parser.add_argument(
        "--tile-cols", type=int, default=5, help="Contact sheet columns"
    )
    parser.add_argument("--tile-rows", type=int, default=6, help="Contact sheet rows")
    parser.add_argument(
        "--blank-stddev",
        type=float,
        default=3.0,
        help="Stddev threshold for blank frame detection",
    )
    parser.add_argument(
        "--white-mean",
        type=float,
        default=245.0,
        help="Mean threshold for white blank frames",
    )
    parser.add_argument(
        "--black-mean",
        type=float,
        default=10.0,
        help="Mean threshold for black blank frames",
    )
    parser.add_argument(
        "--major-change",
        type=float,
        default=0.25,
        help="Changed-pixel ratio for major visual changes",
    )
    parser.add_argument(
        "--flicker-change",
        type=float,
        default=0.10,
        help="Adjacent changed-pixel ratio for flicker detection",
    )
    parser.add_argument(
        "--flicker-return",
        type=float,
        default=0.02,
        help="Two-back ratio for A-B-A flicker detection",
    )
    return parser.parse_args()


def validate_args(args: argparse.Namespace) -> str | None:
    positive_values = {
        "--sample-fps": args.sample_fps,
        "--contact-fps": args.contact_fps,
        "--analysis-width": args.analysis_width,
        "--contact-width": args.contact_width,
        "--tile-cols": args.tile_cols,
        "--tile-rows": args.tile_rows,
    }
    for flag, value in positive_values.items():
        if not math.isfinite(value) or value <= 0:
            return f"{flag} must be positive"
    return None


def resize_width(frame: np.ndarray, width: int) -> np.ndarray:
    h, w = frame.shape[:2]
    if w == width:
        return frame
    scale = width / float(w)
    return cv2.resize(
        frame, (width, max(1, int(h * scale))), interpolation=cv2.INTER_AREA
    )


def changed_ratio(a: np.ndarray, b: np.ndarray, threshold: int = 30) -> float:
    if a.shape != b.shape:
        b = cv2.resize(b, (a.shape[1], a.shape[0]), interpolation=cv2.INTER_AREA)
    diff = cv2.absdiff(a, b)
    return float((diff > threshold).sum()) / float(diff.size)


@dataclass
class FramePts:
    """Normalized frame PTS values with the final frame duration when known."""

    timestamps: list[float]
    final_frame_duration: float | None = None


def probe_frame_pts(video: Path) -> FramePts | None:
    """Return presentation timestamps and final frame duration from ffprobe."""
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    try:
        result = subprocess.run(  # noqa: S603 -- PATH-resolved ffprobe with fixed flags and list argv, no shell
            [
                ffprobe,
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "frame=best_effort_timestamp_time,duration_time,pkt_duration_time",
                "-of",
                "csv=p=0",
                str(video),
            ],
            capture_output=True,
            check=False,
            text=True,
        )
    except OSError:
        return None
    if result.returncode != 0:
        return None
    pts: list[float] = []
    final_frame_duration: float | None = None
    for line in result.stdout.splitlines():
        fields = line.strip().split(",")
        value = fields[0].strip()
        if not value:
            continue
        if value == "N/A":
            return None
        try:
            number = float(value)
        except ValueError:
            return None
        if not math.isfinite(number):
            return None
        pts.append(number)
        frame_duration: float | None = None
        for duration_value in fields[1:]:
            duration_value = duration_value.strip()
            if not duration_value or duration_value == "N/A":
                continue
            try:
                parsed_duration = float(duration_value)
            except ValueError:
                continue
            if math.isfinite(parsed_duration) and parsed_duration > 0:
                frame_duration = parsed_duration
                break
        final_frame_duration = frame_duration
    if not pts:
        return None
    origin = pts[0]
    return FramePts([max(0.0, value - origin) for value in pts], final_frame_duration)


def read_samples(
    video: Path, sample_fps: float, analysis_width: int, contact_width: int = 360
) -> tuple[list[Sample], dict[str, Any]]:
    sample_interval = 1.0 / sample_fps

    def decode_samples(
        timestamps: list[float] | None,
    ) -> tuple[list[Sample], int, float, int]:
        capture = cv2.VideoCapture(str(video))
        next_sample_t = 0.0
        decoded: list[Sample] = []
        prev: np.ndarray | None = None
        prev2: np.ndarray | None = None
        frame_no = 0
        sample_idx = 0
        try:
            if not capture.isOpened():
                raise RuntimeError(f"could not open video: {video}")
            raw_fps = float(capture.get(cv2.CAP_PROP_FPS) or 0.0)
            fps = raw_fps if math.isfinite(raw_fps) and raw_fps > 0 else 30.0
            step = max(1, round(fps / sample_fps))
            while True:
                ok, frame = capture.read()
                if not ok:
                    break
                t = (
                    timestamps[frame_no]
                    if timestamps is not None and frame_no < len(timestamps)
                    else frame_no / fps
                )
                should_sample = (
                    t + 1e-9 >= next_sample_t
                    if timestamps is not None
                    else frame_no % step == 0
                )
                if should_sample:
                    small = resize_width(frame, analysis_width)
                    gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
                    mean = float(gray.mean())
                    stddev = float(gray.std())
                    cr = changed_ratio(gray, prev) if prev is not None else 0.0
                    tbr = changed_ratio(gray, prev2) if prev2 is not None else 1.0
                    thumbnail = (
                        small
                        if contact_width == analysis_width
                        else resize_width(frame, contact_width)
                    )
                    decoded.append(
                        Sample(
                            sample_idx,
                            frame_no,
                            t,
                            mean,
                            stddev,
                            cr,
                            tbr,
                            thumbnail,
                        )
                    )
                    prev2 = prev
                    prev = gray
                    sample_idx += 1
                    if timestamps is not None:
                        while next_sample_t <= t + 1e-9:
                            next_sample_t += sample_interval
                frame_no += 1
        finally:
            capture.release()
        return decoded, frame_no, fps, step

    pts = probe_frame_pts(video)
    samples, decoded_frames, fps, step = decode_samples(
        pts.timestamps if pts is not None else None
    )
    if pts is not None and len(pts.timestamps) != decoded_frames:
        pts = None
        samples, decoded_frames, fps, step = decode_samples(None)
    duration = decoded_frames / fps
    if pts is not None:
        frame_span = pts.timestamps[-1] - pts.timestamps[0]
        if frame_span > 0:
            achieved_fps = (decoded_frames - 1) / frame_span
            if math.isfinite(achieved_fps) and achieved_fps > 0:
                fps = achieved_fps
        duration = frame_span + (pts.final_frame_duration or 1.0 / fps)
    meta = {
        "fps": fps,
        "frame_count": decoded_frames,
        "duration_seconds": duration,
        "sample_step_frames": step,
    }
    return samples, meta


def score_sample(sample: Sample, kind: str) -> int:
    if kind in {"white_blank", "black_blank"}:
        return 90
    if kind == "flicker":
        return min(85, 55 + int(sample.changed_ratio * 100))
    if kind == "major_change":
        return min(70, 25 + int(sample.changed_ratio * 100))
    return 10


def is_blank_sample(sample: Sample, args: argparse.Namespace) -> bool:
    return sample.stddev < args.blank_stddev and (
        sample.mean > args.white_mean or sample.mean < args.black_mean
    )


INITIAL_BLANK_GRACE_SECONDS = 1.5


def initial_blank_sample_ids(
    samples: list[Sample], args: argparse.Namespace
) -> set[int]:
    """Return leading blank samples caused by recorder/browser warmup.

    A blank prefix at t=0 is almost always capture startup, especially when HAR
    starts before navigation. Suppression is capped to a short grace window so
    a stuck blank screen is still reported. Later blank frames remain reportable.
    """
    ignored: set[int] = set()
    if not samples:
        return ignored
    first_non_blank: Sample | None = None
    for sample in samples:
        if is_blank_sample(sample, args):
            continue
        first_non_blank = sample
        break
    if first_non_blank is None:
        # An all-blank recording has no warmup transition to suppress.
        return ignored
    start_t = samples[0].t
    for index, sample in enumerate(samples):
        if sample.idx == first_non_blank.idx:
            # Suppress the blank -> app recovery only when it happens inside
            # the warmup window and follows an ignored warmup blank.
            if (
                sample.t <= INITIAL_BLANK_GRACE_SECONDS
                and index > 0
                and samples[index - 1].idx in ignored
            ):
                ignored.add(sample.idx)
            break
        if sample.t - start_t <= INITIAL_BLANK_GRACE_SECONDS:
            ignored.add(sample.idx)
    return ignored


def detect_anomalies(
    samples: list[Sample],
    args: argparse.Namespace,
    ignored_initial_blanks: set[int] | None = None,
) -> list[tuple[Sample, str, dict[str, Any]]]:
    raw: list[tuple[Sample, str, dict[str, Any]]] = []
    ignored = (
        initial_blank_sample_ids(samples, args)
        if ignored_initial_blanks is None
        else ignored_initial_blanks
    )
    for s in samples:
        if s.idx in ignored:
            continue
        if s.stddev < args.blank_stddev and s.mean > args.white_mean:
            raw.append((s, "white_blank", {"mean": s.mean, "stddev": s.stddev}))
        elif s.stddev < args.blank_stddev and s.mean < args.black_mean:
            raw.append((s, "black_blank", {"mean": s.mean, "stddev": s.stddev}))
        elif (
            s.idx >= 2
            and s.changed_ratio > args.flicker_change
            and s.two_back_ratio < args.flicker_return
        ):
            raw.append(
                (
                    s,
                    "flicker",
                    {
                        "changed_ratio": s.changed_ratio,
                        "two_back_ratio": s.two_back_ratio,
                    },
                )
            )
        elif s.changed_ratio > args.major_change:
            raw.append((s, "major_change", {"changed_ratio": s.changed_ratio}))

    # Suppress dense duplicates: keep highest-score anomaly per ~0.75s window.
    raw.sort(
        key=lambda item: (score_sample(item[0], item[1]), item[0].changed_ratio),
        reverse=True,
    )
    kept: list[tuple[Sample, str, dict[str, Any]]] = []
    for candidate in raw:
        s = candidate[0]
        if all(abs(s.t - k[0].t) > 0.75 for k in kept):
            kept.append(candidate)
    selected = kept[: args.max_anomalies]
    selected.sort(key=lambda item: item[0].t)
    return selected


def write_image(path: Path, frame: np.ndarray) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    if not cv2.imwrite(str(path), frame):
        raise RuntimeError(f"could not write image: {path}")
    return str(path)


def make_diff(prev: np.ndarray, cur: np.ndarray, out: Path) -> str:
    if prev.shape != cur.shape:
        prev = cv2.resize(
            prev, (cur.shape[1], cur.shape[0]), interpolation=cv2.INTER_AREA
        )
    diff = cv2.absdiff(prev, cur)
    heat = cv2.applyColorMap(cv2.cvtColor(diff, cv2.COLOR_BGR2GRAY), cv2.COLORMAP_JET)
    overlay = cv2.addWeighted(cur, 0.65, heat, 0.35, 0)
    return write_image(out, overlay)


class FrameReader:
    def __init__(self, video: Path) -> None:
        self.video = video
        self.cap: Any = None
        self.position: int = 0

    def close(self) -> None:
        if self.cap is not None:
            self.cap.release()
            self.cap = None
        self.position = 0

    def _open(self) -> Any:
        cap = cv2.VideoCapture(str(self.video))
        if not cap.isOpened():
            raise RuntimeError(f"could not open video: {self.video}")
        return cap

    def read(self, frame_no: int) -> np.ndarray:
        # Never rely on CAP_PROP_POS_FRAMES: OpenCV can report the requested
        # index while landing on the wrong frame in VFR or B-frame video.
        if self.cap is None or frame_no < self.position:
            if self.cap is not None:
                self.cap.release()
            self.cap = self._open()
            self.position = 0
        cap = self.cap
        while self.position < frame_no:
            if not cap.grab():
                raise RuntimeError(
                    f"could not decode frame {frame_no} from {self.video}"
                )
            self.position += 1
        ok, frame = cap.read()
        if not ok:
            raise RuntimeError(f"could not decode frame {frame_no} from {self.video}")
        self.position += 1
        return frame


def write_anomaly_cards(
    out: Path,
    samples: list[Sample],
    detected: list[tuple[Sample, str, dict[str, Any]]],
    actions: list[Action],
    video: Path | None = None,
) -> list[Anomaly]:
    anomalies: list[Anomaly] = []
    by_idx = {s.idx: s for s in samples}
    action_index = index_actions(actions)
    reader = FrameReader(video) if video is not None else None
    prev_frames: dict[int, np.ndarray] = {}
    try:
        for n, (sample, kind, details) in enumerate(detected, start=1):
            aid = f"VIS-{n:03d}"
            base = f"{aid}.{slug_time(sample.t)}"
            before = by_idx.get(sample.idx - 1, sample)
            after = by_idx.get(sample.idx + 1, sample)
            if reader is not None:
                keep = {before.idx, sample.idx, after.idx}
                prev_frames = {
                    idx: frame for idx, frame in prev_frames.items() if idx in keep
                }
                frames: dict[int, np.ndarray] = {}
                for keyframe in (before, sample, after):
                    if keyframe.idx not in frames:
                        cached = prev_frames.pop(keyframe.idx, None)
                        frames[keyframe.idx] = (
                            cached
                            if cached is not None
                            else reader.read(keyframe.frame_no)
                        )
                before_frame = frames[before.idx]
                during_frame = frames[sample.idx]
                after_frame = frames[after.idx]
                prev_frames = frames
            else:
                before_frame = before.frame
                during_frame = sample.frame
                after_frame = after.frame
            evidence = {
                "before": write_image(
                    out / "keyframes" / f"{base}.before.jpg", before_frame
                ),
                "during": write_image(
                    out / "keyframes" / f"{base}.during.jpg", during_frame
                ),
                "after": write_image(
                    out / "keyframes" / f"{base}.after.jpg", after_frame
                ),
                "diff": make_diff(
                    before_frame, during_frame, out / "diffs" / f"{base}.diff.jpg"
                ),
            }
            correlated_action = nearest_action(action_index, sample.t)
            if correlated_action is not None:
                details = {**details, "nearest_action": correlated_action}
            anomalies.append(
                Anomaly(
                    id=aid,
                    kind=kind,
                    score=score_sample(sample, kind),
                    time=sample.t,
                    frame_no=sample.frame_no,
                    details=details,
                    evidence=evidence,
                )
            )
            if reader is not None:
                del before_frame, during_frame, after_frame
    finally:
        prev_frames.clear()
        if reader is not None:
            reader.close()
    return anomalies


@lru_cache(maxsize=8)
def label_font() -> Any:
    try:
        return ImageFont.truetype("Menlo.ttc", 16)
    except OSError:
        return ImageFont.load_default()


def frame_to_pil(frame: np.ndarray, width: int, label: str) -> Image.Image:
    resized = resize_width(frame, width)
    rgb = cv2.cvtColor(resized, cv2.COLOR_BGR2RGB)
    img = Image.fromarray(rgb)
    draw = ImageDraw.Draw(img)
    font = label_font()
    pad = 4
    bbox = draw.textbbox((0, 0), label, font=font)
    draw.rectangle((0, 0, bbox[2] + pad * 2, bbox[3] + pad * 2), fill=(0, 0, 0))
    draw.text((pad, pad), label, fill=(255, 255, 255), font=font)
    return img


def make_contact_sheets(
    out: Path,
    samples: list[Sample],
    contact_fps: float,
    width: int,
    cols: int,
    rows: int,
) -> list[str]:
    interval = 1.0 / contact_fps
    next_contact_t = 0.0
    chosen: list[Sample] = []
    for sample in samples:
        if sample.t + 1e-9 >= next_contact_t:
            chosen.append(sample)
            next_contact_t = (math.floor((sample.t + 1e-9) / interval) + 1) * interval
    if not chosen:
        return []
    tiles_per_sheet = cols * rows
    paths: list[str] = []
    for sheet_idx in range(math.ceil(len(chosen) / tiles_per_sheet)):
        chunk = chosen[sheet_idx * tiles_per_sheet : (sheet_idx + 1) * tiles_per_sheet]
        imgs = [frame_to_pil(s.frame, width, timestamp(s.t)) for s in chunk]
        tile_w = max(img.width for img in imgs)
        tile_h = max(img.height for img in imgs)
        sheet = Image.new("RGB", (tile_w * cols, tile_h * rows), (232, 121, 249))
        for i, img in enumerate(imgs):
            x = (i % cols) * tile_w
            y = (i // cols) * tile_h
            sheet.paste(img, (x, y))
        path = out / "reports" / f"contact_{sheet_idx + 1:03d}.jpg"
        sheet.save(path, quality=88)
        paths.append(str(path))
    return paths


def main() -> int:
    args = parse_args()
    validation_error = validate_args(args)
    if validation_error is not None:
        print(f"error: {validation_error}", file=sys.stderr)
        return 2
    video = Path(args.video).expanduser().resolve()
    out = Path(args.out_dir).expanduser().resolve()
    if not video.exists():
        print(f"error: video not found: {video}", file=sys.stderr)
        return 2
    explicit_actions = (
        Path(args.actions).expanduser().resolve() if args.actions else None
    )
    if explicit_actions is not None and not explicit_actions.is_file():
        print(f"error: actions file not found: {explicit_actions}", file=sys.stderr)
        return 2
    dependency_status = load_dependencies()
    if dependency_status:
        return dependency_status
    try:
        ensure_dirs(out)
        samples, meta = read_samples(
            video, args.sample_fps, args.analysis_width, args.contact_width
        )
        if not samples:
            print("error: no frames decoded", file=sys.stderr)
            return 3
        meta["sample_fps"] = args.sample_fps
        ignored_initial = initial_blank_sample_ids(samples, args)
        meta["initial_blank_samples_ignored"] = len(ignored_initial)
        contacts = make_contact_sheets(
            out,
            samples,
            args.contact_fps,
            args.contact_width,
            args.tile_cols,
            args.tile_rows,
        )
        actions_path = (
            explicit_actions if explicit_actions is not None else out / "actions.ndjson"
        )
        actions = load_actions(actions_path)
        detected = detect_anomalies(samples, args, ignored_initial)
        anomalies = write_anomaly_cards(out, samples, detected, actions, video=video)
        signals = summarize_run_signals(out)
        write_reports(out, video, meta, contacts, anomalies, signals)
    except (OSError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 3
    print(
        json.dumps(
            {
                "video": str(video),
                "out_dir": str(out),
                "samples": len(samples),
                "anomalies": len(anomalies),
                "review": str(out / "reports" / "review.md"),
                "manifest": str(out / "reports" / "manifest.json"),
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
