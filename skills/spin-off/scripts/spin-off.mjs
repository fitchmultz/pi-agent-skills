import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { PI_SESSION_FILE: source, PI_SESSION_ID: sourceId } = process.env;

async function checkSource() {
  if (!sourceId || !source || !isAbsolute(source)) {
    throw new Error("Run from a saved Pi session with PI_SESSION_FILE and PI_SESSION_ID.");
  }
  await using file = await open(source);
  for await (const line of file.readLines()) {
    const header = JSON.parse(line);
    if (header.type === "session" && header.id === sourceId) return;
    break;
  }
  throw new Error("Source journal does not match PI_SESSION_ID.");
}

function launch(name, cwd, id, prompt) {
  // A running tmux server can retain a different Pi profile and parent lineage.
  const profile = ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"];
  const clear = [
    ...profile,
    "PI_SESSION_ID",
    "PI_SESSION_FILE",
    "PI_INTERCOM_ROOT_SESSION_ID",
    "PI_INTERCOM_PARENT_SESSION_ID",
  ];
  const settings = profile.filter((key) => process.env[key]).map((key) => `${key}=${process.env[key]}`);
  // tmux expands -s/-c formats and splits argv at trailing semicolons even without a shell.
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
    "pi",
    "--fork",
    source,
    "--name",
    name,
    "--session-id",
    id,
    "--",
    prompt,
  ];
  const result = spawnSync(
    "tmux",
    argv.map((arg) => arg.replace(/;$/, "\\;")),
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || "tmux launch failed.");
  if (result.stdout !== `${name}:${cwd}\n`)
    throw new Error("Unexpected tmux name or working directory. Inspect the session before retrying.");
}

function setting(path, key) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))[key];
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function pocketMuxLink(name, cwd, id) {
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const url =
    process.env.POCKETMUX_URL ||
    setting(join(config, "pi-followups/config.json"), "url") ||
    setting(join(homedir(), ".config/pocketmux/desktop.json"), "serverUrl");
  if (!url) return;
  const { origin } = new URL(url);
  const signal = AbortSignal.timeout(10000);
  // Pi may still be starting. Only repeat the observation, never the launch.
  for (;;) {
    const response = await fetch(`${origin}/api/fleet?fresh=1`, { signal, redirect: "error" });
    if (!response.ok) throw new Error(`PocketMux HTTP ${response.status}`);
    const { hosts } = await response.json();
    for (const host of hosts) {
      const session = host.status?.sessions?.find((item) => item.name === name);
      const window = session?.activeWindow;
      if (session?.agentKind !== "pi" || (window?.panePath || window?.path) !== cwd) continue;
      if (
        session.livePiPanes?.some((pane) => pane.sessionId === id && (!window.paneId || pane.paneId === window.paneId))
      ) {
        return `${origin}/#/s/${encodeURIComponent(host.id)}/${encodeURIComponent(name)}`;
      }
    }
    await delay(1000, undefined, { signal });
  }
}

try {
  const [name, directory] = process.argv.slice(2);
  if (process.argv.length !== 4 || !name.trim() || /[.:\r\n]/.test(name) || !isAbsolute(directory)) {
    throw new Error("Usage: node spin-off.mjs NAME ABSOLUTE_DIRECTORY < directive");
  }
  const cwd = realpathSync(directory);
  if (!statSync(cwd).isDirectory()) throw new Error("Expected a project directory.");
  await checkSource();
  const directive = readFileSync(0, "utf8").trim();
  if (!directive) throw new Error("Provide the project directive on stdin.");
  const prompt = `You are the independent main coordinator for ${name}. This replaces the inherited role. The fork is complete: do not launch another coordinator or take on unrelated work from the source session (${sourceId}).
Claim the project via Intercom if available, keep your own project note, and begin the next authorized step now.

${directive}`;
  const id = randomUUID();
  launch(name, cwd, id, prompt);
  const link = await pocketMuxLink(name, cwd, id).catch(() => {
    console.error("PocketMux could not verify the new Pi session. Inspect the existing tmux target.");
  });
  const identity = link ? { sessionId: id, link } : { expectedSessionId: id };
  console.log(JSON.stringify({ tmux: name, cwd, ...identity, ownership: "unverified" }));
} catch (error) {
  console.error(error instanceof SyntaxError ? "Invalid source journal header." : error.message);
  process.exitCode = 1;
}
