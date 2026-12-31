// HTTPS rate-limit & SAML SSO classification, private rulesets plan limits,
// CLI rate-limit early reporting, outbound throttling, and live Retry-After pagination stop.
import assert from "node:assert/strict";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  QueryError,
  createGhClient,
  createRateLimitBackoff,
  readTogether,
} from "../skills/watch-pr/scripts/gh-client.mjs";
import { createGitHub } from "../skills/watch-pr/scripts/github.mjs";
import {
  HEAD,
  createHttpsHarness,
  createScriptHarness,
  graphqlBody,
  httpsRedirect,
  readCliLog,
  sendJson,
  useTestCert,
  watchPrScript,
  writeFakeGh,
} from "./fixtures/watch-pr-https.mjs";

const getCert = useTestCert();

nodeTest(
  "HTTPS rate limits keep REST vs GraphQL quotas distinct and SAML 403 / X-GitHub-SSO is distinct from 401 and rate limits",
  async (t) => {
    const restReset = 1_800_000_100;
    const gqlReset = Math.floor(Date.now() / 1000) + 40;
    const retryDate = "Wed, 21 Oct 2037 07:28:00 GMT";
    const ssoUrl = "https://github.com/orgs/workos/sso?authorization_request=REQ123";

    const { client, readLog } = await createHttpsHarness(t, getCert(), {
      prefix: "watch-pr-https-errors-",
      name: "gh-work",
      tokens: [{ token: "tok_err" }],
      handler(req, res) {
        if (req.url === "/repos/workos/app/rest-limit") {
          sendJson(
            res,
            403,
            { message: "API rate limit exceeded for user ID 1." },
            {
              "X-RateLimit-Resource": "core",
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Reset": String(restReset),
            },
          );
          return;
        }
        if (req.url === "/repos/workos/app/retry-after-date") {
          sendJson(res, 429, { message: "Too Many Requests" }, { "Retry-After": retryDate });
          return;
        }
        if (req.url === "/repos/workos/app/abuse-403") {
          sendJson(
            res,
            403,
            {
              message:
                "You have triggered an abuse detection mechanism and have been temporarily blocked from content creation.",
            },
            { "Retry-After": "60" },
          );
          return;
        }
        if (req.url === "/repos/workos/app/retry-after-403") {
          sendJson(res, 403, { message: "Forbidden" }, { "Retry-After": "45" });
          return;
        }
        if (req.url === "/repos/workos/app/unrecognized-403") {
          sendJson(res, 403, { message: "Resource not accessible by personal access token" });
          return;
        }
        if (req.url === "/repos/workos/app/saml") {
          sendJson(
            res,
            403,
            {
              message:
                "Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization.",
            },
            {
              "X-GitHub-SSO": `required; url=${ssoUrl}`,
              // Even when remaining is 0, SAML must never be misclassified as a rate limit.
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Reset": String(restReset),
            },
          );
          return;
        }
        if (req.url === "/graphql") {
          const { query } = graphqlBody(req);
          if (query.includes("gqlRateLimit")) {
            sendJson(
              res,
              200,
              {
                data: null,
                errors: [
                  {
                    type: "RATE_LIMIT",
                    code: "graphql_rate_limit",
                    message: "API rate limit already exceeded for user ID 1.",
                  },
                ],
              },
              {
                "X-RateLimit-Resource": "graphql",
                "X-RateLimit-Remaining": "0",
                "X-RateLimit-Reset": String(gqlReset),
              },
            );
            return;
          }
          if (query.includes("gqlSaml")) {
            sendJson(
              res,
              200,
              {
                data: { repository: null },
                errors: [{ type: "FORBIDDEN", message: "Resource protected by organization SAML enforcement." }],
              },
              { "X-GitHub-SSO": `required; url=${ssoUrl}` },
            );
            return;
          }
        }
        sendJson(res, 404, { message: "Not Found" });
      },
    });

    const exactCases = [
      {
        run: () => client.rest("repos/workos/app/rest-limit", { paginate: false }),
        retryable: true,
        kind: "primary",
        notBefore: restReset * 1000,
      },
      {
        run: () => client.graphql("query gqlRateLimit { viewer { login } }"),
        retryable: true,
        kind: "primary",
        notBefore: gqlReset * 1000,
      },
      {
        run: () => client.rest("repos/workos/app/retry-after-date", { paginate: false }),
        retryable: true,
        kind: "secondary",
        notBefore: Date.parse(retryDate),
      },
    ];
    for (const item of exactCases) {
      await assert.rejects(
        item.run,
        (error) =>
          error instanceof QueryError &&
          error.retryable === item.retryable &&
          error.rateLimit?.kind === item.kind &&
          error.rateLimit.notBefore === item.notBefore,
      );
    }

    // Both abuse-detection 403 and generic 403 carrying Retry-After map to secondary rate limits.
    const beforeAbuse = Date.now();
    const backoff = createRateLimitBackoff({ interval: 30, now: () => beforeAbuse });
    await assert.rejects(
      () => client.rest("repos/workos/app/abuse-403", { paginate: false }),
      (error) => {
        assert(error instanceof QueryError && error.retryable && error.status === 403);
        assert(error.rateLimit?.kind === "secondary");
        assert(error.rateLimit.notBefore >= beforeAbuse + 59_000 && error.rateLimit.notBefore <= beforeAbuse + 65_000);
        const wait = backoff.onRateLimit(error.rateLimit);
        assert.equal(wait.action, "wait");
        assert.ok(wait.waitSeconds >= 59 && wait.waitSeconds <= 65);
        return true;
      },
    );
    await assert.rejects(
      () => client.rest("repos/workos/app/retry-after-403", { paginate: false }),
      (error) =>
        error instanceof QueryError &&
        error.retryable &&
        error.status === 403 &&
        error.rateLimit?.kind === "secondary" &&
        error.rateLimit.notBefore >= beforeAbuse + 44_000 &&
        error.rateLimit.notBefore <= beforeAbuse + 50_000,
    );

    // Unrecognized non-SAML 403 without Retry-After or rate-limit text stays retryable (CLI parity).
    await assert.rejects(
      () => client.rest("repos/workos/app/unrecognized-403", { paginate: false }),
      (error) =>
        error instanceof QueryError &&
        error.retryable &&
        error.status === 403 &&
        error.rateLimit === undefined &&
        error.sso === undefined &&
        !error.authError,
    );

    // SAML on REST and GraphQL: non-retryable, distinct from 401 and rateLimit, carries SSO URL.
    for (const runSaml of [
      () => client.rest("repos/workos/app/saml", { paginate: false }),
      () => client.graphql("query gqlSaml { viewer { login } }"),
    ]) {
      await assert.rejects(
        runSaml,
        (error) =>
          error instanceof QueryError &&
          !error.retryable &&
          !error.authError &&
          error.rateLimit === undefined &&
          error.sso?.url === ssoUrl &&
          error.message.includes("SAML SSO") &&
          error.message.includes(ssoUrl),
      );
    }

    // SAML never triggers a 401 token refresh (`auth token` called only once at startup).
    assert.equal(readLog().length, 1);
  },
);

