# House conventions: repository delivery

These rules apply to coding-agent extensions on official Pi and Fitch Pi. For other runtimes follow [Durable integration](runtime-cli-rpc-durable.md#optional-durable-integration) or [Roam plugins](runtime-roam-plugins.md).

Read this before you add a package, change its manifest, scripts, CI, or documents, raise its Pi floor, write a changelog note or a pull request title, or release one of Mitch's Pi packages or the `fitchmultz/pi` fork.

- These rules are binding there. A rule about packages applies to a `fitchmultz` repository whose `package.json` has a `pi` key.
- The shared automation repository `fitchmultz/.github` owns CI and release mechanics: `fleet.json`, `docs/integration.md`, `docs/qualification.md`, `docs/npm-releases.md`. Read the current file there. Do not copy it into a package.
- A sentence that starts with `On the fork,` describes fork-only host behavior. A sentence about the fork repository says "the fork repository".
- The layout and naming rules are for new packages and new files. Do not move a shipped entry point, script name, or document without a task that asks for it.
- This file grants no authority to push, merge, tag, or publish. The authority rules are in `SKILL.md` and in [publishing/workflow.md](publishing/workflow.md#authorization-boundary).
- Related owners: [house-conventions-ux.md](house-conventions-ux.md) for what the person sees, [house-conventions-tool-contract.md](house-conventions-tool-contract.md) for what the model sees.

Words: the _fleet_ is the list of repositories in `fleet.json`. An _npm channel_ is a fleet entry with `npmRelease: "automatic"`. A _Git-only_ package has no `npmPackage` in its fleet entry and installs with `pi install git:github.com/fitchmultz/<repo>`. The _floor_ is the oldest official Pi version that a package supports.

## Layout

- The extension entry is `extensions/<name>.ts`, and it is thin. The implementation is in `src/`, tests in `test/`, maintenance scripts in `scripts/`, documents in `docs/`, and skills, prompts, and themes in `skills/`, `prompts/`, and `themes/`.
- Always write the `pi` manifest, with `./` paths, and set `"type": "module"`. The keyword, the dependency classes, and what a package must not ship are in [Package contract](publishing/workflow.md#package-contract).
- `files` is an allowlist: the entry and source directories, `README.md`, `CHANGELOG.md`, and `LICENSE`. Leave out tests, CI files, and scripts that the installed package does not run.
- `CHANGELOG.md` must be in the tarball. Pi reads it from the package root to show update notes.
- A Git-only package sets `"private": true`, so that `npm publish` fails.
- Where package data goes is in [State](house-conventions-tool-contract.md#state).

## Language and build

- Ship TypeScript source that Pi loads without a compile step: erasable syntax only, relative imports with the `.ts` extension, `noEmit`.
- Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md). For TypeScript packages, use `NodeNext` modules, target `ES2025`, and enable `strict` and the other compiler options in section 4.2 of the [Oxlint and Oxfmt standard](https://fitchhub.com/standards/oxlint-oxfmt.md). See `docs/code-quality.md` in `fitchmultz/.github` for adoption and CI evidence.
- Pin the Pi packages that the package imports, and `typescript`, `oxlint`, `tsrs`, and `oxfmt`, to exact versions in `devDependencies`.
- A package that builds `dist/` has a `prepare` script that produces it during a Git install. Official Pi runs `npm install --omit=dev --legacy-peer-deps --no-audit --no-fund`; the fork first runs `npm ci --omit=dev --legacy-peer-deps --no-audit --no-fund` when `package-lock.json` exists and falls back to `npm install --omit=dev --legacy-peer-deps --no-audit --no-fund --no-package-lock` when the lockfile is absent or out of sync.
- The `compilerOptions.paths` entry for `@earendil-works/pi-ai` is in [Tool schemas and arguments](current-version-hazards.md#tool-schemas-and-arguments).

## Lint, format, and tests

- Lint with `oxlint` using `tsrs` (`tsrs-lint` for type-aware linting) and format with `oxfmt`, keeping `tsc` (including secondary configs such as declarations or JXA) as a separate required compiler gate. New repositories use `.oxlintrc.jsonc` and `.oxfmtrc.json` at the root (existing `.oxlintrc.json` files remain valid).
- Follow the editions pinned in `.fitchhub/standards-record.json`. Keep standing waivers there, with owner approval, compensating checks, and an expiry or a precise removal probe. For a narrow tool exception that preserves the contract, explain the reason at the affected operation.
- Pair the native compiler-comment rule with the standard's Oxlint plugin for checked JavaScript and alternate directive spellings. Keep declaration checking enabled. If a host SDK blocks it, try an update, document the exact diagnostics per project, and strictly check maintained declarations separately. Test published types from an external installation of the packed artifact with strict declaration and exact optional property checks.
- Tests use `node --test` on files named `test/<subject>.test.ts`. `npm test` runs all of them offline, with no credentials and no paid calls.
- Keep at least one test that loads the extension through the real host and exercises the changed tool, command, or event.
- In that test, take the host from the variables that shared CI sets: `PI_HOST_INDEX` (the SDK entry) and `PI_HOST_CLI` (the CLI). Assert `PI_COMPAT_EXPECTED_VERSION` and `PI_COMPAT_EXPECTED_PACKAGE_DIR` when they are set. Without them, use the development pin.
- Point real-host CLI tests at an isolated `--agent-dir` and set `PI_OFFLINE=1` to skip automatic startup requests to pi.dev. The flag overrides an inherited `PI_CODING_AGENT_DIR`; offline mode does not block explicit provider requests, local `pi install`, or `pi list`, but `pi update` skips package updates under `PI_OFFLINE=1` (omit `PI_OFFLINE` for post-release update gates). See `docs/cli.md` and `docs/environment-variables.md`.
- A test must fail when the behavior breaks.
- The fork repository uses Biome plus Oxlint on fork-owned TypeScript/JavaScript files through its own `npm run check` commands; follow its `AGENTS.override.md`.

## The gate

- `npm run check` is the complete gate. It runs the format check, lint, type check, tests, and a pack check. It runs each step even after a failure, and fails if any step fails.
- When the package defines both scripts, shared CI runs `npm run check:static` once and `npm run check:runtime` per host. Otherwise it runs `npm run check:compat` per host. Keep host-dependent checks, including the real-host test, in the per-host script. Leave out a host-independent step only when another required CI job runs it.
- Before a push, run the focused checks that prove the change: the tests that cover the changed code (`node --test test/<subject>.test.ts`), plus `npm run typecheck` or `npm run lint` when they are quick. Do not run the complete gate first. Push and open the pull request early: CI runs every step of the gate on each push to the pull request.
- When a repository's `AGENTS.md` says that a gate runs only locally, with no CI job that runs it, that rule wins: run that gate before the push.
- The step scripts are `format:check`, `lint`, `typecheck`, `test`, and `pack:check`, with `format` and `lint:fix` to write fixes. Never name one step `check`.
- In a repository where `check` does not exist or is one step, the complete gate is the one that its `AGENTS.md` names. Change the script names only when the task is that change.
- In the fork repository, `npm run build` hydrates the committed catalog and builds the packages. `npm run check` checks packages and Pi Roam in parallel; Biome reads changed files locally and all files in CI or with `npm run check:all`. `npm run check:fix` writes fixes; review any staged fixes from pre-commit. The only test `npm run check` runs is Pi Roam's `mutation-paths.test.ts`; run other tests through `./test.sh`. Follow the fork’s `AGENTS.override.md` for the required checks and focused tests through `./test.sh -- <command>`.
- Coding-agent, Chord and Durable test files normally share Vitest workers. Restore state, use Vitest’s environment stubs and spies, and register shared support hooks through `vitest.support-hooks.ts`. Vitest module mocks select isolation automatically. Use `// vitest: isolated (<why>)` only when a test needs a fresh module graph.

## CI

- A public package is in the fleet: an entry in `fleet.json` and a workflow named `Pi compatibility`.
- Use the caller template in `docs/integration.md`. Pin external actions and privileged reusable workflows to reviewed full commit SHAs, and containers to image digests. Only first-party checks with explicit read-only or empty permissions, no secrets, and no OIDC may float. Use the same automation commit for qualification, versioning, and publication, including nested workflows and scripts. This does not change package dependency tracking.
- The job `compatibility` of that template gives the check `compatibility / compatibility`. `main` requires it.
- Add your own jobs only for a check that the shared workflow cannot do: a desktop application, a browser, a paid provider.
- Shared CI selects the hosts in each run: the latest official release and the current fork `main`. Do not write a host version or a fork commit into a workflow or a script of a package.
- Renovate stays off through the shared preset. Dependabot does security fixes only. Do not add a second dependency updater.
- A public repository uses GitHub-hosted runners. Only a private repository can route jobs to the self-hosted runners, through `vars.SELF_HOSTED_RUNNERS`.

## Pi floor

- The floor is the exact version of `@earendil-works/pi-coding-agent` in `devDependencies`. Pin the other `@earendil-works/*` development dependencies to the same version.
- State the floor in prose one time, in the requirements of `docs/reference.md`: "Pi X.Y.Z or later". Other documents link there.
- A script or a workflow that needs the floor reads it from `package.json`.
- Follow the host-provided `peerDependencies` (`"*"`) and `dependencies` rule in [SKILL.md](../SKILL.md#pi-development) and Pi's `docs/packages.md`, and keep host-provided packages out of `engines`.
- Do not state a fork commit in a package. The fork target is the current `main`, and shared CI resolves it.
- Test new releases through shared CI. Raise a package's floor only when it needs a newer host API or behavior, or its support policy changes. A new release or a guidance correction alone requires no floor PR.
- When raising the floor, verify the requirement against Pi's changelog and source. Update the affected package's `devDependencies` pins, lockfile and `docs/reference.md` floor with the change that needs it. Remove code that only served unsupported hosts. Keep host-provided `peerDependencies` at `"*"` and verify no host-provided package (`typebox` included) appears in `dependencies`.
- Keep no fallback for a host older than the floor.

## Release

An npm channel has a fleet entry with `npmRelease: "automatic"` and the workflows `npm-version.yml` and `npm-release.yml`. The flow is in `docs/npm-releases.md` of `fitchmultz/.github`.

- On an npm channel, a merge to `main` that changes the installed package is the release. Scheduled and manual runs of `npm-version.yml` compare the package built from `main` with the latest version on npm; its `workflow_run` callback recovers an unfinished release but never starts another version, so queued merges wait for the next scheduled or manual run. A merge that changes only CI, tests, development scripts, `devDependencies`, or `CHANGELOG.md` releases nothing and waits for the next package-affecting run.
- When the package changed, the release bot commits `chore(release): X.Y.Z` directly to `main`, with the new version, the lockfile, and the changelog. There is no version pull request. That commit starts `npm-release.yml`, which tests the packed package on both hosts, then creates the tag and the GitHub Release and publishes to npm.
- On an npm channel, do not edit `version`, create a tag, create a GitHub Release, or run `npm publish`.
- Publication uses npm trusted publishing. There is no npm token to read.
- The bot creates patch versions only. A minor or a major version is the owner's decision.
- Before the merge, add the note under the unreleased heading of `CHANGELOG.md`, or in a new file `changelog.d/<name>.md` so that parallel pull requests do not conflict. The bot moves both into the version section and deletes the fragment file.
- Keep the package's own release gate in its `npm-release.yml`. The shared checks do not replace it.
- To stop releases, set the repository variable `NPM_RELEASE_ENABLED` to `false`. Never delete a published version, move a tag, or replace a release asset.
- A release is done when `npm view <name> version` equals the manifest version on `main` and the tag `vX.Y.Z` exists. A green workflow is not that proof.
- A Git-only package has no release automation. Keep the notes under the unreleased heading. Change `version` or create a tag only when the task asks for a release.
- Pi shows the update notes of a Git package only when its `version` increases.
- The manual flow in [publishing/workflow.md](publishing/workflow.md) is only for a package that has no release automation.
- After merging an update to one of Mitch's Pi packages, extensions, skills, or the fork, immediately fast-forward canonical `main` and use `pi-package-rollout` to update all managed devices from Git (`pi update <source> --no-approve` for packages, or `pi update --fork` for Fitch Pi, which skips rebuilding when the active release already matches that commit/Node/platform unless `--force` is passed). Managed devices install strictly from Git; npm publication is for external consumers only and never gates rollout. Report unreachable devices as pending without stalling reachable ones, and never send intercom messages or manually kill/restart running sessions: on the fork with `restartWhenStale`<!-- fork-only --> enabled (`true`), idle unpinned managed sessions auto-restart for changed extension packages and `pi update --fork` builds (see [Stale extension code and activation](lifecycle-compaction-restart.md#stale-extension-code-and-activation)), sessions pinned via `pi restart --runtime <dir>` need a fresh CLI launch or `--runtime` restart, skills-only updates take effect in new processes or on `/reload`/`/restart`, and official Pi picks up updates in a new process.
- In the fork repository, follow the root agent instructions and `FORK.md` at the target revision for commits, changelog entries, release, and activation. Authorized maintainers put fork notes under `## [Unreleased]` in `packages/<name>/FORK_CHANGELOG.md`, leaving `CHANGELOG.md` identical to upstream. Also record user-facing `ai`, `agent` and `tui` changes in `packages/coding-agent/FORK_CHANGELOG.md` for startup and `/changelog`.

## Changelog and titles

- `CHANGELOG.md` is at the root: `# Changelog`, then the unreleased heading, then the versions, newest first.
- Keep the unreleased heading that the file has. The bot finds `## Unreleased` and `## [Unreleased]`. A new file uses `## Unreleased`.
- A version heading is `## X.Y.Z - YYYY-MM-DD`. Pi also reads `## [X.Y.Z]`.
- Write one flat bullet for each change that a user can notice: what the user or the model now sees or can do, then why if it is not obvious, then the issue number. Use present tense and plain words. Do not describe the code.
- A change with no effect that a user can notice (tests, CI, refactoring) gets no bullet.
- Do not edit a released section.
- The pull request title is a release note. The version section that the bot writes into the changelog, which the GitHub Release copies, has three parts in this order: the notes from the unreleased heading and from `changelog.d`, one line with the title of the first commit merged since the last release, and GitHub's generated list of the pull requests merged since then. Write the title for a user.
- The commit on `main` carries the pull request title. With a merge commit, that line reads `Merge pull request #63 from …`.
- A pull request in an ordered series ends its title with `(n/total)`.

## Documents

- `README.md` is the short entry point: what the package does, the install command without a version, a first thing to try, limits, links to `docs/`, license.
- `docs/reference.md` documents each tool, command, setting, environment variable, and file that the package reads or writes, and the requirements (Pi floor, Node).
- Settings are under the heading `## Settings`, in one table: key, type, default, effect.
- `docs/development.md` documents local setup, the gate, host qualification, and the release flow. For the release flow, link to the shared guide.
- `AGENTS.md` holds only concise, repository-specific rules that cannot be inferred from code or enforced mechanically (gate command, engineering standard, test ownership, and non-obvious invariants). It holds no history, status, or generic boilerplate.
- In forks, preserve upstream `AGENTS.md` and put fork-specific rules in `AGENTS.override.md`. Pi [loads the override instead of the sibling file](runtime-extensions.md#directory-instructions), so explicitly direct agents to read `AGENTS.md` for upstream-owned code and upstream pull requests.
- Write each document as current behavior.
- Refer to the tool names, versions, and install commands of another package with a link. Do not copy them.
- The pull request that changes behavior also updates the unreleased note, `docs/reference.md` for a tool, command, or setting, `README.md` for install, first use, or a limit, and `AGENTS.md` for a rule for agents.

## Notes and evidence

- Task notes, plans, and reports are in `.pi/notes/` and are never committed.
- Commit evidence only when a document or a check refers to it. Put it under `docs/` and outside `files`.
- Scratch output goes to a temporary directory or to an ignored `.artifacts/` directory.
