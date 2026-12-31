import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isRecord } from "../test-support/source-files.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "skills/dogfood/scripts/vfr.py");
const analyzer = path.join(root, "skills/dogfood/scripts/analyze-video.py");
const pythonCommand = process.env["PYTHON"] ?? (process.platform === "win32" ? "python" : "python3");
const pythonProbe = spawnSync(pythonCommand, ["-c", "import sys; print(sys.executable)"], {
  encoding: "utf8",
});
const python =
  pythonProbe.error === undefined && typeof pythonProbe.stdout === "string" ? pythonProbe.stdout.trim() : "";
assert.ok(python.length > 0, "Python 3 is required for dogfood tests");

/**
 * @param {string} stdout
 * @returns {Record<string, unknown>}
 */
function parseJsonObject(stdout) {
  /** @type {unknown} */
  const parsed = JSON.parse(stdout);
  assert.ok(isRecord(parsed), "Expected JSON object output");
  return parsed;
}

/**
 * @param {string} stdout
 */
function parseDoctorReport(stdout) {
  const parsed = parseJsonObject(stdout);
  assert.equal(typeof parsed["ok"], "boolean");
  assert.ok(Array.isArray(parsed["errors"]), "doctor report must include errors array");
  const errors = parsed["errors"].map((entry) => {
    assert.ok(isRecord(entry) && typeof entry["name"] === "string" && typeof entry["detail"] === "string");
    return { name: entry["name"], detail: entry["detail"] };
  });
  return { ok: parsed["ok"], errors };
}

/**
 * @param {string} stdout
 */
function parseValidateReport(stdout) {
  const parsed = parseJsonObject(stdout);
  assert.equal(typeof parsed["ok"], "boolean");
  assert.ok(Array.isArray(parsed["errors"]) && parsed["errors"].every((item) => typeof item === "string"));
  assert.ok(isRecord(parsed["counts"]) && typeof parsed["counts"]["contact_sheets"] === "number");
  assert.ok(isRecord(parsed["evidence_readiness"]) && typeof parsed["evidence_readiness"]["status"] === "string");
  return {
    raw: parsed,
    ok: parsed["ok"],
    errors: parsed["errors"],
    counts: { contact_sheets: parsed["counts"]["contact_sheets"] },
    evidence_readiness: { status: parsed["evidence_readiness"]["status"] },
  };
}