nodeTest("HTTPS classifies the private-repo rulesets plan limit without swallowing SSO or rate limits", async (t) => {
  const message = "Upgrade to GitHub Pro or make this repository public to enable this feature.";
  const { client } = await createHttpsHarness(t, getCert(), {
    prefix: "watch-pr-rulesets-plan-",
    name: "gh-plan",
    tokens: [{ token: "plan-token" }],
    keepAlive: false,
    handler(req, res) {
      if (!req.url.includes("/rules/branches/")) {
        sendJson(res, 200, { protection: { required_status_checks: { contexts: ["classic CI"] } } });
      } else if (req.url.includes("/sso?")) {
        sendJson(res, 403, { message }, { "X-GitHub-SSO": "required; url=https://github.example/sso" });
      } else if (req.url.includes("/limit?")) {
        sendJson(res, 403, { message }, { "Retry-After": "60" });
      } else {
        sendJson(res, 403, { message });
      }
    },
  });

  await assert.rejects(client.rest("repos/acme/app/rules/branches/main?per_page=100"), {
    name: "QueryError",
    status: 403,
    retryable: false,
    message: /Upgrade to GitHub Pro/,
  });
  const github = createGitHub(client);
  const pr = { owner: "acme", repo: "app" };
  assert.deepEqual(await github.requiredChecks(pr, "main"), ["classic CI"]);
  await assert.rejects(
    github.requiredChecks(pr, "sso"),
    (error) => error instanceof QueryError && error.status === 403 && Boolean(error.sso),
  );
  await assert.rejects(
    github.requiredChecks(pr, "limit"),
    (error) => error instanceof QueryError && error.status === 403 && error.rateLimit?.kind === "secondary",
  );
});

