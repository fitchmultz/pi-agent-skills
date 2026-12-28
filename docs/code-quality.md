# Code quality and standards adoption

This repository adopts the following pinned engineering standards (canonical latest links live in [`AGENTS.md`](../AGENTS.md)):

- [Agentic Engineering Baseline v1.5](https://fitchhub.com/standards/agent-baseline/v1.5.md)
- [Strict Oxlint and Oxfmt Engineering Standard v6.2](https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md)
- [Python Engineering Standard v1.4](https://fitchhub.com/standards/python/v1.4.md)

## Owned paths and configurations

- **Node JS/MJS (`evals/**/*.mjs`, `skills/**/*.mjs`, `test-support/**/*.mjs`, `test/**/*.mjs`):** `tsconfig.json` (`allowJs`, `checkJs`, `noEmit`, `ESNext.Disposable`, strict family), `.oxlintrc.json` (type-aware, warnings denied), `.oxfmtrc.json`.
- **Browser assets (`skills/dogfood/assets/*.js`):** `tsconfig.browser.json` (`lib: ["ES2024", "ESNext.Disposable", "DOM", "DOM.Iterable"]`, `types: []`, `skipLibCheck: false`).
- **Node + DOM page-evaluation helper (`skills/diagram-creation/scripts/render_html.mjs`):** `tsconfig.render-html.json` (`skipLibCheck: false`), mirrored by `skills/diagram-creation/scripts/tsconfig.json` so `tsrs-lint` discovers the DOM-enabled project automatically during `oxlint .`.
- **Python (`skills/**/*.py`):** `.python-version`, `ruff.toml`, `ty.toml`, plus locked PEP 723 metadata for `skills/code-smells/scripts/collect.py.lock` and `skills/dogfood/scripts/analyze-video.py.lock`. Checked via `test-support/lint-python.sh`.
- **Shell (5 scripts under `skills/` and `test-support/`):** hardened with `INT` (130) and `TERM` (143) handlers paired with `EXIT` cleanup, owned child tracking, and `mktemp -d` temporary directories. Checked via `test-support/lint-shell.sh`.
- **Workflows (`.github/workflows/pi-compatibility.yml`):** checked via `test-support/lint-workflows.sh` (`actionlint` paired with `shellcheck`). First-party reusable workflow `fitchmultz/.github/.github/workflows/pi-compatibility.yml@main` intentionally tracks `@main` rather than a raw Git commit SHA.

## Toolchain verified locally

- Node.js `v26.15.1` (floor `>=24.22.3 <25 || >=26.13.1`)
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

- **`tsconfig.json#compilerOptions.skipLibCheck: true`:** scoped only to the root Node project because the transitive dependency `@google/genai/dist/node/node.d.ts` (pulled in by `@earendil-works/pi-coding-agent`) references DOM types absent from a pure Node `lib`. This repository owns zero `.d.ts` files, and both `tsconfig.browser.json` and `tsconfig.render-html.json` keep `skipLibCheck: false`. Remove this exception once `@google/genai` stops referencing DOM globals in its Node declaration entry point.
- **`evals/runtime.mjs` `typescript/no-unsafe-assignment` on `customTools`:** single `oxlint-disable-next-line` because `@earendil-works/pi-coding-agent@1.12.0` declares `createReadToolDefinition()` (and sibling tool factories) as `ToolDefinition<ConcreteSchema, ...>` (`dist/core/tools/read.d.ts:68`) while `createAgentSession()` accepts `ToolDefinition<TSchema, unknown, any>[]` (`dist/core/sdk.d.ts:56`, `dist/core/extensions/types.d.ts:491`), failing contravariance under `strictFunctionTypes` and `exactOptionalPropertyTypes` (`TS2375`). Remove once upstream Pi widens `CreateAgentSessionOptions.customTools`.
- **`skills/diagram-creation/scripts/render_html.mjs` `no-unmodified-loop-condition`:** single `oxlint-disable-next-line` where the injected page script polls `window.__DIAGRAM_READY` set asynchronously across animation frames.
- **`typescript` `6.0.3` alongside `@typescript/native` (`npm:typescript@7.1.2`):** `precinct@13.0.1`, `filing-cabinet@6.0.0`, and `ts-api-utils@2.5.0` require the TypeScript 6 JS compiler API (`ts.TypeFlags.Intrinsic` is absent in TypeScript 7.1.2). `npm run typecheck` runs `node node_modules/@typescript/native/bin/tsc` (7.1.2), while `node_modules/typescript` stays `6.0.3` for the code-smells analyzer dependencies per Oxlint/Oxfmt v6.2 §5.1. Remove the split once those analyzer dependencies support TypeScript 7.
- **Formatting scope (`package.json#scripts.format:check`):** keeps `oxfmt --check "**/*.{js,mjs,cjs}"` so existing Markdown skill prose, HTML starter templates, and TOML configs are not swept outside their owning tools.

## Outstanding migration work

- All 26 non-test JS/MJS files (`evals/`, `skills/`, `test-support/`), all Python scripts, all 5 shell scripts, and `.github/workflows/pi-compatibility.yml` pass strict type-checking and linting with zero errors.
- Test files under `test/*.test.mjs` and `test/fixtures/https-api-redirect.mjs` remain to be annotated and cleaned up under the strict `tsconfig.json`, `tsconfig.render-html.json`, and `.oxlintrc.json` test override profiles (currently 998 `tsc` diagnostics across 21 files in `tsconfig.json`, 9 `tsc` diagnostics in `test/diagram-html-render.test.mjs` under `tsconfig.render-html.json`, and 3,425 `oxlint` diagnostics across 21 files in `test/`, led by `test/watch-pr-verdict.test.mjs`). `npm run typecheck` and `npm run lint` therefore still fail until that test-file pass lands.
