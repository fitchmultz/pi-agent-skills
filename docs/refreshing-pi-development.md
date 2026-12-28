# Refresh the `pi-development` skill

Compare `skills/pi-development/` with the latest official Pi release and `fitchmultz/pi` `main`. Refresh only when instructions, host facts, extension APIs or support floors change. If the guidance and floors still hold, report `current` without a commit or pull request. A scheduled agent checks daily. Anyone can also check by hand.

Work only in `fitchmultz/pi-agent-skills`. The commands use `git`, `npm`, Node 24.22.3 or later in the 24.x line, and the GitHub CLI `gh`. If your environment has a GitHub tool in place of `gh`, use its matching action. The conditions stay the same. Your environment supplies the Git identity for commits and the credentials for `git push`. If a commit or a push fails because one is missing, report `blocked`.

## The stamp

The stamp is two lines in the frontmatter of `skills/pi-development/SKILL.md`:

```yaml
metadata:
  last-verified-pi: "<official release, X.Y.Z>"
  fork-source: "<fitchmultz/pi main commit, 40 hexadecimal characters>"
```

The stamp records the verified minimum official release and fork commit. The skill supports nothing older. Record the latest hosts checked in the run report. A factual correction can leave both floors intact. The fork must also meet the official minimum.

No other place records the pair. These places repeat a stamp value, and `npm test` fails when one of them differs from the stamp:

| Place                                                                                                                                                                                                                                             | Value                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `skills/pi-development/SKILL.md` and `skills/pi-development/references/**/*.md`: every version and every commit ID outside the Component table                                                                                                    | Official release, fork commit |
| `package.json` (`devDependencies`) and `package-lock.json`: `@earendil-works/pi-coding-agent`, `@earendil-works/pi-durable`, and `@earendil-works/pi-roam`                                                                                        | Official release              |
| Repeated Pi floor idioms in `README.md`, `AGENTS.md`, and Markdown files under `docs/` and `skills/` outside `skills/pi-development/`, with the exclusions below: `Pi X.Y.Z`, `Pi X.Y.Z+`, `Pi ≥ X.Y.Z`, `Pi Roam X.Y.Z`, and `Pi X.Y.Z or later` | Official release              |

`CHANGELOG.md`, `docs/evaluation-results.md`, and the prompts in `skills/pi-development/evals/*.json` keep the versions that they describe. The tests do not read them.

Inside the skill, the tests accept three other kinds of number. The Component table in `references/current-version-hazards.md` holds the versions of other components. A commit of `earendil-works/pi` is written as ``Upstream `<id>` ``. `metadata.version` is the version of the skill text.

## Rules

You may change these files and no others:

- Files under `skills/pi-development/`, except `scripts/`.
- `test/pi-development.test.mjs`.
- `test/pi-development-facts.test.mjs`: only the `notHostNames` list.
- The places in the table above, only to make a value equal to the stamp. `package-lock.json` also takes every change that the `npm install` command in step 4 writes.

Never do any of these:

- Move the stamp without reviewing the changes since the old stamp (including any review reused in step 2) or just because a host advanced.
- Force-push, rebase, or amend a pushed commit.
- Open a second pull request while one from `refresh/pi-development` is open.
- Change `name` or `description` in the frontmatter, or a file under `scripts/`.
- Merge with auto-merge, with an administrator bypass, or while a condition in step 8 is false.
- Resolve a review conversation without a reply. Dismiss a review.
- Change repository settings, rulesets, workflows, or another repository.
- Weaken or delete a test to make the gate pass.

The refreshed text keeps two rules from the owner:

- **Check the latest, respect the floors.** Target the latest official release and the latest fork `main`. Do not add shims, fallbacks, or notes for hosts older than the stamp.
- **Best on the fork, complete on official Pi.** The owner runs only the fork. Decide which API, default, or pattern is best by its behavior on fork `main`. Every extension must still work on official Pi. When the best path is fork-only, the text also gives the complete path for official Pi.