nodeTest("normal and fallback CLI report HTTP 200 RATE_LIMIT before an enclosing read drains", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "watch-pr-cli-rate-"));
  const dir = temp.path;
  const stateFile = join(dir, "state.json");
  const logFile = join(dir, "calls.ndjson");
  const reset = Math.floor(Date.now() / 1000) + 40;
  writeFileSync(
    stateFile,
    JSON.stringify({
      tokens: [{ code: 1 }],
      cliResponses: [
        {
          pages: [
            {
              status: 200,
              headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(reset) },
              body: { errors: [{ type: "RATE_LIMIT", message: "API rate limit already exceeded for user ID 1." }] },
            },
          ],
        },
      ],
    }),
  );

  for (const name of ["gh", "gh-wrapper"]) {
    writeFileSync(logFile, "");
    const executable = writeFakeGh(dir, name, { stateFile, logFile });
    /** @type {QueryError | undefined} */
    let observed;
    const client = createGhClient(executable, {
      env: { ...process.env, GH_HOST: "github.com" },
      onRateLimit(error) {
        observed = error;
      },
    });
    /** @type {PromiseWithResolvers<void>} */
    const sibling = Promise.withResolvers();
    const request = client.graphql("query { viewer { login } }");
    const drained = readTogether([request, sibling.promise]).catch((/** @type {unknown} */ error) => error);
    try {
      await assert.rejects(request, (error) => {
        assert(error instanceof QueryError);
        assert.equal(error, observed);
        assert.deepEqual(error.rateLimit, { kind: "primary", notBefore: reset * 1000 });
        return true;
      });
    } finally {
      sibling.resolve();
      assert.equal(await drained, observed);
      client.close();
    }
    assert.deepEqual(
      readCliLog(logFile).map(({ argv }) => argv[0]),
      name === "gh" ? ["api"] : ["auth", "api"],
    );
  }
});

nodeTest("the outbound throttle covers REST pagination, redirects, and token refresh", async (t) => {
  let throttled = false;
  let throttleOn401 = true;
  const failure = new QueryError("shared throttle", {
    rateLimit: { kind: "secondary", notBefore: Date.now() + 40_000 },
  });

  const { server, client, readLog } = await createHttpsHarness(t, getCert(), {
    prefix: "watch-pr-https-outbound-",
    name: "gh-personal",
    tokens: [{ token: "tok_original" }, { token: "tok_refreshed" }],
    beforeRequest() {
      if (throttled) {
        throw failure;
      }
    },
    handler(req, res) {
      switch (req.url) {
        case "/pages":
          throttled = true;
          sendJson(res, 200, [1], { Link: '</pages?page=2>; rel="next"' });
          break;
        case "/redirect":
          throttled = true;
          sendJson(res, 302, undefined, { Location: "/destination" });
          break;
        case "/auth":
          if (req.headers.authorization === "Bearer tok_original") {
            throttled = throttleOn401;
            sendJson(res, 401, { message: "Bad credentials" });
          } else {
            sendJson(res, 200, { ok: true });
          }
          break;
        default:
          sendJson(res, 200, []);
      }
    },
  });

  for (const path of ["/pages", "/redirect", "/auth"]) {
    throttled = false;
    await assert.rejects(client.rest(path), (error) => error === failure);
  }
  assert.deepEqual(
    server.requests.map(({ url }) => url),
    ["/pages", "/redirect", "/auth"],
  );
  assert.equal(readLog().length, 1, "no token refresh started during the throttle");

  throttled = false;
  throttleOn401 = false;
  assert.deepEqual(await client.rest("/auth", { paginate: false }), { ok: true });
  assert.equal(server.requests.at(-1)?.headers.authorization, "Bearer tok_refreshed");
  assert.equal(readLog().length, 2);
});

