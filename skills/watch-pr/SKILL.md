---
name: watch-pr
description: "Wait for PR checks (or specific checks), reviews, merge readiness, or merge across one or more PRs; watch CI runs or post-merge workflows, verify a GitHub deployment environment, inspect failed CI, or manage review threads (no code edits) via bundled scripts instead of sleep loops."
---

# Watch a pull request

If the host stores skills outside the workspace filesystem (for example, standalone `pi-durable`), materialize this skill before running scripts, use the returned on-disk directory as `SKILL_DIRECTORY`, and rematerialize after a workspace restart.

Use the four helpers under `scripts/` instead of custom `gh` or `sleep` polling loops:

- `scripts/watch-pr.mjs`: poll one or more PRs until head-commit checks (all, required-only, or named `--check` targets), configured reviewers, threads/comments, and GitHub merge state are ready, merged (`--until merged`), or blocked. Never merges, comments, reruns, or resolves.
- `scripts/pr-threads.mjs`: list inline review threads and PR comments, reply to inline threads (`PRRT_...`), resolve a thread with `pr-threads.mjs --resolve PRRT_...`, minimize a PR comment with `--resolve IC_...`, or patch PR descriptions safely.
- `scripts/pr-logs.mjs`: inspect failed GitHub Actions or Depot CI checks/jobs on the head commit.
- `scripts/watch-run.mjs`: poll a GitHub Actions or Depot CI run until completion or an approval gate, discover a post-merge workflow run by commit, or verify a GitHub deployment environment for a commit.

All four scripts strip ambient `GH_TOKEN`/`GITHUB_TOKEN` and use one [configuration file](config.example.json). A nonempty `WATCH_PR_CONFIG` wins, then `PI_CODING_AGENT_DIR/watch-pr.json` if the directory is set. Otherwise use `~/.pi/agent/watch-pr.json`, falling back to Roam's `${XDG_CONFIG_HOME:-~/.config}/pi/watch-pr.json` only if the first file is absent and the second exists.

**Running either watcher:** Use `background_command` when available (Fitch Pi or a Durable/Roam host providing it). The JSON examples below start background jobs. Do other work or end the turn; never poll the job. Without it (official Pi, bare Durable, or stock Roam), run the example's `command` in foreground `bash`. Set the **script's** `--timeout SECONDS` below the shell tool's `timeout` budget, or take a single snapshot with `--once`. `watch-pr.mjs` accepts `--json` with or without `--once` to suppress progress lines and emit only the final JSON verdict. Both read-only watchers are safe to restart after interruption.

**Polling:** Both watchers poll every 15 seconds for the first 3 minutes, every 30 seconds until 10 minutes, then every 60 seconds. Use `--interval SECONDS` for a fixed interval (positive values below 10 clamp to 10; `--interval 60` stays fixed). Eligible GitHub REST reads reuse ETags. GitHub rate-limit waits take precedence.

## Watch a PR (`watch-pr.mjs`)

From the pushed worktree use `--sha HEAD` (resolved once). Outside that checkout, pass a PR URL or a number with `--repo OWNER/NAME` and an explicit `--sha` commit ID. Never manually expand a short SHA. The watcher reports failures and review threads while slower jobs are still running.

```json
{
  "action": "start",
  "command": "node SKILL_DIRECTORY/scripts/watch-pr.mjs https://github.com/OWNER/REPO/pull/123 --sha HEAD"
}
```

```bash
# Single named check (use --check=-name when a name starts with "-")
node SKILL_DIRECTORY/scripts/watch-pr.mjs https://github.com/OWNER/REPO/pull/123 --sha HEAD --check "CI / test"
# Watch through merge
node SKILL_DIRECTORY/scripts/watch-pr.mjs https://github.com/OWNER/REPO/pull/123 --until merged
# Multiple PRs in one command
node SKILL_DIRECTORY/scripts/watch-pr.mjs https://github.com/OWNER/REPO/pull/123 https://github.com/OWNER/REPO/pull/124
```