/**
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
function run(args, env = process.env) {
  return spawnSync(python, [script, ...args], { encoding: "utf8", env });
}

await test("video analysis flags all-blank recordings while preserving startup suppression", () => {
  const result = spawnSync(
    python,
    [
      "-B",
      "-c",
      `
import runpy
import sys

analyzer = runpy.run_path(sys.argv[1])
sys.argv = ["analyze-video.py", "--video", "unused", "--out-dir", "unused"]
args = analyzer["parse_args"]()
Sample = analyzer["Sample"]

def samples(means):
    return [
        Sample(i, i * 30, float(i), mean, 0.0 if mean in (0, 255) else 20.0,
               0.0, 1.0, None)
        for i, mean in enumerate(means)
    ]

for mean, kind in [(255, "white_blank"), (0, "black_blank")]:
    blank = samples([mean] * 10)
    assert analyzer["initial_blank_sample_ids"](blank, args) == set(), kind
    assert [finding[1] for finding in analyzer["detect_anomalies"](blank, args)] == [kind] * 10

    early = samples([mean, 128, 128, mean])
    assert analyzer["initial_blank_sample_ids"](early, args) == {0, 1}

    startup = samples([mean, mean, 128, 128, mean])
    assert analyzer["initial_blank_sample_ids"](startup, args) == {0, 1}
    findings = analyzer["detect_anomalies"](startup, args)
    assert [(sample.idx, detected) for sample, detected, _ in findings] == [(4, kind)]

    late_recovery = samples([mean, mean, 128, 128, mean])
    late_recovery[2] = Sample(2, 60, 2.0, 128.0, 20.0, 0.5, 1.0, None)
    assert analyzer["initial_blank_sample_ids"](late_recovery, args) == {0, 1}
    assert [(sample.idx, detected) for sample, detected, _ in analyzer["detect_anomalies"](late_recovery, args)] == [
        (2, "major_change"), (4, kind)
    ]

    stuck = samples([mean] * 6 + [128, 128])
    assert analyzer["initial_blank_sample_ids"](stuck, args) == {0, 1}
    stuck_findings = analyzer["detect_anomalies"](stuck, args)
    assert [(sample.idx, detected) for sample, detected, _ in stuck_findings] == [
        (2, kind), (3, kind), (4, kind), (5, kind)
    ]
`,
      analyzer,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

await test("video analysis frame reader decodes sequentially without random seeks, with indexed actions and cached fonts", () => {
  const result = spawnSync(
    python,
    [
      "-B",
      "-c",
      `
import runpy
import sys
from pathlib import Path

analyzer = runpy.run_path(sys.argv[1])
globals_dict = analyzer["FrameReader"].read.__globals__
opens = []

class Cv2:
    CAP_PROP_POS_FRAMES = 0

    class VideoCapture:
        def __init__(self, path):
            self.path = path
            self.pos = 0
            self.grabs = 0
            self.sets = []
            opens.append(self)

        def isOpened(self):
            return True

        def set(self, prop, value):
            self.sets.append(value)
            raise AssertionError("FrameReader must not use CAP_PROP_POS_FRAMES seeking")

        def get(self, prop):
            return float(self.pos)

        def grab(self):
            self.grabs += 1
            self.pos += 1
            return True

        def read(self):
            frame = ("frame", self.pos)
            self.pos += 1
            return True, frame

        def release(self):
            pass

globals_dict["cv2"] = Cv2()
reader = analyzer["FrameReader"](Path("video.mp4"))
assert reader.read(5)[1] == 5
assert reader.read(108)[1] == 108
assert len(opens) == 1 and opens[0].sets == []
assert opens[0].grabs == 5 + 102
assert reader.read(80)[1] == 80
assert len(opens) == 2 and opens[1].sets == [] and opens[1].grabs == 80
reader.close()

Action = analyzer["Action"]
actions = [
    Action(3.0, 0, "scroll", "a"),
    Action(1.0, 0, "click", "b"),
    Action(2.0, 0, "type", "c"),
    Action(2.0, 0, "dbl", "d"),
]
index = analyzer["index_actions"](actions)
assert analyzer["nearest_action"](index, 0) is None
assert analyzer["nearest_action"](index, 1)["kind"] == "click"
assert analyzer["nearest_action"](index, 2)["kind"] == "type"
assert analyzer["nearest_action"](index, 2.5)["kind"] == "type"
assert analyzer["nearest_action"](index, 3)["kind"] == "scroll"
assert analyzer["nearest_action"](actions, 2)["kind"] == "type"

calls = {"truetype": 0}
class FakeImageFont:
    @staticmethod
    def truetype(*args):
        calls["truetype"] += 1
        return "font"

    @staticmethod
    def load_default():
        return "default"

globals_dict["ImageFont"] = FakeImageFont
analyzer["label_font"].cache_clear()
assert analyzer["label_font"]() == "font"
assert analyzer["label_font"]() == "font"
assert calls["truetype"] == 1
`,
      analyzer,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

const inCI = process.env["CI"] === "true";
let videoPython = python;
if (inCI) {
  // Also support a standalone CI test run before lint:python has prepared this environment.
  execFileSync("uv", ["sync", "--locked", "--script", analyzer]);
  videoPython = execFileSync("uv", ["python", "find", "--script", analyzer], { encoding: "utf8" }).trim();
}
const hasCv2AndFfmpeg =
  spawnSync(videoPython, ["-c", "import cv2, numpy, PIL"], { encoding: "utf8" }).status === 0 &&
  ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);
if (inCI) {
  assert.ok(hasCv2AndFfmpeg, "Run npm run lint:python and install FFmpeg with ffprobe for video tests");
}

await test("contact sheets keep every half-second frame of a 2 FPS video", { skip: !hasCv2AndFfmpeg }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "dogfood-contacts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const video = path.join(dir, "slow.mp4");
  const encoded = spawnSync("ffmpeg", ["-f", "lavfi", "-i", "testsrc2=s=160x120:r=2:d=3.5", video], {
    encoding: "utf8",
  });
  assert.equal(encoded.status, 0, encoded.stderr);
  const result = spawnSync(
    videoPython,
    [
      analyzer,
      `--video=${video}`,
      `--out-dir=${dir}`,
      "--sample-fps=6",
      "--contact-fps=2",
      "--tile-cols=1",
      "--tile-rows=1",
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseJsonObject(result.stdout)["samples"], 7);
  assert.equal(readdirSync(path.join(dir, "reports")).filter((file) => file.startsWith("contact_")).length, 7);
});

await test(
  "video analysis extracts exact keyframes on variable-frame-rate MP4",
  { skip: hasCv2AndFfmpeg ? false : "ffmpeg and opencv-python-headless/numpy/pillow required" },
  () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dogfood-vfr-mp4-"));
    try {
      const video = path.join(dir, "vfr.mp4");
      const outDir = path.join(dir, "out");
      const encoded = spawnSync(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=0x112233:s=160x120:r=30:d=2.4",
          "-f",
          "lavfi",
          "-i",
          "color=c=0x224466:s=160x120:r=10:d=3.6",
          "-f",
          "lavfi",
          "-i",
          "color=c=white:s=160x120:r=30:d=0.4",
          "-f",
          "lavfi",
          "-i",
          "color=c=0xc0c0c0:s=4x4:r=30:d=0.4",
          "-f",
          "lavfi",
          "-i",
          "color=c=0x224466:s=160x120:r=30:d=1.0",
          "-filter_complex",
          "[2:v][3:v]overlay=x='mod(n*12,152)':y=0[marked];[0:v][1:v][marked][4:v]concat=n=4:v=1:a=0",
          "-fps_mode",
          "vfr",
          "-c:v",
          "libx264",
          "-g",
          "60",
          "-pix_fmt",
          "yuv420p",
          video,
        ],
        { encoding: "utf8" },
      );
      assert.equal(encoded.status, 0, encoded.stderr);
      const checked = spawnSync(
        videoPython,
        [
          "-B",
          "-c",
          `
import runpy, sys
from pathlib import Path
import cv2
import numpy as np

analyzer = runpy.run_path(sys.argv[1])
assert analyzer["load_dependencies"]() == 0
video = Path(sys.argv[2])
out = Path(sys.argv[3])
sys.argv = ["analyze-video.py", "--video", str(video), "--out-dir", str(out), "--sample-fps", "6"]
args = analyzer["parse_args"]()
samples, _ = analyzer["read_samples"](video, args.sample_fps, args.analysis_width, args.contact_width)
detected = analyzer["detect_anomalies"](samples, args)
white = [item for item in detected if item[1] == "white_blank"]
assert white, f"expected white_blank anomaly, got {[(s.frame_no, k, s.mean, s.stddev) for s, k, _ in detected]}"
target = white[0][0].frame_no
anomalies = analyzer["write_anomaly_cards"](out, samples, white, [], video=video)
during = cv2.imread(anomalies[0].evidence["during"])
assert during is not None

cap = cv2.VideoCapture(str(video))
decoded = {}
idx = 0
while idx <= target + 1:
    ok, frame = cap.read()
    assert ok, f"failed decoding frame {idx}"
    if idx in (target - 1, target, target + 1):
        decoded[idx] = frame
    idx += 1
cap.release()

def jpeg_roundtrip(frame):
    ok, buf = cv2.imencode(".jpg", frame)
    assert ok
    return cv2.imdecode(buf, cv2.IMREAD_COLOR)

def marker_x(frame):
    return int(frame[0:4, :, :].mean(axis=(0, 2)).argmin())

expected_jpeg = jpeg_roundtrip(decoded[target])
assert np.array_equal(during, expected_jpeg), f"evidence frame did not match decoded frame {target}"
assert marker_x(during) == marker_x(expected_jpeg), (marker_x(during), marker_x(expected_jpeg))
assert abs(marker_x(decoded[target]) - marker_x(decoded[target - 1])) >= 8, target
assert abs(marker_x(decoded[target]) - marker_x(decoded[target + 1])) >= 8, target
assert not np.array_equal(during, jpeg_roundtrip(decoded[target - 1])), target
assert not np.array_equal(during, jpeg_roundtrip(decoded[target + 1])), target
`,
          analyzer,
          video,
          outDir,
        ],
        { encoding: "utf8" },
      );
      assert.equal(checked.status, 0, checked.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

await test("terminal process identity survives a time zone change", { skip: process.platform === "win32" }, () => {
  const result = spawnSync(
    python,
    [
      "-B",
      "-c",
      `
import os, runpy, sys
marker = runpy.run_path(sys.argv[1])["process_start_marker"]
os.environ["TZ"] = "UTC"
start = marker(os.getpid())
os.environ["TZ"] = "America/New_York"
assert start is not None and marker(os.getpid()) == start
`,
      script,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

await test("vfr polls every 25ms unless the terminal process has exited", () => {
  const result = spawnSync(
    python,
    [
      "-B",
      "-c",
      `
import runpy
import subprocess
import sys
from contextlib import nullcontext

vfr = runpy.run_path(sys.argv[1])
globals_dict = vfr["wait_for_port"].__globals__
state = {"now": 0.0}
sleeps = []
attempts = {"count": 0}

class FakeTime:
    @staticmethod
    def monotonic():
        return state["now"]

    @staticmethod
    def time():
        raise AssertionError("wait_for_port must use a monotonic deadline")

    @staticmethod
    def sleep(seconds):
        sleeps.append(seconds)
        state["now"] += seconds

class FakeSocket:
    @staticmethod
    def create_connection(address, timeout=None):
        attempts["count"] += 1
        if attempts["count"] < 3:
            raise OSError("not listening yet")
        return nullcontext()

globals_dict["time"] = FakeTime
globals_dict["socket"] = FakeSocket
assert vfr["wait_for_port"](12345, 1.0) is True
with subprocess.Popen([sys.executable, "-c", "raise SystemExit(1)"]) as proc:
    proc.wait()
    assert not vfr["wait_for_port"](12345, 1.0, proc)
assert sleeps == [0.025, 0.025], sleeps
`,
      path.join(root, "skills/dogfood/scripts/vfr.py"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

function fixture() {
  const runDir = realpathSync(mkdtempSync(path.join(tmpdir(), "dogfood-vfr-")));
  mkdirSync(path.join(runDir, "frames"));
  mkdirSync(path.join(runDir, "reports"));
  writeFileSync(path.join(runDir, "meta.txt"), "target=test\n");
  writeFileSync(path.join(runDir, "video.webm"), Buffer.alloc(2048));
  writeFileSync(path.join(runDir, "frames/render-check.png"), "png");
  writeFileSync(path.join(runDir, "frames/final.png"), "png");
  writeFileSync(path.join(runDir, "actions.ndjson"), '{"kind":"click","target":"Save"}\n');
  return runDir;
}

await test(
  "doctor without --run-dir probes a clean cwd without leaving .dogfood",
  { skip: process.platform === "win32" },
  (t) => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "dogfood-doctor-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cwd = path.join(dir, "project");
    mkdirSync(cwd);
    writeFileSync(path.join(dir, "ffmpeg"), "#!/bin/sh\necho -fps_mode\n", { mode: 0o755 });
    const result = spawnSync(python, [script, "doctor", "--json"], {
      encoding: "utf8",
      cwd,
      env: { ...process.env, PATH: dir },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(parseDoctorReport(result.stdout).ok, true);
    assert.deepEqual(readdirSync(cwd), []);
    const { checks } = parseJsonObject(result.stdout);
    assert.ok(Array.isArray(checks));
    assert.ok(
      checks.some((check) => isRecord(check) && check["name"] === "run-dir-writable" && check["detail"] === cwd),
    );
  },
);

await test("terminal-start reaps a stuck ttyd on readiness timeout", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "dogfood-ttyd-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "ttyd"), "#!/bin/sh\ntrap '' TERM\nexec /bin/sleep 10\n", { mode: 0o755 });
  const result = run(["terminal-start", dir, "--ready-timeout", "1.0", "--", "sh"], { ...process.env, PATH: dir });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /ttyd did not listen/);
  const { pid, ready, stopped } = parseJsonObject(readFileSync(path.join(dir, "terminal.json"), "utf8"));
  assert.equal(ready, false);
  assert.ok(typeof pid === "number" && pid > 0);
  assert.equal(parseJsonObject(result.stdout)["pid"], pid);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
  assert.equal(stopped, true);
});

await test("terminal-stop escalates after the group leader exits", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "dogfood-frozen-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(
    python,
    [
      "-B",
      "-c",
      `
import json, os, signal, subprocess, sys
from pathlib import Path

# Keep both members as our children so the fixture can reap them even in containers.
leader = subprocess.Popen(["/bin/sleep", "10"], preexec_fn=os.setpgrp)
def join_group():
    os.setpgid(0, leader.pid)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)

member = subprocess.Popen(["/bin/sleep", "10"], preexec_fn=join_group)
try:
    Path(sys.argv[2], "terminal.json").write_text(
        json.dumps({"pid": leader.pid, "process_comm": "sleep"})
    )
    with subprocess.Popen([sys.executable, sys.argv[1], "terminal-stop", sys.argv[2]]) as stop:
        assert leader.wait(timeout=5) == -signal.SIGTERM
        assert member.wait(timeout=5) == -signal.SIGKILL
        assert stop.wait(timeout=5) == 0
finally:
    for child in (leader, member):
        child.kill()
        child.wait()
`,
      script,
      dir,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseJsonObject(result.stdout)["stopped"], true);
  assert.equal(parseJsonObject(readFileSync(path.join(dir, "terminal.json"), "utf8"))["stopped"], true);
});

await test(
  "terminal-stop cleans up an orphaned process group after the leader exits",
  { skip: process.platform === "win32" },
  (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "dogfood-orphan-group-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const result = spawnSync(
      python,
      [
        "-B",
        "-c",
        `
import json, os, signal, subprocess, sys, threading
from pathlib import Path

leader = subprocess.Popen(["/bin/sleep", "10"], preexec_fn=os.setpgrp)
def join_group():
    os.setpgid(0, leader.pid)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)

member = subprocess.Popen(["/bin/sleep", "10"], preexec_fn=join_group)
try:
    leader.terminate()
    leader.wait(timeout=5)
    assert member.poll() is None, "member should remain in orphaned group"
    Path(sys.argv[2], "terminal.json").write_text(
        json.dumps({"pid": leader.pid, "process_comm": "sleep"})
    )
    member_status = []
    def reap_member():
        member_status.append(member.wait(timeout=5))
    reaper = threading.Thread(target=reap_member)
    reaper.start()
    with subprocess.Popen(
        [sys.executable, sys.argv[1], "terminal-stop", sys.argv[2]],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    ) as stop:
        stdout, stderr = stop.communicate(timeout=5)
    assert stop.returncode == 0, (stop.returncode, stdout, stderr)
    reaper.join(timeout=5)
    assert not reaper.is_alive(), "member reaper did not finish"
    assert member_status == [-signal.SIGKILL], member_status
    assert json.loads(stdout)["stopped"] is True, stdout
    saved = json.loads(Path(sys.argv[2], "terminal.json").read_text())
    assert saved["stopped"] is True, saved
finally:
    if "reaper" in locals():
        reaper.join(timeout=5)
    for child in (leader, member):
        child.kill()
        child.wait()
`,
        script,
        dir,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
  },
);

await test("terminal-stop never signals an already-stopped pid", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "dogfood-stopped-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "terminal.json"), JSON.stringify({ pid: 12345, stopped: true }));
  const result = spawnSync(
    python,
    [
      "-B",
      "-c",
      `
import runpy, sys
from unittest.mock import patch
sys.argv = sys.argv[1:]
with patch("os.killpg", side_effect=AssertionError("signalled a stopped pid")):
    runpy.run_path(sys.argv[0], run_name="__main__")
`,
      script,
      "terminal-stop",
      dir,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const report = parseJsonObject(result.stdout);
  assert.equal(report["pid"], 12345);
  assert.equal(report["stopped"], true);
  assert.equal(report["alreadyStopped"], true);
});

await test("doctor fails before recording when ffmpeg is unavailable", () => {
  const emptyPath = mkdtempSync(path.join(tmpdir(), "dogfood-path-"));
  const probe = mkdtempSync(path.join(tmpdir(), "dogfood-probe-"));
  try {
    const result = run(["doctor", "--json", "--run-dir", probe], { ...process.env, PATH: emptyPath });
    assert.equal(result.status, 2);
    const report = parseDoctorReport(result.stdout);
    assert.equal(report.ok, false);
    assert(report.errors.some(({ name }) => name === "ffmpeg"));
  } finally {
    rmSync(emptyPath, { recursive: true, force: true });
    rmSync(probe, { recursive: true, force: true });
  }
});

await test("doctor rejects an ffmpeg executable that cannot run", { skip: process.platform === "win32" }, () => {
  const bin = mkdtempSync(path.join(tmpdir(), "dogfood-bin-"));
  const probe = mkdtempSync(path.join(tmpdir(), "dogfood-probe-"));
  const ffmpeg = path.join(bin, "ffmpeg");
  writeFileSync(ffmpeg, "#!/bin/sh\nexit 127\n");
  chmodSync(ffmpeg, 0o755);
  try {
    const result = run(["doctor", "--json", "--run-dir", probe], { ...process.env, PATH: bin });
    assert.equal(result.status, 2);
    const report = parseDoctorReport(result.stdout);
    assert.equal(report.ok, false);
    assert(report.errors.some(({ name, detail }) => name === "ffmpeg" && detail.includes("exit 127")));
  } finally {
    rmSync(bin, { recursive: true, force: true });
    rmSync(probe, { recursive: true, force: true });
  }
});

await test("doctor rejects ffmpeg without -fps_mode support", { skip: process.platform === "win32" }, () => {
  const bin = mkdtempSync(path.join(tmpdir(), "dogfood-bin-"));
  const probe = mkdtempSync(path.join(tmpdir(), "dogfood-probe-"));
  const ffmpeg = path.join(bin, "ffmpeg");
  writeFileSync(ffmpeg, "#!/bin/sh\necho 'full help without fps mode'\n");
  chmodSync(ffmpeg, 0o755);
  try {
    const result = run(["doctor", "--json", "--run-dir", probe], { ...process.env, PATH: bin });
    assert.equal(result.status, 2);
    const report = parseDoctorReport(result.stdout);
    assert(report.errors.some(({ name, detail }) => name === "ffmpeg" && detail.includes("-fps_mode")));
  } finally {
    rmSync(bin, { recursive: true, force: true });
    rmSync(probe, { recursive: true, force: true });
  }
});

await test(
  "failed contact-sheet retry preserves earlier images; validation needs no telemetry",
  { skip: process.platform === "win32" },
  () => {
    const runDir = fixture();
    const bin = mkdtempSync(path.join(tmpdir(), "dogfood-bin-"));
    const expected = path.join(runDir, "reports/contact_ffmpeg_001.jpg");
    const fakeFfmpeg = path.join(bin, "ffmpeg");
    writeFileSync(
      fakeFfmpeg,
      `#!/bin/sh
case " $* " in *" -fps_mode vfr "*) ;; *) exit 10;; esac
for arg do output=$arg; done
if [ "\${MOCK_FFMPEG_FAIL:-}" = 1 ]; then
  printf partial > "\${output%/*}/contact_ffmpeg_001.jpg"
  echo 'decode error' >&2
  exit 1
fi
printf jpg > "\${output%/*}/contact_ffmpeg_001.jpg"
`,
    );
    chmodSync(fakeFfmpeg, 0o755);
    try {
      const contact = run(["contact-sheet", runDir], { ...process.env, PATH: bin });
      assert.equal(contact.status, 0, contact.stderr);
      assert.deepEqual(parseJsonObject(contact.stdout)["contactSheets"], [expected]);

      const failed = run(["contact-sheet", runDir], { ...process.env, PATH: bin, MOCK_FFMPEG_FAIL: "1" });
      assert.equal(failed.status, 2);
      assert.match(failed.stderr, /decode error/);
      assert.equal(readFileSync(expected, "utf8"), "jpg");

      const valid = run(["validate", runDir]);
      assert.equal(valid.status, 0, valid.stderr);
      const report = parseValidateReport(valid.stdout);
      assert.equal(report.ok, true);
      assert.deepEqual(report.errors, []);
      assert.equal(report.counts.contact_sheets, 1);
      assert.equal(report.evidence_readiness.status, "ready");
      assert.equal("confidence" in report.raw, false);

      rmSync(expected);
      const invalid = run(["validate", runDir]);
      assert.equal(invalid.status, 2);
      assert(
        parseValidateReport(invalid.stdout).errors.some((error) =>
          error.includes("no nonempty regular contact sheets"),
        ),
      );

      writeFileSync(expected, "");
      writeFileSync(path.join(runDir, "frames/render-check.png"), "");
      const empty = run(["validate", runDir]);
      assert.equal(empty.status, 2);
      const emptyReport = parseValidateReport(empty.stdout);
      assert(emptyReport.errors.some((error) => error.includes("nonempty regular file: render-check")));
      assert(emptyReport.errors.some((error) => error.includes("no nonempty regular contact sheets")));
    } finally {
      rmSync(bin, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
    }
  },
);

await test("video analysis handles non-seekable WebM metadata, PTS timestamps, and ffprobe parsing", () => {
  const result = spawnSync(
    python,
    [
      "-B",
      "-c",
      `
import runpy
import sys
from pathlib import Path

analyzer = runpy.run_path(sys.argv[1])
globals_dict = analyzer["read_samples"].__globals__
FramePts = analyzer["FramePts"]

class FakeArray:
    shape = (100, 320, 3)
    def mean(self):
        return 128.0
    def std(self):
        return 20.0

class FakeDiff:
    size = 100
    def __gt__(self, threshold):
        class Mask:
            size = 100
            def sum(self):
                return 0
        return Mask()

class FakeCv2:
    CAP_PROP_FPS = 5
    CAP_PROP_FRAME_COUNT = 7
    COLOR_BGR2GRAY = 6
    @staticmethod
    def resize(frame, size, interpolation=None):
        return frame
    @staticmethod
    def cvtColor(frame, code):
        return FakeArray()
    @staticmethod
    def absdiff(a, b):
        return FakeDiff()

total_frames = 10

class FakeCapture:
    def __init__(self, path):
        self.index = 0
    def isOpened(self):
        return True
    def get(self, prop):
        if prop == FakeCv2.CAP_PROP_FPS:
            return 30.0
        if prop == FakeCv2.CAP_PROP_FRAME_COUNT:
            return -1.0
        raise AssertionError(prop)
    def read(self):
        if self.index >= total_frames:
            return False, None
        self.index += 1
        return True, FakeArray()
    def release(self):
        pass

FakeCv2.VideoCapture = staticmethod(lambda path: FakeCapture(path))
globals_dict["cv2"] = FakeCv2()
globals_dict["probe_frame_pts"] = lambda video: None

samples, meta = analyzer["read_samples"](Path("video.webm"), 6.0, 320, 320)
assert len(samples) == 2, len(samples)
assert meta["frame_count"] == 10, meta
assert abs(meta["duration_seconds"] - (10 / 30)) < 1e-6, meta
assert meta["fps"] == 30.0, meta

total_frames = 5
globals_dict["probe_frame_pts"] = lambda video: FramePts([0.0, 0.25, 0.5, 1.0, 1.5])
samples, meta = analyzer["read_samples"](Path("video.webm"), 2.0, 320, 320)
assert [round(sample.t, 6) for sample in samples] == [0.0, 0.5, 1.0, 1.5], [sample.t for sample in samples]
assert meta["frame_count"] == 5, meta
assert abs(meta["duration_seconds"] - (1.5 + 1.5 / 4)) < 1e-6, meta
assert abs(meta["fps"] - (4 / 1.5)) < 1e-6, meta

globals_dict["probe_frame_pts"] = lambda video: FramePts([0.0, 0.2, 0.4, 0.6, 0.8], 0.2)
samples, meta = analyzer["read_samples"](Path("video.webm"), 5.0, 320, 320)
assert meta["frame_count"] == 5, meta
assert abs(meta["duration_seconds"] - 1.0) < 1e-6, meta
assert abs(meta["fps"] - 5.0) < 1e-6, meta

total_frames = 10
globals_dict["probe_frame_pts"] = lambda video: FramePts([0.0, 0.15, 0.3])
samples, meta = analyzer["read_samples"](Path("video.webm"), 6.0, 320, 320)
assert [sample.frame_no for sample in samples] == [0, 5], [sample.frame_no for sample in samples]
assert all(abs(sample.t - sample.frame_no / 30.0) < 1e-9 for sample in samples), [sample.t for sample in samples]
assert meta["frame_count"] == 10, meta
assert abs(meta["duration_seconds"] - (10 / 30)) < 1e-6, meta
assert meta["fps"] == 30.0, meta

class FakeResult:
    returncode = 0
    stdout = "10.000000,0.200000\\n10.500000,0.200000\\n11.000000,0.200000\\n"

class FakeSubprocess:
    @staticmethod
    def run(*args, **kwargs):
        return FakeResult()

class FakeShutil:
    @staticmethod
    def which(name):
        return "/fake/ffprobe" if name == "ffprobe" else None

globals_dict["shutil"] = FakeShutil
globals_dict["subprocess"] = FakeSubprocess
assert analyzer["probe_frame_pts"](Path("video.webm")) == FramePts([0.0, 0.5, 1.0], 0.2)
FakeResult.stdout = "10.000000,N/A,0.200000\\n10.500000,N/A,0.200000\\n11.000000,N/A,0.200000\\n"
assert analyzer["probe_frame_pts"](Path("video.webm")) == FramePts([0.0, 0.5, 1.0], 0.2)
FakeResult.stdout = "10.000000\\n10.500000\\n11.000000\\n"
assert analyzer["probe_frame_pts"](Path("video.webm")) == FramePts([0.0, 0.5, 1.0])
`,
      analyzer,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

await test("video analysis selects top anomalies by score, aligns sync offsets, and checks image writes", () => {
  const result = spawnSync(
    python,
    [
      "-B",
      "-c",
      `
import json
import runpy
import sys
import tempfile
from pathlib import Path

analyzer = runpy.run_path(sys.argv[1])
sys.argv = ["analyze-video.py", "--video", "unused", "--out-dir", "unused", "--max-anomalies", "1"]
args = analyzer["parse_args"]()
Sample = analyzer["Sample"]
samples = [
    Sample(0, 0, 0.0, 128.0, 20.0, 0.0, 1.0, None),
    Sample(1, 1, 0.5, 128.0, 20.0, 0.9, 0.0, None),
    Sample(2, 2, 5.0, 255.0, 0.0, 0.1, 0.9, None),
]
detected = analyzer["detect_anomalies"](samples, args)
assert len(detected) == 1 and detected[0][0].idx == 2, [(s.idx, k) for s, k, _ in detected]
assert detected[0][1] == "white_blank"
args.max_anomalies = 2
ordered = analyzer["detect_anomalies"](samples, args)
assert [item[0].idx for item in ordered] == [1, 2], [item[0].idx for item in ordered]

with tempfile.TemporaryDirectory() as td:
    path = Path(td) / "actions.ndjson"
    rows = [
        {"kind": "sync", "wall": 1200, "video_t": 2.0, "target": "recording-start"},
        {"kind": "click", "wall": 1700, "target": "Save"},
        {"kind": "sync", "wall": 1800, "video_t": 3.0, "target": "later"},
    ]
    path.write_text("\\n".join(json.dumps(row) for row in rows) + "\\n")
    actions = analyzer["load_actions"](path)
    assert [(action.kind, action.target) for action in actions] == [("click", "Save")], actions
    assert abs(actions[0].t - 2.5) < 1e-6, actions
    assert analyzer["nearest_action"](actions, 2.0) is None
    correlated = analyzer["nearest_action"](actions, 2.6)
    assert correlated is not None and correlated["kind"] == "click", correlated

    preferred = Path(td) / "preferred.ndjson"
    preferred.write_text(
        "\\n".join(
            json.dumps(row)
            for row in [
                {"kind": "start_recording", "wall": 500},
                {"kind": "sync", "wall": 1200, "video_t": 2.0},
                {"kind": "click", "wall": 1700, "target": "Save"},
            ]
        )
        + "\\n"
    )
    preferred_actions = analyzer["load_actions"](preferred)
    click = next(action for action in preferred_actions if action.kind == "click")
    assert abs(click.t - 2.5) < 1e-6, preferred_actions

globals_dict = analyzer["write_image"].__globals__

class FailingCv2:
    @staticmethod
    def imwrite(path, frame):
        return False

globals_dict["cv2"] = FailingCv2()
with tempfile.TemporaryDirectory() as td:
    try:
        analyzer["write_image"](Path(td) / "missing.jpg", None)
    except RuntimeError as exc:
        assert "could not write image" in str(exc), exc
    else:
        raise AssertionError("expected RuntimeError from failed imwrite")
`,
      analyzer,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

await test("video analysis validates explicit actions and positive args before creating directories", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "dogfood-analyze-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const video = path.join(dir, "video.webm");
  writeFileSync(video, "video");
  const missingOut = path.join(dir, "out-missing-actions");
  const missing = spawnSync(
    python,
    [analyzer, "--video", video, "--out-dir", missingOut, "--actions", path.join(dir, "missing.ndjson")],
    { encoding: "utf8" },
  );
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /actions file not found/);
  assert.equal(existsSync(missingOut), false);

  const badFpsOut = path.join(dir, "out-bad-fps");
  const badFps = spawnSync(python, [analyzer, "--video", video, "--out-dir", badFpsOut, "--sample-fps", "0"], {
    encoding: "utf8",
  });
  assert.equal(badFps.status, 2, badFps.stderr);
  assert.match(badFps.stderr, /--sample-fps must be positive/);
  assert.equal(existsSync(badFpsOut), false);

  const badTileOut = path.join(dir, "out-bad-tile");
  const badTile = spawnSync(python, [analyzer, "--video", video, "--out-dir", badTileOut, "--tile-cols", "0"], {
    encoding: "utf8",
  });
  assert.equal(badTile.status, 2, badTile.stderr);
  assert.match(badTile.stderr, /--tile-cols must be positive/);
  assert.equal(existsSync(badTileOut), false);
});

await test("validate rejects non-ok terminal-state snapshots", (t) => {
  const runDir = fixture();
  const expected = path.join(runDir, "reports/contact_ffmpeg_001.jpg");
  writeFileSync(expected, "jpg");
  const logs = path.join(runDir, "logs");
  mkdirSync(logs);
  const snapshot = path.join(logs, "terminal-state.final.json");
  t.after(() => rmSync(runDir, { recursive: true, force: true }));
  for (const payload of [
    { ok: false, stale: true },
    { origin: "http://127.0.0.1:0", result: { ok: false, stale: true } },
    { success: true, data: { result: { ok: false, stale: true } } },
  ]) {
    writeFileSync(snapshot, JSON.stringify(payload));
    const rejected = run(["validate", runDir]);
    assert.equal(rejected.status, 2, rejected.stderr);
    const report = parseValidateReport(rejected.stdout);
    assert.ok(
      report.errors.some((error) => error.includes("terminal-state snapshot is not ok: terminal-state.final.json")),
    );
    assert.ok(report.errors.some((error) => error.includes("stale reconnect buffer")));
  }
  for (const payload of [
    { ok: true, text: "ready" },
    { origin: "http://127.0.0.1:0", result: { ok: true, text: "ready" } },
    { success: true, data: { result: { ok: true, text: "ready" } } },
  ]) {
    writeFileSync(snapshot, JSON.stringify(payload));
    const accepted = run(["validate", runDir]);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(parseValidateReport(accepted.stdout).ok, true);
  }
});

await test("vfr action, sync, and validate never create a missing run directory", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "dogfood-missing-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = path.join(dir, "new-run");
  const commands = [
    { name: "action", args: ["action", missing, "click", "Save"] },
    { name: "sync", args: ["sync", missing] },
    { name: "validate", args: ["validate", missing] },
  ];
  for (const command of commands) {
    const result = run(command.args);
    assert.equal(result.status, 2, `${command.name}: ${result.stderr}`);
    assert.match(result.stderr, /run directory not found/);
    assert.equal(existsSync(missing), false, `${command.name} must not create a missing run directory`);
  }
});

await test("vfr terminal-start treats only options before -- as help and validates before logs", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "dogfood-ttyd-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = run(["terminal-start", path.join(dir, "run")]);
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /requires -- before the terminal command/);
  assert.doesNotMatch(missing.stderr, /Traceback/);
  const help = run(["terminal-start", "--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /usage: vfr\.py terminal-start/);
  assert.match(help.stdout, /-- COMMAND \[ARG \.\.\.\]/);
  const rootHelp = run(["--help"]);
  assert.equal(rootHelp.status, 0, rootHelp.stderr);
  assert.match(rootHelp.stdout, /terminal-start/);

  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const emptyBin = path.join(dir, "empty-bin");
  mkdirSync(emptyBin);
  const argsFile = path.join(dir, "ttyd-args.txt");
  const ttydEnv = { ...process.env, PATH: bin };
  const validationEnv = { ...process.env, PATH: emptyBin };
  if (process.platform !== "win32") {
    writeFileSync(path.join(bin, "ttyd"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\nexit 7\n`, {
      mode: 0o755,
    });
    const runDir = path.join(dir, "run-cli");
    const passed = run(
      ["terminal-start", runDir, "--cwd", dir, "--ready-timeout", "0.2", "--", "sh", "--help"],
      ttydEnv,
    );
    assert.equal(passed.status, 2, passed.stderr);
    assert.doesNotMatch(passed.stdout, /usage: vfr\.py terminal-start/);
    const recorded = readFileSync(argsFile, "utf8").split("\n").filter(Boolean);
    assert.equal(recorded.at(-2), "sh");
    assert.equal(recorded.at(-1), "--help");
  }

  const badPortRun = path.join(dir, "run-bad-port");
  const badPort = run(["terminal-start", badPortRun, "--port", "0", "--", "sh"], validationEnv);
  assert.equal(badPort.status, 2, badPort.stderr);
  assert.match(badPort.stderr, /port must be between 1 and 65535/);
  assert.equal(existsSync(path.join(badPortRun, "logs")), false);

  const fileRun = path.join(dir, "run-file");
  writeFileSync(fileRun, "not a directory");
  const badRun = run(["terminal-start", fileRun, "--", "sh"], validationEnv);
  assert.equal(badRun.status, 2, badRun.stderr);
  assert.match(badRun.stderr, /run path is not a directory/);
});

await test(
  "vfr terminal-start writes cleanup metadata before waiting and stops ttyd on SIGTERM",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "dogfood-ttyd-abort-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "ttyd"), "#!/bin/sh\nexec /bin/sleep 30\n", { mode: 0o755 });
    const runDir = path.join(dir, "run");
    const child = spawn(python, [script, "terminal-start", runDir, "--ready-timeout", "30", "--", "sh"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: bin },
    });
    let childPid = 0;
    try {
      const metadataPath = path.join(runDir, "terminal.json");
      const pidPath = path.join(runDir, "ttyd.pid");
      const deadline = Date.now() + 5000;
      while (!existsSync(metadataPath) || !existsSync(pidPath)) {
        if (Date.now() > deadline) {
          throw new Error("terminal metadata was not written before readiness wait");
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 25);
        });
      }
      const metadata = parseJsonObject(readFileSync(metadataPath, "utf8"));
      assert.equal(typeof metadata["pid"], "number");
      childPid = Number(metadata["pid"]);
      assert.ok(childPid > 0);
      assert.equal(readFileSync(pidPath, "utf8").trim(), String(childPid));
      child.kill("SIGTERM");
      /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
      const exitPromise = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      const exit = await exitPromise;
      assert.ok(exit.code !== 0 || exit.signal !== null);
      const updated = parseJsonObject(readFileSync(metadataPath, "utf8"));
      assert.equal(updated["aborted"], true);
      assert.equal(updated["ready"], false);
      assert.equal(updated["stopped"], true);
      assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
      assert.throws(() => process.kill(-childPid, 0), { code: "ESRCH" });
    } finally {
      if (childPid > 0) {
        killQuietly(-childPid, "SIGKILL");
        killQuietly(childPid, "SIGKILL");
      }
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        killQuietly(child.pid, "SIGKILL");
        await new Promise((resolve) => {
          child.once("exit", resolve);
        });
      }
    }
  },
);

await test(
  "vfr terminal-stop rejects legacy non-ttyd pids without signalling them",
  { skip: process.platform === "win32" },
  (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "dogfood-stale-pid-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const result = spawnSync(
      python,
      [
        "-B",
        "-c",
        `
import json, os, subprocess, sys
from pathlib import Path

leader = subprocess.Popen(["/bin/sleep", "10"], preexec_fn=os.setpgrp)
try:
    Path(sys.argv[2], "terminal.json").write_text(json.dumps({"pid": leader.pid}))
    result = subprocess.run(
        [sys.executable, sys.argv[1], "terminal-stop", sys.argv[2]],
        capture_output=True,
        text=True,
        timeout=5,
    )
    assert result.returncode == 2, (result.returncode, result.stdout, result.stderr)
    assert "identity" in result.stderr, result.stderr
    assert leader.poll() is None, "non-ttyd process must remain alive"
finally:
    leader.kill()
    leader.wait()
`,
        script,
        dir,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
  },
);

/**
 * @param {number} pid
 * @param {NodeJS.Signals | number} signal
 */
function killQuietly(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error instanceof Error) {
      return;
    }
    throw error;
  }
}
