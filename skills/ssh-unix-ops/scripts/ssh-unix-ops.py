#!/usr/bin/env python3
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
from __future__ import annotations

import argparse
import os
import signal
import sys
from pathlib import Path
from textwrap import dedent
from types import FrameType
from typing import NoReturn, TypedDict

# runpy.run_path does not add the script directory to the import path.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from ssh_unix_ops_files import (
    command_backup,
    command_diff,
    command_download,
    command_replace,
    command_restore,
    command_sha256,
    command_upload,
    command_write,
)
from ssh_unix_ops_remote import DOCTOR_SCRIPT, REMOTE_READ
from ssh_unix_ops_transport import (
    VERSION,
    die,
    emit_completed_process,
    is_noninteractive_ssh,
    merged_ssh_options,
    print_json,
    remote_bash_stdin_command,
    run_ssh,
    run_ssh_capture,
    shell_join,
)
from ssh_unix_ops_trees import (
    command_download_tree,
    command_tree_diff,
    command_upload_tree,
)

HELP_EPILOG = dedent(
    """
    Quick examples:
      python3 <skill-dir>/scripts/ssh-unix-ops.py doctor --host user@example-host
      python3 <skill-dir>/scripts/ssh-unix-ops.py read --host user@example-host --path /srv/app/app.conf
      python3 <skill-dir>/scripts/ssh-unix-ops.py upload --host user@example-host --local-path ./app.conf --remote-path /tmp/app.conf --verify-sha256
      cat new.conf | python3 <skill-dir>/scripts/ssh-unix-ops.py diff --host user@example-host --remote-path /srv/app/app.conf --stdin
      python3 <skill-dir>/scripts/ssh-unix-ops.py backup --host user@example-host --path /srv/app/app.conf

    Exit codes:
      0 success; 1 semantic difference (diff/tree-diff) or remote exec exit status;
      2 usage or safety refusal (local or remote); 3 local operational failure or checksum mismatch.
      SSH and remote-command failures propagate.
    """
).strip()


class RemotePlatform(TypedDict):
    family: str
    isUnixLike: bool
    isWsl: bool
    notes: list[str]


class FriendlyArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        self.print_usage(sys.stderr)
        hint = f"Hint: run '{self.prog} --help'"
        if self._subparsers is not None:
            hint += f" or '{self.prog} <subcommand> --help'"
        self.exit(
            2,
            f"{self.prog}: error: {message}\n{hint}.\n",
        )


def parse_key_value_lines(text: str) -> dict[str, str]:
    parsed: dict[str, str] = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or "=" not in line:
            continue
        key, value = line.split("=", 1)
        parsed[key] = value
    return parsed


def classify_remote_platform(facts: dict[str, str]) -> RemotePlatform:
    uname = facts.get("uname", "").lower()
    has_wsl_markers = (
        facts.get("wslpath", "missing") != "missing" or "mnt_c_mount" in facts
    )
    notes: list[str] = []
    if "darwin" in uname:
        family = "macos"
        notes.append(
            "macOS remote: avoid Linux-only commands; use POSIX/bsd-compatible flags unless probed."
        )
    elif "linux" in uname:
        family = "wsl2" if has_wsl_markers or "microsoft" in uname else "linux"
        if family == "wsl2":
            notes.append(
                "WSL2 remote: prefer Linux-native paths such as /home/... over /mnt/c for active work."
            )
    elif any(name in uname for name in ("freebsd", "openbsd", "netbsd")):
        family = "bsd"
        notes.append("BSD remote: avoid GNU/Linux-only flags unless probed.")
    else:
        family = "unknown"
        notes.append(
            "Unknown remote OS family: probe command flags before assuming Linux or macOS behavior."
        )

    return {
        "family": family,
        "isUnixLike": family in {"linux", "macos", "wsl2", "bsd"},
        "isWsl": family == "wsl2",
        "notes": notes,
    }


