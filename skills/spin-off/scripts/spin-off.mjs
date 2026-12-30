import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const sourceRequired =
  "Run from a saved Pi coding-agent session with PI_SESSION_FILE and PI_SESSION_ID (not --no-session, Durable, or Roam).";
const usage = [
  "Usage: node spin-off.mjs NAME ABSOLUTE_DIRECTORY",
  "Reads the project directive from stdin (for example, a <<'TASK' heredoc).",
].join("\n");

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** @returns {Promise<{ source: string, sourceId: string }>} */
async function checkSource() {
  const source = process.env["PI_SESSION_FILE"];
  const sourceId = process.env["PI_SESSION_ID"];
  if (
    sourceId === undefined ||
    sourceId.length === 0 ||
    source === undefined ||
    source.length === 0 ||
    !isAbsolute(source)
  ) {
    throw new Error(sourceRequired);
  }
  await using file = await open(source);
  for await (const line of file.readLines()) {
    /** @type {unknown} */
    let header;
    try {
      header = JSON.parse(line);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error("Invalid source journal header.", { cause: error });
      }
      throw error;
    }
    if (isRecord(header) && header["type"] === "session" && header["id"] === sourceId) {
      return { source, sourceId };
    }
    break;
  }
  throw new Error("Source journal does not match PI_SESSION_ID.");
}

/**
 * @param {string} name
 * @returns {string}
 */
function findExecutable(name) {
  for (const entry of (process.env["PATH"] ?? "").split(delimiter)) {
    if (entry.length === 0) {
      continue;
    }
    const candidate = resolve(entry, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Try the next PATH entry.
    }
  }
  throw new Error(`Required executable not found on PATH: ${name}`);
}

/**
 * @param {{ name: string, cwd: string, id: string, prompt: string, source: string, piPath: string, tmuxPath: string }} options
 */
function launch({ name, cwd, id, prompt, source, piPath, tmuxPath }) {
  // A running tmux server can retain a different Pi profile and parent lineage.
  const profile = ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"];
  const clear = [...profile, "PI_SESSION_ID", "PI_SESSION_FILE"];
  const settings = profile
    .filter((key) => {
      const value = process.env[key];
      return value !== undefined && value.length > 0;
    })
    .map((key) => `${key}=${process.env[key] ?? ""}`);
  /** @type {Array<[string, string]>} */
  const forwardedFlags = [
    ["PI_PROVIDER", "--provider"],
    ["PI_MODEL", "--model"],
    ["PI_REASONING_LEVEL", "--thinking"],
  ];
  const forwarded = [];
  for (const [envKey, flag] of forwardedFlags) {
    const value = process.env[envKey];
    if (value !== undefined && value.length > 0) {
      forwarded.push(flag, value);
    }
  }
  // The tmux server can retain stale runtime variables that are absent from this process.
  // Clear inherited session/model lineage inside the session without dropping user PI_* settings.
  const clearLeakedPi = [
    'for name in $(env | sed -n "s/^\\(PI_[A-Za-z0-9_]*\\)=.*/\\1/p"); do',
    'case "$name" in PI_SESSION_*|PI_INTERCOM_*|PI_PACKAGE_DIR|PI_MODEL|PI_THINKING|PI_PROVIDER|PI_REASONING_LEVEL|PI_SUBAGENT_*|PI_PARENT_*|PI_CHILD_*|PI_RUN_*) unset "$name" ;; esac;',
    "done;",
    'exec "$@"',
  ].join(" ");
  // tmux expands -s/-c formats and splits argv at trailing semicolons even without a shell.
  /** @param {string} value */
  const literal = (value) => value.replaceAll("#", "##");
  const argv = [
    "new-session",
    "-dP",
    "-F",
    "#{session_name}:#{session_path}",
    "-s",
    literal(name),
    "-c",
    literal(cwd),
    "--",
    "env",
    ...clear.flatMap((key) => ["-u", key]),
    ...settings,
    "sh",
    "-c",
    clearLeakedPi,
    "sh",
    piPath,
    "--fork",
    source,
    "--name",
    name,
    "--session-id",
    id,
    ...forwarded,
    "--",
    prompt,
  ];
  const result = spawnSync(
    tmuxPath,
    argv.map((arg) => arg.replace(/;$/, "\\;")),
    { encoding: "utf8" },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const stderr = result.stderr.trim();
    throw new Error(stderr.length > 0 ? stderr : "tmux launch failed.");
  }
  if (result.stdout !== `${name}:${cwd}\n`) {
    throw new Error("Unexpected tmux name or working directory. Inspect the session before retrying.");
  }
}

/**
 * @param {string} path
 * @param {string} key
 * @returns {string | undefined}
 */
