import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  actionsJob,
  actionsJobId,
  actionsJobUrl,
  anno,
  at,
  base,
  checkoutStep,
  fixture,
  ghLogs,
  parsePrLogsPayload,
  run,
  runExecutable,
  runTestsStep,
} from "./fixtures/pr-logs.mjs";

const jobPath = `${base}/actions/jobs/${actionsJobId}`;
const stepPath = `${jobPath}/steps/2/logs`;
const rawPath = `${jobPath}/logs`;
const inProgress = "log not yet available: workflow run is still in progress";
const expired = "failed to get job log: expired";

nodeTest("pr-logs tails numbered failed steps without reading successful steps or the full job", async () => {
  const responses = fixture();
  const github = responses["gh-work"];
  github[ghLogs] = { code: 1, stderr: inProgress };
  github[jobPath] = { data: { ...actionsJob, steps: [checkoutStep, runTestsStep, { ...runTestsStep, number: 3 }] } };
  github[stepPath] = { text: "first line\nsecond line\n" };
  github[`${jobPath}/steps/3/logs`] = { text: "third line\n" };
  const result = await run([actionsJobUrl, "--max-lines", "2", "--json"], responses);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(at(at(parsePrLogsPayload(result.stdout).results).jobs).logTail, ["second line", "third line"]);
  assert.deepEqual(
    result.calls
      .filter(({ key }) => key.endsWith("/logs"))
      .map(({ key }) => key)
      .toSorted(),
    [stepPath, `${jobPath}/steps/3/logs`],
  );
});

for (const { name, stderr } of [
  { name: "logs unavailable", stderr: "failed to get job log: not available" },
  { name: "log missing", stderr: "failed to get run log: log not found" },
  { name: "HTTP 404", stderr: "gh: Not Found (HTTP 404)" },
  {
    name: "HTTP 404 with an expired log URL",
    stderr: "HTTP 404: Not Found (https://api.github.com/repos/acme/forbidden/actions/runs/12340345/logs) expired",
  },
  {
    name: "an auth-like word in the URL alone",
    stderr:
      "failed to get job log: not available (https://api.github.com/repos/acme/unauthorized/actions/runs/1234/logs)",
  },
]) {
  nodeTest(`pr-logs uses failed step logs when gh reports ${name}`, async () => {
    const responses = fixture();
    const github = responses["gh-work"];
    github[ghLogs] = { code: 1, stderr };
    github[stepPath] = { text: "step failure\n" };
    const result = await run([actionsJobUrl, "--json"], responses);
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    assert.deepEqual(at(at(parsePrLogsPayload(result.stdout).results).jobs).logTail, ["step failure"]);
  });
}

for (const { name, stderr, allowed } of [
  { name: "the run is still in progress", stderr: inProgress, allowed: true },
  { name: "the log is missing", stderr: "failed to get job log: not available", allowed: false },
]) {
  nodeTest(
    `pr-logs ${allowed ? "reads" : "does not read"} the raw job log without step numbers when ${name}`,
    async () => {
      const responses = fixture();
      const github = responses["gh-work"];
      github[ghLogs] = { code: 1, stderr };
      github[jobPath] = { data: { ...actionsJob, steps: [{ ...runTestsStep, number: null }] } };
      github[rawPath] = { text: "setup\nfailure\nfinal line\n" };
      const result = await run([actionsJobUrl, "--max-lines", "2", "--json"], responses);
      assert.equal(result.status, allowed ? 0 : 7, result.stdout);
      assert.equal(
        result.calls.some(({ key }) => key === rawPath),
        allowed,
      );
      const report = at(parsePrLogsPayload(result.stdout).results);
      assert.deepEqual(at(report.jobs).logTail, allowed ? ["failure", "final line"] : []);
    },
  );
}

for (const { name, stderr, error } of [
  { name: "forbidden missing log", stderr: "HTTP 403: log not found", error: /HTTP 403/ },
  { name: "forbidden unavailable log", stderr: "HTTP 403: log not available", error: /HTTP 403/ },
  {
    name: "primary limit",
    stderr: "HTTP 403 rate limit exceeded",
    error: /^GitHub primary rate limit; retry no earlier than \d{4}-\d{2}-\d{2}T/,
  },
  {
    name: "primary limit with a SAML-looking URL",
    stderr: "gh: API rate limit exceeded (https://api.github.com/repos/acme/saml/actions/runs/1/logs) (HTTP 403)",
    error: /^GitHub primary rate limit; retry no earlier than \d{4}-\d{2}-\d{2}T/,
  },
  {
    name: "secondary limit",
    stderr: "gh: You have exceeded a secondary rate limit (HTTP 403)",
    error: /^GitHub secondary rate limit; retry no earlier than \d{4}-\d{2}-\d{2}T/,
  },
]) {
  nodeTest(`pr-logs reports ${name} without requesting more logs`, async () => {
    const responses = fixture();
    responses["gh-work"][ghLogs] = { code: 1, stderr };
    const result = await run([actionsJobUrl, "--json"], responses);
    assert.equal(result.status, 7, result.stdout);
    assert.match(at(at(parsePrLogsPayload(result.stdout).results).errors), error);
    assert.ok(!result.calls.some(({ key }) => key.endsWith("/logs")));
  });
}

