#!/usr/bin/env bash
set -euo pipefail

active_child_pid=""
cleanup_done=0
tmp=""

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
  reap_child
  [[ -z "$tmp" ]] || rm -f -- "$tmp"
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

# The Ubuntu runner's ShellCheck predates SC2337. Use the upstream release in CI.
checker=shellcheck
if [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == Linux ]]; then
  case "${RUNNER_ARCH:-$(uname -m)}" in
    X64 | x86_64)
      sc_arch=x86_64
      sc_sha256=28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754
      ;;
    ARM64 | aarch64 | arm64)
      sc_arch=aarch64
      sc_sha256=ce1d8583a588c1065afc6808ee2d80746d463228323281e625300b3c5df35491
      ;;
    *)
      sc_arch=""
      ;;
  esac
  if [[ -n "$sc_arch" ]]; then
    archive="$RUNNER_TEMP/shellcheck.tar.xz"
    run_owned curl -fsSL --retry 3 "https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.${sc_arch}.tar.xz" -o "$archive"
    echo "${sc_sha256}  ${archive}" | sha256sum --check
    run_owned tar -xf "$archive" -C "$RUNNER_TEMP"
    checker="$RUNNER_TEMP/shellcheck-v0.12.0/shellcheck"
  fi
fi

if ! "$checker" --version | awk -F '[ .]' '$1 == "version:" { ok = $2+0 > 0 || $3+0 >= 12 } END { exit !ok }'; then
  echo 'Install ShellCheck 0.12.0 or newer to check for pipefail races (SC2337).' >&2
  exit 1
fi

tmp=$(mktemp)
git ls-files -z --cached --others --exclude-standard -- '*.sh' > "$tmp"
scripts=()
while IFS= read -r -d '' file; do
  if [[ -f $file ]]; then
    scripts+=("$file")
  fi
done < "$tmp"
if [[ -z ${scripts[*]:-} ]]; then
  echo 'No shell scripts found.' >&2
  exit 1
fi
run_owned "$checker" -- "${scripts[@]}"