- **Sequencing rule:** always finish `pr-threads.mjs` replies/resolutions or `gh pr comment`/review mutations **before** starting `watch-pr.mjs`; never batch them together, or the first poll can race ahead and exit `3`.
- **Head, timing, and JSON:** `--sha HEAD` or `--sha SHA` waits for a fresh push and follows newer pushes; remote-only runs accept 7 to 40 hex digits. `--timeout SECONDS` defaults to `3600` or config (`0` = no limit). `--once` takes a snapshot. `--json` works in both adaptive watch and `--once`, suppressing progress output and emitting only the final JSON verdict object (or an ordered array for multiple PRs) with unchanged exit codes.
- **Reading a snapshot:** `identityChanged: true` means the PR changed during confirmation. Recheck readiness. A changed or failed read can still report `merge.mergeQueue` for the reported `head`. Keep that entry, but don't infer ejection from its absence until a complete read. On exit `7`, `retryable: false` means to fix the query or access problem before retrying.
- **Scheduling snapshots:** `--once --json` reports `needsInitialCheckRecheck: true` when the adaptive watcher would give a newly observed head another read for checks to register. A retryable exit `7` includes `queryRetry.kind` (`query`, `auth`, `primary`, or `secondary`), the watcher’s `attemptLimit` for query, auth, and secondary failures, and `notBeforeMs` (Unix milliseconds) for a rate limit. The adaptive watcher doubles its prior delay on repeated secondary limits. These fields do not change the snapshot verdict or exit code.
- **Multiple PRs:** Pass multiple numbers or URLs to watch them together in one command. Each PR stops polling once settled; the watcher waits for all PRs and returns the highest exit code. `--sha` with multiple PRs is allowed with `--once` only (evaluating the same resolved commit independently per PR); without `--once`, it exits `64`.
- **Watch for merge:** `--until merged` keeps waiting after `READY` until GitHub reports `MERGED`; normal readiness blockers still stop the watch. With `--once`, an open `READY` PR is still pending and exits `5` (`ready, waiting for merge`).
- **GitHub still reports `BLOCKED`:** If every other gate has cleared, the watcher rechecks once on the normal schedule for that head, time permitting. A persistent unexplained block returns `9 UNKNOWN`. `--once` reports it immediately. JSON marks this case with `merge.unexplainedBlock: true`.
- **Watch specific checks:** Repeat `--check NAME` (or `--check=-name` for names starting with `-`) for actual GitHub check-run or commit-status names on the PR head (including `Workflow / Check`), not text-based comment reviewers. Ignores unrelated checks, reviewers, threads, and merge gates; incompatible with `--until merged` or `--required-checks-only`. An already-merged PR still exits `0 MERGED`, which does not prove the selected check passed. If selected checks are absent on the current head and only stale results from a prior head exist, adaptive watch caps that stale-only wait at 300 seconds (or a shorter configured cap) and exits `9 UNKNOWN` (ordinary timeout and `--once` remain `5`; stale-only `--once --json` includes optional top-level `staleCheckTimeoutSeconds`).
- **Required checks only:** `--required-checks-only` ignores pending/cancelled non-required checks but still reports explicit failures. Returns `9 UNKNOWN` if the base branch has no required status checks.
- **Shared commits:** When PRs share a head commit, `watch-pr.mjs` and `pr-logs.mjs` automatically check which runs belong to the requested PR. A newer passing run can clear a known failure only if the scripts can tie it to that PR.
- **Stale reviews:** Current-head text verdicts take precedence over scores for old or unspecified commits. Dismissed reviews don't count, and minimizing a comment doesn't refresh its score. If a check reviewer ran on a prior head but hasn't started on the current one, the watcher names both commits and caps that reviewer's wait at 300 seconds (or its shorter configured cap). When only timed reviewers remain, `--once --json` reports the longest applicable timeout as `staleCheckTimeoutSeconds`, measured from the first observation of this head. An unqualified check name can match multiple workflows. Use `Workflow / Check` to wait for just one.
- **Completion notice:** Only for jobs started with `background_command`, exit `0` (`READY` or `MERGED`) has no notice body; use `background_command` `status` to inspect the commit if needed. `READY` reflects GitHub gates on the reported commit, not user merge authority or holds.
- **Merge queue:** Use adaptive `--json` to track the queue until `MERGED` (`0`), failed checks (`4`), or ejection (`6` without a higher-priority blocker). JSON records `merge.queueFailure` as `"ejected"` or `"unmergeable"`. On ejection, `merge.queueChecksFailed` tells you whether queue checks failed, even if a conflict, thread, or PR check determined the exit code. Once the entry disappears, a new `--once` process can't see the prior queue and can report `READY`.

