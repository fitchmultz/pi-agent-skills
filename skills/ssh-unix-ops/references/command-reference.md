# Command Reference

This reference is optimized for agents and operators who need quick command selection without reading the full quickstart.

Run `python3 <skill-dir>/scripts/ssh-unix-ops.py <command> --help` for the full flag list, defaults, and examples for any command. Host commands take `--host <target>` and repeatable `--ssh-option <option>`; global `--verbose` goes before the subcommand.

## Exit codes

The helper uses this contract:

- `0` = success, including `diff`/`tree-diff` reporting no differences
- `1` = semantic difference from `diff` or `tree-diff`; `exec` passes the remote command's exit status through unchanged, including `1`
- `2` = usage or validation error, or refused unsafe operation (local or remote), such as an invalid mode, invalid `--context`, malformed replace spec shape, or symlink/special-file refusal
- `3` = operational failure after validation started, such as a checksum mismatch, missing local dependency, local/remote I/O error, remote tree manifest permission failures, or `download-tree` failing to enter the remote directory
- other non-zero = propagated command or SSH failure. `exec` is passthrough; SSH transport failure is commonly `255`. `upload-tree` and `download-tree` return `tar`'s own non-zero status on subsequent archive or read failures; SSH `255` takes precedence over a secondary failing `tar`.

Expected local and remote errors print a clean `error:` message rather than a traceback.

## File modes

Atomic writes (`write`, `upload`, `download`) create a new file with mode `0600` when `--mode` is omitted. Existing files preserve their current mode unless `--mode` is given. `--mode` accepts octal modes from `0000` through `7777`. `restore` has no `--mode`: a new destination inherits the backup file's mode, while an existing destination preserves its current mode.

## Command summary

| Command         | Use it for                                           | Mutates? | JSON? | Key flags and notes                                                                                                                                  |
| --------------- | ---------------------------------------------------- | -------: | ----: | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `doctor`        | Probe host facts, platform family, and prerequisites |       No |   Yes | `--json`; best first step per host/session                                                                                                           |
| `exec`          | Run remote commands/scripts safely                   |    Maybe |    No | `--cwd`, `--command`, `--shell bash` or `sh`; defaults to `bash -seu -o pipefail`                                                                    |
| `read`          | Read a remote text file                              |       No |    No | `--path`, `--encoding`, `--start-line`, `--max-lines`, `--follow-symlinks`                                                                           |
| `diff`          | Preview remote-vs-local text changes                 |       No |    No | `--remote-path`, `--local-path` or `--stdin`, `--context`; exit `1` means different                                                                  |
| `backup`        | Create rollback copy of remote file                  |      Yes |   Yes | `--path`, `--dest`, `--follow-symlinks`; rollback copy, not durable backup                                                                           |
| `write`         | Replace full remote file from stdin                  |      Yes |   Yes | `--path`, `--mode`, `--make-parents`, `--verify-sha256`; atomic temp-file + rename                                                                   |
| `replace`       | Apply exact text edits to remote file                |      Yes |   Yes | `--path`; JSON spec on stdin; fails on drift/overlap                                                                                                 |
| `restore`       | Restore remote file from rollback copy               |      Yes |   Yes | `--path`, `--from-backup`, `--make-parents`; new targets inherit backup mode; refuses symlink/special-file targets                                   |
| `upload`        | Send one local file to remote                        |      Yes |   Yes | `--local-path`, `--remote-path`, `--mode`, `--make-parents`, `--verify-sha256`, `--follow-symlinks`; atomic on remote side                           |
| `download`      | Fetch one remote file locally                        |      Yes |   Yes | `--remote-path`, `--local-path`, `--mode`, `--make-parents`, `--verify-sha256`, `--follow-symlinks`; atomic on local side, verifies before replacing |
| `sha256`        | Hash one local or remote file                        |       No |   Yes | `--local-path` or (`--host` with `--remote-path`), `--follow-symlinks`                                                                               |
| `upload-tree`   | Merge local tree into remote dir                     |      Yes |    No | `--local-path`, `--remote-path`; requires remote `bash` and `tar`; not atomic, not exact sync                                                        |
| `download-tree` | Extract remote tree into local dir                   |      Yes |    No | `--remote-path`, `--local-path`; requires remote `bash` and `tar`; not atomic, not exact sync                                                        |
| `tree-diff`     | Compare remote and local trees                       |       No |    No | `--remote-path`, `--local-path`, `--checksum`, `--context`; exit `1` means different                                                                 |

Use `rsync` instead of `upload-tree`/`download-tree` when exact deletion sync or large resumable transfers are needed.
