#!/usr/bin/env python3
"""Directory tree transfers and comparison over SSH."""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import stat

from ssh_unix_ops_files import sha256_path_local, write_unified_diff
from ssh_unix_ops_remote import REMOTE_TREE_MANIFEST
from ssh_unix_ops_transport import (
    build_ssh_argv,
    die,
    emit_completed_process,
    run_ssh_capture,
    shell_join,
    stream_pipe,
)


def local_manifest_lines(root: pathlib.Path, *, include_sha256: bool) -> list[str]:
    if not root.exists() and not root.is_symlink():
        die(f"path does not exist: {root}")

    entries: list[str] = []

    def emit(entry: dict[str, object]) -> None:
        entries.append(json.dumps(entry, ensure_ascii=True, sort_keys=True) + "\n")

    def walk(path: pathlib.Path, rel: str) -> None:
        st = path.lstat()
        mode = format(stat.S_IMODE(st.st_mode), "04o")
        if stat.S_ISLNK(st.st_mode):
            emit(
                {
                    "mode": mode,
                    "path": rel,
                    "target": os.readlink(path),
                    "type": "symlink",
                }
            )
            return
        if stat.S_ISREG(st.st_mode):
            entry: dict[str, object] = {
                "mode": mode,
                "path": rel,
                "size": st.st_size,
                "type": "file",
            }
            if include_sha256:
                entry["sha256"] = sha256_path_local(path, follow_symlinks=False)
            emit(entry)
            return
        if stat.S_ISDIR(st.st_mode):
            if rel != ".":
                emit({"mode": mode, "path": rel, "type": "dir"})
            children = sorted(path.iterdir(), key=lambda item: item.name)
            for child in children:
                child_rel = child.name if rel == "." else f"{rel}/{child.name}"
                walk(child, child_rel)
            return
        emit({"mode": mode, "path": rel, "type": "other"})

    walk(root, ".")
    return entries


def remote_manifest_lines(
    host: str,
    remote_path: str,
    ssh_options: list[str],
    *,
    include_sha256: bool,
    verbose: bool = False,
) -> list[str]:
    remote_command = shell_join(
        [
            "python3",
            "-c",
            REMOTE_TREE_MANIFEST,
            remote_path,
            "1" if include_sha256 else "0",
        ]
    )
    completed = run_ssh_capture(
        host, remote_command, ssh_options, verbose=verbose, text=True
    )
    if completed.returncode != 0:
        emit_completed_process(completed, text=True)
        raise SystemExit(completed.returncode)
    return completed.stdout.splitlines(keepends=True)


def command_upload_tree(args: argparse.Namespace) -> int:
    local_path = pathlib.Path(args.local_path)
    if not local_path.exists():
        die(f"local directory does not exist: {local_path}")
    if not local_path.is_dir():
        die(f"expected a local directory, got: {local_path}")
    producer = ["tar", "--no-xattrs", "-C", str(local_path), "-cf", "-", "."]
    producer_env = os.environ.copy()
    producer_env.setdefault("COPYFILE_DISABLE", "1")
    remote_script = (
        'set -euo pipefail; mkdir -p -- "$1"; tar --no-same-owner -C "$1" -xf -'
    )
    consumer = build_ssh_argv(
        args.host,
        shell_join(["bash", "-c", remote_script, "bash", args.remote_path]),
        args.ssh_option,
    )
    return stream_pipe(
        producer, consumer, verbose=args.verbose, producer_env=producer_env
    )


def command_download_tree(args: argparse.Namespace) -> int:
    local_path = pathlib.Path(args.local_path)
    if local_path.exists() and not local_path.is_dir():
        die(f"expected a local directory destination, got a file: {local_path}")
    local_path.mkdir(parents=True, exist_ok=True)
    remote_script = (
        'set -euo pipefail; unset CDPATH; cd -P -- "$1" || exit 3; exec tar -cf - .'
    )
    producer = build_ssh_argv(
        args.host,
        shell_join(["bash", "-c", remote_script, "bash", args.remote_path]),
        args.ssh_option,
    )
    consumer = ["tar", "--no-same-owner", "-C", str(local_path), "-xf", "-"]
    consumer_env = os.environ.copy()
    consumer_env.setdefault("COPYFILE_DISABLE", "1")
    return stream_pipe(
        producer, consumer, verbose=args.verbose, consumer_env=consumer_env
    )


def command_tree_diff(args: argparse.Namespace) -> int:
    if args.context < 0:
        die("--context must be >= 0")
    remote_lines = remote_manifest_lines(
        args.host,
        args.remote_path,
        args.ssh_option,
        include_sha256=args.checksum,
        verbose=args.verbose,
    )
    local_lines = local_manifest_lines(
        pathlib.Path(args.local_path), include_sha256=args.checksum
    )
    if remote_lines == local_lines:
        return 0
    write_unified_diff(
        remote_lines,
        local_lines,
        fromfile=args.remote_path,
        tofile=args.local_path,
        context=args.context,
    )
    return 1
