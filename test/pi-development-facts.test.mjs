// The pi-development skill cites hundreds of Pi facts in code spans: names that a host declares,
// documentation files and headings, schema files, environment variables, and bundled versions.
// This check looks up every one in the Pi package of the host that the run was given. It fails
// when a host no longer has a cited fact, and when official Pi has a fact that the skill marks as
// fork-only. "Facts that npm test checks" in docs/refreshing-pi-development.md tells a refresh
// how to answer each failure.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { packageDir as installedPackageDir } from "../test-support/verify-6cell-matrix.mjs";
import {
  bundledVersions,
  citedFacts,
  DURABLE_PACKAGE,
  FORK_ONLY_MARK,
  readSkillFacts,
  resolveFactHosts,
  ROAM_PACKAGE,
} from "./fixtures/pi-development-facts.mjs";

/**
 * @typedef {import("./fixtures/pi-development-facts.mjs").Scope} Scope
 * @typedef {import("./fixtures/pi-development-facts.mjs").SkillFact} SkillFact
 */

const self = "test/pi-development-facts.test.mjs";
const procedure = 'docs/refreshing-pi-development.md ("Facts that npm test checks")';

// External names and explicit absences. A coding-agent removal (e.g. Session) is not an
// exemption for the same name in a Durable declaration.
const notHostNames = new Map(
  [
    {
      why: "tools that separate extensions register (pi-change-working-dir, pi-ask-question, @fitchmultz/pi-subagents)",
      names: ["change_dir", "ask_question", "agent_runs"],
    },
    {
      scope: "coding",
      why: "the skill says that neither host has it, or that pi-agent-core no longer exports it",
      names: [
        "discover_tools",
        "sendSessionIdHeader",
        "continueSession",
        "AgentHarness",
        "RemoteSession",
        "PiClient",
        "Session",
        "Storage",
      ],
    },
    { why: "a function inside Pi's MCP extension, which no declaration carries", names: ["ensureDiscoveryActive"] },
    {
      why: "repo-only virtual terminal test harness in packages/tui/test/virtual-terminal.ts, not exported by published pi-tui",
      names: ["VirtualTerminal", "waitForRender"],
    },
    {
      why: "fields of package.json, tsconfig.json, and the fleet.json of fitchmultz/.github",
      names: [
        "devDependencies",
        "peerDependencies",
        "peerDependenciesMeta",
        "bundledDependencies",
        "publishConfig",
        "compilerOptions",
        "noEmit",
        "NodeNext",
        "npmRelease",
        "npmPackage",
      ],
    },
    {
      why: "variables of the shared qualifier and of GitHub Actions in fitchmultz/.github",
      names: [
        "PI_HOST_INDEX",
        "PI_HOST_CLI",
        "PI_COMPAT_EXPECTED_VERSION",
        "PI_COMPAT_EXPECTED_PACKAGE_DIR",
        "NPM_RELEASE_ENABLED",
        "SELF_HOSTED_RUNNERS",
      ],
    },
    { why: "GitHub Actions event names, not Pi package APIs", names: ["workflow_run"] },
    {
      why: "shell variables that the skill's own recipes define",
      names: [
        "PI_ROOT",
        "PROVIDER_ID",
        "RELEASE_ARTIFACT_DIR",
        "AUTHORIZED_GIT_COMMIT",
        "AUTHORIZED_GIT_TAG",
        "AUTHORIZED_NPM_NAME",
        "AUTHORIZED_NPM_VERSION",
        "AUTHORIZED_NPM_TAG",
        "AUTHORIZED_NPM_ACCESS",
        "target_env",
        "host_env",
      ],
    },
    {
      why: "names that Bash, Docker, npm, and Node own",
      names: ["BASH_ENV", "DOCKER_HOST", "NPM_TOKEN", "StringDecoder", "Dockerfile"],
    },
    {
      scope: "durable",
      why: "the standalone Cloudflare app and its agents SDK, not Pi packages",
      names: ["setup_skills", "PiHarness"],
    },
    { why: "words that name a spelling style or stand for a value", names: ["snake_case", "camelCase", "vX"] },
    {
      why: "documents of the owner's package repositories and of fitchmultz/.github, not of Pi",
      names: [
        "docs/development.md",
        "docs/reference.md",
        "docs/code-quality.md",
        "docs/integration.md",
        "docs/qualification.md",
        "docs/npm-releases.md",
      ],
    },
  ].flatMap(({ why, names, scope }) => names.map((name) => [name, { why, scope }])),
);

const { host, durableDir, roamDir, distributions, sources, heldInScope } = resolveFactHosts();
const skill = readSkillFacts();
const checked = skill.facts.filter((fact) => {
  const exclusion = notHostNames.get(fact.key);
  return exclusion === undefined || (exclusion.scope !== undefined && exclusion.scope !== fact.scope);
});
const forkOnly = checked.filter((fact) => fact.marked.length > 0);

/**
 * One line for each mention of each fact, then where each kind of fact was looked for.
 * @param {SkillFact[]} facts
 * @param {(fact: SkillFact) => string[]} mentionsOf
 * @returns {string}
 */
function list(facts, mentionsOf) {
  const searches = new Set(facts.map(({ scope, kind }) => sources[scope].searched[kind]));
  return [
    ...facts.flatMap((fact) => mentionsOf(fact).map((mention) => `  ${mention} cites ${fact.text}`)),
    "Looked for in:",
    ...[...searches].map((search) => `  ${search}`),
  ].join("\n");
}

