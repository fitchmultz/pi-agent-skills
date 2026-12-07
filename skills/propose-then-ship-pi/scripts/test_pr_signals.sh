#!/usr/bin/env bash
# Mocked check of every pr_signals.sh exit path. No network, no gh, no PR.
set -uo pipefail
export BASH_ENV=/dev/null

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
TARGET="$HERE/pr_signals.sh"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

cat >"$TMP/gh" <<'MOCK'
#!/usr/bin/env bash
if [ -n "${MOCK_POLL_LOG:-}" ]; then echo poll >>"$MOCK_POLL_LOG"; fi
check() { printf '{"__typename":"CheckRun","name":"%s","status":"%s","conclusion":"%s"}' "$1" "$2" "$3"; }
pr() { printf '{"number":1,"url":"https://example.test/pr/1","state":"%s","isDraft":false,"mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","headRefOid":"deadbeef","statusCheckRollup":[%s]}' "$1" "$2"; }
case "${MOCK_CASE:-}" in
  green)       pr OPEN   "$(check ci COMPLETED SUCCESS),$(check lint COMPLETED SUCCESS)" ;;
  failing)     pr OPEN   "$(check ci COMPLETED FAILURE),$(check lint COMPLETED SUCCESS)" ;;
  no_checks)   pr OPEN   "" ;;
  closed_ok)   pr CLOSED "$(check ci COMPLETED SUCCESS),$(check lint COMPLETED SUCCESS)" ;;
  closed_run)  pr CLOSED "$(check ci IN_PROGRESS ''),$(check lint COMPLETED SUCCESS)" ;;
  neutral)     pr OPEN   "$(check ci COMPLETED NEUTRAL),$(check lint COMPLETED SKIPPED)" ;;
  unknown)     pr OPEN   "$(check ci COMPLETED ''),$(check lint COMPLETED SUCCESS)" ;;
  running)     pr OPEN   "$(check ci IN_PROGRESS ''),$(check lint COMPLETED SUCCESS)" ;;
  fail_run)    pr OPEN   "$(check ci COMPLETED FAILURE),$(check lint IN_PROGRESS '')" ;;
  greptile_running) pr OPEN "$(check ci COMPLETED SUCCESS),$(check 'Greptile Review' IN_PROGRESS '')" ;;
  greptile_failed)  pr OPEN "$(check ci COMPLETED SUCCESS),$(check 'Greptile Review' COMPLETED FAILURE)" ;;
  only_greptile)    pr OPEN "$(check 'Greptile Review' IN_PROGRESS '')" ;;
  *) exit 1 ;;
esac
MOCK
chmod +x "$TMP/gh"

cat >"$TMP/sleep" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$1" >>"$MOCK_SLEEP_LOG"
MOCK
chmod +x "$TMP/sleep"

fails=0
default_log="$TMP/default-wait"
env -u MAX_WAIT_SECONDS PATH="$TMP:$PATH" GH_BIN="$TMP/gh" POLL_INTERVAL_SECONDS=101 \
  MOCK_CASE=running MOCK_SLEEP_LOG="$default_log" "$TARGET" 1 >/dev/null 2>&1
default_exit=$?
default_wait=$(awk '{ total += $1 } END { print total + 0 }' "$default_log")
if [ "$default_exit" -eq 2 ] && [ "$default_wait" -eq 300 ]; then
  printf 'ok   %-28s %s\n' "default parent wait budget" "exit=2 after 300s budget"
else
  printf 'FAIL %-28s %s\n' "default parent wait budget" "exit=$default_exit budget=${default_wait}s"
  fails=$((fails + 1))
fi

fail_polls="$TMP/fail-polls"
fail_sleeps="$TMP/fail-sleeps"
: >"$fail_polls"
: >"$fail_sleeps"
out=$(env PATH="$TMP:$PATH" GH_BIN="$TMP/gh" POLL_INTERVAL_SECONDS=101 MAX_WAIT_SECONDS=300 \
  MOCK_CASE=fail_run MOCK_POLL_LOG="$fail_polls" MOCK_SLEEP_LOG="$fail_sleeps" "$TARGET" 1 2>&1)
