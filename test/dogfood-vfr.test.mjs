import assert from "node:assert/strict";
import {
  chmodSync,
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
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "skills/dogfood/scripts/vfr.py");
const pythonCommand = process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3");
const pythonProbe = spawnSync(pythonCommand, ["-c", "import sys; print(sys.executable)"], {
  encoding: "utf8",
});
const python =
  pythonProbe.error === undefined && typeof pythonProbe.stdout === "string" ? pythonProbe.stdout.trim() : "";
assert.ok(python.length > 0, "Python 3 is required for dogfood tests");

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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
  assert.equal(typeof parsed.ok, "boolean");
  assert.ok(Array.isArray(parsed.errors), "doctor report must include errors array");
  const errors = parsed.errors.map((entry) => {
    assert.ok(isRecord(entry) && typeof entry.name === "string" && typeof entry.detail === "string");
    return { name: entry.name, detail: entry.detail };
  });
  return { ok: parsed.ok, errors };
}

/**
 * @param {string} stdout
 */
function parseValidateReport(stdout) {
  const parsed = parseJsonObject(stdout);
  assert.equal(typeof parsed.ok, "boolean");
  assert.ok(Array.isArray(parsed.errors) && parsed.errors.every((item) => typeof item === "string"));
  assert.ok(isRecord(parsed.counts) && typeof parsed.counts.contact_sheets === "number");
  assert.ok(isRecord(parsed.evidence_readiness) && typeof parsed.evidence_readiness.status === "string");
  return {
    raw: parsed,
    ok: parsed.ok,
    errors: parsed.errors,
    counts: { contact_sheets: parsed.counts.contact_sheets },
    evidence_readiness: { status: parsed.evidence_readiness.status },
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
               0.0, 1.0, None, None)
        for i, mean in enumerate(means)
    ]

for mean, kind in [(255, "white_blank"), (0, "black_blank")]:
    blank = samples([mean] * 10)
    assert analyzer["initial_blank_sample_ids"](blank, args) == set(), kind
    assert [finding[1] for finding in analyzer["detect_anomalies"](blank, args)] == [kind] * 10

    startup = samples([mean, mean, 128, 128, mean])
    assert analyzer["initial_blank_sample_ids"](startup, args) == {0, 1, 2}
    findings = analyzer["detect_anomalies"](startup, args)
    assert [(sample.idx, detected) for sample, detected, _ in findings] == [(4, kind)]
`,
      path.join(root, "skills/dogfood/scripts/analyze-video.py"),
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
      path.join(root, "skills/dogfood/scripts/analyze-video.py"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

const hasCv2AndFfmpeg =
  spawnSync(python, ["-c", "import cv2, numpy, PIL"], { encoding: "utf8" }).status === 0 &&
  spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).status === 0;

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
        python,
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
          path.join(root, "skills/dogfood/scripts/analyze-video.py"),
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

await test("vfr port polling uses a 25ms interval", () => {
  const result = spawnSync(
    python,
    [
      "-B",
      "-c",
      `
import runpy
import sys
from contextlib import nullcontext
from types import SimpleNamespace

vfr = runpy.run_path(sys.argv[1])
globals_dict = vfr["wait_for_port"].__globals__
state = {"now": 0.0}
sleeps = []
attempts = {"count": 0}

class FakeTime:
    @staticmethod
    def time():
        return state["now"]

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
    assert.ok(checks.some((check) => isRecord(check) && check.name === "run-dir-writable" && check.detail === cwd));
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
  assert.equal(parseJsonObject(result.stdout).pid, pid);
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
    Path(sys.argv[2], "terminal.json").write_text(json.dumps({"pid": leader.pid}))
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
  assert.equal(parseJsonObject(result.stdout).stopped, true);
  assert.equal(parseJsonObject(readFileSync(path.join(dir, "terminal.json"), "utf8")).stopped, true);
});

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
  assert.equal(report.pid, 12345);
  assert.equal(report.stopped, true);
  assert.equal(report.alreadyStopped, true);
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
  writeFileSync(
    ffmpeg,
    "#!/bin/sh\ncase \" $* \" in *\" -version \"*) echo 'ffmpeg version 4.4.2';; *) echo 'full help without fps mode';; esac\n",
  );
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
case " $* " in *" -vsync "*) exit 9;; esac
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
      assert.deepEqual(parseJsonObject(contact.stdout).contactSheets, [expected]);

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
