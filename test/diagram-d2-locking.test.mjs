import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { verifyPng } from "../skills/diagram-creation/scripts/verify_png.mjs";
import {
  createTempWorkspace,
  HAS_POSIX_SHELL,
  hasCommand,
  installFastRenderTools,
  prependPath,
  RENDER_D2_SCRIPT,
  runScript,
} from "./fixtures/diagram-render.mjs";

const d2FastEnv = { skip: !(HAS_POSIX_SHELL && hasCommand("python3")) };

/**
 * @typedef {{
 *   child: import("node:child_process").ChildProcessWithoutNullStreams,
 *   exited: boolean,
 *   code: number | null,
 *   signal: NodeJS.Signals | null,
 *   stderr: string,
 *   closed: Promise<void>,
 * }} RaceProcess
 */

/**
 * @param {() => boolean} predicate
 * @param {string} description
 * @returns {Promise<void>}
 */
async function waitForPublication(predicate, description) {
  const deadline = Date.now() + 30000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `timed out: ${description}`);
    await setTimeout(10);
  }
}

/** @param {string} tmp */
function createPublicationRace(tmp) {
  const bin = path.join(tmp, "bin");
  mkdirSync(bin);
  installFastRenderTools(bin);
  writeFileSync(
    path.join(bin, "node"),
    `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const role = process.env.RACE_ROLE;
const mark = (name) => process.env.RACE_MARKS + "/" + role + "-" + name;
if (
  role &&
  process.env.RACE_MARKS &&
  args[0]?.endsWith("file_ops.mjs") &&
  (args[1] === "rename" || args[1] === "link")
) {
  fs.appendFileSync(mark("operations"), JSON.stringify(args.slice(1)) + "\\n");
  if (args[1] === "link" && args[2].includes(".diagram-publish.")) {
    if ((role === "A" && args[3].endsWith(".svg")) || (role === "B" && args[3].endsWith(".png"))) {
      fs.writeFileSync(mark("paused"), String(process.pid));
      const deadline = Date.now() + 30000;
      while (!fs.existsSync(mark("resume"))) {
        if (Date.now() > deadline) throw new Error("publication gate timed out");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    if (role === "A" && args[3].endsWith(".png")) process.exit(73);
  }
}
const result = spawnSync(process.env.REAL_NODE, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`,
    { mode: 0o755 },
  );
  const input = path.join(tmp, "input.d2");
  writeFileSync(input, "a -> b\n");
  /** @type {RaceProcess[]} */
  const processes = [];

  return {
    input,
    bin,
    /** @param {string} name */
    mark: (name) => path.join(tmp, name),
    /**
     * @param {string} role
     * @param {string} output
     * @returns {RaceProcess}
     */
    start(role, output) {
      const child = spawn(RENDER_D2_SCRIPT, ["--no-review-images", input, output], {
        cwd: tmp,
        detached: true,
        env: {
          ...process.env,
          BASH_ENV: "/dev/null",
          PATH: prependPath(bin),
          REAL_NODE: process.execPath,
          RACE_ROLE: role,
          RACE_MARKS: tmp,
        },
      });
      /** @type {Promise<void>} */
      const closed = new Promise((resolve) => {
        child.on("close", () => {
          resolve();
        });
      });
      /** @type {RaceProcess} */
      const result = { child, exited: false, code: null, signal: null, stderr: "", closed };
      child.stdout.resume();
      child.stderr.on("data", (/** @type {Buffer | string} */ data) => {
        result.stderr += String(data);
      });
      child.on("exit", (code, signal) => {
        result.exited = true;
        result.code = code;
        result.signal = signal;
      });
      processes.push(result);
      return result;
    },
    async [Symbol.asyncDispose]() {
      for (const { child } of processes) {
        if (child.pid === undefined) {
          continue;
        }
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") {
            throw error;
          }
        }
      }
      await Promise.all(processes.map(({ closed }) => closed));
    },
  };
}

