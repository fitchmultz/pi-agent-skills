#!/usr/bin/env bash
set -euo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd -- "$script_dir/.." || exit 1
source test-support/lint-common.sh

ensure_shellcheck
git ls-files -z --cached --others --exclude-standard -- '*.sh' >"$tmp_dir/scripts"
scripts=()
while IFS= read -r -d '' file; do
  if [[ -f $file ]]; then
    scripts+=("$file")
  fi
done <"$tmp_dir/scripts"
if [[ -z ${scripts[*]:-} ]]; then
  echo 'No shell scripts found.' >&2
  exit 1
fi
run_owned "$shellcheck_bin" -x -- "${scripts[@]}"
