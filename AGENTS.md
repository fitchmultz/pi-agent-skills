# Project instructions

- This repository is the canonical source for the bundled Pi skills.
- Apple Silicon macOS, Linux, and Android/Termux are targeted; Apple Silicon macOS and Linux are actively tested in CI. Public skills keep best-effort Windows (`win32`) support (not tested in CI; file an issue or PR if you hit a Windows issue). Do not add Windows CI lanes or run Windows VMs. Private Pi extensions do not need Windows support.
- Do not publish this package to npm.
- Deliver each update as one complete pull request with the guidance, evaluations, tests, documentation, and dependency changes it requires, such as a Pi floor raise across every skill.
- Preserve bundled scripts and references when changing a skill.
- `metadata.last-verified-pi` and `metadata.fork-source` in `skills/pi-development/SKILL.md` are the single stamp for the supported official Pi release and `fitchmultz/pi` commit, and fork-only code spans carry `<!-- fork-only -->`; move the stamp or resolve `test/pi-development-facts.test.mjs` failures only via [`docs/refreshing-pi-development.md`](docs/refreshing-pi-development.md#facts-that-npm-test-checks).
- `.npmrc` enforces `min-release-age=2` (exempting `@earendil-works/*` and `@fitchmultz/*`); pass `--min-release-age=0` on a one-off install for urgent third-party fixes rather than weakening `.npmrc`.
- Follow [`docs/maintaining-skills.md`](docs/maintaining-skills.md).
- Run `npm test`, `npm run smoke`, and `npm run pack:check` before shipping.
