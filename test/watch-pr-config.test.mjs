import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ConfigError,
  configPath,
  loadConfig,
  parseSeconds,
  resolveGitHubCli,
  settingsFor,
} from "../skills/watch-pr/scripts/repo-config.mjs";

const exampleConfig = fileURLToPath(new URL("../skills/watch-pr/config.example.json", import.meta.url));

await test("configPath prefers explicit settings and the coding-agent profile over Roam", () => {
  using homeDir = mkdtempDisposableSync(join(tmpdir(), "watch-pr-home-"));
  const home = homeDir.path;
  const env = { HOME: home, USERPROFILE: home };
  const agent = join(home, ".pi", "agent");
  const roam = join(home, ".config", "pi");
  const xdg = join(home, "custom");
  const standard = join(agent, "watch-pr.json");

  assert.equal(configPath(env), standard);

  mkdirSync(roam, { recursive: true });
  writeFileSync(join(roam, "watch-pr.json"), "{}");
  assert.equal(configPath(env), join(roam, "watch-pr.json"));
  assert.equal(
    configPath({ ...env, WATCH_PR_CONFIG: "", PI_CODING_AGENT_DIR: "", XDG_CONFIG_HOME: "" }),
    join(roam, "watch-pr.json"),
  );

  const relocated = { ...env, XDG_CONFIG_HOME: xdg };
  assert.equal(configPath(relocated), standard);
  mkdirSync(join(xdg, "pi"), { recursive: true });
  writeFileSync(join(xdg, "pi", "watch-pr.json"), "{}");
  assert.equal(configPath(relocated), join(xdg, "pi", "watch-pr.json"));

  mkdirSync(agent, { recursive: true });
  writeFileSync(standard, "{}");
  assert.equal(configPath(env), standard);
  assert.equal(configPath(relocated), standard);

  const profile = { ...env, PI_CODING_AGENT_DIR: "~/profile" };
  assert.equal(configPath(profile), join(home, "profile", "watch-pr.json"));

  const override = join(home, "override.json");
  assert.equal(configPath({ ...profile, WATCH_PR_CONFIG: override }), override);
});

await test("loadConfig and settingsFor resolve scope precedence and merge optionalChecks and reviewers", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "repo-config-merge-"));
  const file = join(temp.path, "watch-pr.json");
  writeFileSync(
    file,
    JSON.stringify({
      "*": {
        gh: "gh-personal",
        timeoutSeconds: 3600,
        optionalChecks: ["Global Advisory"],
        reviewers: [{ name: "Global Bot", check: "Global Bot" }],
      },
      workos: {
        gh: "gh-work",
        summaryBot: "review-app",
        timeoutSeconds: 2400,
        optionalChecks: ["TARS verification task"],
        reviewers: [
          { name: "Org Bot", check: "Org Bot" },
          {
            name: "Greptile",
            author: "greptile-apps[bot]",
            verdict: "Confidence Score: (\\d+/\\d+)",
            pass: "5/5",
            commit: "/commit/([0-9a-f]{40})",
          },
        ],
      },
      "workos/tars": {
        summaryBot: "other-reviewer[bot]",
        mergeWithoutApproval: true,
        timeoutSeconds: 1800,
        optionalChecks: ["TARS verification task", "Nightly Smoke"],
        reviewers: [
          { name: "TARS review", check: "TARS review", timeoutSeconds: 900 },
          {
            name: "Custom Text Bot",
            author: "custom[bot]",
            verdict: "Score: (ok|bad)",
            pass: "ok",
            commit: "sha=([0-9a-f]{40})",
            timeoutSeconds: 180,
          },
        ],
      },
    }),
  );

  const scopes = loadConfig(file);
  const tars = settingsFor(scopes, "workos", "tars");
  const otherWorkos = settingsFor(scopes, "workos", "other");
  const external = settingsFor(scopes, "other", "repo");

  assert.equal(tars.gh, "gh-work");
  assert.equal(tars.summaryBot, "other-reviewer[bot]");
  assert.equal(otherWorkos.summaryBot, "review-app");
  assert.equal(tars.mergeWithoutApproval, true);
  assert.equal(tars.timeoutSeconds, 1800);
  assert.equal(otherWorkos.timeoutSeconds, 2400);
  assert.equal(external.timeoutSeconds, 3600);
  assert.deepEqual(tars.optionalChecks, ["Global Advisory", "TARS verification task", "Nightly Smoke"]);
  assert.deepEqual(
    tars.reviewers.map((rule) => [rule.name, rule.timeoutSeconds]),
    [
      ["Global Bot", undefined],
      ["Org Bot", undefined],
      ["Greptile", 600],
      ["TARS review", 900],
      ["Custom Text Bot", 180],
    ],
  );
});