function setting(path, key) {
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (isRecord(parsed) && typeof parsed[key] === "string") {
      return parsed[key];
    }
    return;
  } catch (error) {
    if (isRecord(error) && error["code"] === "ENOENT") {
      return;
    }
    if (error instanceof SyntaxError) {
      throw new SyntaxError(`Invalid JSON in ${path}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

/**
 * @param {Record<string, unknown>} session
 * @param {string} cwd
 * @param {string} id
 * @returns {boolean}
 */
function matchesLivePiWindow(session, cwd, id) {
  const window = isRecord(session["activeWindow"]) ? session["activeWindow"] : undefined;
  const panePath =
    typeof window?.["panePath"] === "string" && window["panePath"].length > 0 ? window["panePath"] : window?.["path"];
  if (panePath !== cwd) {
    return false;
  }
  const windowPaneId =
    typeof window?.["paneId"] === "string" && window["paneId"].length > 0 ? window["paneId"] : undefined;
  const panes = Array.isArray(session["livePiPanes"]) ? session["livePiPanes"] : [];
  return panes.some(
    (pane) =>
      isRecord(pane) && pane["sessionId"] === id && (windowPaneId === undefined || pane["paneId"] === windowPaneId),
  );
}

/**
 * @param {unknown} host
 * @param {string} origin
 * @param {string} name
 * @param {string} cwd
 * @param {string} id
 * @returns {string | undefined}
 */
function matchHostSessionLink(host, origin, name, cwd, id) {
  if (!isRecord(host) || !isRecord(host["status"]) || !Array.isArray(host["status"]["sessions"])) {
    return;
  }
  /** @type {unknown} */
  const session = host["status"]["sessions"].find((item) => isRecord(item) && item["name"] === name);
  if (!isRecord(session) || session["agentKind"] !== "pi") {
    return;
  }
  if (matchesLivePiWindow(session, cwd, id) && typeof host["id"] === "string") {
    return `${origin}/#/s/${encodeURIComponent(host["id"])}/${encodeURIComponent(name)}`;
  }
  return;
}

/**
 * @param {unknown} payload
 * @param {string} origin
 * @param {string} name
 * @param {string} cwd
 * @param {string} id
 * @returns {string | undefined}
 */
function findSessionLink(payload, origin, name, cwd, id) {
  if (!isRecord(payload) || !Array.isArray(payload["hosts"])) {
    return;
  }
  for (const host of payload["hosts"]) {
    const link = matchHostSessionLink(host, origin, name, cwd, id);
    if (link !== undefined) {
      return link;
    }
  }
  return;
}

/**
 * @param {string} name
 * @param {string} cwd
 * @param {string} id
 * @returns {Promise<string | undefined>}
 */
async function pocketMuxLink(name, cwd, id) {
  const xdgConfig = process.env["XDG_CONFIG_HOME"];
  const config = xdgConfig !== undefined && xdgConfig.length > 0 ? xdgConfig : join(homedir(), ".config");
  const envUrl = process.env["POCKETMUX_URL"];
  let url = envUrl !== undefined && envUrl.length > 0 ? envUrl : undefined;
  if (url === undefined) {
    const followupsUrl = setting(join(config, "pi-followups/config.json"), "url");
    if (followupsUrl !== undefined && followupsUrl.length > 0) {
      url = followupsUrl;
    }
  }
  if (url === undefined) {
    const desktopUrl = setting(join(config, "pocketmux/desktop.json"), "serverUrl");
    if (desktopUrl !== undefined && desktopUrl.length > 0) {
      url = desktopUrl;
    }
  }
  if (url === undefined) {
    return;
  }
  const { origin } = new URL(url);
  const signal = AbortSignal.timeout(10000);
  // Pi may still be starting. Only repeat the observation, never the launch.
  for (;;) {
    const response = await fetch(`${origin}/api/fleet?fresh=1`, { signal, redirect: "error" });
    if (!response.ok) {
      throw new Error(`PocketMux HTTP ${response.status}`);
    }
    /** @type {unknown} */
    const payload = await response.json();
    const link = findSessionLink(payload, origin, name, cwd, id);
    if (link !== undefined) {
      return link;
    }
    await delay(1000, undefined, { signal });
  }
}

try {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log(usage);
    process.exit(0);
  }
  const [name, directory] = args;
  if (
    args.length !== 2 ||
    name === undefined ||
    name.length === 0 ||
    directory === undefined ||
    directory.length === 0 ||
    name.trim().length === 0 ||
    /[.:\r\n]/.test(name) ||
    !isAbsolute(directory)
  ) {
    throw new Error(usage);
  }
  let cwd;
  try {
    cwd = realpathSync(directory);
  } catch (error) {
    if (isRecord(error) && error["code"] === "ENOENT") {
      throw new Error(`Project directory does not exist: ${directory}`, { cause: error });
    }
    throw error;
  }
  if (!statSync(cwd).isDirectory()) {
    throw new Error("Expected a project directory.");
  }
  if (process.stdin.isTTY) {
    throw new Error("Provide the project directive on stdin.");
  }
  const { source, sourceId } = await checkSource();
  const directive = readFileSync(0, "utf8").trim();
  if (directive.length === 0) {
    throw new Error("Provide the project directive on stdin.");
  }
  const piPath = findExecutable("pi");
  const tmuxPath = findExecutable("tmux");
  const prompt = `You are the independent main coordinator for ${name}. This replaces the inherited role. The fork is complete: do not launch another coordinator or take on unrelated work from the source session (${sourceId}).
Claim the project via Intercom if available, keep your own project note, and begin the next authorized step now.

${directive}`;
  const id = randomUUID();
  launch({ name, cwd, id, prompt, source, piPath, tmuxPath });
  const link = await pocketMuxLink(name, cwd, id).catch((/** @type {unknown} */ error) => {
    console.error(
      `PocketMux could not verify the new Pi session: ${errorMessage(error)}. Inspect the existing tmux target.`,
    );
    return;
  });
  const identity = link !== undefined ? { sessionId: id, link } : { expectedSessionId: id };
  console.log(JSON.stringify({ tmux: name, cwd, ...identity, ownership: "unverified" }));
} catch (error) {
  console.error(errorMessage(error));
  process.exitCode = 1;
}
