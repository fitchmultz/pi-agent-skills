// Target parsing, CLI routing, token stripping, git origin detection,
// concurrent metadata/job fetches, and explicit attempt watching for watch-run.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test as nodeTest } from "node:test";
import { RUN_ID, RUN_URL, formatPageOutput, makeJob, makeRun, watchRun, watchWithCli } from "./fixtures/watch-run.mjs";

/**
 * @param {readonly { argv: readonly string[] }[]} calls
 * @returns {Set<string | undefined>}
 */
function apiPaths(calls) {
  return new Set(calls.map(({ argv }) => argv[1]));
}

nodeTest("routes run URLs, subviews, --repo + ID, and WATCH_PR_GH while stripping ambient tokens", async (t) => {
  const okPoll = {
    run: makeRun(),
    jobs: [makeJob("Build", "completed", "success", { id: 1001 })],
  };

  await t.test("run URL with /job suffix routes via watch-pr.json and strips ambient tokens", async () => {
    const viaUrl = await watchRun([okPoll], {
      args: [`${RUN_URL}/job/9999`, "--once"],
      env: { GH_TOKEN: "ambient-1", GITHUB_TOKEN: "ambient-2" },
    });
    assert.equal(viaUrl.code, 0, viaUrl.err + viaUrl.out);
    assert.deepEqual(viaUrl.gh, ["gh-work"]);
    assert.ok(viaUrl.calls.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));
    assert.deepEqual(
      apiPaths(viaUrl.calls),
      new Set([
        `repos/workos/tars/actions/runs/${RUN_ID}`,
        `repos/workos/tars/actions/runs/${RUN_ID}/jobs?per_page=100`,
      ]),
    );
  });

  /** @type {readonly (readonly [string, string])[]} */
  const subviewCases = [
    ["/workflow", ""],
    ["/usage", ""],
    ["/attempts/2", "/attempts/2"],
    ["/attempts/2/workflow", "/attempts/2"],
  ];
  for (const [suffix, attemptPath] of subviewCases) {
    await t.test(`run URL subview ${suffix}`, async () => {
      const subview = await watchRun([okPoll], { args: [`${RUN_URL}${suffix}`, "--once"] });
      assert.equal(subview.code, 0, suffix + subview.err + subview.out);
      const runPath = `repos/workos/tars/actions/runs/${RUN_ID}${attemptPath}`;
      assert.deepEqual(apiPaths(subview.calls), new Set([runPath, `${runPath}/jobs?per_page=100`]));
      if (attemptPath.length > 0) {
        assert.match(subview.verdict[1] ?? "", new RegExp(`/actions/runs/${RUN_ID}${attemptPath}$`));
      }
    });
  }

  /** @type {readonly { label: string, args: string[], env?: NodeJS.ProcessEnv | undefined, poll: typeof okPoll, expectedGh: string, expectedPath: string }[]} */
  const routingCases = [
    {
      label: "numeric ID + --repo uses wildcard scope",
      args: [RUN_ID, "--repo", "fitchmultz/pi", "--once"],
      poll: {
        run: makeRun({ repo: "fitchmultz/pi" }),
        jobs: [makeJob("Test", "completed", "success", { id: 1002, repo: "fitchmultz/pi" })],
      },
      expectedGh: "gh-personal",
      expectedPath: `repos/fitchmultz/pi/actions/runs/${RUN_ID}`,
    },
    {
      label: "WATCH_PR_GH overrides watch-pr.json",
      args: [RUN_URL, "--once"],
      env: { WATCH_PR_GH: "gh-custom" },
      poll: okPoll,
      expectedGh: "gh-custom",
      expectedPath: `repos/workos/tars/actions/runs/${RUN_ID}`,
    },
  ];
  for (const { label, args, env, poll, expectedGh, expectedPath } of routingCases) {
    await t.test(label, async () => {
      const result = await watchRun([poll], { args, env });
      assert.equal(result.code, 0, result.err + result.out);
      assert.deepEqual(result.gh, [expectedGh]);
      assert.deepEqual(apiPaths(result.calls), new Set([expectedPath, `${expectedPath}/jobs?per_page=100`]));
    });
  }
});

