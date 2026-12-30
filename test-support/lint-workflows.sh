#!/usr/bin/env bash
set -euo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd -- "$script_dir/.." || exit 1
source test-support/lint-common.sh

actionlint_current() {
  local version
  version=$("$1" -version | awk 'NR == 1 { print $1 }') &&
    version_at_least "$version" 1 7 12
}

ensure_shellcheck
actionlint_bin=$(command -v actionlint || true)
if [[ -z "$actionlint_bin" ]] || ! actionlint_current "$actionlint_bin"; then
  if [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == Linux ]]; then
    case "${RUNNER_ARCH:-$(uname -m)}" in
      X64 | x64 | x86_64)
        arch=amd64
        sha=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
        ;;
      ARM64 | arm64 | aarch64)
        arch=arm64
        sha=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6
        ;;
      *) arch="" ;;
    esac
    if [[ -n "$arch" ]]; then
      archive="$tmp_dir/actionlint.tar.gz"
      run_owned curl -fsSL --retry 3 \
        "https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_${arch}.tar.gz" \
        -o "$archive"
      echo "${sha}  ${archive}" | sha256sum --check
      run_owned tar -xzf "$archive" -C "$tmp_dir"
      actionlint_bin="$tmp_dir/actionlint"
    fi
  fi
  if [[ -z "$actionlint_bin" ]] || ! actionlint_current "$actionlint_bin"; then
    echo 'Install actionlint 1.7.12 or newer to validate GitHub Actions workflows.' >&2
    exit 1
  fi
fi

git ls-files -z --cached --others --exclude-standard -- '.github/workflows/*.yml' '.github/workflows/*.yaml' >"$tmp_dir/workflows"
workflows=()
while IFS= read -r -d '' file; do
  if [[ -f $file ]]; then
    workflows+=("$file")
  fi
done <"$tmp_dir/workflows"
if [[ -z ${workflows[*]:-} ]]; then
  echo 'No GitHub Actions workflow files found.' >&2
  exit 1
fi
run_owned "$actionlint_bin" -shellcheck "$shellcheck_bin" "${workflows[@]}"
run_owned node test-support/check-workflow-pins.mjs "${workflows[@]}"
