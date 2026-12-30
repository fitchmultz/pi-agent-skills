#!/usr/bin/env python3
"""File editing, transfer, backups, and comparison over SSH."""

from __future__ import annotations

import argparse
import datetime as dt
import difflib
import hashlib
import json
import os
import pathlib
import re
import stat
import sys
import tempfile
from contextlib import suppress

from ssh_unix_ops_remote import (
    REMOTE_BACKUP,
    REMOTE_READ,
    REMOTE_REPLACE,
    REMOTE_RESTORE,
    REMOTE_SHA256,
    REMOTE_SLURP,
    REMOTE_WRITE,
)
from ssh_unix_ops_transport import (
    VERSION,
    die,
    emit_completed_process,
    print_json,
    run_ssh_capture,
    shell_join,
)


def kind_from_mode(mode: int) -> str:
    if stat.S_ISREG(mode):
        return "regular file"
    if stat.S_ISDIR(mode):
        return "directory"
    if stat.S_ISLNK(mode):
        return "symlink"
    if stat.S_ISCHR(mode):
        return "character device"
    if stat.S_ISBLK(mode):
        return "block device"
    if stat.S_ISFIFO(mode):
        return "fifo"
    if stat.S_ISSOCK(mode):
        return "socket"
    return "special file"


def lstat_local_or_none(path: pathlib.Path) -> os.stat_result | None:
    try:
        return path.lstat()
    except FileNotFoundError:
        return None


def parse_mode_string(mode: str | None) -> str | None:
    if mode is None:
        return None
    try:
        value = int(mode, 8)
    except ValueError:
        die(f"invalid file mode: {mode!r}; expected octal like 0644")
    if not 0 <= value <= 0o7777:
        die(f"invalid file mode: {mode!r}; expected octal between 0000 and 7777")
    return mode


def ensure_local_existing_regular_file(
    path: pathlib.Path,
    *,
    action: str,
    follow_symlinks: bool = False,
    flag: str = "--follow-symlinks",
) -> None:
    st = lstat_local_or_none(path)
    if st is None:
        die(f"local path does not exist: {path}")
    kind = kind_from_mode(st.st_mode)
    if kind == "symlink":
        if not follow_symlinks:
            die(
                f"refusing to {action} local symlink path: {path}; pass {flag} to follow symlinks explicitly"
            )
        try:
            target_st = path.stat()
        except FileNotFoundError:
            die(f"local symlink is broken: {path}")
        target_kind = kind_from_mode(target_st.st_mode)
        if target_kind != "regular file":
            die(
                f"refusing to {action} local symlink whose target is not a regular file: {path} ({target_kind})"
            )
        return
    if kind != "regular file":
        die(f"refusing to {action} local non-regular path: {path} ({kind})")


def ensure_local_mutable_regular_file_target(
    path: pathlib.Path,
    *,
    action: str,
    make_parents: bool,
) -> int | None:
    if make_parents:
        path.parent.mkdir(parents=True, exist_ok=True)
    elif not path.parent.exists():
        die(f"parent directory does not exist: {path.parent}")

    st = lstat_local_or_none(path)
    if st is None:
        return None
    kind = kind_from_mode(st.st_mode)
    if kind != "regular file":
        die(f"refusing to {action} local non-regular target: {path} ({kind})")
    return stat.S_IMODE(st.st_mode)


def stage_local_file(
    path: pathlib.Path, data: bytes, *, make_parents: bool, mode: str | None
) -> str:
    target_mode = parse_mode_string(mode)
    existing_mode = ensure_local_mutable_regular_file_target(
        path, action="overwrite", make_parents=make_parents
    )
    resolved_mode = int(target_mode, 8) if target_mode is not None else existing_mode

    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent)
    )
    written = False
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        if resolved_mode is not None:
            os.chmod(tmp_name, resolved_mode)
        written = True
    finally:
        if not written and os.path.exists(tmp_name):
            with suppress(OSError):
                os.unlink(tmp_name)
    return tmp_name


def require_exactly_one_source(options: list[tuple[str, bool]]) -> None:
    chosen = [name for name, enabled in options if enabled]
    if len(chosen) != 1:
        die("choose exactly one of " + ", ".join(name for name, _ in options))


