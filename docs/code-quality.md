# Code quality and standards adoption

This repository's pinned engineering standards (`agent-baseline v1.8`, `oxlint-oxfmt v6.4`, and `python v1.6`) and standing waivers live in [`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json) and are validated by `npm run check:waivers`. Canonical latest links live in [`AGENTS.md`](../AGENTS.md). Executable configs and CI receipts own file lists, tool versions, and verification counts.

## Owned paths and configurations

- **Shared TypeScript base (`tsconfig.base.json`):** declares `strict` and the strict-family compiler options (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `verbatimModuleSyntax`, `erasableSyntaxOnly`, `skipLibCheck: false`, and `lib: ["ES2025", "ESNext.Disposable"]`), extended by both the Node and browser projects.
- **Node JS/MJS (`durable/**/*.mjs`, `evals/**/*.mjs`, `roam/**/*.mjs`, `scripts/**/*.mjs`, `skills/**/*.mjs`, `test-support/**/*.mjs`, `test/**/*.mjs`):** `tsconfig.json` extends `tsconfig.base.json` with `allowJs`, `checkJs`, `noEmit`, and `types: ["node"]`. `test/fixtures/*.mjs` are real checked modules. Type-aware Oxlint (`.oxlintrc.json`, warnings denied) and Oxfmt (`.oxfmtrc.json`) cover the repository.
- **Generated and vendored files:** `.gitattributes` marks the npm and Python lockfiles as generated and only `*.woff2` and `OFL.txt` in `skills/diagram-creation/assets/fonts/` as vendored. `.ignore` excludes the same files from searches. In `.oxfmtrc.json`, the only explicit exclusion is `package-lock.json`. The adjacent `fonts.css` is owned and checked by Oxfmt and `check-size.sh`.
- **Roam plugin (`roam/*.ts`, `roam/*.mjs`):** `roam/tsconfig.json` extends `@earendil-works/pi-roam/tsconfig.plugin.json` while enforcing the same strict-family options as `tsconfig.base.json`, with `allowJs` and `checkJs`. Checked by `npm run typecheck` and discovered by type-aware Oxlint.
- **Browser assets (`skills/dogfood/assets/*.js`):** `tsconfig.browser.json` extends `tsconfig.base.json` with DOM libraries and no Node globals. `skills/dogfood/assets/tsconfig.json` extends it for type-aware lint discovery.
- **Node + DOM renderer (`skills/diagram-creation/scripts/render_html.mjs`):** `skills/diagram-creation/scripts/tsconfig.json` extends `tsconfig.browser.json` with Node types for the CLI and DOM types for its page script. The HTML test imports only the Node helpers in `html_setup.mjs`, so all tests use the root Node project.
- **Python (`*.py`):** all scripts require Python `>=3.12`. `ruff.toml` targets `py312` with `S603` enabled and `T20` scoped strictly to the five CLI entry-point scripts. `test-support/lint-python.sh` discovers scripts through Git, runs `ty` (`ty.toml`) with `--extra-search-path` per script directory, verifies PEP 723 lockfiles, exports `pylock.toml` lockfiles, and runs `pip-audit --strict --locked` (pass `--offline` to skip network vulnerability queries).
- **Shell (`*.sh`):** `test-support/lint-shell.sh` checks all shell scripts with ShellCheck. The shell and workflow checks share ShellCheck discovery and temporary tool cleanup in `test-support/lint-common.sh`.
- **Workflows (`.github/workflows/pi-compatibility.yml`):** `test-support/lint-workflows.sh` runs actionlint (with ShellCheck) and `test-support/check-workflow-pins.mjs` (enforcing Baseline v1.8 §8 SHA/digest pinning).
- **Size and waiver gates:** `test-support/check-size.sh` enforces the Baseline v1.8 §2.2 byte and line-length ceilings (currently zero `sizeOverrides` in `.fitchhub/standards-record.json`). `test-support/check-waivers.mjs --probe` enforces Baseline v1.8 Appendix B schema validity, expiration dates, tracked scopes, and active removal probes.

## Verification commands

```bash
npm run format:check
npm run lint
npm run typecheck
npm run lint:shell
npm run lint:python
npm run lint:workflows
npm run check:size
npm run check:waivers
npm test
```

## Documented exceptions

Standing waivers are machine-enforced in [`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json) (with scope, compensating checks, expiration dates, and removal probes verified by `npm run check:waivers`):

- **`skip-lib-check-root-tsconfig` and `skip-lib-check-roam-tsconfig`:** `skipLibCheck: true` on `tsconfig.json` and `roam/tsconfig.json` while upstream Pi SDK and Roam 1.12.0 declarations fail under TypeScript 7.1.2. The repository owns zero `.d.ts` files, and `tsconfig.browser.json` and `skills/diagram-creation/scripts/tsconfig.json` keep `skipLibCheck: false`.
- **`dual-typescript-6-analyzer-api`:** `typescript@6.0.3` alongside `@typescript/native` (`npm:typescript@7.1.2`) while `precinct` and `filing-cabinet` require TypeScript 6 compiler APIs absent from TypeScript 7. `npm run typecheck` runs `@typescript/native` exclusively across all five `tsconfig` projects.
- **`pip-audit-pillow-cve-2026-137940`:** ignores `CVE-2026-137940` on `pillow==13.0.0` in `skills/dogfood/scripts/analyze-video.py.lock` (`analyze-video.py` does not use `PIL.ImageMath`), probed automatically for a patched Pillow release.

Ordinary policy boundaries (no standing waiver required):

- **Reusable workflow:** first-party read-only, non-secret `fitchmultz/.github` workflows track `@main` by policy (enforced by `test-support/check-workflow-pins.mjs`), so `.github/workflows/pi-compatibility.yml` calls `fitchmultz/.github/.github/workflows/pi-compatibility.yml@main`.
- **Inline Python lint rationales:** narrow `# noqa: BLE001` and `# noqa: S603` directives carry inline rationales beside the specific lines they govern.