await test(
  "competing live publishers preserve originals through rollback and path aliases",
  { ...d2FastEnv, concurrency: 3 },
  async (t) => {
    await Promise.all(
      ["absolute", "relative", "symlink"].map((alias) =>
        t.test(alias, async (subtest) => {
          using workspace = createTempWorkspace("diagram-d2-live-race-");
          await using race = createPublicationRace(workspace.path);
          const output = path.join(workspace.path, "flow");
          writeFileSync(`${output}.svg`, "old svg");
          writeFileSync(`${output}.png`, "old png");
          symlinkSync(workspace.path, path.join(workspace.path, "alias"), "dir");
          let otherOutput = output;
          if (alias === "relative") {
            otherOutput = "./flow";
          } else if (alias === "symlink") {
            otherOutput = path.join(workspace.path, "alias", "flow");
          }

          const a = race.start("A", output);
          await waitForPublication(() => existsSync(race.mark("A-paused")) || a.exited, "A before its SVG link");
          assert.equal(a.exited, false, a.stderr);
          assert.equal(existsSync(`${output}.svg`), false);
          assert.equal(existsSync(`${output}.png`), false);

          const independent = runScript(
            RENDER_D2_SCRIPT,
            ["--no-review-images", race.input, path.join(workspace.path, "independent")],
            { env: { PATH: prependPath(race.bin), REAL_NODE: process.execPath } },
          );
          assert.equal(independent.status, 0, independent.stderr);

          const b = race.start("B", otherOutput);
          await waitForPublication(
            () => existsSync(race.mark("B-paused")) || b.exited,
            "B rejected or before its PNG link",
          );
          const bEnteredPublication = existsSync(race.mark("B-paused"));
          if (bEnteredPublication) {
            assert.equal(existsSync(`${output}.svg`), true);
            assert.equal(existsSync(`${output}.png`), false);
          }
          writeFileSync(race.mark("A-resume"), "");
          await a.closed;
          if (bEnteredPublication) {
            assert.equal(readFileSync(`${output}.png`, "utf8"), "old png");
          }
          writeFileSync(race.mark("B-resume"), "");
          await b.closed;

          const svg = existsSync(`${output}.svg`) ? readFileSync(`${output}.svg`, "utf8") : "missing";
          const png = existsSync(`${output}.png`) ? readFileSync(`${output}.png`, "utf8") : "missing";
          subtest.diagnostic(JSON.stringify({ alias, a: a.code, b: b.code, bEnteredPublication, svg, png }));
          assert.equal(svg, "old svg", "concurrent failure must restore the original SVG");
          assert.equal(png, "old png");
          assert.notEqual(a.code, 0);
          assert.notEqual(b.code, 0);
          assert.match(b.stderr, /another renderer is publishing/);
          assert.equal(existsSync(race.mark("B-operations")), false, "loser must not move or link either output");
        }),
      ),
    );
  },
);

await test(
  "publication lock survives a killed shell until its live child exits, then releases",
  d2FastEnv,
  async () => {
    using workspace = createTempWorkspace("diagram-d2-lock-lifetime-");
    await using race = createPublicationRace(workspace.path);
    const output = path.join(workspace.path, "flow");
    writeFileSync(`${output}.svg`, "old svg");
    writeFileSync(`${output}.png`, "old png");

    const a = race.start("A", output);
    await waitForPublication(() => existsSync(race.mark("A-paused")) || a.exited, "A before its SVG link");
    assert.equal(a.exited, false, a.stderr);
    a.child.kill("SIGKILL");
    await waitForPublication(() => a.exited, "killed Bash owner");
    assert.equal(a.signal, "SIGKILL");

    const b = race.start("B", output);
    await waitForPublication(
      () => b.exited || existsSync(race.mark("B-paused")),
      "contender while orphaned publisher is live",
    );
    assert.equal(b.exited, true, "must not steal the live child's lock");
    await b.closed;
    assert.notEqual(b.code, 0);
    assert.match(b.stderr, /another renderer is publishing/);
    assert.equal(existsSync(race.mark("B-operations")), false);

    writeFileSync(race.mark("A-resume"), "");
    await a.closed;

    const retry = runScript(RENDER_D2_SCRIPT, ["--no-review-images", race.input, output], {
      env: { PATH: prependPath(race.bin), REAL_NODE: process.execPath },
    });
    assert.equal(retry.status, 0, `${retry.stdout}\n${retry.stderr}`);
    assert.match(readFileSync(`${output}.svg`, "utf8"), /<svg/);
    assert.ok(verifyPng(`${output}.png`).width > 0);
    const backup = readdirSync(workspace.path).find((name) => name.startsWith(".diagram-backup."));
    assert.ok(backup !== undefined && backup.length > 0);
    assert.equal(readFileSync(path.join(workspace.path, backup, "render.svg"), "utf8"), "old svg");
    assert.equal(readFileSync(path.join(workspace.path, backup, "render.png"), "utf8"), "old png");
  },
);
