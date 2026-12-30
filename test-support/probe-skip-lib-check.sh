#!/bin/sh
command -v node >/dev/null 2>&1 || exit 2
tsc=./node_modules/@typescript/native/bin/tsc
[ -x "$tsc" ] || exit 2
[ "$#" -eq 1 ] && [ -f "$1" ] && [ -r "$1" ] || exit 2

status=0
diagnostics=$(node "$tsc" --noEmit -p "$1" --skipLibCheck false 2>&1) || status=$?
case "$status" in
  0) exit 0 ;;
  1|2) ;;
  *) exit 2 ;;
esac

# Only compiler diagnostics from upstream declarations justify the waiver.
if printf '%s\n' "$diagnostics" | grep -Eq '^node_modules/.*: error TS[0-9]+:'; then
  exit 1
fi
printf '%s\n' "$diagnostics" >&2
exit 2