def read_local_bytes(path: pathlib.Path, *, follow_symlinks: bool = False) -> bytes:
    ensure_local_existing_regular_file(
        path, action="read", follow_symlinks=follow_symlinks
    )
    try:
        return path.read_bytes()
    except OSError as exc:
        die(f"failed to read local file {path}: {exc}", exit_code=3)


def read_local_text(
    path: pathlib.Path, *, encoding: str, follow_symlinks: bool = False
) -> str:
    ensure_local_existing_regular_file(
        path, action="read", follow_symlinks=follow_symlinks
    )
    try:
        with path.open("r", encoding=encoding, errors="replace", newline="") as fh:
            return fh.read()
    except OSError as exc:
        die(f"failed to read local text file {path}: {exc}", exit_code=3)


def sha256_bytes(data: bytes) -> str:
    h = hashlib.sha256()
    h.update(data)
    return h.hexdigest()


def sha256_path_local(path: pathlib.Path, *, follow_symlinks: bool = False) -> str:
    ensure_local_existing_regular_file(
        path, action="hash", follow_symlinks=follow_symlinks
    )
    try:
        h = hashlib.sha256()
        with path.open("rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError as exc:
        die(f"failed to hash local file {path}: {exc}", exit_code=3)


def remote_sha256(
    host: str,
    remote_path: str,
    ssh_options: list[str],
    *,
    follow_symlinks: bool = False,
    verbose: bool = False,
) -> str:
    remote_command = shell_join(
        ["python3", "-c", REMOTE_SHA256, remote_path, "1" if follow_symlinks else "0"]
    )
    completed = run_ssh_capture(
        host, remote_command, ssh_options, verbose=verbose, text=True
    )
    if completed.returncode != 0:
        emit_completed_process(completed, text=True)
        raise SystemExit(completed.returncode)
    return completed.stdout.strip()


def command_write(args: argparse.Namespace) -> int:
    parse_mode_string(args.mode)
    data = sys.stdin.buffer.read()
    remote_command = shell_join(
        [
            "python3",
            "-c",
            REMOTE_WRITE,
            args.path,
            "1" if args.make_parents else "0",
            args.mode or "-",
        ]
    )
    completed = run_ssh_capture(
        args.host,
        remote_command,
        args.ssh_option,
        stdin_bytes=data,
        verbose=args.verbose,
    )
    if completed.returncode != 0:
        emit_completed_process(completed, text=False)
        return completed.returncode

    remote_hash: str | None = None
    if args.verify_sha256:
        local_hash = sha256_bytes(data)
        remote_hash = remote_sha256(
            args.host, args.path, args.ssh_option, verbose=args.verbose
        )
        if local_hash != remote_hash:
            sys.stderr.write(
                f"sha256 mismatch after write: local={local_hash} remote={remote_hash}\n"
            )
            return 3

    if args.json:
        print_json(
            {
                "bytesWritten": len(data),
                "command": "write",
                "host": args.host,
                "path": args.path,
                "sha256": remote_hash,
                "status": "ok",
                "verified": args.verify_sha256,
                "version": VERSION,
            }
        )
    else:
        emit_completed_process(completed, text=False)
        if remote_hash is not None:
            sys.stderr.write(f"sha256={remote_hash}\n")
    return 0


def command_replace(args: argparse.Namespace) -> int:
    spec_bytes = sys.stdin.buffer.read()
    if not spec_bytes.strip():
        die("replace requires a JSON spec on stdin")
    try:
        spec = json.loads(spec_bytes)
    except json.JSONDecodeError as exc:
        die(
            f"replace spec is not valid JSON: {exc.msg} at line {exc.lineno} column {exc.colno}"
        )
    edits_requested = 0
    if isinstance(spec, dict) and isinstance(spec.get("edits"), list):
        edits_requested = len(spec["edits"])

    remote_command = shell_join(["python3", "-c", REMOTE_REPLACE, args.path])
    completed = run_ssh_capture(
        args.host,
        remote_command,
        args.ssh_option,
        stdin_bytes=spec_bytes,
        verbose=args.verbose,
        text=True,
    )
    if completed.returncode != 0:
        emit_completed_process(completed, text=True)
        return completed.returncode
    if args.json:
        print_json(
            {
                "command": "replace",
                "editsRequested": edits_requested,
                "host": args.host,
                "path": args.path,
                "status": "ok",
                "version": VERSION,
            }
        )
    else:
        emit_completed_process(completed, text=True)
    return 0


def command_upload(args: argparse.Namespace) -> int:
    parse_mode_string(args.mode)
    local_path = pathlib.Path(args.local_path)
    data = read_local_bytes(local_path, follow_symlinks=args.follow_symlinks)
    remote_command = shell_join(
        [
            "python3",
            "-c",
            REMOTE_WRITE,
            args.remote_path,
            "1" if args.make_parents else "0",
            args.mode or "-",
        ]
    )
    completed = run_ssh_capture(
        args.host,
        remote_command,
        args.ssh_option,
        stdin_bytes=data,
        verbose=args.verbose,
    )
    if completed.returncode != 0:
        emit_completed_process(completed, text=False)
        return completed.returncode

    remote_hash: str | None = None
    if args.verify_sha256:
        local_hash = sha256_bytes(data)
        remote_hash = remote_sha256(
            args.host, args.remote_path, args.ssh_option, verbose=args.verbose
        )
        if local_hash != remote_hash:
            sys.stderr.write(
                f"sha256 mismatch after upload: local={local_hash} remote={remote_hash}\n"
            )
            return 3

    if args.json:
        print_json(
            {
                "bytesUploaded": len(data),
                "command": "upload",
                "host": args.host,
                "localPath": str(local_path),
                "remotePath": args.remote_path,
                "sha256": remote_hash,
                "status": "ok",
                "verified": args.verify_sha256,
                "version": VERSION,
            }
        )
    else:
        emit_completed_process(completed, text=False)
        if remote_hash is not None:
            sys.stderr.write(f"sha256={remote_hash}\n")
    return 0


def command_download(args: argparse.Namespace) -> int:
    parse_mode_string(args.mode)
    remote_command = shell_join(
        [
            "python3",
            "-c",
            REMOTE_SLURP,
            args.remote_path,
            "1" if args.follow_symlinks else "0",
        ]
    )
    completed = run_ssh_capture(
        args.host, remote_command, args.ssh_option, verbose=args.verbose
    )
    if completed.returncode != 0:
        emit_completed_process(completed, text=False)
        return completed.returncode

    local_path = pathlib.Path(args.local_path)
    remote_hash: str | None = None
    tmp_name: str | None = None
    try:
        tmp_name = stage_local_file(
            local_path,
            completed.stdout,
            make_parents=args.make_parents,
            mode=args.mode,
        )
        if args.verify_sha256:
            local_hash = sha256_bytes(completed.stdout)
            remote_hash = remote_sha256(
                args.host,
                args.remote_path,
                args.ssh_option,
                follow_symlinks=args.follow_symlinks,
                verbose=args.verbose,
            )
            if local_hash != remote_hash:
                sys.stderr.write(
                    f"sha256 mismatch after download: local={local_hash} remote={remote_hash}\n"
                )
                return 3
        os.replace(tmp_name, local_path)
        tmp_name = None
    finally:
        if tmp_name is not None and os.path.exists(tmp_name):
            with suppress(OSError):
                os.unlink(tmp_name)

    if args.json:
        print_json(
            {
                "bytesDownloaded": len(completed.stdout),
                "command": "download",
                "host": args.host,
                "localPath": str(local_path),
                "remotePath": args.remote_path,
                "sha256": remote_hash,
                "status": "ok",
                "verified": args.verify_sha256,
                "version": VERSION,
            }
        )
    else:
        sys.stderr.write(f"downloaded {len(completed.stdout)} bytes to {local_path}\n")
        if remote_hash is not None:
            sys.stderr.write(f"sha256={remote_hash}\n")
    return 0


def command_backup(args: argparse.Namespace) -> int:
    dest = (
        args.dest
        or f"{args.path}.{dt.datetime.now(dt.UTC).strftime('%Y%m%dT%H%M%S.%fZ')}.bak"
    )
    remote_command = shell_join(
        [
            "python3",
            "-c",
            REMOTE_BACKUP,
            args.path,
            dest,
            "1" if args.follow_symlinks else "0",
        ]
    )
    completed = run_ssh_capture(
        args.host, remote_command, args.ssh_option, verbose=args.verbose, text=True
    )
    if completed.returncode != 0:
        emit_completed_process(completed, text=True)
        return completed.returncode
    backup_path = completed.stdout.strip()
    if args.json:
        print_json(
            {
                "backupPath": backup_path,
                "command": "backup",
                "followSymlinks": args.follow_symlinks,
                "host": args.host,
                "sourcePath": args.path,
                "status": "ok",
                "version": VERSION,
            }
        )
    else:
        sys.stdout.write(completed.stdout)
    return 0


def command_restore(args: argparse.Namespace) -> int:
    remote_command = shell_join(
        [
            "python3",
            "-c",
            REMOTE_RESTORE,
            args.path,
            args.from_backup,
            "1" if args.make_parents else "0",
        ]
    )
    completed = run_ssh_capture(
        args.host, remote_command, args.ssh_option, verbose=args.verbose, text=True
    )
    if completed.returncode != 0:
        emit_completed_process(completed, text=True)
        return completed.returncode
    restored_path = completed.stdout.strip()
    if args.json:
        print_json(
            {
                "command": "restore",
                "fromBackup": args.from_backup,
                "host": args.host,
                "path": restored_path,
                "status": "ok",
                "version": VERSION,
            }
        )
    else:
        sys.stdout.write(completed.stdout)
    return 0


def write_unified_diff(
    from_lines: list[str],
    to_lines: list[str],
    *,
    fromfile: str,
    tofile: str,
    context: int,
) -> None:
    diff = difflib.unified_diff(
        from_lines, to_lines, fromfile=fromfile, tofile=tofile, n=context
    )
    for line in diff:
        if line.endswith("\n"):
            sys.stdout.write(line)
        else:
            sys.stdout.write(line + "\n\\ No newline at end of file\n")


def split_diff_lines(text: str) -> list[str]:
    return [match.group(0) for match in re.finditer(r"[^\n]*\n|[^\n]+", text)]


def command_diff(args: argparse.Namespace) -> int:
    require_exactly_one_source(
        [("--local-path", args.local_path is not None), ("--stdin", args.stdin)]
    )
    if args.context < 0:
        die("--context must be >= 0")
    remote_command = shell_join(
        [
            "python3",
            "-c",
            REMOTE_READ,
            args.remote_path,
            args.encoding,
            "1",
            "-1",
            "1" if args.follow_symlinks else "0",
        ]
    )
    completed = run_ssh_capture(
        args.host, remote_command, args.ssh_option, verbose=args.verbose, text=True
    )
    if completed.returncode != 0:
        emit_completed_process(completed, text=True)
        return completed.returncode
    remote_text = completed.stdout

    if args.local_path is not None:
        local_label = args.local_path
        local_text = read_local_text(
            pathlib.Path(args.local_path),
            encoding=args.encoding,
            follow_symlinks=args.follow_symlinks,
        )
    else:
        local_label = args.stdin_label
        local_text = sys.stdin.buffer.read().decode(args.encoding, errors="replace")

    remote_lines = split_diff_lines(remote_text)
    local_lines = split_diff_lines(local_text)
    if remote_lines == local_lines:
        return 0
    write_unified_diff(
        remote_lines,
        local_lines,
        fromfile=args.remote_path,
        tofile=local_label,
        context=args.context,
    )
    return 1


def command_sha256(args: argparse.Namespace) -> int:
    require_exactly_one_source(
        [
            ("--local-path", args.local_path is not None),
            ("--remote-path", args.remote_path is not None),
        ]
    )
    if args.local_path is not None:
        local_path = pathlib.Path(args.local_path)
        digest = sha256_path_local(local_path, follow_symlinks=args.follow_symlinks)
        if args.json:
            print_json(
                {
                    "command": "sha256",
                    "path": str(local_path),
                    "scope": "local",
                    "sha256": digest,
                    "version": VERSION,
                }
            )
        else:
            sys.stdout.write(f"{digest}  {local_path}\n")
        return 0
    if not args.host:
        die("--host is required when using --remote-path")
    digest = remote_sha256(
        args.host,
        args.remote_path,
        args.ssh_option,
        follow_symlinks=args.follow_symlinks,
        verbose=args.verbose,
    )
    if args.json:
        print_json(
            {
                "command": "sha256",
                "host": args.host,
                "path": args.remote_path,
                "scope": "remote",
                "sha256": digest,
                "version": VERSION,
            }
        )
    else:
        sys.stdout.write(f"{digest}  {args.remote_path}\n")
    return 0
