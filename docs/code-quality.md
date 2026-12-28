# Code quality and standards adoption

This repository adopts the following pinned engineering standards (canonical latest links live in [`AGENTS.md`](../AGENTS.md)):

- [Agentic Engineering Baseline v1.5](https://fitchhub.com/standards/agent-baseline/v1.5.md)
- [Strict Oxlint and Oxfmt Engineering Standard v6.2](https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md)
- [Python Engineering Standard v1.4](https://fitchhub.com/standards/python/v1.4.md)

## Owned paths and configurations

- **Node JS/MJS (`durable/**/*.mjs`, `evals/**/*.mjs`, `roam/**/*.mjs`, `scripts/**/*.mjs`, `skills/**/*.mjs`, `test-support/**/*.mjs`, `test/**/*.mjs`):** `tsconfig.json` (`allowJs`, `checkJs`, `noEmit`, `ESNext.Disposable`, strict family), `.oxlintrc.json` (type-aware, warnings denied), `.oxfmtrc.json`.
- **Roam plugin (`roam/*.ts`, `roam/*.mjs`):** `roam/tsconfig.json` extends `@earendil-works/pi-roam/tsconfig.plugin.json` with `allowJs` and `checkJs`. Checked by `npm run typecheck` (`tsc --noEmit -p roam/tsconfig.json`) and discovered by type-aware Oxlint.
- **Browser assets (`skills/dogfood/assets/*.js`):** `tsconfig.browser.json` uses DOM libraries with no Node globals. `skills/dogfood/assets/tsconfig.json` extends it for type-aware lint discovery.
- **Node + DOM renderer (`skills/diagram-creation/scripts/render_html.mjs`):** `skills/diagram-creation/scripts/tsconfig.json` extends the browser project with Node types for the CLI and DOM types for its page script. The HTML test imports only the Node helpers in `html_setup.mjs`, so all tests use the root Node project.
- **Python (`*.py`):** `test-support/lint-python.sh` discovers scripts through Git and checks each with ty. For PEP 723 scripts it also verifies the lockfile and uses the locked environment. Ruff targets Python 3.9, the oldest supported script runtime.
- **Shell (`*.sh`):** `test-support/lint-shell.sh` checks all shell scripts. The shell and workflow checks share ShellCheck discovery and temporary tool cleanup in `test-support/lint-common.sh`.
- **Workflows (`.github/workflows/pi-compatibility.yml`):** `test-support/lint-workflows.sh` requires actionlint 1.7.12 or newer and ShellCheck 0.12.0 or newer locally and in CI.

## Toolchain verified locally

- Node.js `v26.15.1` (floor `>=24.22.3 <25 || >=26.13.1`; CI runs Node 26)
- `oxlint` `1.99.0`, `oxfmt` `0.84.0`, `tsrs` `7.1.0`, `@typescript/native` (`npm:typescript@7.1.2` for `npm run typecheck`), `typescript` `6.0.3` (for `precinct`, `filing-cabinet`, and `ts-api-utils` JS compiler API compatibility), `@types/node` `24.19.5`
- `ruff` `0.17.8`, `ty` `1.5.0`, `uv` `0.14.0`
- `shellcheck` `0.12.0`, `actionlint` `1.7.12`

## Verification commands

```bash
npm run format:check
npm run lint
npm run typecheck
npm run lint:shell
npm run lint:python
npm run lint:workflows
npm test
```

## Documented exceptions

- **Reusable workflow:** first-party `fitchmultz/*` workflows track `@main` by policy, so `.github/workflows/pi-compatibility.yml` uses `fitchmultz/.github/.github/workflows/pi-compatibility.yml@main` rather than a commit SHA.

- **`tsconfig.json#compilerOptions.skipLibCheck: true`:** scoped only to the root Node project because the transitive dependency `@google/genai/dist/node/node.d.ts` (pulled in by `@earendil-works/pi-coding-agent`) references DOM types absent from a pure Node `lib`. This repository owns zero `.d.ts` files, and both `tsconfig.browser.json` and `skills/diagram-creation/scripts/tsconfig.json` keep `skipLibCheck: false`. Remove this exception once `@google/genai` stops referencing DOM globals in its Node declaration entry point.
- **`typescript` `6.0.3` alongside `@typescript/native` (`npm:typescript@7.1.2`):** `precinct@13.0.1`, `filing-cabinet@6.0.0`, and `ts-api-utils@2.5.0` require the TypeScript 6 JS compiler API (`ts.TypeFlags.Intrinsic` is absent in TypeScript 7.1.2). `npm run typecheck` runs `node node_modules/@typescript/native/bin/tsc` (7.1.2), while `node_modules/typescript` stays `6.0.3` for the code-smells analyzer dependencies per Oxlint/Oxfmt v6.2 §5.1. Remove the split once those analyzer dependencies support TypeScript 7.

## Repository-wide verification

Verified locally on 2026-12-28:

- TypeScript reported zero diagnostics across the Node, browser, HTML renderer, and Roam plugin projects. Together they cover 64 JavaScript and TypeScript files: 36 under `durable/`, `evals/`, `roam/`, `scripts/`, `skills/`, and `test-support/`, all 26 test suites, and two test fixtures.
- Type-aware Oxlint reported zero errors and zero warnings, with no `oxlint-disable` directives in source or tests.
- `oxfmt --check .` passed on 173 files, including JavaScript, TypeScript, JSON, Markdown, and YAML. The only ignore patterns are `package-lock.json` and `test/fixtures/*.mjs.tmpl`.
- Python checks passed for all five scripts and their locked environments. ShellCheck passed on all eight shell scripts, and actionlint passed on the compatibility workflow.