nodeTest("numeric run ID without --repo infers owner/repo from git origin remote", async () => {
  using repoDir = mkdtempDisposableSync(join(tmpdir(), "watch-run-origin-"));
  execFileSync("git", ["init", "--quiet", repoDir.path]);
  execFileSync("git", ["-C", repoDir.path, "remote", "add", "origin", "git@github.com:workos/tars.git"]);

  const viaOrigin = await watchRun(
    [{ run: makeRun(), jobs: [makeJob("Build", "completed", "success", { id: 1001 })] }],
    { args: [RUN_ID, "--once"], cwd: repoDir.path },
  );
  assert.equal(viaOrigin.code, 0, viaOrigin.err + viaOrigin.out);
  assert.deepEqual(viaOrigin.gh, ["gh-work"]);
  assert.ok(viaOrigin.calls.some(({ argv }) => argv[1] === `repos/workos/tars/actions/runs/${RUN_ID}`));
});

nodeTest("rejects invalid targets, malformed attempt URLs, flags, and config with exit 64", async (t) => {
  const latest = { run: makeRun(), jobs: [makeJob("Build", "completed", "success", { id: 1001 })] };
  /** @type {readonly { label: string, args: string[], config?: Record<string, unknown> | undefined, pattern: RegExp }[]} */
  const cases = [
    {
      label: "non-run GitHub URL",
      args: ["https://github.com/workos/tars/pull/123"],
      pattern: /not a workflow run ID or URL/,
    },
    {
      label: "malformed attempt 0",
      args: [`${RUN_URL}/attempts/0`, "--once"],
      pattern: /invalid workflow run attempt/,
    },
    {
      label: "malformed non-numeric attempt",
      args: [`${RUN_URL}/attempts/nope`, "--once"],
      pattern: /invalid workflow run attempt/,
    },
    {
      label: "empty attempt segment",
      args: [`${RUN_URL}/attempts/`, "--once"],
      pattern: /invalid workflow run attempt/,
    },
    {
      label: "Depot org URL missing workflow",
      args: ["https://depot.dev/orgs/acme", "--once"],
      pattern: /invalid Depot CI URL/,
    },
    {
      label: "Depot attempt without job",
      args: ["https://depot.dev/orgs/acme/workflows/wf_1?attempt=2", "--once"],
      pattern: /invalid Depot CI URL/,
    },
    {
      label: "insecure http Depot URL",
      args: ["http://depot.dev/orgs/acme/workflows/wf_1", "--once"],
      pattern: /invalid Depot CI URL/,
    },
    {
      label: "zero interval",
      args: [RUN_URL, "--interval", "0"],
      pattern: /--interval must be a number greater than 0/,
    },
    {
      label: "empty timeout",
      args: [RUN_URL, "--timeout", ""],
      pattern: /--timeout must be a number/,
    },
    {
      label: "unknown watch-pr.json key",
      args: [RUN_URL, "--once"],
      config: { workos: { unknownKey: true } },
      pattern: /unknown key "unknownKey"/,
    },
  ];

  for (const { label, args, config, pattern } of cases) {
    await t.test(label, async () => {
      const result = await watchRun([latest], { args, ...(config !== undefined ? { config } : {}) });
      assert.equal(result.code, 64, result.err + result.out);
      assert.match(result.err, pattern);
      assert.deepEqual(result.calls, []);
    });
  }
});

