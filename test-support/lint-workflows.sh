#!/usr/bin/env bash
set -euo pipefail

active_child_pid=""
cleanup_done=0
tmp_dir=""
tmp_list=""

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
  [[ -z "$tmp_list" ]] || rm -f -- "$tmp_list"
  [[ -z "$tmp_dir" ]] || rm -rf -- "$tmp_dir"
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

actionlint_bin=$(command -v actionlint || true)
shellcheck_bin=$(command -v shellcheck || true)

if [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == Linux ]]; then
  case "${RUNNER_ARCH:-$(uname -m)}" in
    X64 | x86_64)
      actionlint_arch=amd64
      actionlint_sha256=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
      sc_arch=x86_64
      sc_sha256=28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754
      ;;
    ARM64 | aarch64 | arm64)
      actionlint_arch=arm64
      actionlint_sha256=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6
      sc_arch=aarch64
      sc_sha256=ce1d8583a588c1065afc6808ee2d80746d463228323281e625300b3c5df35491
      ;;
    *)
      actionlint_arch=""
      sc_arch=""
      ;;
  esac
  if [[ -n "$actionlint_arch" ]]; then
    tmp_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/pi-skills-workflow-tools.XXXXXX")
    if [[ -z "$actionlint_bin" ]]; then
      actionlint_archive="$tmp_dir/actionlint.tar.gz"
      run_owned curl -fsSL --retry 3 \
        "https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_${actionlint_arch}.tar.gz" \
        -o "$actionlint_archive"
      echo "${actionlint_sha256}  ${actionlint_archive}" | sha256sum --check
      run_owned tar -xzf "$actionlint_archive" -C "$tmp_dir"
      actionlint_bin="$tmp_dir/actionlint"
    fi
    if [[ -z "$shellcheck_bin" ]] || ! "$shellcheck_bin" --version | awk -F '[ .]' '$1 == "version:" { ok = $2+0 > 0 || $3+0 >= 12 } END { exit !ok }'; then
      sc_archive="$tmp_dir/shellcheck.tar.xz"
      run_owned curl -fsSL --retry 3 \
        "https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.${sc_arch}.tar.xz" \
        -o "$sc_archive"
      echo "${sc_sha256}  ${sc_archive}" | sha256sum --check
      run_owned tar -xf "$sc_archive" -C "$tmp_dir"
      shellcheck_bin="$tmp_dir/shellcheck-v0.12.0/shellcheck"
    fi
  fi
fi

if [[ -z "$actionlint_bin" ]]; then
  echo 'Install actionlint 1.7.12 or newer to validate GitHub Actions workflows.' >&2
  exit 1
fi
if [[ -z "$shellcheck_bin" ]]; then
  echo 'Install ShellCheck 0.12.0 or newer to validate workflow shell steps.' >&2
  exit 1
fi

tmp_list=$(mktemp)
git ls-files -z --cached --others --exclude-standard -- '.github/workflows/*.yml' '.github/workflows/*.yaml' >"$tmp_list"
workflows=()
while IFS= read -r -d '' file; do
  if [[ -f $file ]]; then
    workflows+=("$file")
  fi
done <"$tmp_list"
if [[ -z ${workflows[*]:-} ]]; then
  echo 'No GitHub Actions workflow files found.' >&2
  exit 1
fi

run_owned "$actionlint_bin" -shellcheck "$shellcheck_bin" "${workflows[@]}"
