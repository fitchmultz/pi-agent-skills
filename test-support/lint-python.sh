#!/usr/bin/env bash
set -euo pipefail

offline=0
while (($# > 0)); do
  case "$1" in
    --offline)
      offline=1
      shift
      ;;
    -h | --help)
      printf '%s\n' 'Usage: bash test-support/lint-python.sh [--offline]'
      exit 0
      ;;
    *)
      printf 'lint-python.sh: unknown option: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd -- "$script_dir/.." || exit 1
source test-support/lint-common.sh

ruff_bin=$(command -v ruff || true)
ty_bin=$(command -v ty || true)
uv_bin=$(command -v uv || true)

if [[ -z "$uv_bin" ]] || ! version_at_least "$("$uv_bin" --version | awk '{print $2}')" 0 14 0; then
  echo 'Install uv 0.14.0 or newer to verify locked PEP 723 Python scripts.' >&2
  exit 1
fi

if [[ -n "$ruff_bin" ]]; then
  ruff_version=$("$ruff_bin" --version | awk '{print $2}')
  if ! version_at_least "$ruff_version" 0 17 8; then
    ruff_bin=""
  fi
fi

if [[ -n "$ty_bin" ]]; then
  ty_version=$("$ty_bin" --version | awk '{print $2}')
  if ! version_at_least "$ty_version" 1 5 0; then
    ty_bin=""
  fi
fi

if [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == Linux ]]; then
  case "${RUNNER_ARCH:-$(uname -m)}" in
    X64 | x64 | x86_64)
      rust_target=x86_64-unknown-linux-gnu
      ruff_sha256=eb8f0373b712c82e328f85665d1db98ca3442c7e3a7bf6ba64bc9cbaaf94d5d5
      ty_sha256=de0fbbcdecc1de7c6afc6f27719e342786113836ee1dc493c998b5a311e95e2e
      ;;
    ARM64 | arm64 | aarch64)
      rust_target=aarch64-unknown-linux-gnu
      ruff_sha256=331d7d3e4a1c2f2faf54336f796c5b77f31befd57fab370b9eeec02b29c46e19
      ty_sha256=c36bc9968dcc9dd8788bd220eef0b3d988e9e160cb4326ef43fb2796466eddd2
      ;;
    *)
      rust_target=""
      ;;
  esac
  if [[ -n "$rust_target" ]]; then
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
  echo 'Install Ruff 0.17.8 or newer to run Python lint and format checks.' >&2
  exit 1
fi
if [[ -z "$ty_bin" ]]; then
  echo 'Install ty 1.5.0 or newer to run Python type checks.' >&2
  exit 1
fi

ruff_version=$("$ruff_bin" --version | awk '{print $2}')
if ! version_at_least "$ruff_version" 0 17 8; then
  echo "Install Ruff 0.17.8 or newer (found $ruff_version)." >&2
  exit 1
fi
ty_version=$("$ty_bin" --version | awk '{print $2}')
if ! version_at_least "$ty_version" 1 5 0; then
  echo "Install ty 1.5.0 or newer (found $ty_version)." >&2
  exit 1
fi

run_owned "$ruff_bin" check .
run_owned "$ruff_bin" format --check .

git ls-files -z --cached --others --exclude-standard -- '*.py' >"$tmp_dir/python"
while IFS= read -r -d '' script; do
  [[ -f "$script" ]] || continue
  args=(check --error-on-warning --output-format concise --extra-search-path "$(dirname -- "$script")")
  if grep -Eq '^# /// script[[:space:]]*$' "$script"; then
    run_owned "$uv_bin" lock --check --script "$script"
    run_owned "$uv_bin" sync --locked --script "$script"
    script_python=$("$uv_bin" python find --script "$script")
    args+=(--python "$script_python")
  fi
  run_owned "$ty_bin" "${args[@]}" -- "$script"
done <"$tmp_dir/python"

audit_args=(run --no-project test-support/audit_pep723_locks.py)
if ((offline == 1)); then
  audit_args+=(--offline)
fi
run_owned "$uv_bin" "${audit_args[@]}"
