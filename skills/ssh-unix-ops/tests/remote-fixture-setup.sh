#!/bin/sh
set -eu

target="${target:?missing target}"
precreated="${precreated:?missing precreated}"

if [ "$precreated" -eq 0 ]; then
  mkdir -p "$(dirname "$target")"
  if ! mkdir "$target" 2>/dev/null; then
    if [ ! -d "$target" ]; then
      exit 1
    fi
    target="$(mktemp -d "$target/run.XXXXXX")"
  fi
elif [ ! -d "$target" ]; then
  exit 1
fi
printf 'workdir=%s\n' "$target"
printf 'PORT=3000\nLOG_LEVEL=info\n' > "$target/config.env"
printf 'remote-real\n' > "$target/real.txt"
rm -f -- "$target/real-link.txt" "$target/pipe.fifo" "$target/payload-link.bin"
ln -s "real.txt" "$target/real-link.txt"
mkfifo "$target/pipe.fifo"