| Exit | Verdict                              | Action                                                                                                                                                                                                                                                                                                                                                  |
| ---- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | `READY` or `MERGED`                  | Normal `READY`: checks, configured reviewers, threads/comments, and merge state passed on the reported commit. `--check` `READY`: selected checks passed (unrelated checks/threads/merge ignored). `MERGED`: PR merged (does not prove `--check` passed).                                                                                               |
| `2`  | `BLOCKED: merge conflicts ...`       | Rebase/merge base and resolve conflicts.                                                                                                                                                                                                                                                                                                                |
| `3`  | `BLOCKED: ... threads / PR comments` | Address and resolve open inline threads (`PRRT_...`), reply to `[resolved, new reply]` threads with `pr-threads.mjs`, and either minimize blocking PR comments (`IC_...`) with `pr-threads.mjs --resolve IC_...` or post quoted/linking replies with `gh pr comment`.                                                                                   |
| `4`  | `BLOCKED: N checks failed`           | Inspect via `pr-logs.mjs`, fix, push, and restart watcher with `--sha HEAD` or the new commit SHA.                                                                                                                                                                                                                                                      |
| `5`  | `BLOCKED: timed out / not ready`     | Check what remained pending (including rate-limit waits, a missing `--sha` commit, or an open `READY` PR under `--until merged --once`).                                                                                                                                                                                                                |
| `6`  | `BLOCKED: ...`                       | Draft, closed, changes requested, behind base branch, missing required human approval, or merge queue ejection without failed queue checks.                                                                                                                                                                                                             |
| `7`  | `BLOCKED: GitHub query failed`       | Check network/auth for the reported GitHub CLI.                                                                                                                                                                                                                                                                                                         |
| `8`  | `BLOCKED: NAME did not sign off`     | Inspect the linked reviewer check run or review comment, remediate, and restart watcher.                                                                                                                                                                                                                                                                |
| `9`  | `UNKNOWN: ...`                       | Readiness unproven (e.g. reviewer or stale wait hit its cap). For a stalled Greptile review (`no review on <sha> after 600 s`) when CI and other required reviewers are green: check recent repo PRs for a stall, try at most one `@greptileai` retrigger on that head, and if it still fails to start, ask the user whether to merge without Greptile. |
| `64` | invalid args / config                | Check stderr.                                                                                                                                                                                                                                                                                                                                           |

## Manage review threads and PR comments (`pr-threads.mjs`)

```bash
# List unresolved threads, [resolved, new reply] threads, and unaddressed PR comments (--json for IDs, --all for all)
node SKILL_DIRECTORY/scripts/pr-threads.mjs https://github.com/OWNER/REPO/pull/123 --list

# Reply from file/stdin ("-") without shell interpolation and resolve
node SKILL_DIRECTORY/scripts/pr-threads.mjs --repo OWNER/REPO --reply PRRT_... --body-file reply.md --resolve PRRT_...

# Ordered batch of replies/resolutions from file or stdin ("-")
node SKILL_DIRECTORY/scripts/pr-threads.mjs https://github.com/OWNER/REPO/pull/123 --batch - <<'EOF'
[{"id":"PRRT_...","body":"Fixed in abc1234.","resolve":true,"expectedLatestCommentId":"PRRC_..."},{"id":"IC_...","resolve":true}]
EOF

# Anchored PR body edits ([{"oldText":"...","newText":"...","all":false}]) from file or stdin ("-")
node SKILL_DIRECTORY/scripts/pr-threads.mjs https://github.com/OWNER/REPO/pull/123 --patch-body edits.json
```

- Before retrying an interrupted reply or batch, inspect live threads with `--list --all --json` and retry only missing operations. For inline threads, prefer `--batch` with `expectedLatestCommentId` (from `latestComment.id`); include it when resolving an existing multi-comment thread so concurrent replies are not buried.
- `--reply` posts to inline review threads (`PRRT_...`); for PR comments (`IC_...`), either minimize with `--resolve IC_...` or post quoted/linking replies with `gh pr comment`.
- **Bot replies:** Set `summaryBot` in [configuration](config.example.json) to a GitHub bot login (case-insensitive, optional `[bot]` suffix). The most specific scope wins. Without it, replies stay inline.
  - As the PR author, target a PR with `--batch` and supply `body` or `bodyFile` plus `resolve: true`. Only threads containing just that verified bot's original comment qualify. Other submitters, human or mixed discussions, reply-only items, repo-only batches, and direct `--reply` stay inline.
  - Consecutive qualifying answers share one update to the PR author's summary. Each answer links to its finding. If the update would exceed GitHub's comment size limit, new answers go inline instead. The script checks the head and threads before posting, then rechecks them and the saved summary before each resolution. Use one submitter per PR because GitHub doesn't support conditional comment updates.
