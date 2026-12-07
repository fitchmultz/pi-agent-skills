# SSH Friction Findings

Observed failure modes when operating Unix-like hosts over SSH, and how `scripts/ssh-unix-ops.py` avoids them:

1. **Login shell differences (`zsh` vs `bash`):** `ssh host 'echo *.txt'` fails under `zsh` (`no matches found`). Use `exec`, which forces `bash -seu -o pipefail` (or `exec --shell sh` when `bash` is absent).
2. **Double-quoted local expansion:** `ssh host "printf '%s\n' $HOME"` expands local `$HOME`. Pass scripts via `exec` stdin or pass paths as helper arguments.
3. **Single quotes in remote paths:** `single'quote.txt` breaks hand-quoted `ssh` strings. Use `read`, `write`, `replace`, `backup`, `restore`, `upload`, `download`, or `sha256`.
4. **Nested heredocs:** Embedding Python heredocs inside `ssh "..."` breaks on inner quotes. Use `exec` stdin scripts or helper file primitives.
5. **Silent pipeline failures:** `false | true` exits `0` without `pipefail`. `exec` enables `bash -seu -o pipefail` by default.
6. **Non-atomic redirection:** `cat > file` risks partial writes. `write`, `replace`, `upload`, and `download` flush/fsync a temporary file before atomic rename (`restore` atomically renames a temp copy without `fsync`; parent directories are not fsynced).
7. **`scp` path quoting:** Spaces/quotes in `scp local host:/path` collide with remote shell parsing. Use `upload`/`download` for single files; reserve `rsync` for large exact syncs.
8. **WSL2 `/mnt/c` (`9p`/`v9fs`) semantics:** `chmod 600` under `/mnt/c/...` can remain `777`. Check `doctor --json` (`platform.family == "wsl2"`), work under Linux-native `/home/...` when possible, and verify permissions explicitly.
9. **Hanging interactive prompts:** Password/passphrase/trust prompts stall automation. Helpers pass `BatchMode=yes` while keeping strict host-key verification.
10. **Symlink traps:** Read-style single-file commands refuse final-component symlinks unless `--follow-symlinks` is passed; single-file mutations refuse symlink/special-file targets (parent symlinks, concurrent writers, and `tar` tree transfers are not guarded—use trusted directories).
11. **Stdin theft inside remote scripts:** In `exec` or `ssh host 'bash -s' < script.sh`, commands like `pi -p` or nested `ssh` consume the remaining script lines unless redirected from `/dev/null` (`< /dev/null`).