## Facts that `npm test` checks

`test/pi-development-facts.test.mjs` reads code spans outside fenced code under `skills/pi-development/`. It checks each fact against the packages that own the documented API:

- **Coding agent:** the default scope checks the selected SDK, its core dependencies, and TypeBox. A transitive dependency on Durable or Chord does not make its APIs coding-agent APIs.
- **Durable and Chord:** the “Optional Durable integration” section of `references/runtime-cli-rpc-durable.md` uses `@earendil-works/pi-durable` and its own `@earendil-works` dependencies, including Chord. The check resolves Durable beside the selected SDK first, then from the development dependencies.
- **Roam:** Only `references/runtime-roam-plugins.md` is evaluated in the `roam` scope, which checks `@earendil-works/pi-roam` and its own dependency graph (including its own Durable and Chord). Keep Roam API code spans (`PluginSkills`, `PluginSkill`, `/v1/prompt`, etc.) inside `references/runtime-roam-plugins.md`; refer to them in plain prose and link there from `SKILL.md`, `references/current-version-hazards.md`, and `references/runtime-cli-rpc-durable.md`. Set `PI_ROAM_PACKAGE_DIR` to select a built Roam package (for example, built Fitch Pi Roam) instead of the pinned official development dependency.

An upstream API missing from the coding agent may belong to one of those companions. Check the owning package before marking it `<!-- fork-only -->`. The [six-host matrix](maintaining-skills.md#six-host-compatibility-matrix) exercises each distribution separately.

| Fact in a code span                                                                                     | Examples                                                                       | The host has the fact when                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A fully qualified package subpath                                                                       | `@earendil-works/pi-coding-agent/headless`, `@earendil-works/pi-durable/tools` | The owning package exports the exact subpath with a non-null target, or its wildcard export resolves to a concrete file.                                                                  |
| A name in camelCase or PascalCase, or with an underscore. In a dotted path, each such part is one name. | `ctx.managedHost`, `session_shutdown`, `PI_OFFLINE=1`                          | Within the relevant scope, a declaration file (`*.d.ts`) contains the identifier, JavaScript contains a whole quoted string or upper-case identifier, or a schema lists it as a property. |
| A documentation file, with or without a heading                                                         | `docs/extensions.md`, `docs/extensions.md#background-tool-runs`                | `docs/` in the scope's package (`coding`, `durable`, or `roam`) has the file, and the file has the heading.                                                                               |
| A schema file                                                                                           | `schemas/settings.schema.json`                                                 | `schemas/` in the coding-agent package has the file.                                                                                                                                      |
| The bundled TypeBox pin and the Node requirement in the Component table                                 | `dependencies.typebox`, `engines.node`                                         | The selected coding-agent package pins the exact TypeBox version it resolves. Its Node requirement matches the value in the row for that host.                                            |

The check does not read a plain lowercase word such as `read`, an acronym, fenced code, or a statement about behavior. Step 4 covers those.

Each scope (`coding`, `durable`, and `roam`) is judged against the distribution (`official` or `fork`) that supplied its package (`PI_HOST_INDEX`, `PI_DURABLE_PACKAGE_DIR`, `PI_ROAM_PACKAGE_DIR`):

| Run                                                     | Host                                                          | What must be true                                                                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `npm test` in your clone                                | The development SDK: the official release in `package.json`   | The same as the `official` qualification lane. Each scope checks the official rules.                                               |
| `official` lane (under `compatibility / compatibility`) | The latest official release                                   | Each official scope has every fact that has no fork-only mark, and has no fact that has the mark.                                  |
| `fork` lane (under `compatibility / compatibility`)     | The `main` commit of `fitchmultz/pi` at the time of the check | Each fork scope has every fact; any companion still resolved from an official package checks the official rules for its own scope. |

### The fork-only mark

The mark is this exact text:

```markdown
<!-- fork-only -->
```

Write the mark directly after the closing backtick of a code span, with no space between them:

```markdown
- **Process restart:** `ctx.managedHost`<!-- fork-only -->, `ManagedHost`<!-- fork-only -->, `docs/restart.md`<!-- fork-only -->.
```

- The mark states that official Pi does not have the fact. It applies to the last part of the span: the last name of a dotted path, or the heading of a documentation link. In `` `AgentSession.getBackgroundWork()`<!-- fork-only --> ``, the mark covers `getBackgroundWork`, not `AgentSession`.
- Mark a fact once in its scope, in the sentence that states that only the fork has it. Other mentions in that scope then count as fork-only.
- Mark only a fact from the first table. A mark fails the check after a span such as `` `pi restart` ``, and after a path whose last part is a plain lowercase word, such as `` `pi.runtime` `` or `` `PluginSkill.files` ``. For a fork-only type with a plain lowercase property name, mark the distinctive type span (`` `PluginSkill`<!-- fork-only --> ``) and describe the property in prose or unmarked code.

### Answer a failure of the check

The message gives each skill line, the fact, and the place in the host package where the check looked. Find the fact in the fork clone from step 3 before you change a line:

```bash
git -C "$fork_dir" grep -n 'someName' "$fork" -- packages apps/roam          # the fork
git -C "$fork_dir" grep -n 'someName' "v$official" -- packages apps/roam     # official Pi
```

| Message                                                                                           | Cause                                                                                                                                                          | Action                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `The skill cites facts that fork <scope> does not have`                                           | The fork removed or renamed the fact, or the skill line was wrong.                                                                                             | Correct the line, or remove the statement. Do not add the mark.                                                                                                                                            |
| `The skill cites facts that official <scope> does not have`                                       | The fork has the fact and official Pi does not.                                                                                                                | Add the mark to one mention, and make sure that the statement says that only the fork has the fact.                                                                                                        |
| The same message                                                                                  | No host has the fact.                                                                                                                                          | Correct the line, or remove the statement.                                                                                                                                                                 |
| The same message                                                                                  | The name does not belong to Pi: a tool of another package, a field of `package.json`, a shell variable of a recipe, or a name that the skill says no host has. | Add the name to `notHostNames` in the test file. Use the group whose reason fits, or add a group with its reason.                                                                                          |
| `The skill marks facts as fork-only that official <scope> has`                                    | Official Pi released the fact.                                                                                                                                 | Remove every mark from the fact, and move its statement to the shared contracts.                                                                                                                           |
| `The skill states bundled versions that differ from` the host                                     | The Node row is stale, or the installed TypeBox differs from the coding agent's pin.                                                                           | For Node, correct the host's value in the row. For TypeBox, check the selected SDK and its install against the host manifest and lockfile. Keep the row tied to the host's manifest, not a release number. |
| `a mark does not directly follow a code span`, or `the mark covers no fact that this check reads` | The mark is in the wrong place.                                                                                                                                | Move the mark to a code span that holds a fact from the first table, or remove the mark.                                                                                                                   |

Never add to `notHostNames` a name that a Pi package holds. Never add the mark to a fact that the fork does not have.

The `official` and `fork` checks resolve their hosts when they run. A check can thus test a release or a commit that is newer than `official` or `fork`. If a line was correct at `v$official` and `$fork`, check the failing run's host identities and read the newer source. If the correction needs a newer baseline, restart at step 1 on the same pull request and review the additional changes. Never attribute a new API to an older host.

```bash
git -C "$fork_dir" fetch --quiet --filter=blob:none origin main    # for a newer official release, fetch its tag as in step 3
git -C "$fork_dir" grep -n 'someName' FETCH_HEAD -- packages apps/roam
```

## Procedure

### 1. Read the stamp and the hosts

Start at the current `main` of this repository:

```bash
git clone https://github.com/fitchmultz/pi-agent-skills.git && cd pi-agent-skills
# In an existing clone: git fetch origin && git switch --detach origin/main
```

Then read the four values:

```bash
stamp_official=$(sed -n 's/^  last-verified-pi: "\(.*\)"$/\1/p' skills/pi-development/SKILL.md)
stamp_fork=$(sed -n 's/^  fork-source: "\(.*\)"$/\1/p' skills/pi-development/SKILL.md)
official=$(npm view @earendil-works/pi-coding-agent version)
fork=$(git ls-remote https://github.com/fitchmultz/pi.git refs/heads/main | cut -f1)
```

`stamp_official` and `official` are versions such as `X.Y.Z`. `stamp_fork` and `fork` are 40-character commit IDs. If a value is empty or has another shape, stop and report `blocked`. Change nothing.

Use `official` and `fork` for the whole run. A later commit alone does not restart the comparison.

### 2. Find the state of earlier work

Start the comparison at `from_official=$stamp_official` and `from_fork=$stamp_fork`. If a previous `current` or `merged` report covers the same skill tree (`git rev-parse HEAD:skills/pi-development`), reuse its checked release and commit as `from_official` and `from_fork` instead. Use only a completed review of the same history through those refs; fall back to the stamp without that evidence. This changes the diff range, never the support floors or host checks.

```bash
git ls-remote --exit-code origin refs/heads/refresh/pi-development
gh pr list --repo fitchmultz/pi-agent-skills --head refresh/pi-development --state open --json number,url,headRefOid
```

| Branch on `origin` | Open pull request | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------ | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No                 | No                | If both hosts match `from_official` and `from_fork` and there is no known correction or floor change, report `current` and stop. Otherwise continue at step 3 before creating a branch.                                                                                                                                                                                                                                                                                             |
| Yes                | Yes               | Continue that pull request. Follow the steps below this table.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Yes                | No                | Read the newest pull request from the branch: `gh pr list --repo fitchmultz/pi-agent-skills --head refresh/pi-development --state all --limit 1 --json number,state`. If there is none, an earlier run stopped before it opened the pull request: continue the branch. If its state is `MERGED`, delete the branch with `git push origin --delete refresh/pi-development` and use the first row. If its state is `CLOSED`, a person closed it: report `blocked` and change nothing. |

To continue a branch:

1. Run `git switch refresh/pi-development`, then `git merge --ff-only origin/refresh/pi-development`.
2. If `origin/main` has commits that the branch lacks, run `git merge origin/main`. Resolve each conflict so that every file outside your scope matches `origin/main`.
3. Read `stamp_official` and `stamp_fork` again and select the comparison refs for the branch's skill tree.
4. If either host differs from the comparison refs or there is a known correction or floor change, continue at step 3.
5. Resume only if the branch still has relevant changes against `origin/main`; otherwise report `current`. After merging `origin/main`, continue at step 5. With no merge, continue at step 7 if the pull request is open or step 6 if it still needs opening. Step 7 covers a head commit whose checks failed.

### 3. Read what changed

A partial clone of the fork is enough. It downloads about 15 MB, and later commands fetch only the files that they read.

```bash
fork_dir=$(mktemp -d)
git clone --quiet --filter=blob:none --no-checkout https://github.com/fitchmultz/pi.git "$fork_dir"
git -C "$fork_dir" fetch --quiet --no-tags --filter=blob:none https://github.com/earendil-works/pi.git \
  "refs/tags/v$stamp_official:refs/tags/v$stamp_official" "refs/tags/v$from_official:refs/tags/v$from_official" \
  "refs/tags/v$official:refs/tags/v$official"
git -C "$fork_dir" merge-base --is-ancestor "$stamp_fork" "$fork"
```

If the last command fails, the stamp commit is not in the history of fork `main`. Stop and report `blocked`.

Read all of these diffs completely:

```bash
# The fork: package changelogs, then the fork inventory, docs, and schemas.
git -C "$fork_dir" diff "$from_fork" "$fork" -- 'packages/*/CHANGELOG.md' 'packages/*/FORK_CHANGELOG.md'
git -C "$fork_dir" diff "$from_fork" "$fork" -- FORK.md packages/coding-agent/docs packages/coding-agent/schemas

# Official Pi: release notes, docs and schemas since the last review.
git -C "$fork_dir" diff "v$from_official" "v$official" -- 'packages/*/CHANGELOG.md' packages/coding-agent/docs packages/coding-agent/schemas
```

A changelog entry is one bullet that a diff adds, changes, or removes. List every entry. The list becomes the body of the pull request in step 6. On the fork, `CHANGELOG.md` carries upstream releases. Read fork notes under `## [Unreleased]` in the same package's `FORK_CHANGELOG.md` where present. Before the split, the package's `CHANGELOG.md` held both.

When a package first splits its notes, compare the old combined file directly with the new fork file **in addition to** the full diffs above. For example, for `coding-agent`:

```bash
pkg=packages/coding-agent
git -C "$fork_dir" diff "$from_fork:$pkg/CHANGELOG.md" "$fork:$pkg/FORK_CHANGELOG.md"
```

Repeat for each split package. Use Git's unchanged blocks to confirm which complete bullets disappeared from `CHANGELOG.md` and reappeared unchanged under the same heading in `FORK_CHANGELOG.md`. Record that move once per package, naming both paths. Count duplicate bullets separately: a copy left in the upstream file is not a move. Check links in moved notes against the new file location. List edits, additions, removals and changes of section individually, including any edits made during the split. Read the full upstream file diff for release changes; its release history is not supposed to appear in the fork file.

Check for changes to extension APIs or behavior even when the release notes are empty. Inspect the affected source, including package exports, in the same clone:

```bash
git -C "$fork_dir" diff --name-only "$from_fork" "$fork" -- packages apps/roam
git -C "$fork_dir" diff --name-only "v$from_official" "v$official" -- packages apps/roam
git -C "$fork_dir" show "$fork:packages/coding-agent/docs/extensions.md"       # a file on fork main
git -C "$fork_dir" grep -n 'someName' "$fork" -- packages apps/roam          # a name on fork main
git -C "$fork_dir" grep -n 'someName' "v$official" -- packages apps/roam     # the same name in the official release
```

### 4. Decide whether to refresh

For each change, find the statements that it affects. Search the skill for every name in the entry:

```bash
grep -rn 'someName' skills/pi-development
```

Then apply the first case that fits:

| The entry                                                                                                                                                     | Change                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Makes a statement in the skill wrong                                                                                                                          | Correct the statement.                                                                            |
| Removes something that the skill names                                                                                                                        | Remove the statement. Do not describe what the older host did.                                    |
| Ships in official Pi something that the skill marks as fork-only, or lists in the "Fork-only capabilities" section of `references/current-version-hazards.md` | Move the statement to the shared contracts. Remove every `<!-- fork-only -->` mark from the fact. |
| Adds or changes an API, event, setting, tool, or behavior that an extension author must know                                                                  | Add it to the reference that owns the topic. `SKILL.md` lists the references and their topics.    |
| Changes a minimum requirement                                                                                                                                 | Update the affected floor and its repeats.                                                        |
| Affects no extension author                                                                                                                                   | Change nothing. Record `no change needed` with a reason of a few words.                           |

Use the [compatibility checks](maintaining-skills.md#minimum-and-current-official-hosts) on the latest hosts to catch missing or newly shared facts. Check the host identities in the receipts. A passing check on the pinned SDK alone says nothing about newer hosts. Investigate any [fact failure](#answer-a-failure-of-the-check) before concluding that nothing changed.

**No change needed:** If the skill still teaches the right APIs and behavior and the floors still hold, leave the stamp, skill version and dependencies alone. For example, internal test cleanup does not raise the fork floor. With no earlier work, report `current` and stop. On an existing branch, resume as in step 2, item 5, without adding a commit for the newer hosts.

**Refresh needed:** If there is no branch, run `git switch -c refresh/pi-development origin/main`. Otherwise stay on the existing branch. Correct the guidance or floor first.

Follow these rules for every statement that you write or keep:

- Check the statement against the declaration or implementation at `$fork`, and at `v$official` when it covers official Pi. Check that it also holds at the corresponding stamped minimum. A changelog entry tells you where to look. It is not the evidence.
- Say which host the statement covers: both, or the fork only. For a fork-only capability, keep or add the complete path for official Pi.
- Mark each name, documentation file, and heading that only the fork has. [The fork-only mark](#the-fork-only-mark) gives the exact form.
- Place a capability that `v$official` lacks in "Fork-only capabilities" and cite its source: `FORK.md`, fork source, or fork changelog for fork-originated capabilities. Cite it as ``Upstream `<commit ID>` `` only when you verified the change in `earendil-works/pi` ahead of a release.
- Keep `SKILL.md` below 500 lines. Put detail in the reference that owns the topic.
- Keep each reference under roughly 40 KB for a single read. State each fact once in its owning surface reference. Use `references/current-version-hazards.md` only for the stamp and floors table, cross-cutting schema traps, and links to each surface.
- When a fact that `skills/pi-development/evals/evals.json` expects has changed, correct that `expected_output`. Keep every evaluation ID. Keep the versions in prompts that describe a migration.

Record the change:

1. Raise the patch number of `metadata.version` for a skill change. If the existing floors still hold, keep both stamp values and the SDK pin. Otherwise identify the required API, behavior or support decision and verify the new minimum in source. Update only the affected stamp value and its repeats. For example, a required fork API absent at `stamp_fork` can raise `fork-source` without changing the official SDK.
2. Check the Component table in `references/current-version-hazards.md`. Update only affected rows. For an npm package, run `npm view <package> version`. For a Git package, read `package.json` on its default branch. For TypeBox, keep the `dependencies.typebox` reference and verify the installed copy against `packages/coding-agent/package.json` on each target.
3. Only when raising the official floor, verify that the stamped fork already carries the required release and behavior. Check its `FORK.md`, `packages/coding-agent/package.json` and source. If it falls short, advance `fork-source` to a verified commit that meets the new minimum too. Do not claim support until both hosts qualify.
4. For that official floor change, update the "Targets and floors" table to the new floor. In "Fork-only capabilities", keep only differences still missing from official Pi, moving newly shared behavior to "Shared contracts"; if none remain, remove the section and its links. Set `new_floor` to the verified official minimum and update the development SDK and the other repeats:

   ```bash
   npm install --ignore-scripts --save-dev --save-exact \
     "@earendil-works/pi-coding-agent@$new_floor" \
     "@earendil-works/pi-durable@$new_floor" \
     "@earendil-works/pi-roam@$new_floor"
   node --test test/pi-development.test.mjs
   ```

   The test output names each file and line that still differs from the stamp. Correct each one.

### 5. Run the gate

```bash
npm ci --ignore-scripts
npm test
```

Every command must exit with status 0 (`npm test` already runs `test/discovery.test.mjs` and its real `npm pack` asset check). Correct the skill, not the test. Two lists in the tests follow the skill:

- The list of reference files and evaluation IDs in `test/pi-development.test.mjs` follows a file or an ID that you added or renamed.
- `notHostNames` in `test/pi-development-facts.test.mjs` follows a name that does not belong to Pi.

`npm test` checks the pinned official SDK and companion packages by default. When it fails in `test/pi-development-facts.test.mjs`, follow [Answer a failure of the check](#answer-a-failure-of-the-check). Use the local matrix to check the fork as well as the `fork` lane in step 7.

`npm test` also runs the helper tests of other skills. Those tests need Python 3, `uv`, and PMD with Java. [Maintaining the skills](maintaining-skills.md#validation) lists the tools. Install a missing tool when you can. If you cannot, you may accept a failure only in `test/code-smells-collect.test.mjs` or `test/code-smells-structure.test.mjs`, and only when the error names the missing tool. Name those files in the pull request body. The `compatibility / compatibility` workflow runs them on Linux.

### 6. Commit, push, and open the pull request

```bash
git add -A
git diff --cached --name-only        # every path must be in your scope
git commit -m "Refresh pi-development: <what changed>"
git push origin refresh/pi-development
```

Skip the commit when nothing changed. If no pull request is open, open one against `main`, ready for review. If one is open, update its title, correct the first sentence of its body, and add the new entries to its table.

- **Title:** `Refresh pi-development: <what changed>`
- **Body:** these sections. Cover the range from `from_official` and `from_fork` to the hosts checked. When resuming, keep earlier entries without duplicating them.

```markdown
Checked `pi-development` against official Pi `<official>` and fork `<fork>`. <What changed and why.>

## Changelog entries

| Source                                         | Entry                   | Skill change                                  |
| ---------------------------------------------- | ----------------------- | --------------------------------------------- |
| fork `packages/coding-agent/FORK_CHANGELOG.md` | <the entry in one line> | `references/<file>.md:<line>`: <what changed> |
| official `packages/ai/CHANGELOG.md`            | <the entry in one line> | no change needed: <reason>                    |

## Docs, schemas, and FORK.md

<One line for each changed file: the skill line that it changed, or "no change needed".>

## Numbers

<Support floors before and after, why any minimum changed, and the affected Component rows and stamp repeats.>

## Checks

<Each gate command with its exit status. Each test file that the environment could not run.>
```

List every entry, including each entry that needs no change. If both diffs in step 3 are empty, write that sentence in place of the table. The pull request adds no entry to `CHANGELOG.md`: its body is the record.

### 7. Wait for the two required checks and answer every finding

Two required checks must complete on the head commit of the pull request:

| Check                           | App that reports it      |
| ------------------------------- | ------------------------ |
| `compatibility / compatibility` | GitHub Actions (`15368`) |
| `Pi Durable Review`             | Pi Durable (`5180273`)   |

```bash
pr=<number of the pull request>
head=$(git rev-parse HEAD)
gh api "repos/fitchmultz/pi-agent-skills/commits/$head/check-runs?per_page=100" \
  --jq '.check_runs[] | [.name, .app.id, .status, (.conclusion // "-")] | @tsv'
```

Read the checks every 60 seconds until both required checks have the status `completed` for `$head` (`compatibility / compatibility` aggregates the `official` and `fork` qualification lanes). If a required check is still missing or running 45 minutes after your last push, leave the pull request open and report `waiting`. The next run continues it.

`Cursor Automation: PR Bug Review - Maintained Repos` is optional and not required by the `main` ruleset. Do not wait for it or treat a missing, pending, or `neutral` Cursor check as a blocker. If it does post findings before merge, answer and resolve them under the same finding rules below.

Then read the findings. Reviewers post findings as review conversations before their check completes. A reviewer can also post a finding as a review summary or a comment.

```bash
gh api graphql -F n="$pr" -f query='query($n:Int!){repository(owner:"fitchmultz",name:"pi-agent-skills"){pullRequest(number:$n){reviewThreads(first:100){nodes{id isResolved path line comments(first:50){nodes{databaseId author{login} body}}}}}}}'
gh pr view "$pr" --repo fitchmultz/pi-agent-skills --json reviews,comments
```

For every finding, including one that you judge to be wrong:

1. Fix the finding, or rebut it with evidence: a source line at `$fork` or `v$official`, or the output of a command.
2. Reply in the conversation of the finding. State the commit that fixes it, or give the evidence.
3. Resolve the conversation. A finding in a review summary or a comment has no conversation: answer it with a comment on the pull request that quotes it.

```bash
gh api "repos/fitchmultz/pi-agent-skills/pulls/$pr/comments/<databaseId of the first comment>/replies" -f body='<reply>'
gh api graphql -f id='<id of the conversation>' -f query='mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}'
```

For a required check that completed without `success`:

| Check result on `$head`                                                                                                                                          | Action                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compatibility / compatibility` failed because of your change                                                                                                    | Read the failing lane log with `gh run view --job <job id> --log-failed`. Fix the cause. For a failure in `test/pi-development-facts.test.mjs`, follow [Answer a failure of the check](#answer-a-failure-of-the-check). |
| `compatibility / compatibility` failed for a reason outside your scope, such as a test of another skill or the runner                                            | Run `gh run rerun <run id> --failed` once. If the check fails again, comment the cause on the pull request once, leave the pull request open, and report `blocked`.                                                     |
| `Pi Durable Review` ended without `success`. `Pi Durable Review` reports `failure` when it filed findings; `neutral` or `cancelled` is an error in the reviewer. | Answer every open finding first. If you then have no fix to push, push an empty commit to get a new review: `git commit --allow-empty -m "Request a new review"`.                                                       |

After a fix, run the gate again, commit, and push without force. Then repeat this step for the new head commit.

Leave the pull request open and report `blocked` in two cases. In the first case, a reviewer repeats a finding that you rebutted. In the second case, `Pi Durable Review` ends without `success` on two head commits in a row while no finding is open. Do not repeat a comment that the pull request already has.

### 8. Merge

Merge only when every condition is true for the head commit that GitHub reports now:

```bash
gh pr view "$pr" --repo fitchmultz/pi-agent-skills --json headRefOid,mergeable,isDraft,files
```

- `headRefOid` equals `$head`, the commit whose checks you read.
- `compatibility / compatibility` concluded `success`.
- `Pi Durable Review` concluded `success`.
- The query in step 7 shows no unresolved review conversation, and every finding has a reply (including any posted by an optional reviewer).
- The pull request has no conflict with `main` and is not a draft.
- Every changed file is in your scope.

```bash
gh pr merge "$pr" --repo fitchmultz/pi-agent-skills --squash --match-head-commit "$head"
```

If GitHub refuses the merge, do not bypass the refusal. Leave the pull request open and report `blocked` with the message from GitHub.

After the merge, read the stamp on `main`. It must match the verified floors in the merged pull request's head (`$head`), which can differ from the latest hosts checked:

```bash
git fetch origin
for ref in "$head" origin/main; do
  git show "$ref:skills/pi-development/SKILL.md" |
    sed -n -e 's/^  last-verified-pi: "\(.*\)"$/\1/p' -e 's/^  fork-source: "\(.*\)"$/\1/p'
done
```

GitHub deletes the branch on merge. If `refresh/pi-development` still exists on `origin`, delete it with `git push origin --delete refresh/pi-development`.

### 9. Report

End the run with one of these results, as the first word of your answer:

| Result    | Meaning                                                                                                |
| --------- | ------------------------------------------------------------------------------------------------------ |
| `current` | The skill needs no change and no relevant work remains. The checked hosts may be newer than the stamp. |
| `merged`  | The pull request merged and the stamp on `main` matches the reviewed floors.                           |
| `waiting` | The pull request is open and a check did not complete in time.                                         |
| `blocked` | The run could not continue. Name the step, the cause, and what must change.                            |

After the result, state these facts where applicable:

- The reviewed skill tree ID, stamp before and after, comparison refs, `official` and `fork`, and why the skill did or did not need a change.
- The URL and the head commit of the pull request.
- The conclusion of each of the two required checks (and any optional reviewer check that reported).
- The number of findings, and how many you fixed and how many you rebutted.
- Each gate command with its exit status, and anything that you could not check.