- Inspect batch receipts (`ok`, `blocked`, `partial`, `uncertain`, `notAttempted`). A verified summary returns `summary: { id, url }` per item. An unconfirmed write returns `uncertainAction: "summary"`. If resolution fails after publication, the item is `partial` with `resolved: false`. Inspect the PR conversation and live threads before retrying. Never post the answer again when only resolution remains.
- Exit codes: `0` success, `7` GitHub error or incomplete batch item, `64` usage/patch/config error.

## Inspect failed CI (`pr-logs.mjs`)

```bash
node SKILL_DIRECTORY/scripts/pr-logs.mjs https://github.com/OWNER/REPO/pull/123 --max-lines 20
node SKILL_DIRECTORY/scripts/pr-logs.mjs https://github.com/OWNER/REPO/actions/runs/123 https://depot.dev/orgs/ORG/workflows/ID --json
```

Prints failed jobs/steps, annotations, last N failure lines (default `20`), and copyable rerun commands (never executes reruns). Uses `gh run view --log-failed` (or job/step log fallback while in progress) for GitHub Actions and `depot ci diagnose` for Depot CI. Exit codes: `0` ok, `7` query failed, `64` usage/config error.

## Watch a workflow run or deployment (`watch-run.mjs`)

```json
{
  "action": "start",
  "command": "node SKILL_DIRECTORY/scripts/watch-run.mjs https://github.com/OWNER/REPO/actions/runs/123"
}
```

Accepts a GitHub Actions run URL (or numeric ID + `--repo OWNER/NAME`) or Depot CI URL (`workflows/ID`, optional `?job=`/`&attempt=`). Supports `--timeout` (configured `timeoutSeconds` or `3600` by default; `0` = unlimited), `--until-job NAME` (repeatable), `--once`, and, for GitHub Actions only, `--stop-at-waiting` (exit `0 SETTLED` at own deployment gate) and `--wait-for-approval`.

- **Discover a workflow run:** Without a run ID, pass `--commit SHA|HEAD` or `--branch NAME` with `--repo OWNER/NAME` (or `origin`), narrowed with `--workflow NAME-OR-FILE` and `--event EVENT` (such as `push`). With `--org ORG`, Depot CI takes `--commit` or `--branch` (not both) and resolves branch tips via `gh`. Discovery waits for registration, then watches the newest matching run by ID. For post-merge workflows, pass the full merged `mergeCommit` SHA (or merged `HEAD`), not the PR head, plus `--workflow` and `--event push`.
- **Select a workflow file:** Use `--workflow workflows/deploy.yml` on either provider, or the full `.github/workflows/deploy.yml` or `.depot/workflows/deploy.yml` path. A bare `deploy.yml` prefers the file but can also match a display name. A generic selector can match an unrelated preview run and is not deployment proof.
- **Verify a GitHub deployment:** `--repo OWNER/NAME --commit SHA|HEAD --environment NAME [--once] [--interval SECONDS] [--timeout SECONDS]` proves the latest GitHub deployment status for that exact commit and named environment (a preview in another environment never proves production). Incompatible with a run ID/URL, `--branch`, `--workflow`, `--event`, `--org`, `--until-job`, `--stop-at-waiting`, and `--wait-for-approval`. Pass the full merged SHA (`mergeCommit` or merged `HEAD`), not the PR head.
- **Short vs. full GitHub SHAs:** A short GitHub SHA must resolve uniquely before discovery or deployment checks; pass the full 40-character SHA when waiting for registration or if a short SHA is ambiguous.

```bash
# Post-merge push workflow by full merged SHA (not PR head)
node SKILL_DIRECTORY/scripts/watch-run.mjs --repo OWNER/REPO --commit FULL_MERGED_SHA --workflow deploy.yml --event push
# Exact GitHub deployment environment for a merged commit
node SKILL_DIRECTORY/scripts/watch-run.mjs --repo OWNER/REPO --commit FULL_MERGED_SHA --environment production
```

Exit codes:

- Workflow runs: `0` `PASSED` / `SETTLED`, `4` `FAILED` / `CANCELLED`, `6` `BLOCKED` (deployment approval gate on this run or concurrency holder), `7` `UNKNOWN` or query/Depot failure, `8` `TIMEOUT` / `PENDING` (`--once`), `64` usage/config error.
- GitHub deployments (`--environment`): `0` success, `4` failure / error / inactive, `7` query or invalid proof failure, `8` missing / unreported / pending (`--once` or timeout), `64` usage/config error.
