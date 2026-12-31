# Code quality and standards adoption

[The standards record](../.fitchhub/standards-record.json) pins the adopted editions and holds standing waivers. [AGENTS.md](../AGENTS.md) links to the latest standards. Run `npm run check:static` for the connected gates and host-independent tests, then `npm run check:runtime` in each selected Pi host. See [Maintaining the skills](maintaining-skills.md#validation) for setup.

## Source coverage

- **JavaScript and TypeScript:** `npm run lint` runs type-aware Oxlint with warnings denied. The [compiler comment plugin](../test-support/compiler-comments.mjs) covers JavaScript and directive spellings the native rule misses. The `node:test` safe-call override names only the suites that register `nodeTest` synchronously: awaiting registration can deadlock module hooks or non-isolated execution. Nested `t.test` calls still require ownership. Oxfmt keeps the established 120-column width and leaves imports and package keys in place.
- **Compiler:** `npm run typecheck` runs TypeScript 7 through `@typescript/native` on each leaf. The separate `typescript` dependency is the classic API used by `filing-cabinet`, `precinct`, the code-smells resolver, the Durable import check, and the Pi host fact reader. It never runs the compiler gate. Revisit when those consumers can use the native API.
- **Standalone HTML:** The diagram starter keeps its script inline so it works when copied. The HTML tests check that script against the browser project and type-aware Oxlint, then render the actual starter in Chromium. The size gate measures the complete template against the JavaScript ceilings.
- **Python:** `npm run lint:python` runs Ruff and ty, checks and syncs PEP 723 script environments, then exports each script lock independently, including new non-ignored files. Only a parsed `packages = []` skips the connected audit. `npm run lint:python -- --offline` checks exports without querying advisories locally. Ruff permits CLI output in the five entry points; operation-specific exceptions explain their argv or parser boundary inline.
- **Shell and CI:** `npm run lint:shell` runs ShellCheck. `npm run lint:workflows` runs actionlint with ShellCheck, then checks immutable action, reusable workflow, and image references. The shared compatibility workflow uses its own pinned commit for automation, independently of the Pi host revisions selected for testing.
- **Dependencies and assets:** `npm audit` covers the development lock. The npm overrides keep the Markdown tooling and Pi SDK dependency trees on fixed `glob`, `minimatch`, and `ws` releases until their upstream constraints permit those versions. Verify link validation and packed host compatibility when removing them. npm and uv own their generated locks. `.ignore` and `.gitattributes` also identify the vendored font files and license; the neighboring `fonts.css` is owned source. HTML rendering tests exercise the embedded fonts and license.
- **Repository gates:** `npm run check:size` checks raw bytes and physical lines. `npm run check:waivers` validates the record, tracked scopes, expiry, and removal probes. The Pillow probe distinguishes an unfixed advisory on the exact locked dependency from a clean result, unrelated findings, and failed audits.

## Host declaration checks

The Node program (`tsconfig.json`) and the Roam plugin (`roam/tsconfig.json`) check all maintained implementations, including JavaScript, but skip semantic checks inside dependency declarations. The repository owns and ships no declaration files. Keep the browser projects (`tsconfig.browser.json`, `skills/dogfood/assets/tsconfig.json`) and the Node plus DOM renderer (`skills/diagram-creation/scripts/tsconfig.json`) strict with `skipLibCheck: false`. Any new maintained declarations need strict coverage with their real dependencies and globals.

On every SDK review or update, rerun both checks independently and remove the setting from each program as soon as it passes:

```sh
node node_modules/@typescript/native/bin/tsc --noEmit --skipLibCheck false -p tsconfig.json
node node_modules/@typescript/native/bin/tsc --noEmit --skipLibCheck false -p roam/tsconfig.json
```

With the pinned official SDK, both encounter `TS2344` in Chord `dist/contracts/evolve.d.ts` (optional `keyed`) and Roam `dist/src/things/thing-value.d.ts` (`Principal.signIn`), `TS7016` for `ws` in Chord `dist/node/http/{router,upgrades}.d.ts` and Roam `dist/src/api/v1/server.d.ts`, and `TS2305` for `PlatformPath` in Pi Env `dist/remote-env.d.ts`. Node additionally encounters `TS2694` in the coding agent's `dist/core/tools/find.d.ts` and missing DOM types such as `ReferrerPolicy` (`TS2304` in `@types/react-dom/index.d.ts`). Adding browser globals to Node would misrepresent the runtime. The packed coding-agent, Durable, and Roam tests exercise the actual host contracts in CI.
