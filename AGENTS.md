# pi-agent-skills

## Overview

Git-only Pi skill package (`private: true`). Official Pi and Fitch Pi ≥1.12.0 own discovery and execution. This repo supplies instructions and helpers, not extension tools or standalone slash commands.

- Apple Silicon macOS, Linux, and Android/Termux are targeted; Apple Silicon macOS and Linux are actively tested in CI. Public skills keep best-effort Windows (`win32`) support (not tested in CI; file an issue or PR if you hit a Windows issue). Do not add Windows CI lanes or run Windows VMs. Private Pi extensions do not need Windows support.

## Architecture and code map

- `package.json#pi.skills` → `skills/<name>/SKILL.md`. Pi uses frontmatter for discovery; `disable-model-invocation: true` leaves explicit `/skill:<name>` invocation available.
- Load a skill's `references/`, `scripts/`, `assets/`, and `templates/` only as directed. Keep task state in the calling session, not in the installed package.
- `test/discovery.test.mjs` exercises host discovery. `evals/run.mjs` runs model evaluations against skill fixtures; it is separate from offline tests.

## Documentation map

- Human: [README.md](README.md) for installation and first use. [docs/evaluation-results.md](docs/evaluation-results.md) records a historical comparison.
- Agent (runtime): `skills/*/SKILL.md` and their linked helpers.
- Agent (contributor/explorer): `docs/maintaining-skills.md`, `docs/code-quality.md`, `docs/refreshing-pi-development.md`, `docs/evaluations.md` for authoring, standards adoption, host facts, and paid evaluations.

## Invariants and gotchas

- Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md), [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md), and [Python Engineering Standard](https://fitchhub.com/standards/python.md). See [`docs/code-quality.md`](docs/code-quality.md) for pinned versions, profiles, and verification commands.
- This repository is the canonical source for the bundled Pi skills.
- Do not publish this package to npm.
- Deliver each update as one complete pull request with the guidance, evaluations, tests, documentation, and dependency changes it requires, such as a Pi floor raise across every skill.
- Preserve bundled scripts and references when changing a skill.
- Check `pi-development` against the latest official release and `fitchmultz/pi` `main`. [Refresh](docs/refreshing-pi-development.md) only for changes to guidance, host facts, extension APIs or support floors. Never open a PR just to advance `metadata.last-verified-pi` or `metadata.fork-source` in `skills/pi-development/SKILL.md`. Keep the [fork-only marks and host fact checks](docs/refreshing-pi-development.md#facts-that-npm-test-checks) accurate.
- `.npmrc` enforces `min-release-age=2` (exempting `@earendil-works/*` and `@fitchmultz/*`); pass `--min-release-age=0` on a one-off install for urgent third-party fixes rather than weakening `.npmrc`.
- Follow [`docs/maintaining-skills.md`](docs/maintaining-skills.md).

## Verification

- Docs: `node --test test/package.test.mjs` checks Markdown links, skill structure, and packaging.
- Static checks: `npm run lint`, `npm run typecheck`, `npm run format:check`, `npm run lint:shell`, `npm run lint:python`, and `npm run lint:workflows`.
- Before shipping: `npm test` (already includes `test/discovery.test.mjs` and its real `npm pack` asset check; `npm run check:static` and `npm run check:runtime` split host-independent and Pi-host-coupled suites). These need no model credentials.