/**
 * Rules 1 and 2 are one comparison: the selected runtime has every applicable fact.
 * @param {Scope} scope
 * @param {SkillFact[]} facts
 */
function assertHostHas(scope, facts) {
  const missing = facts.filter((fact) => heldInScope(fact) === undefined);
  assert.equal(
    missing.length,
    0,
    `The skill cites facts that ${distributions[scope]} ${scope} does not have (${missing.length}):\n${list(missing, (fact) => fact.mentions)}\n` +
      "For each fact: if the host removed or renamed it, correct or remove the skill line. " +
      (distributions[scope] === "official"
        ? `If only the fork has it, write ${FORK_ONLY_MARK} directly after one code span that cites it. `
        : "") +
      `If no Pi package ever holds the name, add it to notHostNames in ${self} with the reason. See ${procedure}.`,
  );
}

await test("the coding agent's bundled versions match the skill", () => {
  const wrong = bundledVersions(sources.coding, host.flavor).filter(({ cited, actual }) => cited !== actual);
  assert.equal(
    wrong.length,
    0,
    `The skill states bundled versions that differ from ${host.title} (${wrong.length}):\n` +
      wrong
        .map(
          ({ at, what, cited, actual, where }) =>
            `  ${at}: ${what} \`${cited}\`; the host has ${actual ?? "missing"} (${where})`,
        )
        .join("\n") +
      `\nSee ${procedure}.`,
  );
});

await test("the fact check reads the selected host and the skill's marks", (t) => {
  // The qualifier states which package and version it selected.
  const { PI_COMPAT_EXPECTED_PACKAGE_DIR: expectedDir, PI_COMPAT_EXPECTED_VERSION: expectedVersion } = process.env;
  if (expectedDir !== undefined && expectedDir !== "") {
    assert.equal(host.packageDir, realpathSync(expectedDir));
  }
  if (expectedVersion !== undefined && expectedVersion !== "") {
    assert.equal(host.version, expectedVersion);
  }
  assert.deepEqual(
    skill.misplacedMarks,
    [],
    `Write ${FORK_ONLY_MARK} directly after the closing backtick of a code span that cites a fact. See ${procedure}.`,
  );
  /** @type {Record<string, number>} */
  const kinds = {};
  for (const fact of checked) {
    const kind = heldInScope(fact) ?? (fact.marked.length > 0 ? "marked fork-only and absent" : "missing");
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
  kinds["bundled version"] = bundledVersions(sources.coding, host.flavor).length;
  t.diagnostic(
    JSON.stringify({
      host: host.flavor,
      version: host.version,
      selectedBy: host.selectedBy,
      packageDir: host.packageDir,
      distributions,
      durableDir,
      roamDir,
      roamDurableDir: sources.roam.packages.get(DURABLE_PACKAGE)?.dir,
      skillFiles: skill.files.length,
      facts: checked.length + kinds["bundled version"],
      mentions: checked.reduce((sum, fact) => sum + fact.mentions.length, 0),
      markedForkOnly: forkOnly.length,
      notHostNames: notHostNames.size,
      kinds,
    }),
  );
});

await test("a dependency in another runtime cannot satisfy a citation", () => {
  for (const name of [DURABLE_PACKAGE, "@earendil-works/chord"]) {
    assert.equal(sources.roam.packages.get(name)?.dir, installedPackageDir(name, path.join(roamDir, "package.json")));
  }
  /**
   * @param {Scope} scope
   * @param {string} span
   */
  const has = (scope, span) => {
    const [fact] = citedFacts(span).facts;
    assert.ok(fact !== undefined, `not a fact: ${span}`);
    return heldInScope({ ...fact, scope }) !== undefined;
  };
  assert.ok(has("coding", "ExtensionAPI"));
  assert.ok(!has("durable", "ExtensionAPI"));
  assert.ok(!has("roam", "ExtensionAPI"));
  for (const span of ["HookTask", `${DURABLE_PACKAGE}/tools`, "@earendil-works/chord/plugins"]) {
    assert.ok(has("durable", span), span);
    assert.ok(!has("coding", span), span);
  }
  const worker = `${ROAM_PACKAGE}/v1/worker/harness`;
  assert.ok(has("roam", "HookTask"));
  assert.ok(has("roam", worker));
  assert.ok(!has("roam", `${ROAM_PACKAGE}/v1/worker/nonexistent-plugin`));
  assert.ok(!has("durable", worker));
  assert.ok(!has("coding", worker));
});

for (const scope of /** @type {const} */ (["coding", "durable", "roam"])) {
  const facts = checked.filter((fact) => fact.scope === scope);
  if (distributions[scope] === "fork") {
    await test(`rule 1: fork ${scope} has every cited fact`, () => {
      assertHostHas(scope, facts);
    });
    continue;
  }
  await test(`rule 2: official ${scope} has every shared fact`, () => {
    assertHostHas(
      scope,
      facts.filter((fact) => fact.marked.length === 0),
    );
  });
  await test(`rule 3: official ${scope} has no fact marked fork-only`, () => {
    const shipped = forkOnly.filter((fact) => fact.scope === scope && heldInScope(fact) !== undefined);
    assert.equal(
      shipped.length,
      0,
      `The skill marks facts as fork-only that official ${scope} has (${shipped.length}):\n${list(shipped, (fact) => fact.marked)}\n` +
        `Remove ${FORK_ONLY_MARK} from each of these lines and move its statement to the shared contracts. See ${procedure}.`,
    );
  });
}
