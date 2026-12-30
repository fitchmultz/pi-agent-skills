#!/bin/sh
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd) || exit 2
cd -- "$script_dir/.." || exit 2

command -v uv >/dev/null 2>&1 || exit 2
command -v node >/dev/null 2>&1 || exit 2

tmp_dir=
cleanup() {
  trap - EXIT INT TERM
  if [ -n "$tmp_dir" ]; then
    rm -rf -- "$tmp_dir" || exit 2
  fi
}
trap cleanup EXIT
trap 'cleanup; exit 2' INT TERM

tmp_dir=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/pi-skills-audit.XXXXXX") || exit 2
uv export --locked --script skills/dogfood/scripts/analyze-video.py \
  --format pylock.toml --output-file "$tmp_dir/pylock.toml" >/dev/null || exit 2

status=0
uv tool run --from pip-audit==2.10.1 pip-audit --strict --locked -f json --aliases on "$tmp_dir" \
  >"$tmp_dir/audit.json" || status=$?
case "$status" in
  0|1) ;;
  *) exit 2 ;;
esac

# pip-audit uses status 1 for both findings and operational errors.
finding=$(node --input-type=commonjs -e '
  const { dependencies } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (!Array.isArray(dependencies)) throw new Error("Expected pip-audit dependencies");
  const vulns = dependencies.flatMap(({ vulns }) => {
    if (!Array.isArray(vulns)) throw new Error("Expected pip-audit vulnerabilities");
    return vulns;
  });
  for (const { id, aliases } of vulns) {
    if (typeof id !== "string" || (aliases !== undefined && !Array.isArray(aliases))) {
      throw new Error("Invalid pip-audit vulnerability");
    }
  }
  const cve = "CVE-2026-137940";
  const found = vulns.some(({ id, aliases }) => id === cve || aliases?.includes(cve));
  process.stdout.write(found ? "present" : "absent");
' "$tmp_dir/audit.json") || exit 2
cleanup
case "$finding" in
  present) exit "$status" ;;
  absent) exit 0 ;;
  *) exit 2 ;;
esac
