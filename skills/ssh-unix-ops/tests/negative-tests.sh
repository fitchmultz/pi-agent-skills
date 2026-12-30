#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ./tests/negative-tests.sh --host user@example-host

Example: ./tests/negative-tests.sh --host user@example-host
Exit codes: 0 success/help; 2 argument refusal; other nonzero values indicate failed checks or commands.
EOF
}

HOST=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)
      if [[ $# -lt 2 ]]; then
        echo "missing value for --host" >&2
        usage >&2
        exit 2
      fi
      HOST="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown arg: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$HOST" ]]; then
  usage >&2
  exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
HELPER="$SCRIPT_DIR/scripts/ssh-unix-ops.py"
active_child_pid=""
cleanup_done=0
TMPDIR_LOCAL=""

reap_child() {
  if [[ -n "$active_child_pid" ]]; then
    kill "$active_child_pid" 2>/dev/null || true
    wait "$active_child_pid" 2>/dev/null || true
    active_child_pid=""
  fi
}

cleanup() {
  local exit_status=$?
  if ((cleanup_done == 1)); then
    return "$exit_status"
  fi
  cleanup_done=1
  trap - EXIT INT TERM
  reap_child
  if [[ -n "$TMPDIR_LOCAL" ]]; then
    rm -rf -- "$TMPDIR_LOCAL"
  fi
  return "$exit_status"
}

on_signal() {
  local code=$1
  trap - EXIT
  cleanup || true
  exit "$code"
}

run_owned() {
  local status=0
  "$@" &
  active_child_pid=$!
  wait "$active_child_pid" || status=$?
  active_child_pid=""
  return "$status"
}

trap cleanup EXIT
trap 'on_signal 130' INT
trap 'on_signal 143' TERM

LOCAL_TMP_DIR="${TMPDIR:-${TMP:-${TEMP:-/tmp}}}"
TMPDIR_LOCAL="$(mktemp -d "${LOCAL_TMP_DIR%/}/ssh-unix-ops-negative.XXXXXX")"

REGULAR="$TMPDIR_LOCAL/data.bin"
SYMLINK="$TMPDIR_LOCAL/data.link"
ERR_OUT="$TMPDIR_LOCAL/err.out"
JSON_OUT="$TMPDIR_LOCAL/out.json"

echo 'payload' > "$REGULAR"
ln -s "$REGULAR" "$SYMLINK"

set +e
run_owned python3 "$HELPER" write --host "$HOST" --path /tmp/should-not-matter --mode nope >/dev/null 2>"$ERR_OUT"
STATUS=$?
set -e
[[ "$STATUS" -eq 2 ]]
grep -Fq "invalid file mode" "$ERR_OUT"

set +e
run_owned python3 "$HELPER" sha256 --remote-path /tmp/example >/dev/null 2>"$ERR_OUT"
STATUS=$?
set -e
[[ "$STATUS" -eq 2 ]]
grep -Fq -- '--host is required when using --remote-path' "$ERR_OUT"

set +e
run_owned python3 "$HELPER" sha256 --local-path "$SYMLINK" >/dev/null 2>"$ERR_OUT"
STATUS=$?
set -e
[[ "$STATUS" -eq 2 ]]
grep -Fq 'refusing to hash local symlink path' "$ERR_OUT"

run_owned python3 "$HELPER" sha256 --local-path "$SYMLINK" --follow-symlinks --json > "$JSON_OUT"
python3 - <<'PY' "$JSON_OUT" "$REGULAR"
import hashlib, json, sys
payload = json.load(open(sys.argv[1]))
expected = hashlib.sha256(open(sys.argv[2], "rb").read()).hexdigest()
assert payload["command"] == "sha256"
assert payload["scope"] == "local"
assert payload["sha256"] == expected
PY

set +e
run_owned python3 "$HELPER" diff --host "$HOST" --remote-path /tmp/example >/dev/null 2>"$ERR_OUT"
STATUS=$?
set -e
[[ "$STATUS" -eq 2 ]]
grep -Fq 'choose exactly one of --local-path, --stdin' "$ERR_OUT"

run_owned python3 "$HELPER" doctor --host "$HOST" --json > "$JSON_OUT"
python3 - <<'PY' "$JSON_OUT"
import json, sys
payload = json.load(open(sys.argv[1]))
assert payload["command"] == "doctor"
assert payload["noninteractive"] is True
assert "BatchMode=yes" in payload["sshOptions"]
assert payload["platform"]["isUnixLike"] is True
PY

printf 'negative-tests: ok\n'