nodeTest("Retry-After stops HTTPS pagination before a rate-limited poll finishes draining", async (t) => {
  /** @type {PromiseWithResolvers<void>} */
  const limited = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const statusStarted = Promise.withResolvers();
  /** @type {PromiseWithResolvers<void>} */
  const otherPageReceived = Promise.withResolvers();

  const { dir, server, runScript } = await createScriptHarness(t, getCert(), {
    prefix: "watch-pr-https-throttle-",
    config: { "*": { gh: "gh-work" } },
    executables: ["gh-work"],
    handler(req, res) {
      /** @param {unknown} error */
      const closeResponse = (error) => res.destroy(error instanceof Error ? error : new Error(String(error)));
      if (req.url.includes("/check-runs?")) {
        statusStarted.promise
          .then(() => {
            sendJson(
              res,
              403,
              { message: "You have exceeded a secondary rate limit." },
              { "Retry-After": "40", "X-Fixture-Response": "received limit" },
            );
          })
          .catch(closeResponse);
        return;
      }
      if (req.url.includes("/status?")) {
        statusStarted.resolve();
        otherPageReceived.promise
          .then(() => sendJson(res, 200, { statuses: [] }, { "X-Fixture-Response": "received status" }))
          .catch(closeResponse);
        return;
      }
      if (req.url !== "/graphql") {
        sendJson(res, 200, { workflow_runs: [], required_status_checks: { contexts: [] } });
        return;
      }
      const { variables } = graphqlBody(req);
      if (variables["number"] === 418) {
        sendJson(res, 200, {
          data: { repository: { pullRequest: { state: "OPEN", headRefOid: HEAD, baseRefName: "main" } } },
        });
        return;
      }
      assert.equal(variables["number"], 419);
      const hasNextPage = variables["endCursor"] === undefined;
      limited.promise
        .then(() => {
          sendJson(
            res,
            200,
            {
              data: {
                repository: {
                  pullRequest: {
                    url: "https://github.com/acme/app/pull/419",
                    state: "MERGED",
                    headRefOid: HEAD,
                    reviewThreads: { pageInfo: { hasNextPage, endCursor: hasNextPage ? "next" : null }, nodes: [] },
                  },
                },
              },
            },
            hasNextPage ? { "X-Fixture-Response": "received other first page" } : {},
          );
        })
        .catch(closeResponse);
    },
  });

  const observeResponses = join(dir, "observe-responses.mjs");
  writeFileSync(
    observeResponses,
    `import ${JSON.stringify(httpsRedirect)};
import https from "node:https";
const request = https.request;
https.request = (url, options, receive) => request(url, options, (response) => {
  receive(response);
  const marker = response.headers["x-fixture-response"];
  if (marker !== undefined) response.once("end", () => console.log(marker));
});
`,
  );

  const result = await runScript(watchPrScript, ["418", "419", "--repo", "acme/app", "--timeout", "1"], {
    tokens: [{ token: "tok_throttle" }],
    imports: [observeResponses],
    env: { GH_HOST: "github.com" },
    signal: AbortSignal.timeout(15_000),
    onStdout(stdout) {
      if (stdout.includes("received limit")) {
        limited.resolve();
      }
      if (stdout.includes("received other first page")) {
        otherPageReceived.resolve();
      }
    },
  });

  const queries = server.requests.filter(({ url }) => url === "/graphql").map(graphqlBody);
  assert.deepEqual(
    queries.map(({ variables }) => [variables["number"], variables["endCursor"]]),
    [
      [418, undefined],
      [419, undefined],
    ],
  );
  assert.ok(server.requests.every(({ headers }) => headers.authorization === "Bearer tok_throttle"));
  assert.equal(result.code, 5, result.out + result.err);
  assert.match(
    result.out,
    /received status[\s\S]*pull\/419 +BLOCKED: timed out after 1 s; GitHub secondary rate limit/,
  );
  assert.equal(result.cliCalls.length, 1);
  assert(result.cliCalls[0]);
  assert.deepEqual(result.cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
  assert.equal(result.cliCalls[0].env.hasGhToken, false);
  assert.equal(result.cliCalls[0].env.hasGithubToken, false);
  assert.doesNotMatch(result.out + result.err, /tok_throttle|ambient_ignored/);
});