nodeTest("pr-logs reports failed annotation and log reads once each", async () => {
  const responses = fixture();
  responses["gh-work"][anno(actionsJobId)] = { code: 1, stderr: "annotation backend failed" };
  responses["gh-work"][ghLogs] = { code: 1, stderr: expired };
  const result = await run([actionsJobUrl, "--json"], responses);
  assert.equal(result.status, 7, result.stdout);
  const { errors } = at(parsePrLogsPayload(result.stdout).results);
  assert.equal(errors.length, 2);
  assert.equal(errors.filter((error) => error.endsWith("annotation backend failed")).length, 1);
  assert.equal(errors.filter((error) => error.endsWith(expired)).length, 1);
  assert.ok(errors.every((error) => !error.includes("undefined")));
});

nodeTest("GitHub CLI text reads classify a missing log as a terminal HTTP 404", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "pr-logs-text-"));
  const executable = join(dir.path, "gh");
  const { createGhClient } = await import("../skills/watch-pr/scripts/gh-client.mjs");
  writeFileSync(
    executable,
    `#!${process.execPath}\nif (process.argv[2] === "auth") process.exit(1);\nconsole.error("gh: Not Found (HTTP 404)");\nprocess.exitCode = 1;\n`,
    { mode: 0o755 },
  );
  const client = createGhClient(executable, { env: { HOME: dir.path, PATH: dir.path } });
  try {
    await assert.rejects(client.text(rawPath), { status: 404, retryable: false });
  } finally {
    client.close();
  }
});

for (const { name, diagnostic } of [
  { name: "authenticates step logs and drops auth on cross-origin redirects", diagnostic: inProgress },
  { name: "preserves the HTTPS rate limit retry deadline", diagnostic: inProgress },
  { name: "preserves the expired job log error without fetching raw logs", diagnostic: expired },
]) {
  nodeTest(`pr-logs ${name}`, async (t) => {
    using dir = mkdtempDisposableSync(join(tmpdir(), "pr-logs-https-"));
    const keyPath = join(dir.path, "key.pem");
    const certPath = join(dir.path, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
      ],
      { stdio: "ignore" },
    );
    const credentials = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
    /** @type {Array<{ url: string | undefined, auth: string | undefined }>} */
    const requests = [];
    /** @type {Array<{ url: string | undefined, auth: string | undefined }>} */
    const storageRequests = [];
    const logText = "step line 1\nfailure detail\n";
    const resetEpoch = Math.floor(Date.now() / 1000) + 120;
    const rateLimited = name.includes("retry deadline");
    const stepUsesStorage = !rateLimited && diagnostic !== expired;
    /** @param {import("node:http").RequestListener} handler */
    async function listen(handler) {
      const server = https.createServer(credentials, handler);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(
        () =>
          new Promise((resolve) => {
            server.close(resolve);
            server.closeAllConnections();
          }),
      );
      const address = server.address();
      assert.ok(address !== null && typeof address !== "string");
      return `https://127.0.0.1:${address.port}`;
    }
    const storage = stepUsesStorage
      ? await listen((req, res) => {
          storageRequests.push({ url: req.url, auth: req.headers.authorization });
          res.writeHead(200, { "Content-Type": "text/plain" }).end(logText);
        })
      : undefined;
    const api = await listen((req, res) => {
      requests.push({ url: req.url, auth: req.headers.authorization });
      if (req.url === `/${stepPath}` && storage !== undefined) {
        res.writeHead(302, { Location: `${storage}/signed/log.txt?sig=ok` }).end();
      } else if (req.url === `/${stepPath}` && rateLimited) {
        res
          .writeHead(403, {
            "Content-Type": "application/json",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(resetEpoch),
          })
          .end(JSON.stringify({ message: "API rate limit exceeded" }));
      } else if (req.url === `/${jobPath}` || req.url === `/${anno(actionsJobId)}`) {
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(req.url === `/${jobPath}` ? actionsJob : []));
      } else {
        res.writeHead(404).end();
      }
    });
    const responses = fixture();
    responses["gh-work"]["auth token --hostname github.com"] = { text: "tok_prlogs\n" };
    responses["gh-work"][ghLogs] = { code: 1, stderr: diagnostic };
    const result = await runExecutable([actionsJobUrl, "--json"], responses, {
      preload: new URL("./fixtures/https-api-redirect.mjs", import.meta.url),
      env: { WATCH_PR_TEST_API_BASE: api, NODE_EXTRA_CA_CERTS: certPath },
    });
    assert.equal(result.status, stepUsesStorage ? 0 : 7, `${result.stderr}\n${result.stdout}`);
    const report = at(parsePrLogsPayload(result.stdout).results);
    const logReads = requests.filter(({ url }) => url?.endsWith("/logs") === true);
    assert.deepEqual(logReads, diagnostic === expired ? [] : [{ url: `/${stepPath}`, auth: "Bearer tok_prlogs" }]);
    assert.deepEqual(result.calls.map(({ key }) => key).toSorted(), ["auth token --hostname github.com", ghLogs]);
    if (stepUsesStorage) {
      assert.deepEqual(storageRequests, [{ url: "/signed/log.txt?sig=ok", auth: undefined }]);
      assert.deepEqual(at(report.jobs).logTail, ["step line 1", "failure detail"]);
    } else if (rateLimited) {
      assert.deepEqual(report.errors, [
        `GitHub primary rate limit; retry no earlier than ${new Date(resetEpoch * 1000).toISOString()}`,
      ]);
    } else {
      assert.deepEqual(report.errors, [`gh-work run view --job ${actionsJobId}: ${expired}`]);
    }
  });
}
