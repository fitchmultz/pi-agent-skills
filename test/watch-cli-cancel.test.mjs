import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/** @type {readonly [string, string, readonly string[], NodeJS.Signals][]} */
const cases = [
  ["watch-pr", "GitHub", ["--repo", "demo/example", "3", "--once"], "SIGINT"],
  ["watch-run", "GitHub", ["https://github.com/demo/example/actions/runs/3", "--once"], "SIGTERM"],
  ["watch-run", "Depot", ["https://depot.dev/orgs/demo/workflows/3", "--once"], "SIGTERM"],
];

for (const [script, provider, args, signal] of cases) {
  await test(
    `${script} cancels its foreground ${provider} CLI on ${signal}`,
    { skip: process.platform === "win32" },
    async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), "watch-cli-cancel-"));
      await using server = createServer().listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address !== null && typeof address !== "string");

      const config = join(dir.path, "config.json");
      await writeFile(config, JSON.stringify({ "*": { gh: "gh-test" } }));
      // The socket stays open for the lifetime of the fake CLI, so it reports both startup and termination.
      await writeFile(
        join(dir.path, provider === "Depot" ? "depot" : "gh-test"),
        `#!${process.execPath}\nrequire("node:net").connect(${address.port}, "127.0.0.1");\n`,
        { mode: 0o700 },
      );

      const deadline = AbortSignal.timeout(10_000);
      const connected = once(server, "connection", { signal: deadline });
      const watcher = spawn(
        process.execPath,
        [fileURLToPath(new URL(`../skills/watch-pr/scripts/${script}.mjs`, import.meta.url)), ...args],
        {
          env: { HOME: dir.path, PATH: dir.path, WATCH_PR_CONFIG: config },
          stdio: "ignore",
        },
      );
      try {
        /** @type {unknown[]} */
        const connection = await connected;
        const [socket] = connection;
        assert.ok(socket instanceof Socket);
        try {
          const exited = once(watcher, "exit", { signal: deadline });
          assert.equal(watcher.kill(signal), true);
          assert.deepEqual(await exited, [null, signal]);
          if (!socket.destroyed) {
            await once(socket, "close", { signal: deadline });
          }
        } finally {
          socket.destroy();
        }
      } finally {
        if (watcher.exitCode === null && watcher.signalCode === null) {
          watcher.kill("SIGKILL");
        }
      }
    },
  );
}
