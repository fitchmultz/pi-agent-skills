#!/usr/bin/env bash
set -euo pipefail

active_child_pid=""
cleanup_done=0
tmp_dir=""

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

version_at_least() {
  local actual=$1
  local min_major=$2
  local min_minor=$3
  local min_patch=$4
  awk -v actual="$actual" -v ma="$min_major" -v mi="$min_minor" -v pa="$min_patch" '
    BEGIN {
      split(actual, parts, ".")
      a = parts[1] + 0; b = parts[2] + 0; c = parts[3] + 0
      ok = (a > ma) || (a == ma && b > mi) || (a == ma && b == mi && c >= pa)
      exit !ok
    }
  '
}

ruff_bin=$(command -v ruff || true)
ty_bin=$(command -v ty || true)
uv_bin=$(command -v uv || true)

if [[ -z "$uv_bin" ]]; then
  echo 'Install uv 0.13.12 or newer to verify locked PEP 723 Python scripts.' >&2
  exit 1
fi

if [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == Linux ]]; then
  case "${RUNNER_ARCH:-$(uname -m)}" in
    X64 | x86_64)
      rust_target=x86_64-unknown-linux-gnu
      ruff_sha256=eb8f0373b712c82e328f85665d1db98ca3442c7e3a7bf6ba64bc9cbaaf94d5d5
      ty_sha256=de0fbbcdecc1de7c6afc6f27719e342786113836ee1dc493c998b5a311e95e2e
      ;;
    ARM64 | aarch64 | arm64)
      rust_target=aarch64-unknown-linux-gnu
      ruff_sha256=331d7d3e4a1c2f2faf54336f796c5b77f31befd57fab370b9eeec02b29c46e19
      ty_sha256=c36bc9968dcc9dd8788bd220eef0b3d988e9e160cb4326ef43fb2796466eddd2
      ;;
    *)
      rust_target=""
      ;;
  esac
  if [[ -n "$rust_target" ]]; then
    tmp_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/pi-skills-python-tools.XXXXXX")
    if [[ -z "$ruff_bin" ]]; then
      ruff_archive="$tmp_dir/ruff.tar.gz"
      run_owned curl -fsSL --retry 3 \
        "https://github.com/astral-sh/ruff/releases/download/0.17.8/ruff-${rust_target}.tar.gz" \
        -o "$ruff_archive"
      echo "${ruff_sha256}  ${ruff_archive}" | sha256sum --check
      run_owned tar -xzf "$ruff_archive" -C "$tmp_dir"
      ruff_bin="$tmp_dir/ruff-${rust_target}/ruff"
    fi
    if [[ -z "$ty_bin" ]]; then
      ty_archive="$tmp_dir/ty.tar.gz"
      run_owned curl -fsSL --retry 3 \
        "https://github.com/astral-sh/ty/releases/download/1.5.0/ty-${rust_target}.tar.gz" \
        -o "$ty_archive"
      echo "${ty_sha256}  ${ty_archive}" | sha256sum --check
      run_owned tar -xzf "$ty_archive" -C "$tmp_dir"
      ty_bin="$tmp_dir/ty-${rust_target}/ty"
    fi
  fi
fi

if [[ -z "$ruff_bin" ]]; then
  echo 'Install Ruff 0.17.6 or newer to run Python lint and format checks.' >&2
  exit 1
fi
if [[ -z "$ty_bin" ]]; then
  echo 'Install ty 1.0.0 or newer to run Python type checks.' >&2
  exit 1
fi

ruff_version=$("$ruff_bin" --version | awk '{print $2}')
if ! version_at_least "$ruff_version" 0 17 6; then
  echo "Install Ruff 0.17.6 or newer (found $ruff_version)." >&2
  exit 1
fi
ty_version=$("$ty_bin" --version | awk '{print $2}')
if ! version_at_least "$ty_version" 1 0 0; then
  echo "Install ty 1.0.0 or newer (found $ty_version)." >&2
  exit 1
fi

run_owned "$ruff_bin" check .
run_owned "$ruff_bin" format --check .

stdlib_scripts=(
  skills/dogfood/scripts/vfr.py
  skills/pi-development/scripts/resolve_pi.py
  skills/ssh-unix-ops/scripts/ssh-unix-ops.py
)
run_owned "$ty_bin" check --error-on-warning --output-format concise "${stdlib_scripts[@]}"

locked_scripts=(
  skills/code-smells/scripts/collect.py
  skills/dogfood/scripts/analyze-video.py
)
for script in "${locked_scripts[@]}"; do
  run_owned "$uv_bin" lock --check --script "$script"
  run_owned "$uv_bin" sync --locked --script "$script"
  script_python=$("$uv_bin" python find --script "$script")
  run_owned "$ty_bin" check --error-on-warning --output-format concise --python "$script_python" "$script"
done
