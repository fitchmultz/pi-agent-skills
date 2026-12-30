#!/usr/bin/env bash
# Shared by the lint commands, which run from the repository root.
active_child_pid=""
cleanup_done=0
tmp_dir=""

reap_child() {
  if [[ -n "$active_child_pid" ]]; then
    pkill -TERM -P "$active_child_pid" 2>/dev/null || true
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
  if [[ -n "$tmp_dir" ]]; then
    rm -rf -- "$tmp_dir"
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

tmp_dir=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/pi-skills-lint.XXXXXX")

version_at_least() {
  local actual=$1
  local min_major=$2
  local min_minor=$3
  local min_patch=$4
  awk -v actual="$actual" -v ma="$min_major" -v mi="$min_minor" -v pa="$min_patch" '
    BEGIN {
      if (actual !~ /^[0-9]+[.][0-9]+[.][0-9]+$/) exit 1
      split(actual, parts, ".")
      a = parts[1] + 0; b = parts[2] + 0; c = parts[3] + 0
      ok = (a > ma) || (a == ma && b > mi) || (a == ma && b == mi && c >= pa)
      exit !ok
    }
  '
}

shellcheck_current() {
  local version
  version=$("$1" --version | awk '$1 == "version:" { print $2 }') &&
    version_at_least "$version" 0 12 0
}

ensure_shellcheck() {
  local arch sha archive
  shellcheck_bin=$(command -v shellcheck || true)
  if [[ -n "$shellcheck_bin" ]] && shellcheck_current "$shellcheck_bin"; then
    return 0
  fi
  if [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == Linux ]]; then
    case "${RUNNER_ARCH:-$(uname -m)}" in
      X64 | x64 | x86_64)
        arch=x86_64
        sha=28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754
        ;;
      ARM64 | arm64 | aarch64)
        arch=aarch64
        sha=ce1d8583a588c1065afc6808ee2d80746d463228323281e625300b3c5df35491
        ;;
      *) arch="" ;;
    esac
    if [[ -n "$arch" ]]; then
      archive="$tmp_dir/shellcheck.tar.xz"
      run_owned curl -fsSL --retry 3 \
        "https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.${arch}.tar.xz" \
        -o "$archive"
      echo "${sha}  ${archive}" | sha256sum --check
      run_owned tar -xf "$archive" -C "$tmp_dir"
      shellcheck_bin="$tmp_dir/shellcheck-v0.12.0/shellcheck"
      if shellcheck_current "$shellcheck_bin"; then
        return 0
      fi
    fi
  fi
  echo 'Install ShellCheck 0.12.0 or newer to check for pipefail races (SC2337).' >&2
  exit 1
}