def command_exec(args: argparse.Namespace) -> int:
    if args.command is not None:
        body = args.command.encode("utf-8")
    else:
        body = sys.stdin.buffer.read()
    if not body.strip():
        die("exec requires --command or a script on stdin")

    script = b""
    extra_args: list[str] = []
    if args.cwd:
        script += b'cd -- "$1"\nshift\n'
        extra_args.append(args.cwd)
    script += body
    if not script.endswith(b"\n"):
        script += b"\n"

    if args.shell == "bash":
        remote_command = remote_bash_stdin_command(extra_args)
    else:
        parts = ["sh", "-seu"]
        if extra_args:
            parts.append("--")
            parts.extend(extra_args)
        remote_command = shell_join(parts)
    return run_ssh(
        args.host,
        remote_command,
        args.ssh_option,
        stdin_bytes=script,
        verbose=args.verbose,
    )


def command_doctor(args: argparse.Namespace) -> int:
    remote_command = shell_join(["sh", "-seu"])
    completed = run_ssh_capture(
        args.host,
        remote_command,
        args.ssh_option,
        stdin_bytes=DOCTOR_SCRIPT.encode("utf-8"),
        verbose=args.verbose,
        text=True,
    )
    if completed.returncode != 0:
        emit_completed_process(completed, text=True)
        return completed.returncode
    facts = parse_key_value_lines(completed.stdout)
    platform = classify_remote_platform(facts)
    if args.json:
        print_json(
            {
                "command": "doctor",
                "host": args.host,
                "facts": facts,
                "noninteractive": is_noninteractive_ssh(args.ssh_option),
                "platform": platform,
                "sshOptions": merged_ssh_options(args.ssh_option),
                "version": VERSION,
            }
        )
    else:
        sys.stdout.write(completed.stdout)
        print(f"ssh_unix_ops_platform={platform['family']}")
        print(f"ssh_unix_ops_unix_like={str(platform['isUnixLike']).lower()}")
        for note in platform["notes"]:
            print(f"ssh_unix_ops_note={note}")
    return 0


def command_read(args: argparse.Namespace) -> int:
    remote_command = shell_join(
        [
            "python3",
            "-c",
            REMOTE_READ,
            args.path,
            args.encoding,
            str(args.start_line),
            str(args.max_lines),
            "1" if args.follow_symlinks else "0",
        ]
    )
    return run_ssh(args.host, remote_command, args.ssh_option, verbose=args.verbose)