nodeTest("fetches run metadata and jobs concurrently", { timeout: 2000 }, async () => {
  /** @type {PromiseWithResolvers<void>} */
  const bothStarted = Promise.withResolvers();
  let active = 0;
  let peak = 0;
  const result = await watchWithCli([RUN_URL, "--once"], {
    accept(command) {
      return basename(command) === "gh-work";
    },
    async invoke(_command, argv) {
      if (argv[0] === "auth") {
        return { code: 1, stdout: "", stderr: "" };
      }
      if (argv[0] !== "api") {
        throw new Error(`Unexpected fixture command: ${JSON.stringify(argv)}`);
      }
      active += 1;
      peak = Math.max(peak, active);
      if (active === 2) {
        bothStarted.resolve();
      }
      await bothStarted.promise;
      active -= 1;
      if (argv[1] === `repos/workos/tars/actions/runs/${RUN_ID}`) {
        return { code: 0, stdout: formatPageOutput(argv, makeRun()), stderr: "" };
      }
      if (argv[1] === `repos/workos/tars/actions/runs/${RUN_ID}/jobs?per_page=100`) {
        return {
          code: 0,
          stdout: formatPageOutput(argv, {
            total_count: 1,
            jobs: [makeJob("Test", "completed", "success", { id: 1001 })],
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected REST path: ${argv[1] ?? ""}`);
    },
  });
  assert.equal(result.code, 0, result.out + result.err);
  assert.equal(peak, 2);
});

nodeTest("explicit attempt watches verify the latest attempt and reread superseded waiting attempts", async (t) => {
  /** @type {readonly { label: string, latestAttempt: number, settledOnReread: boolean, gate?: boolean | undefined, expectedCode: number, expectedAttemptReads: number, expectPassed: boolean }[]} */
  const cases = [
    {
      label: "superseded waiting attempt rereads to settled passed state",
      latestAttempt: 2,
      settledOnReread: true,
      expectedCode: 0,
      expectedAttemptReads: 2,
      expectPassed: true,
    },
    {
      label: "current waiting attempt stays pending with --once",
      latestAttempt: 1,
      settledOnReread: false,
      expectedCode: 8,
      expectedAttemptReads: 1,
      expectPassed: false,
    },
    {
      label: "superseded attempt ignores newer attempt approval gate on pending_deployments",
      latestAttempt: 2,
      settledOnReread: true,
      gate: true,
      expectedCode: 0,
      expectedAttemptReads: 2,
      expectPassed: true,
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.label, async () => {
      /** @type {string[]} */
      const calls = [];
      let attemptReads = 0;
      const result = await watchWithCli([`${RUN_URL}/attempts/1`, "--once"], {
        accept(command) {
          return basename(command) === "gh-work";
        },
        invoke(_command, argv) {
          if (argv[0] === "auth") {
            return { code: 1, stdout: "", stderr: "" };
          }
          if (argv[0] !== "api") {
            throw new Error(`Unexpected fixture command: ${JSON.stringify(argv)}`);
          }
          const path = argv[1] ?? "";
          calls.push(path);
          if (path === `repos/workos/tars/actions/runs/${RUN_ID}`) {
            return {
              code: 0,
              stdout: formatPageOutput(
                argv,
                makeRun({ status: "in_progress", conclusion: null, run_attempt: scenario.latestAttempt }),
              ),
              stderr: "",
            };
          }
          if (path === `repos/workos/tars/actions/runs/${RUN_ID}/attempts/1`) {
            attemptReads += 1;
            const settled = scenario.settledOnReread && attemptReads > 1;
            return {
              code: 0,
              stdout: formatPageOutput(
                argv,
                makeRun({
                  status: settled ? "completed" : "waiting",
                  conclusion: settled ? "success" : null,
                  run_attempt: 1,
                }),
              ),
              stderr: "",
            };
          }
          if (path === `repos/workos/tars/actions/runs/${RUN_ID}/attempts/1/jobs?per_page=100`) {
            const settled = scenario.settledOnReread && attemptReads > 1;
            const jobs = [
              settled
                ? makeJob("Deploy", "completed", "success", { id: 1001 })
                : makeJob("Deploy", "waiting", null, { id: 1001 }),
            ];
            return { code: 0, stdout: formatPageOutput(argv, { total_count: jobs.length, jobs }), stderr: "" };
          }
          if (path === `repos/workos/tars/actions/runs/${RUN_ID}/pending_deployments`) {
            const gate = [
              {
                environment: { name: "production" },
                reviewers: [{ type: "Team", reviewer: { slug: "release-reviewers" } }],
                wait_timer: 0,
                current_user_can_approve: false,
              },
            ];
            return { code: 0, stdout: formatPageOutput(argv, scenario.gate === true ? gate : []), stderr: "" };
          }
          throw new Error(`Unexpected REST path: ${path}`);
        },
      });

      assert.equal(result.code, scenario.expectedCode, result.out + result.err);
      assert.match(result.out, new RegExp(`/actions/runs/${RUN_ID}/attempts/1$`, "m"));
      assert.equal(calls.filter((path) => path.endsWith(`/runs/${RUN_ID}`)).length, 1);
      assert.equal(calls.filter((path) => path.endsWith("/attempts/1")).length, scenario.expectedAttemptReads);
      assert.equal(calls.filter((path) => path.endsWith("/pending_deployments")).length, 1);
      if (scenario.expectPassed) {
        assert.match(result.out, /PASSED/);
      }
    });
  }
});
