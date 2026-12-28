import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../skills/spin-off/scripts/spin-off.mjs", import.meta.url));
const name = "Catalog / export";
const directive = "Benchmark only.\nDo not run $(touch unexpected);";
const unix = { skip: process.platform === "win32" };

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string} text
 * @returns {Record<string, unknown>}
 */
function parseJsonObject(text) {
  /** @type {unknown} */
  const value = JSON.parse(text);
  assert.ok(isRecord(value), "Expected JSON object");
  return value;
}

/**
 * @param {import("node:test").TestContext} t
 */
function fixture(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "spin-off-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = join(cwd, "saved session.jsonl");
  const journal = '{"type":"session","id":"original"}\n{"type":"message","text":"preserve me"}\n';
  writeFileSync(source, journal);
  /** @type {Record<string, string>} */
  const env = { HOME: cwd, USERPROFILE: cwd, PATH: cwd, PI_SESSION_FILE: source, PI_SESSION_ID: "original" };
  writeFileSync(
    join(cwd, "tmux"),
    `#!${process.execPath}
    const args = process.argv.slice(2);
    require('node:fs').writeFileSync('tmux.json', JSON.stringify(args), { flag: 'wx' });
    console.log(args[args.indexOf('-s') + 1] + ':' + args[args.indexOf('-c') + 1]);
  `,
    { mode: 0o755 },
  );
  const transport = join(cwd, "transport.mjs");
  writeFileSync(
    transport,
    `
    import { readFileSync, writeFileSync } from 'node:fs';
    globalThis.fetch = async (url, options) => {
      writeFileSync('request.json', JSON.stringify({ url, method: options.method ?? 'GET' }));
      if (process.env.OFFLINE) throw new Error('Server unavailable');
      const args = JSON.parse(readFileSync('tmux.json'));
      const sessionId = args[args.indexOf('--session-id') + 1];
      const session = { name: 'Catalog / export', agentKind: 'pi', activeWindow: { panePath: process.cwd() }, livePiPanes: [{ sessionId }] };
      const host = (id, changes) => ({ id, status: { sessions: [{ ...session, ...changes }] } });
      return Response.json({ hosts: [{ id: 'offline', status: { kind: 'offline' } }, host('source', { livePiPanes: [{ sessionId: 'original' }] }),
        host('wrong-dir', { activeWindow: { panePath: '/other' } }), host('renamed', { name: 'Catalog / export-2' }), host('here')] });
    };
  `,
  );
  function run() {
    const result = spawnSync(process.execPath, ["--import", transport, script, name, cwd], {
      cwd,
      env,
      input: directive,
      encoding: "utf8",
      timeout: 15000,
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
      /** @type {unknown} */
      const parsed = JSON.parse(readFileSync(tmuxPath, "utf8"));
      assert.ok(
        Array.isArray(parsed) && parsed.every((item) => typeof item === "string"),
        "tmux.json must be string[]",
      );
      tmux = parsed;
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
    env.PI_CODING_AGENT_DIR = join(cwd, "custom profile");
    const { status, stderr, stdout, tmux, request } = run();
    assert.equal(status, 0, stderr);
    assert.equal(request, null);
    assert.ok(tmux !== null, "tmux should have been invoked");
    const receipt = parseJsonObject(stdout);
    assert.equal(receipt.ownership, "unverified");
    assert.notEqual(receipt.expectedSessionId, "original");
    assert.equal(tmux[0], "new-session");
    assert(tmux.includes("-dP"));
    assert(!tmux.includes("-t"));
    assert(tmux.includes(`PI_CODING_AGENT_DIR=${env.PI_CODING_AGENT_DIR}`));
    for (const key of [
      "PI_INTERCOM_PARENT_SESSION_ID",
      "PI_INTERCOM_ROOT_SESSION_ID",
      "PI_SESSION_FILE",
      "PI_SESSION_ID",
    ]) {
      assert.equal(tmux[tmux.indexOf(key) - 1], "-u");
    }
    assert.deepEqual(tmux.slice(tmux.indexOf("pi"), -1), [
      "pi",
      "--fork",
      source,
      "--name",
      name,
      "--session-id",
      receipt.expectedSessionId,
      "--",
    ]);
    assert.equal(receipt.cwd, cwd);
    const lastArg = tmux.at(-1);
    assert.ok(lastArg !== undefined && lastArg.endsWith(`${directive.slice(0, -1)}\\;`));
  },
);

await test(
  "PocketMux links only the exact new identity, name and directory; a live pane does not prove ownership",
  unix,
  (t) => {
    const { cwd, run } = fixture(t);
    mkdirSync(join(cwd, ".config/pocketmux"), { recursive: true });
    writeFileSync(join(cwd, ".config/pocketmux/desktop.json"), '{"serverUrl":"https://mux.example/"}');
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

await test("an unavailable fleet preserves the launch receipt without a second launch or a guessed link", unix, (t) => {
  const { run, env } = fixture(t);
  env.POCKETMUX_URL = "https://offline.example";
  env.OFFLINE = "1";
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.request !== null, "fleet request should have been attempted");
  assert.equal(result.request.url, "https://offline.example/api/fleet?fresh=1");
  const receipt = parseJsonObject(result.stdout);
  assert.ok(typeof receipt.expectedSessionId === "string" && receipt.expectedSessionId.length > 0);
  assert.equal(receipt.link, undefined);
  assert.equal(receipt.ownership, "unverified");
});

await test("a host without a saved coding-agent session stops before tmux", (t) => {
  const { run, env } = fixture(t);
  delete env.PI_SESSION_FILE;
  delete env.PI_SESSION_ID;
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /saved Pi coding-agent session with PI_SESSION_FILE and PI_SESSION_ID/);
  assert.equal(result.stdout, "");
  assert.equal(result.tmux, null);
});

await test("a mismatched source journal stops before launch", (t) => {
  const { run, env } = fixture(t);
  env.PI_SESSION_ID = "different";
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PI_SESSION_ID/);
  assert.equal(result.request, null);
  assert.equal(result.tmux, null);
});