def build_parser() -> argparse.ArgumentParser:
    parser = FriendlyArgumentParser(
        description="Safe SSH helper for remote Unix-like command execution, file transfer, backup, diffing, and exact edits.",
        epilog=HELP_EPILOG,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="print resolved local ssh/tar commands to stderr",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {VERSION}")
    subparsers = parser.add_subparsers(
        dest="subcommand", required=True, metavar="command"
    )

    def add_common(subparser: argparse.ArgumentParser) -> None:
        subparser.add_argument(
            "--host", required=True, help="SSH target, e.g. user@example-host"
        )
        subparser.add_argument(
            "--ssh-option",
            action="append",
            default=[],
            help="repeatable ssh -o option, e.g. ProxyJump=bastion or StrictHostKeyChecking=yes",
        )

    doctor = subparsers.add_parser(
        "doctor",
        help="probe the remote host and report shell/tool prerequisites",
        description="Check remote user, shell, OS, and availability of bash, python3, tar, rsync, and WSL-related tooling. SSH runs noninteractively by default via BatchMode=yes.",
    )
    add_common(doctor)
    doctor.add_argument(
        "--json", action="store_true", help="emit machine-readable JSON"
    )
    doctor.set_defaults(func=command_doctor)

    exec_parser = subparsers.add_parser(
        "exec",
        help="run a remote script safely via stdin",
        description="Run commands on the remote host using bash -seu -o pipefail by default, avoiding fragile quoted ssh command strings. SSH runs noninteractively by default via BatchMode=yes.",
    )
    add_common(exec_parser)
    exec_parser.add_argument(
        "--cwd", help="remote working directory to cd into before running the script"
    )
    exec_parser.add_argument(
        "--command",
        help="single command string to run instead of reading the script from stdin",
    )
    exec_parser.add_argument(
        "--shell",
        choices=["bash", "sh"],
        default="bash",
        help="remote shell to force; bash is recommended because it enables pipefail; sh mode still keeps set -u",
    )
    exec_parser.set_defaults(func=command_exec)

    read_parser = subparsers.add_parser(
        "read",
        help="read a remote text file safely",
        description="Read a remote text file without hand-quoting its path, with optional line slicing. Symlinks and special files are refused unless --follow-symlinks is set.",
    )
    add_common(read_parser)
    read_parser.add_argument("--path", required=True, help="remote file path")
    read_parser.add_argument(
        "--encoding", default="utf-8", help="text encoding to use on the remote host"
    )
    read_parser.add_argument(
        "--start-line", type=int, default=1, help="1-indexed starting line number"
    )
    read_parser.add_argument(
        "--max-lines",
        type=int,
        default=-1,
        help="maximum number of lines to print; -1 prints through EOF",
    )
    read_parser.add_argument(
        "--follow-symlinks",
        action="store_true",
        help="follow remote symlink sources explicitly",
    )
    read_parser.set_defaults(func=command_read)

    write_parser = subparsers.add_parser(
        "write",
        help="atomically overwrite a remote file from stdin",
        description="Write stdin to a remote file via a temp file + rename workflow. Use this when you are replacing the full file content. Existing symlink and special-file targets are refused.",
    )
    add_common(write_parser)
    write_parser.add_argument("--path", required=True, help="remote file path")
    write_parser.add_argument(
        "--make-parents",
        action="store_true",
        help="create parent directories when missing",
    )
    write_parser.add_argument(
        "--mode",
        help="octal file mode, e.g. 0644; preserves existing mode, new files default to 0600",
    )
    write_parser.add_argument(
        "--verify-sha256",
        action="store_true",
        help="hash local stdin bytes and remote file after write",
    )
    write_parser.add_argument(
        "--json", action="store_true", help="emit machine-readable JSON"
    )
    write_parser.set_defaults(func=command_write)

    replace_parser = subparsers.add_parser(
        "replace",
        help="apply exact text edits to an existing remote file",
        description="Apply exact-match text replacements against the original remote file. The command fails if match counts drift or edits overlap. Symlink and special-file targets are refused.",
    )
    add_common(replace_parser)
    replace_parser.add_argument("--path", required=True, help="remote file path")
    replace_parser.add_argument(
        "--json", action="store_true", help="emit machine-readable JSON"
    )
    replace_parser.set_defaults(func=command_replace)

    upload_parser = subparsers.add_parser(
        "upload",
        help="upload one local file atomically to the remote host",
        description="Copy a local file to a remote destination using an atomic temp-file write on the remote side. Local symlink sources are refused unless --follow-symlinks is set; remote symlink targets are always refused.",
    )
    add_common(upload_parser)
    upload_parser.add_argument(
        "--local-path", required=True, help="local file to upload"
    )
    upload_parser.add_argument(
        "--remote-path", required=True, help="destination path on the remote host"
    )
    upload_parser.add_argument(
        "--make-parents",
        action="store_true",
        help="create remote parent directories when missing",
    )
    upload_parser.add_argument(
        "--mode",
        help="remote octal file mode, e.g. 0644; preserves existing mode, new files default to 0600",
    )
    upload_parser.add_argument(
        "--verify-sha256",
        action="store_true",
        help="verify remote file checksum after upload",
    )
    upload_parser.add_argument(
        "--follow-symlinks",
        action="store_true",
        help="follow local symlink sources explicitly",
    )
    upload_parser.add_argument(
        "--json", action="store_true", help="emit machine-readable JSON"
    )
    upload_parser.set_defaults(func=command_upload)

    download_parser = subparsers.add_parser(
        "download",
        help="download one remote file atomically to the local machine",
        description="Copy a remote file to a local destination using an atomic temp-file write on the local side. Remote symlink sources are refused unless --follow-symlinks is set; local symlink targets are always refused.",
    )
    add_common(download_parser)
    download_parser.add_argument(
        "--remote-path", required=True, help="source path on the remote host"
    )
    download_parser.add_argument(
        "--local-path", required=True, help="destination local path"
    )
    download_parser.add_argument(
        "--make-parents",
        action="store_true",
        help="create local parent directories when missing",
    )
    download_parser.add_argument(
        "--mode",
        help="local octal file mode, e.g. 0644; preserves existing mode, new files default to 0600",
    )
    download_parser.add_argument(
        "--verify-sha256",
        action="store_true",
        help="verify local bytes against remote checksum",
    )
    download_parser.add_argument(
        "--follow-symlinks",
        action="store_true",
        help="follow remote symlink sources explicitly",
    )
    download_parser.add_argument(
        "--json", action="store_true", help="emit machine-readable JSON"
    )
    download_parser.set_defaults(func=command_download)

    sha_parser = subparsers.add_parser(
        "sha256",
        help="compute sha256 for one local or remote file",
        description="Hash either a local file or a remote file. Symlink sources are refused unless --follow-symlinks is set.",
    )
    sha_parser.add_argument("--host", help="SSH target when hashing a remote file")
    sha_parser.add_argument(
        "--ssh-option",
        action="append",
        default=[],
        help="repeatable ssh -o option, e.g. ProxyJump=bastion or StrictHostKeyChecking=yes",
    )
    sha_parser.add_argument("--remote-path", help="remote file path")
    sha_parser.add_argument("--local-path", help="local file path")
    sha_parser.add_argument(
        "--follow-symlinks",
        action="store_true",
        help="follow symlink sources explicitly",
    )
    sha_parser.add_argument(
        "--json", action="store_true", help="emit machine-readable JSON"
    )
    sha_parser.set_defaults(func=command_sha256)

    backup_parser = subparsers.add_parser(
        "backup",
        help="create a timestamped rollback copy of a remote file",
        description="Create a point-in-time rollback copy of a remote regular file before risky edits. Remote symlink sources are refused unless --follow-symlinks is set.",
    )
    add_common(backup_parser)
    backup_parser.add_argument(
        "--path", required=True, help="remote regular file to back up"
    )
    backup_parser.add_argument(
        "--dest", help="explicit remote backup path; default is <path>.<timestamp>.bak"
    )
    backup_parser.add_argument(
        "--follow-symlinks",
        action="store_true",
        help="follow remote symlink sources explicitly",
    )
    backup_parser.add_argument(
        "--json", action="store_true", help="emit machine-readable JSON"
    )
    backup_parser.set_defaults(func=command_backup)

    restore_parser = subparsers.add_parser(
        "restore",
        help="restore a remote file from a backup copy",
        description="Roll a remote regular file back from a previously created backup copy. Existing symlink and special-file targets are refused.",
    )
    add_common(restore_parser)
    restore_parser.add_argument(
        "--path", required=True, help="remote destination path to restore"
    )
    restore_parser.add_argument(
        "--from-backup", required=True, help="remote backup file path"
    )
    restore_parser.add_argument(
        "--make-parents",
        action="store_true",
        help="create parent directories when missing",
    )
    restore_parser.add_argument(
        "--json", action="store_true", help="emit machine-readable JSON"
    )
    restore_parser.set_defaults(func=command_restore)

    diff_parser = subparsers.add_parser(
        "diff",
        help="show a unified diff between remote text and local text/stdin",
        description="Preview a proposed text change by comparing a remote file against a local file or stdin. Exit code 1 means 'different', not failure. Symlink file sources are refused unless --follow-symlinks is set.",
    )
    add_common(diff_parser)
    diff_parser.add_argument(
        "--remote-path", required=True, help="remote text file path"
    )
    diff_parser.add_argument(
        "--encoding", default="utf-8", help="text encoding for both sides"
    )
    diff_parser.add_argument("--local-path", help="local text file to compare against")
    diff_parser.add_argument(
        "--stdin", action="store_true", help="read comparison text from stdin"
    )
    diff_parser.add_argument(
        "--stdin-label",
        default="stdin",
        help="label to use for stdin content in unified diff output",
    )
    diff_parser.add_argument(
        "--context", type=int, default=3, help="context lines in unified diff output"
    )
    diff_parser.add_argument(
        "--follow-symlinks",
        action="store_true",
        help="follow local/remote symlink file sources explicitly",
    )
    diff_parser.set_defaults(func=command_diff)

    upload_tree_parser = subparsers.add_parser(
        "upload-tree",
        help="stream a local directory tree into a remote directory",
        description="Transfer a local directory tree by piping tar over SSH. This merges into the destination; it is not an exact sync, is not atomic, and defaults to --no-same-owner on extraction.",
    )
    add_common(upload_tree_parser)
    upload_tree_parser.add_argument(
        "--local-path",
        required=True,
        help="local directory whose contents will be streamed",
    )
    upload_tree_parser.add_argument(
        "--remote-path", required=True, help="remote destination directory"
    )
    upload_tree_parser.set_defaults(func=command_upload_tree)

    download_tree_parser = subparsers.add_parser(
        "download-tree",
        help="stream a remote directory tree into a local directory",
        description="Transfer a remote directory tree by piping tar over SSH. This extracts into the local destination directory, is not atomic, and defaults to --no-same-owner on extraction.",
    )
    add_common(download_tree_parser)
    download_tree_parser.add_argument(
        "--remote-path", required=True, help="remote source directory"
    )
    download_tree_parser.add_argument(
        "--local-path", required=True, help="local destination directory"
    )
    download_tree_parser.set_defaults(func=command_download_tree)

    tree_diff_parser = subparsers.add_parser(
        "tree-diff",
        help="show a unified diff between remote and local file trees",
        description="Compare a remote file tree to a local file tree. Add --checksum to include file content hashes, not just metadata. Exit code 1 means 'different', not failure.",
    )
    add_common(tree_diff_parser)
    tree_diff_parser.add_argument(
        "--remote-path", required=True, help="remote file or directory"
    )
    tree_diff_parser.add_argument(
        "--local-path", required=True, help="local file or directory"
    )
    tree_diff_parser.add_argument(
        "--checksum",
        action="store_true",
        help="include sha256 for file content comparison",
    )
    tree_diff_parser.add_argument(
        "--context", type=int, default=3, help="context lines in unified diff output"
    )
    tree_diff_parser.set_defaults(func=command_tree_diff)

    return parser


def main() -> int:
    try:
        try:
            parser = build_parser()
            args = parser.parse_args()
            result = args.func(args)
        finally:
            sys.stdout.flush()
    except SystemExit:
        raise
    except BrokenPipeError:
        with open(os.devnull, "wb") as devnull:
            os.dup2(devnull.fileno(), sys.stdout.fileno())
        return 3
    except OSError as exc:
        die(f"local operation failed: {exc}", exit_code=3)
    except (LookupError, ValueError) as exc:
        die(str(exc), exit_code=2)
    if not isinstance(result, int):
        raise TypeError(
            f"subcommand handler returned non-integer status: {type(result).__name__}"
        )
    return result


def terminate(signum: int, _frame: FrameType | None) -> NoReturn:
    # Unwind subprocess.run and the tar/SSH pipeline before the owner cleans up.
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    raise SystemExit(main())
