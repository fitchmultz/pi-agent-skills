# pi-agent-skills

## Overview

Git-only Pi skill package (`private: true`). Official Pi and Fitch Pi ≥1.12.0 each support three paths: coding-agent discovery, the optional Durable bridge, and Roam (the bundled `fitchmultz.skills` plugin via `PluginSkills` on Fitch Pi Roam, and machine-local skills on official Pi Roam 1.12.0). The standalone `fitchmultz/pi-durable` Cloudflare app (`pi-durable-cloudflare`) has its own text-only skill bundle contract, distinct from the `@earendil-works/pi-durable` libraries tested here.

- Target Apple Silicon macOS, Linux, and Android/Termux. Verify macOS locally, Linux in shared CI, and Android/Termux on the device during rollout. Public skills keep best-effort Windows (`win32`) support (not tested in CI; file an issue or PR if you hit a Windows issue). Do not add Windows CI lanes or run Windows VMs. Private Pi extensions do not need Windows support.

## Architecture and code map

- `package.json#pi.skills` → `skills/<name>/SKILL.md`. Pi uses frontmatter for discovery; `disable-model-invocation: true` leaves explicit `/skill:<name>` invocation available.
- `durable/index.mjs` exports the prompt extension and explicit expansion for `@earendil-works/pi-durable`. Bare Durable has no skill loader.
- `roam/` is the standalone Roam plugin (`package.json#chord.plugins: ["roam"]`, plugin `fitchmultz.skills`, checked by `roam/tsconfig.json`). `roam/server.ts` and `roam/worker.ts` feature-detect `PluginSkills` on `@earendil-works/pi-roam/v1/prompt` and contribute all 13 skills and 119 runtime companion files on Fitch Pi Roam while degrading to a clean no-op on official Pi Roam 1.12.0. `roam/index.mjs` (`./roam` export) exposes `loadBundledPluginSkills()`, `loadPluginSkillsFromDir()`, `isRuntimeSkillFile()`, and `BUNDLED_SKILLS_DIR`.
- `scripts/install-roam-skills.mjs` installs links or copies on Roam's execution machine for `@name` mentions (the required path on official Pi Roam 1.12.0 and an optional local override on Fitch Pi Roam). Preserve unmanaged skills and the installer's `.pi-agent-skills-manifest.json` ownership records.
- Load a skill's `references/`, `scripts/`, `assets/`, and `templates/` only as directed. Keep task state in the calling session, not in the installed package.
- `test/discovery.test.mjs`, `test/durable-compat.test.mjs`, and `test/roam-compat.test.mjs` exercise packed installs on the three hosts. `test-support/verify-6cell-matrix.mjs` qualifies all three on both distributions.
- `evals/run.mjs` runs model evaluations against skill fixtures; it is separate from offline tests.

## Documentation map

- Human: [README.md](README.md) for installation and first use. [docs/evaluation-results.md](docs/evaluation-results.md) records a historical comparison.
- Agent (runtime): `skills/*/SKILL.md` and their linked helpers.
- Agent (contributor/explorer): `docs/maintaining-skills.md`, `docs/code-quality.md`, `docs/refreshing-pi-development.md`, `docs/evaluations.md` for authoring, standards adoption, host facts, and paid evaluations.

## Invariants and gotchas

- Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md), [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md), and [Python Engineering Standard](https://fitchhub.com/standards/python.md). See [`.fitchhub/standards-record.json`](.fitchhub/standards-record.json) for pinned standard versions and standing waivers, and [`docs/code-quality.md`](docs/code-quality.md) for configuration boundaries and verification commands.
- Before writing new code, search the repository for existing functions that already do what you need, and call them instead of writing your own.
- This repository is the canonical source for the bundled Pi skills.
- Do not publish this package to npm.
- Deliver each update as one complete pull request with the guidance, evaluations, tests, documentation, and dependency changes it requires, such as a Pi floor raise across every skill.
- Preserve bundled scripts and references when changing a skill.
- Check `pi-development` against the latest official release and `fitchmultz/pi` `main`. [Refresh](docs/refreshing-pi-development.md) only for changes to guidance, host facts, extension APIs or support floors. Never open a PR just to advance `metadata.last-verified-pi` or `metadata.fork-source` in `skills/pi-development/SKILL.md`. Keep the [fork-only marks and host fact checks](docs/refreshing-pi-development.md#facts-that-npm-test-checks) accurate.
- `.npmrc` enforces `min-release-age=2` (except the Pi host family `@earendil-works/*`) and `ignore-scripts=true`. Recheck [host declarations](docs/code-quality.md#host-declaration-checks) on SDK reviews and updates.
- Follow [`docs/maintaining-skills.md`](docs/maintaining-skills.md).

## Verification

- Docs: `node --test test/package.test.mjs` checks Markdown links, skill structure, and packaging.
- Static checks: `npm audit`, `npm run lint`, `npm run typecheck`, `npm run format:check`, `npm run lint:shell`, `npm run lint:python`, `npm run lint:workflows`, `npm run check:size`, and `npm run check:waivers`.
- Before shipping: `npm test` (already includes `test/discovery.test.mjs` and its real `npm pack` asset check; `npm run check:static` and `npm run check:runtime` split host-independent and Pi-host-coupled suites). These need no model credentials.
