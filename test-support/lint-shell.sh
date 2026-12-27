#!/usr/bin/env bash
set -euo pipefail

# The Ubuntu runner's ShellCheck predates SC2337. Use the upstream release in CI.
checker=shellcheck
if [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == Linux && ${RUNNER_ARCH:-} == X64 ]]; then
  archive="$RUNNER_TEMP/shellcheck.tar.xz"
  curl -fsSL --retry 3 https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.x86_64.tar.xz -o "$archive"
  echo "28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754  $archive" | sha256sum --check
  tar -xf "$archive" -C "$RUNNER_TEMP"
  checker="$RUNNER_TEMP/shellcheck-v0.12.0/shellcheck"
fi

if ! "$checker" --version | awk -F '[ .]' '$1 == "version:" { ok = $2+0 > 0 || $3+0 >= 12 } END { exit !ok }'; then
  echo 'Install ShellCheck 0.12.0 or newer to check for pipefail races (SC2337).' >&2
  exit 1
fi

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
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
"$checker" -- "${scripts[@]}"
