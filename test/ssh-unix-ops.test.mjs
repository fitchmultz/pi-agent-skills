import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { isRecord, parseJson } from "../test-support/source-files.mjs";
import { createSshFixture, skillDir, unix } from "./fixtures/ssh-unix-ops-transport.mjs";

await test("rejects a host that looks like an SSH option", unix, (t) => {
  const { runHelper } = createSshFixture(t);
  const result = runHelper(["exec", "--host=-V", "--command", "true"]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /Host must not start with '-'/);
});

await test("terminating the CLI reaps the running SSH transport", unix, (t) => {
  const { transportDir, runHelper } = createSshFixture(t, {
    sshScript: `#!/bin/sh
set -eu
echo $$ > "$HOME/transport.pid"
kill -TERM "$PPID"
exec sleep 10
`,
  });
  const result = runHelper(["doctor", "--host", "fixture.invalid"]);
  const pid = Number(readFileSync(join(transportDir, "transport.pid"), "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(result.status, 143, result.stderr);
});

await test("doctor --json honors whitespace- and equals-separated BatchMode ssh options", unix, async (t) => {
  const batchSshScript = `#!/bin/sh
set -eu
test "$#" -eq 5
test "$1" = "-o"
case "$2" in
  "BatchMode no"|"BatchMode=no") ;;
  *) exit 97 ;;
esac
test "$3" = "--"
test "$4" = "fixture.invalid"
exec /bin/sh -c "$5"
`;
  for (const option of ["BatchMode no", "BatchMode=no"]) {
    await t.test(option, (sub) => {
      const { runHelper } = createSshFixture(sub, { sshScript: batchSshScript });
      const result = runHelper(["doctor", "--host", "fixture.invalid", "--json", "--ssh-option", option]);
      assert.equal(result.status, 0, `${option}\n${result.stderr}`);
      const payload = parseJson(result.stdout);
      assert.ok(isRecord(payload), result.stdout);
      assert.equal(payload["noninteractive"], false);
      assert.deepEqual(payload["sshOptions"], [option]);
    });
  }
});

await test("bundled self-test and negative-test workflows resist login-profile stdout banners", unix, async (t) => {
  /** @type {readonly { label: string, script: string, args: (workdir: string) => readonly string[] }[]} */
  const workflows = [
    { label: "scripts/self-test.sh", script: "scripts/self-test.sh", args: (workdir) => ["--workdir", workdir] },
    { label: "tests/negative-tests.sh", script: "tests/negative-tests.sh", args: () => [] },
  ];
  for (const { label, script, args } of workflows) {
    await t.test(label, (sub) => {
      const { workdir, env, runBash } = createSshFixture(sub, { loginBanner: true });
      const profile = spawnSync("bash", ["-lc", "true"], { env, encoding: "utf8" });
      assert.equal(profile.status, 0, profile.stderr);
      assert.match(profile.stdout, /LOGIN_BANNER/, "fixture must exercise an actual login profile");
      const result = runBash(join(skillDir, script), ["--host", "fixture.invalid", ...args(workdir)]);
      assert.equal(result.status, 0, `${script}\n${result.error?.message ?? ""}\n${result.stdout}\n${result.stderr}`);
    });
  }
});
