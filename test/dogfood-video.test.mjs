import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { isRecord } from "../test-support/source-files.mjs";
import { jsonObject, python, runVfr, scripts, workspace } from "./fixtures/dogfood.mjs";

const analyzer = join(scripts, "analyze-video.py");
const ci = process.env["CI"] === "true";
const ffmpegAvailable = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"]).status === 0);
let videoPython = python;
if (ci) {
  // Standalone CI shards may start before lint:python prepares the script environment.
  execFileSync("uv", ["sync", "--locked", "--script", analyzer]);
  videoPython = execFileSync("uv", ["python", "find", "--script", analyzer], { encoding: "utf8" }).trim();
}
const videoAvailable = ffmpegAvailable && spawnSync(videoPython, ["-c", "import cv2, numpy, PIL"]).status === 0;
if (ci) {
  assert.ok(videoAvailable, "Prepare the locked analyzer environment with npm run lint:python and install FFmpeg");
}
const videoOptions = { skip: !videoAvailable && "FFmpeg and analyzer Python dependencies are required" };

/** @param {readonly string[]} args */
function ffmpeg(args) {
  return execFileSync("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", ...args], { stdio: "pipe" });
}

/** @param {string} video @param {string} out @param {readonly string[]} args @param {NodeJS.ProcessEnv} [env] */
function analyze(video, out, args, env = process.env) {
  return spawnSync(videoPython, ["-B", analyzer, "--video", video, "--out-dir", out, ...args], {
    encoding: "utf8",
    env,
  });
}

/** @param {string} out */
function manifest(out) {
  const report = jsonObject(readFileSync(join(out, "reports/manifest.json"), "utf8"));
  const summary = report["summary"];
  const artifacts = report["artifacts"];
  const findings = report["top_findings"];
  assert.ok(isRecord(summary) && isRecord(artifacts));
  assert.ok(Array.isArray(findings) && findings.every(isRecord));
  return { summary, artifacts, findings };
}

/** @param {string} source */
function color(source) {
  return ["-f", "lavfi", "-i", `color=c=${source}`];
}