await test("missing config defaults, resolveGitHubCli precedence, and bundled config.example.json", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "repo-config-defaults-"));
  const missingFile = join(temp.path, "missing.json");
  const emptyScopes = loadConfig(missingFile);
  const defaults = settingsFor(emptyScopes, "workos", "tars");

  assert.deepEqual(defaults, {
    gh: null,
    summaryBot: null,
    mergeWithoutApproval: false,
    timeoutSeconds: null,
    optionalChecks: [],
    reviewers: [],
  });

  const configured = { ...defaults, gh: "gh-work" };
  assert.equal(resolveGitHubCli(configured, { env: {}, settingsPath: missingFile }).executable, "gh-work");
  assert.equal(
    resolveGitHubCli(configured, { env: { WATCH_PR_GH: "gh-custom" }, settingsPath: missingFile }).executable,
    "gh-custom",
  );
  assert.equal(resolveGitHubCli(defaults, { env: {}, settingsPath: missingFile }).executable, "gh");

  assert.equal(settingsFor(loadConfig(exampleConfig), "my-company", "admin-repo").mergeWithoutApproval, true);
});

await test("loadConfig rejects unknown keys and invalid summaryBot, timeoutSeconds, and optionalChecks values", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "repo-config-invalid-"));
  const file = join(temp.path, "watch-pr.json");
  const baseTextRule = {
    name: "Greptile",
    author: "greptile-apps[bot]",
    verdict: "Confidence Score: (\\d+/\\d+)",
    pass: "5/5",
    commit: "/commit/([0-9a-f]{40})",
  };
  const checkRule = { name: "TARS review", check: "TARS review" };

  /** @type {Array<{ label: string, config: Record<string, unknown>, expected: typeof ConfigError | RegExp }>} */
  const cases = [
    { label: "unknown scope key", config: { workos: { unknownOption: true } }, expected: ConfigError },
    ...[null, true, "", " ", "[bot]"].map((summaryBot) => ({
      label: `summaryBot=${JSON.stringify(summaryBot)}`,
      config: { "*": { summaryBot } },
      expected: /summaryBot/,
    })),
    ...[0, -1, -600, 1.5, "600", null, true, {}].flatMap((timeoutSeconds) => [
      {
        label: `scope timeoutSeconds=${JSON.stringify(timeoutSeconds)}`,
        config: { workos: { timeoutSeconds } },
        expected: /timeoutSeconds must be a positive integer/,
      },
      {
        label: `text reviewer timeoutSeconds=${JSON.stringify(timeoutSeconds)}`,
        config: { workos: { reviewers: [{ ...baseTextRule, timeoutSeconds }] } },
        expected: /timeoutSeconds must be a positive integer/,
      },
      {
        label: `check reviewer timeoutSeconds=${JSON.stringify(timeoutSeconds)}`,
        config: { workos: { reviewers: [{ ...checkRule, timeoutSeconds }] } },
        expected: /timeoutSeconds must be a positive integer/,
      },
    ]),
    ...["not-an-array", [""], [123]].map((optionalChecks) => ({
      label: `optionalChecks=${JSON.stringify(optionalChecks)}`,
      config: { workos: { optionalChecks } },
      expected: ConfigError,
    })),
  ];

  for (const { label, config, expected } of cases) {
    writeFileSync(file, JSON.stringify(config));
    assert.throws(() => loadConfig(file), expected, label);
  }
});

await test("parseSeconds accepts permissive finite numeric values and rejects invalid inputs", () => {
  class FlagError extends Error {}

  /** @type {Array<[string, boolean, number]>} */
  const validCases = [
    ["0", true, 0],
    ["0.5", false, 0.5],
    [" 5. ", true, 5],
    ["5.", true, 5],
    [".5", false, 0.5],
    ["1e3", false, 1000],
  ];
  for (const [raw, zero, expected] of validCases) {
    assert.equal(parseSeconds("timeout", raw, { zero }, FlagError), expected, raw);
  }

  for (const raw of ["", " ", "\t", "Infinity", "NaN", "-1", "-0.5", "1e999"]) {
    assert.throws(() => parseSeconds("timeout", raw, { zero: true }, FlagError), /must be a number/, raw);
  }
});
