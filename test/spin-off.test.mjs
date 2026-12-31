import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isRecord, parseJson } from "../test-support/source-files.mjs";

const script = fileURLToPath(new URL("../skills/spin-off/scripts/spin-off.mjs", import.meta.url));
const pocketMuxPreload = new URL("./fixtures/spin-off-pocketmux.mjs", import.meta.url).href;
const name = "Catalog / export";
const directive = "Benchmark only.\nDo not run $(touch unexpected);";
const unix = { skip: process.platform === "win32" };

/**
 * @param {string} text
 * @returns {Record<string, unknown>}
 */
function parseJsonObject(text) {
  const value = parseJson(text);
  assert.ok(isRecord(value), "Expected JSON object");
  return value;
}

/**
 * @param {import("node:test").TestContext} t
 */
function fixture(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), "spin-off-"));
  t.after(() => temp.remove());
  const cwd = realpathSync(temp.path);
  const source = join(cwd, "saved session.jsonl");
  const journal = '{"type":"session","id":"original"}\n{"type":"message","text":"preserve me"}\n';
  writeFileSync(source, journal);
  /** @type {Record<string, string>} */
  const env = { HOME: cwd, USERPROFILE: cwd, PATH: cwd, PI_SESSION_FILE: source, PI_SESSION_ID: "original" };
  writeFileSync(join(cwd, "pi"), `#!${process.execPath}\n`, { mode: 0o755 });
  writeFileSync(
    join(cwd, "tmux"),
    `#!${process.execPath}
const args = process.argv.slice(2);
require("node:fs").writeFileSync("tmux.json", JSON.stringify(args), { flag: "wx" });
console.log(args[args.indexOf("-s") + 1] + ":" + args[args.indexOf("-c") + 1]);
`,
    { mode: 0o755 },
  );

  /**
   * @param {string[]} [args]
   * @param {string} [input]
   */
  function run(args = [name, cwd], input = directive) {
    const result = spawnSync(process.execPath, ["--import", pocketMuxPreload, script, ...args], {
      cwd,
      env,
      input,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.equal(readFileSync(source, "utf8"), journal);
    assert.equal(existsSync(join(cwd, "unexpected")), false);
    const requestPath = join(cwd, "request.json");
    const request = existsSync(requestPath) ? parseJsonObject(readFileSync(requestPath, "utf8")) : null;
    const tmuxPath = join(cwd, "tmux.json");
    /** @type {string[] | null} */
    let tmux = null;
    if (existsSync(tmuxPath)) {
      const parsed = parseJson(readFileSync(tmuxPath, "utf8"));
      assert.ok(Array.isArray(parsed), "tmux.json must be string[]");
      /** @type {string[]} */
      const argv = [];
      for (const item of parsed) {
        assert.equal(typeof item, "string", "tmux.json must be string[]");
        if (typeof item === "string") {
          argv.push(item);
        }
      }
      tmux = argv;
    }
    return { ...result, request, tmux };
  }

  return { cwd, source, env, run };
}

await test(
  "detached tmux passes the named fork and multiline directive as literal argv without PocketMux",
  unix,
  (t) => {
    const { cwd, source, run, env } = fixture(t);
    env["PI_CODING_AGENT_DIR"] = join(cwd, "custom profile");
    const { status, stderr, stdout, tmux, request } = run();
    assert.equal(status, 0, stderr);
    assert.equal(request, null);
    assert.ok(tmux !== null, "tmux should have been invoked");
    const receipt = parseJsonObject(stdout);
    assert.equal(receipt["ownership"], "unverified");
    assert.notEqual(receipt["expectedSessionId"], "original");
    assert.equal(tmux[0], "new-session");
    assert.ok(tmux.includes("-dP"));
    assert.ok(!tmux.includes("-t"));
    assert.ok(tmux.includes(`PI_CODING_AGENT_DIR=${env["PI_CODING_AGENT_DIR"]}`));
    for (const key of ["PI_SESSION_FILE", "PI_SESSION_ID"]) {
      assert.equal(tmux[tmux.indexOf(key) - 1], "-u");
    }
    const piPath = join(cwd, "pi");
    assert.deepEqual(tmux.slice(tmux.indexOf(piPath), -1), [
      piPath,
      "--fork",
      source,
      "--name",
      name,
      "--session-id",
      receipt["expectedSessionId"],
      "--",
    ]);
    assert.equal(receipt["cwd"], cwd);
    const lastArg = tmux.at(-1);
    assert.ok(lastArg !== undefined && lastArg.endsWith(`${directive.slice(0, -1)}\\;`));
    assert.match(lastArg, /source session \(original\)/);
  },
);

await test("leaked tmux runtime env is cleared and current model settings are forwarded via flags", unix, (t) => {
  const { cwd, run, env } = fixture(t);
  const envOut = join(cwd, "pi-env.json");
  writeFileSync(
    join(cwd, "pi"),
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(envOut)}, JSON.stringify(process.env));\n`,
    { mode: 0o755 },
  );
  env["PI_PACKAGE_DIR"] = "/stale/package";
  env["PI_PROVIDER"] = "fireworks";
  env["PI_MODEL"] = "fireworks/model";
  env["PI_REASONING_LEVEL"] = "high";
  env["PI_CODING_AGENT_DIR"] = join(cwd, "profile");
  env["PI_INTERCOM_CUSTOM"] = "stale-child";
  const { status, stderr, tmux } = run();
  assert.equal(status, 0, stderr);
  assert.ok(tmux !== null);
  const shIndex = tmux.indexOf("sh");
  assert.ok(shIndex > 0);
  const shellScript = tmux[shIndex + 2];
  assert.ok(shellScript !== undefined);
  const piIndex = tmux.indexOf(join(cwd, "pi"));
  const piArgs = tmux.slice(piIndex, -1);
  /** @type {readonly (readonly [string, string])[]} */
  const forwardedFlags = [
    ["--provider", "fireworks"],
    ["--model", "fireworks/model"],
    ["--thinking", "high"],
  ];
  for (const [flag, value] of forwardedFlags) {
    assert.ok(piArgs.includes(flag), `missing ${flag}`);
    assert.equal(piArgs[piArgs.indexOf(flag) + 1], value);
  }
  const execution = spawnSync("sh", ["-c", shellScript, "sh", ...tmux.slice(piIndex)], {
    cwd,
    env: {
      ...env,
      PATH: `/bin:/usr/bin:${cwd}`,
      PI_INTERCOM_EXTRA: "leaked",
      PI_OFFLINE: "1",
    },
    encoding: "utf8",
  });
  assert.equal(execution.status, 0, execution.stderr);
  const received = parseJsonObject(readFileSync(envOut, "utf8"));
  for (const cleared of [
    "PI_INTERCOM_EXTRA",
    "PI_INTERCOM_CUSTOM",
    "PI_PACKAGE_DIR",
    "PI_PROVIDER",
    "PI_MODEL",
    "PI_REASONING_LEVEL",
  ]) {
    assert.equal(received[cleared], undefined, `${cleared} should be cleared`);
  }
  assert.equal(received["PI_OFFLINE"], "1");
  assert.equal(received["PI_CODING_AGENT_DIR"], env["PI_CODING_AGENT_DIR"]);
});

await test(
  "PocketMux links only the exact new identity, name, and directory; XDG_CONFIG_HOME overrides ~/.config",
  unix,
  (t) => {
    const { cwd, run, env } = fixture(t);
    mkdirSync(join(cwd, ".config/pocketmux"), { recursive: true });
    writeFileSync(join(cwd, ".config/pocketmux/desktop.json"), '{"serverUrl":"https://home.example/"}');
    const configHome = join(cwd, "xdg-config");
    mkdirSync(join(configHome, "pocketmux"), { recursive: true });
    writeFileSync(join(configHome, "pocketmux/desktop.json"), '{"serverUrl":"https://mux.example/"}');
    env["XDG_CONFIG_HOME"] = configHome;
    const { status, stderr, stdout, tmux, request } = run();
    assert.equal(status, 0, stderr);
    assert.ok(tmux !== null, "tmux should have been invoked");
    assert.deepEqual(request, { method: "GET", url: "https://mux.example/api/fleet?fresh=1" });
    assert.deepEqual(parseJsonObject(stdout), {
      tmux: name,
      cwd,
      link: "https://mux.example/#/s/here/Catalog%20%2F%20export",
      sessionId: tmux[tmux.indexOf("--session-id") + 1],
      ownership: "unverified",
    });
  },
);

await test(
  "PocketMux outages and malformed configs preserve the launch receipt without relaunching",
  unix,
  async (t) => {
    await t.test("unavailable fleet keeps receipt with expectedSessionId and no guessed link", (sub) => {
      const { run, env } = fixture(sub);
      env["POCKETMUX_URL"] = "https://offline.example";
      env["OFFLINE"] = "1";
      const result = run();
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /PocketMux could not verify the new Pi session: Server unavailable/);
      assert.ok(result.request !== null, "fleet request should have been attempted");
      assert.equal(result.request["url"], "https://offline.example/api/fleet?fresh=1");
      const receipt = parseJsonObject(result.stdout);
      assert.ok(typeof receipt["expectedSessionId"] === "string" && receipt["expectedSessionId"].length > 0);
      assert.equal(receipt["link"], undefined);
      assert.equal(receipt["ownership"], "unverified");
    });

    for (const config of ["pi-followups/config.json", "pocketmux/desktop.json"]) {
      await t.test(`malformed ${config} names the failing file and keeps receipt`, (sub) => {
        const { cwd, run, env } = fixture(sub);
        const configHome = join(cwd, "xdg-config");
        env["XDG_CONFIG_HOME"] = configHome;
        const configPath = join(configHome, config);
        mkdirSync(dirname(configPath), { recursive: true });
        writeFileSync(configPath, "{");
        const result = run();
        assert.equal(result.status, 0);
        assert.equal(result.request, null);
        assert.ok(result.stderr.includes(`Invalid JSON in ${configPath}`));
        assert.doesNotMatch(result.stderr, /Invalid source journal header/);
        assert.equal(typeof parseJsonObject(result.stdout)["expectedSessionId"], "string");
      });
    }
  },
);

await test("missing or mismatched saved coding-agent session stops before tmux", async (t) => {
  /** @type {readonly { label: string, mutate: (env: Record<string, string>) => void, expectedError: RegExp }[]} */
  const cases = [
    {
      label: "missing PI_SESSION_FILE and PI_SESSION_ID",
      mutate: (env) => {
        delete env["PI_SESSION_FILE"];
        delete env["PI_SESSION_ID"];
      },
      expectedError: /saved Pi coding-agent session with PI_SESSION_FILE and PI_SESSION_ID/,
    },
    {
      label: "mismatched source journal header ID",
      mutate: (env) => {
        env["PI_SESSION_ID"] = "different";
      },
      expectedError: /PI_SESSION_ID/,
    },
  ];

  for (const { label, mutate, expectedError } of cases) {
    await t.test(label, (sub) => {
      const { run, env } = fixture(sub);
      mutate(env);
      const result = run();
      assert.equal(result.status, 1);
      assert.match(result.stderr, expectedError);
      assert.equal(result.stdout, "");
      assert.equal(result.request, null);
      assert.equal(result.tmux, null);
    });
  }
});

await test(
  "help prints usage without prerequisites, and missing directory or executables fail before launch",
  unix,
  async (t) => {
    await t.test("--help succeeds with no session or PATH prerequisites", () => {
      const help = spawnSync(process.execPath, [script, "--help"], {
        encoding: "utf8",
        env: { PATH: "" },
      });
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /Usage: node spin-off\.mjs NAME ABSOLUTE_DIRECTORY/);
      assert.equal(help.stderr, "");
    });

    /** @type {readonly { label: string, setup: (cwd: string) => string[] | undefined, expectedError: RegExp }[]} */
    const refusalCases = [
      {
        label: "missing project directory",
        setup: (cwd) => [name, join(cwd, "missing")],
        expectedError: /Project directory does not exist/,
      },
      {
        label: "missing tmux on PATH",
        setup: (cwd) => {
          unlinkSync(join(cwd, "tmux"));
        },
        expectedError: /Required executable not found on PATH: tmux/,
      },
      {
        label: "missing pi on PATH",
        setup: (cwd) => {
          unlinkSync(join(cwd, "pi"));
        },
        expectedError: /Required executable not found on PATH: pi/,
      },
    ];

    for (const { label, setup, expectedError } of refusalCases) {
      await t.test(label, (sub) => {
        const { cwd, run } = fixture(sub);
        const args = setup(cwd);
        const result = run(args);
        assert.equal(result.status, 1);
        assert.match(result.stderr, expectedError);
        assert.equal(result.tmux, null);
        assert.equal(result.request, null);
      });
    }
  },
);
