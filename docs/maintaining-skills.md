# Maintaining the skills

This repository owns the bundled skill instructions, references, scripts, and assets. Keep updates focused on the workflow a skill teaches; do not turn skills into another layer of global agent policy.

## Current guidance

Skill guidance follows these sources:

- [OpenAI's latest-model guide](https://developers.openai.com/api/docs/guides/latest-model): infer routine intent, finish authorized work, ask only consequential questions, make instruction conflicts explicit, delegate useful independent work, and calibrate verification to the change.
- [Agent Skills authoring practices](https://agentskills.io/skill-creation/best-practices) and [specification](https://agentskills.io/specification): precise routing descriptions, concise task-specific instructions, progressive disclosure, and scripts for fragile repeatable operations.
- The skill documentation that ships with the target Pi release ([`docs/skills.md`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md)) and the [`fitchmultz/pi` fork](https://github.com/fitchmultz/pi). The `pi-development` [stamp](#minimum-and-current-official-hosts) owns the exact source identities. The [version hazards reference](../skills/pi-development/references/current-version-hazards.md) owns the differences between the two distributions.

These sources move, and a “latest” URL does not stay unchanged. Recheck the relevant primary source at each refresh. Historical release notes, migration scenarios, and evaluation reports retain the versions they actually describe.

The house conventions of `pi-development` (`references/house-conventions-ux.md`, `references/house-conventions-tool-contract.md`, `references/house-conventions-delivery.md`) are the owner's rules for his own Pi packages and the fork. Their CI and release rules follow the shared automation repository [`fitchmultz/.github`](https://github.com/fitchmultz/.github) (`fleet.json`, `docs/integration.md`, `docs/qualification.md`, `docs/npm-releases.md`). A change to a convention is the owner's decision; a host fact in those files is checked like any other.

## Authoring rules

- Keep general-purpose skills model-independent. Model selection, effort, transport, and provider capabilities belong to the host and selected route; a vendor API feature is not automatically available through Pi.
- Treat skills as workflow guidance under current system, harness, and user instructions. A skill cannot grant external-write authority, impersonate approval, reopen a settled decision, or silently narrow the requested outcome. Preserve real authorization and safety boundaries.
- Explain concrete failure modes and useful defaults rather than adding generic checklists. Keep `SKILL.md` below 500 lines; link larger references with explicit conditions for reading them.
- Put selection criteria in the description. Preserve manual-only invocation where deliberate, and distinguish review, planning, and implementation requests.
- Inspect the active tool catalog and supported discovery before declaring an optional capability unavailable. Tool discovery does not make the underlying extensions native to Pi.
- Preserve bundled helpers and their contracts. Change executable behavior in its own focused PR rather than hiding it in an instruction refresh.

## Validation

The package’s Node.js minimums include the [November 2026 security fixes](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases).

Use Node 26 (at least 26.13.1) and install the development dependencies before running the checks:

```bash
npm ci --ignore-scripts
npm audit
npm run lint
npm run typecheck
npm run format:check
npm run lint:shell
npm run lint:python
npm run lint:workflows
npm test
```

The code-smell helper tests also require [uv](https://docs.astral.sh/uv/getting-started/installation/) and [PMD with Java](https://pmd.github.io/pmd/pmd_userdocs_installation.html). The collector installs its declared Python dependencies with uv; structure tests reuse the repository's pinned Node analyzer dependencies (or install them outside the source checkout when invoked standalone). CI provisions uv and checksum-verifies the current official PMD distribution. These tests run the analyzers without calling a model.

`npm run check:compat` runs `npm test`. `npm run check:static` runs the host-independent suites once, including evaluation input validation and grading. `npm run check:runtime` checks coding-agent discovery, cited host facts, scripted sessions, the Durable harness, and Roam's prompt plugins. `npm run smoke` runs `test/discovery.test.mjs` alone, and `npm run pack:check` runs `npm pack --dry-run` manually.

Node runs `test/*.test.mjs` in parallel, with a separate process for each file. Keep fixtures under `test/fixtures/` and give each test its own writable workspace. Register host-dependent files once in `hostTests` in [the lane runner](../test-support/run-lane.mjs); the six-host matrix uses the same groups. Other files enter the static lane automatically.

To split the suite across two workers, run `npm test -- --test-shard=1/2` on one and `npm test -- --test-shard=2/2` on the other at the same revision. To shard only the test portion of a CI lane, use `node test-support/run-lane.mjs static --test-shard=1/2` (or `runtime`) and run the remaining shards with the same host settings. [Node’s test runner](https://nodejs.org/api/test.html) also accepts `--test-randomize` to expose order dependencies and `--test-random-seed=<seed>` to reproduce them.

`check:static` runs npm audit, lint, typecheck, format, shell, Python, workflow, size, and waiver checks before the host-independent tests. Oxlint runs type-aware checks with warnings denied and Oxfmt checks formatting across the repository, including JavaScript, JSON, Markdown, and YAML. See [`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json) for pinned standards and standing waivers, and [`docs/code-quality.md`](code-quality.md) for configuration boundaries. Use [ShellCheck 0.12.0](https://github.com/koalaman/shellcheck/releases/tag/v0.12.0) or newer locally to catch [pipeline races](https://www.shellcheck.net/wiki/SC2337). CI verifies upstream tool archives against pinned SHA-256 checksums for both `x86_64` and `aarch64` Linux runners.

The discovery check packs the real skills, verifies that every bundled helper, reference, and asset survives, and loads the skills through the selected Pi SDK and bundled CLI in an isolated profile. Offline evaluation tests also exercise native Pi sessions with a scripted model stream. These checks do not establish model-backed skill quality, and normal tests need no model credentials. CI installs D2, librsvg, and FFmpeg. The video tests use the analyzer’s locked Python environment from `npm run lint:python`, plus `ffmpeg` and `ffprobe`. HTML rendering uses Chrome or Chromium from the [Ubuntu runner image](https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2604-Readme.md). The live HTML rendering tests require a browser in CI and skip locally when none is found. Set `DIAGRAM_CHROME` to select an executable.

### Six-host compatibility matrix

Run `node test-support/verify-6cell-matrix.mjs` to qualify the packed bundle against official Pi and Fitch Pi across all three hosts. Add `--json` for machine-readable results. A missing or failing cell makes the command fail.

- **Coding agent:** `test/discovery.test.mjs`, `test/evaluation-runtime.test.mjs`, and `test/pi-development-facts.test.mjs` check the SDK, bundled CLI, scripted-session evaluation runtime, and documented APIs.
- **Durable:** `test/durable-compat.test.mjs` exercises the bundled skills extension, runs `read` and `bash` from an unrelated project, and checks explicit `lyrics` expansion.
- **Roam:** `test/roam-compat.test.mjs` verifies the packed bundle across both Roam paths: `loadBundledPluginSkills()` from `@fitchmultz/pi-agent-skills/roam` returns all 13 skills and 119 runtime companion files without requiring a Roam peer installed; on official Pi Roam 1.12.0, the standalone `fitchmultz.skills` plugin (`chord.plugins: ["roam"]`) degrades to a clean no-op while `scripts/install-roam-skills.mjs` installs machine-local skills into an isolated home and checks discovery, the model catalog, manual mentions, and project overrides; on Fitch Pi Roam, the plugin facets register independently on both server and worker via `PluginSkills` and the suite verifies the server `SkillsList.bundled` and worker `BundledSkills` hint contracts, the materialized prompt catalog, companion and binary files, script execution, manual-only mentions, and filesystem-over-plugin precedence. The prompt plugin tests run on Node 26. Running the full Roam application requires Node 26.15.1 or later.

The runner uses the pinned official dependencies and the globally installed Fitch coding agent. It resolves Fitch Durable from that agent and looks for built Fitch Roam beside the agent, on `PATH`, in a sibling `pi-fork` checkout, or in macOS scratch builds. To select a built fork explicitly:

```sh
node test-support/verify-6cell-matrix.mjs \
  --fitch-coding-agent ../pi-fork/packages/coding-agent \
  --fitch-durable ../pi-fork/packages/durable \
  --fitch-roam ../pi-fork/apps/roam
```

For individual runtime suites, `PI_HOST_INDEX` selects the coding agent. The Durable test uses `PI_DURABLE_PACKAGE_DIR`, then the selected agent's Durable dependency, then the development dependency. `PI_ROAM_PACKAGE_DIR` selects the Roam package for both `test/roam-compat.test.mjs` and the `roam` scope of `test/pi-development-facts.test.mjs` (falling back to the development dependency). A fork coding-agent run alone does not establish fork Roam compatibility.

### Minimum and current official hosts

`package.json` pins the stamp's official release as the Pi SDK (`@earendil-works/pi-coding-agent`) for local development. `.github/workflows/pi-compatibility.yml` calls the shared `fitchmultz/.github` compatibility workflow to freeze the current latest official release and fork `main` revision, then qualifies both through the same shared owner checks. Host-sensitive discovery and scripted-session tests receive the selected SDK through `PI_HOST_INDEX`; receipts record exact package roots/versions and the frozen fork ref. Keep the current-host install separate from the local minimum baseline.

The stamp in [`skills/pi-development/SKILL.md`](../skills/pi-development/SKILL.md) records the verified support floors. [Refresh the skill](refreshing-pi-development.md) when its instructions, cited facts, extension APIs or support floors change. A newer host alone calls for comparison, not a stamp bump. Keep checking [host facts and `<!-- fork-only -->` marks](refreshing-pi-development.md#facts-that-npm-test-checks) against the latest hosts.

[Targets and floors](../skills/pi-development/references/current-version-hazards.md#targets-and-floors) owns companion versions; code-smells analyzer floors are PMD `7.29+`, `lizard>=1.24.3`, and `pathspec>=1.1.1`. Build against the latest official Pi release, latest `fitchmultz/pi` `main`, and latest dependencies; Git/GitHub is the only release channel (no npm publication).

Run the current-official host-sensitive checks locally without changing the repository's dependency tree. For an exact CI reproduction, select the tag from that run's frozen host receipt instead of querying the latest release:

```bash
host_dir=$(mktemp -d)
PI_CURRENT_TAG=$(gh release view --repo earendil-works/pi --json tagName --jq .tagName)
PI_CURRENT_VERSION="${PI_CURRENT_TAG#v}"
npm install --prefix "$host_dir" --ignore-scripts --no-audit --no-fund \
  "@earendil-works/pi-coding-agent@$PI_CURRENT_VERSION" \
  "@earendil-works/pi-durable@$PI_CURRENT_VERSION" \
  "@earendil-works/pi-roam@$PI_CURRENT_VERSION"
PI_HOST_INDEX="$host_dir/node_modules/@earendil-works/pi-coding-agent/dist/index.js" \
  PI_ROAM_PACKAGE_DIR="$host_dir/node_modules/@earendil-works/pi-roam" \
  PI_COMPAT_HOST=official PI_COMPAT_EXPECTED_VERSION="$PI_CURRENT_VERSION" \
  PI_OFFLINE=1 \
  npm run check:runtime
rm -rf "$host_dir"
```

Use existing behavior and routing cases for changed instructions. Add a case only for a distinct failure that existing coverage cannot detect; avoid tests that merely repeat new prose. See [Skill evaluations](evaluations.md) for explicitly requested live-model comparisons and their limits.

Do not label offline fixture success as improved model quality. Preserve historical evaluation results and report separately whether a new live comparison ran. Once applicable checks pass, repeat or broaden them only for changed inputs, failures, unresolved concerns, or repository requirements.