for (const { name, args, error } of [
  { name: "missing explicit actions", args: ["--actions", "missing.ndjson"], error: /actions file not found/ },
  { name: "nonpositive sample rate", args: ["--sample-fps", "0"], error: /--sample-fps must be positive/ },
  { name: "nonpositive sheet columns", args: ["--tile-cols", "0"], error: /--tile-cols must be positive/ },
]) {
  await test(`analyzer rejects ${name} before creating output`, (t) => {
    const dir = workspace(t);
    const video = join(dir, "video.webm");
    writeFileSync(video, "not opened during CLI validation");
    const out = join(dir, "out");
    const result = spawnSync(python, ["-B", analyzer, "--video", video, "--out-dir", out, ...args], {
      encoding: "utf8",
      cwd: dir,
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, error);
    assert.equal(existsSync(out), false);
  });
}

await test(
  "streamed WebM retains every half-second frame in contact sheets and reports its decoded duration",
  videoOptions,
  (t) => {
    const dir = workspace(t);
    const video = join(dir, "video.webm");
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=160x120:r=2:d=3.5", "-live", "1", video]);
    const args = ["--sample-fps=6", "--contact-fps=2", "--tile-cols=1", "--tile-rows=1"];
    for (const { name, env } of [
      { name: "probed", env: process.env },
      { name: "without-ffprobe", env: { ...process.env, PATH: dir } },
    ]) {
      const out = join(dir, name);
      const result = analyze(video, out, args, env);
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
      assert.equal(jsonObject(result.stdout)["samples"], 7, name);
      const { summary, artifacts } = manifest(out);
      assert.equal(summary["frame_count"], 7, name);
      assert.equal(summary["fps"], 2, name);
      assert.equal(summary["duration_seconds"], 3.5, name);
      const sheets = artifacts["contact_sheets"];
      assert.ok(Array.isArray(sheets) && sheets.every((sheet) => typeof sheet === "string"));
      assert.equal(sheets.length, 7, name);
      for (const sheet of sheets) {
        assert.ok(readFileSync(join(out, sheet)).length > 0);
      }
    }
  },
);

await test(
  "VFR MP4 selects the highest-scored finding, pairs it with the preceding action, and extracts the exact frame",
  videoOptions,
  (t) => {
    const dir = workspace(t);
    const video = join(dir, "vfr.mp4");
    const actions = join(dir, "actions.ndjson");
    const out = join(dir, "out");
    ffmpeg([
      ...color("0x112233:s=160x120:r=30:d=2.4"),
      ...color("0x88aacc:s=160x120:r=10:d=3.6"),
      ...color("white:s=160x120:r=30:d=0.4"),
      ...color("0xc0c0c0:s=4x4:r=30:d=0.4"),
      ...color("0x88aacc:s=160x120:r=30:d=1"),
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
    ]);
    writeFileSync(
      actions,
      [
        { kind: "start_recording", wall: 500 },
        { kind: "sync", wall: 1200, video_t: 5 },
        { kind: "future", wall: 2400 },
        { kind: "click", wall: 1700, target: "Save" },
        { kind: "focus", wall: 1700, target: "Save" },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    const result = analyze(video, out, ["--sample-fps=6", "--max-anomalies=1", "--actions", actions]);
    assert.equal(result.status, 0, result.stderr);
    const { findings, summary } = manifest(out);
    const [white] = findings;
    assert.equal(findings.length, 1);
    assert.ok(white);
    assert.equal(white["kind"], "white_blank");
    const target = white["frame_no"];
    assert.ok(typeof target === "number");
    const timestamps = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "frame=best_effort_timestamp_time",
        "-of",
        "csv=p=0",
        video,
      ],
      { encoding: "utf8" },
    )
      .trim()
      .split("\n")
      .map((line) => Number.parseFloat(line))
      .filter(Number.isFinite);
    assert.ok(
      new Set(timestamps.slice(1).map((time, index) => (time - (timestamps[index] ?? time)).toFixed(2))).size > 1,
    );
    assert.equal(summary["frame_count"], timestamps.length);
    const time = white["time"];
    assert.ok(typeof time === "number" && time >= 6 && time < 6.4);
    assert.equal(time, timestamps[target]);
    const { details, evidence } = white;
    assert.ok(isRecord(details) && isRecord(evidence) && typeof evidence["during"] === "string");
    assert.deepEqual(details["nearest_action"], { kind: "click", target: "Save", t: 5.5, seconds_before: time - 5.5 });

    // Match the moving marker against independently decoded neighboring frames, not an approximate seek.
    const decode = (/** @type {string} */ input, /** @type {string} */ filter) =>
      ffmpeg([
        "-i",
        input,
        "-vf",
        filter,
        "-fps_mode",
        "passthrough",
        "-c:v",
        "rawvideo",
        "-threads",
        "1",
        "-f",
        "rawvideo",
        "-",
      ]);
    const frames = decode(video, `select=between(n\\,${target - 1}\\,${target + 1}),format=gray`);
    const frameBytes = 160 * 120;
    assert.equal(frames.length, 3 * frameBytes);
    const markers = [0, 1, 2].map((index) => markerX(frames.subarray(index * frameBytes, (index + 1) * frameBytes)));
    const actual = markerX(decode(evidence["during"], "format=gray"));
    assert.equal(actual, markers[1]);
    assert.notEqual(actual, markers[0]);
    assert.notEqual(actual, markers[2]);
  },
);

/** @param {Buffer} pixels */
function markerX(pixels) {
  const x = [...pixels.subarray(0, 160 * 4)].findIndex((luma) => luma < 225);
  assert.ok(x >= 0, "expected a dark marker in the top four rows");
  return x % 160;
}

for (const { name, sources, ignored, expected } of /** @type {const} */ ([
  {
    name: "all white",
    sources: [["white", 3]],
    ignored: 0,
    expected: [
      ["white_blank", 0],
      ["white_blank", 1],
      ["white_blank", 2],
    ],
  },
  {
    name: "all black",
    sources: [["black", 3]],
    ignored: 0,
    expected: [
      ["black_blank", 0],
      ["black_blank", 1],
      ["black_blank", 2],
    ],
  },
  {
    name: "brief warmup and a later blank",
    sources: [
      ["white", 1],
      ["gray", 2],
      ["white", 1],
    ],
    ignored: 2,
    expected: [["white_blank", 3]],
  },
  {
    name: "stuck startup with late recovery",
    sources: [
      ["black", 3],
      ["gray", 1],
    ],
    ignored: 2,
    expected: [
      ["black_blank", 2],
      ["major_change", 3],
    ],
  },
])) {
  await test(`analyzer distinguishes ${name}`, videoOptions, (t) => {
    const dir = workspace(t);
    const video = join(dir, "blank.mp4");
    const out = join(dir, "out");
    ffmpeg([
      ...sources.flatMap(([shade, seconds]) => color(`${shade}:s=64x48:r=1:d=${seconds}`)),
      ...(sources.length > 1 ? ["-filter_complex", `concat=n=${sources.length}:v=1:a=0`] : []),
      video,
    ]);
    const result = analyze(video, out, ["--sample-fps=1"]);
    assert.equal(result.status, 0, result.stderr);
    const { findings, summary } = manifest(out);
    assert.equal(summary["initial_blank_samples_ignored"], ignored);
    assert.deepEqual(
      findings.map((finding) => [finding["kind"], finding["time"]]),
      expected,
    );
  });
}

await test(
  "a failed contact-sheet retry preserves the last complete images",
  { skip: !ffmpegAvailable || process.platform === "win32" },
  (t) => {
    const dir = workspace(t);
    const video = join(dir, "video.webm");
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=160x120:r=2:d=2", video]);
    const initial = runVfr(["contact-sheet", dir]);
    assert.equal(initial.status, 0, initial.stderr);
    const sheets = jsonObject(initial.stdout)["contactSheets"];
    assert.ok(Array.isArray(sheets) && sheets.every((sheet) => typeof sheet === "string"));
    assert.ok(sheets.length > 0);
    const earlier = sheets.map((sheet) => readFileSync(sheet));
    const reports = join(dir, "reports");
    const contents = readdirSync(reports);
    // Reproduce a decoder that emits one partial sheet before failing.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "ffmpeg"),
      `#!/bin/sh
for output do :; done
printf partial > "\${output%/*}/contact_ffmpeg_001.jpg"
echo 'decode error after partial output' >&2
exit 1
`,
      { mode: 0o755 },
    );
    const failed = runVfr(["contact-sheet", dir], { encoding: "utf8", env: { ...process.env, PATH: bin } });
    assert.equal(failed.status, 2, failed.stderr);
    assert.match(failed.stderr, /decode error after partial output/);
    assert.deepEqual(readdirSync(reports), contents);
    assert.deepEqual(
      sheets.map((sheet) => readFileSync(sheet)),
      earlier,
    );
  },
);

await test("analyzer reports a failed evidence write instead of returning a manifest", videoOptions, (t) => {
  const dir = workspace(t);
  const video = join(dir, "blank.mp4");
  ffmpeg([...color("black:s=64x48:r=1:d=1"), video]);
  const out = join(dir, "out");
  mkdirSync(join(out, "keyframes/VIS-001.000000000ms.during.jpg"), { recursive: true });
  const result = analyze(video, out, []);
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /could not write image/);
  assert.equal(existsSync(join(out, "reports/manifest.json")), false);
});