fail_exit=$?
polls=$(awk 'END { print NR }' "$fail_polls")
sleeps=$(awk 'END { print NR }' "$fail_sleeps")
if [ "$fail_exit" -eq 1 ] && [ "$polls" -eq 1 ] && [ "$sleeps" -eq 0 ] \
  && grep -q 'head:      deadbeef' <<<"$out" \
  && grep -q 'state:     OPEN' <<<"$out" \
  && grep -q 'checks:    2 total, 1 failed, 0 unknown, 1 unfinished' <<<"$out"; then
  printf 'ok   %-28s %s\n' "failure stops polling" "exit=1 polls=1 sleeps=0 with head/state/checks"
else
  printf 'FAIL %-28s %s\n' "failure stops polling" "exit=$fail_exit polls=$polls sleeps=$sleeps"
  printf '%s\n' "$out"
  fails=$((fails + 1))
fi

expect() { # expect <label> <want-exit> <env-assignments...>
  local label=$1 want=$2
  shift 2
  local got
  env GH_BIN="$TMP/gh" POLL_INTERVAL_SECONDS=1 MAX_WAIT_SECONDS=1 "$@" "$TARGET" 1 >/dev/null 2>&1
  got=$?
  if [ "$got" -eq "$want" ]; then
    printf 'ok   %-28s exit=%s\n' "$label" "$got"
  else
    printf 'FAIL %-28s want=%s got=%s\n' "$label" "$want" "$got"
    fails=$((fails + 1))
  fi
}

# Each case must isolate one guard. If two conditions both yield exit 4, removing
# either guard still passes, and the test proves nothing about that guard.
expect "all green"               0 MOCK_CASE=green
expect "check failed"            1 MOCK_CASE=failing
expect "no checks at all"        4 MOCK_CASE=no_checks
expect "closed pr, else green"   4 MOCK_CASE=closed_ok
expect "neutral and skipped ok"  0 MOCK_CASE=neutral
expect "completed but unknown"   4 MOCK_CASE=unknown
expect "still running, no wait"  2 MOCK_CASE=running MAX_WAIT_SECONDS=0
expect "failure outranks timeout" 1 MOCK_CASE=fail_run MAX_WAIT_SECONDS=0
expect "running greptile ignored" 0 MOCK_CASE=greptile_running MAX_WAIT_SECONDS=0
expect "failed greptile ignored"  0 MOCK_CASE=greptile_failed
expect "greptile is not CI"        4 MOCK_CASE=only_greptile MAX_WAIT_SECONDS=0
expect "bad poll interval"       3 MOCK_CASE=green POLL_INTERVAL_SECONDS=0
expect "gh unset"                3 MOCK_CASE=green GH_BIN=
expect "gh not executable"       3 MOCK_CASE=green GH_BIN=/nonexistent/gh

# The unfinished-check guard only fires alongside the PR-state guard, so no exit
# code can isolate it. Its value is the diagnostic line, so assert on that.
expect_msg() { # expect_msg <label> <substring> <env-assignments...>
  local label=$1 want=$2
  shift 2
  local out
  out=$(env GH_BIN="$TMP/gh" POLL_INTERVAL_SECONDS=1 MAX_WAIT_SECONDS=1 "$@" "$TARGET" 1 2>&1)
  if grep -q -- "$want" <<<"$out"; then
    printf 'ok   %-28s says %s\n' "$label" "$want"
  else
    printf 'FAIL %-28s missing %s\n' "$label" "$want"
    printf '%s\n' "$out"
    fails=$((fails + 1))
  fi
}

expect_msg "closed pr reports hang"  "never finished" MOCK_CASE=closed_run
expect_msg "timeout reports head"      "deadbeef" MAX_WAIT_SECONDS=0 MOCK_CASE=running

echo
if [ "$fails" -eq 0 ]; then
  echo "pr_signals: all exit paths behave as documented"
  exit 0
fi
echo "pr_signals: ${fails} exit path(s) wrong"
exit 1
