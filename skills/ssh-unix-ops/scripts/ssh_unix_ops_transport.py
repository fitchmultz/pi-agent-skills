#!/usr/bin/env python3
"""SSH invocation, stream plumbing, and command status reporting."""

from __future__ import annotations

import json
import locale
import pathlib
import shlex
import signal
import subprocess
import sys
from contextlib import suppress
from typing import Literal, NoReturn, overload

VERSION = "0.3.1"


DEFAULT_SSH_OPTIONS = ["BatchMode=yes"]


def shell_join(parts: list[str]) -> str:
    return " ".join(shlex.quote(part) for part in parts)


def die(message: str, exit_code: int = 2) -> NoReturn:
    sys.stderr.write(f"error: {message}\n")
    raise SystemExit(exit_code)


def split_ssh_option(option: str) -> tuple[str, str | None]:
    stripped = option.strip()
    separator_index = len(stripped)
    for index, char in enumerate(stripped):
        if char in "= \t":
            separator_index = index
            break
    key = stripped[:separator_index].strip().lower()
    value = stripped[separator_index:].lstrip("= \t").strip()
    if len(value) >= 2 and value.startswith('"') and value.endswith('"'):
        value = value[1:-1]
    return key, value or None


def merged_ssh_options(user_options: list[str]) -> list[str]:
    option_keys = {split_ssh_option(option)[0] for option in user_options}
    merged = list(user_options)
    if "batchmode" not in option_keys:
        merged = DEFAULT_SSH_OPTIONS + merged
    return merged


def effective_batch_mode(options: list[str]) -> str | None:
    for option in options:
        key, value = split_ssh_option(option)
        if key == "batchmode":
            return value
    return None


def is_noninteractive_ssh(options: list[str]) -> bool:
    value = effective_batch_mode(merged_ssh_options(options))
    return value is not None and value.strip().lower() in {"yes", "true", "1"}


def build_ssh_argv(host: str, remote_command: str, ssh_options: list[str]) -> list[str]:
    if host.startswith("-"):
        die("Host must not start with '-'; use a hostname, IP address, or SSH alias.")
    argv = ["ssh"]
    for option in merged_ssh_options(ssh_options):
        argv.extend(["-o", option])
    argv.extend(["--", host, remote_command])
    return argv


def print_command(argv: list[str]) -> None:
    sys.stderr.write("+ " + shell_join(argv) + "\n")


def print_json(payload: dict[str, object]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, sort_keys=True) + "\n")


def emit_completed_process(
    completed: subprocess.CompletedProcess[bytes] | subprocess.CompletedProcess[str],
    *,
    text: bool,
) -> None:
    if text:
        if isinstance(completed.stdout, str) and completed.stdout:
            sys.stdout.write(completed.stdout)
        if isinstance(completed.stderr, str) and completed.stderr:
            sys.stderr.write(completed.stderr)
        stderr_for_hints = (
            completed.stderr.encode("utf-8", errors="replace")
            if isinstance(completed.stderr, str) and completed.stderr
            else b""
        )
    else:
        if isinstance(completed.stdout, bytes) and completed.stdout:
            sys.stdout.buffer.write(completed.stdout)
        if isinstance(completed.stderr, bytes) and completed.stderr:
            sys.stderr.buffer.write(completed.stderr)
        stderr_for_hints = (
            completed.stderr if isinstance(completed.stderr, bytes) else b""
        )
    if completed.returncode == 255 and stderr_for_hints:
        maybe_explain_ssh_failure(stderr_for_hints)


@overload
def run_ssh_capture(
    host: str,
    remote_command: str,
    ssh_options: list[str],
    *,
    stdin_bytes: bytes | None = None,
    verbose: bool = False,
    text: Literal[True],
) -> subprocess.CompletedProcess[str]: ...


@overload
def run_ssh_capture(
    host: str,
    remote_command: str,
    ssh_options: list[str],
    *,
    stdin_bytes: bytes | None = None,
    verbose: bool = False,
    text: Literal[False] = False,
) -> subprocess.CompletedProcess[bytes]: ...


def run_ssh_capture(
    host: str,
    remote_command: str,
    ssh_options: list[str],
    *,
    stdin_bytes: bytes | None = None,
    verbose: bool = False,
    text: bool = False,
) -> subprocess.CompletedProcess[bytes] | subprocess.CompletedProcess[str]:
    argv = build_ssh_argv(host, remote_command, ssh_options)
    if verbose:
        print_command(argv)
    try:
        completed = subprocess.run(  # noqa: S603 -- fixed ssh binary with list argv from build_ssh_argv, no shell
            argv, input=stdin_bytes, capture_output=True, check=False, text=False
        )
    except FileNotFoundError as exc:
        die(f"required local command not found: {exc.filename or 'ssh'}", exit_code=3)
    if text:
        return subprocess.CompletedProcess(
            completed.args,
            completed.returncode,
            decode_captured_text(completed.stdout),
            decode_captured_text(completed.stderr),
        )
    return completed


def decode_captured_text(data: bytes) -> str:
    if not data:
        return ""
    encoding = "utf-8" if sys.flags.utf8_mode else locale.getpreferredencoding(False)
    return data.decode(encoding, errors="replace")


def maybe_explain_ssh_failure(stderr_bytes: bytes) -> None:
    stderr = stderr_bytes.decode("utf-8", errors="replace").lower()
    hints = []
    if "host key verification failed" in stderr:
        hints.append(
            "SSH host-key verification failed. Confirm the host fingerprint or update known_hosts explicitly."
        )
    if "permission denied" in stderr:
        hints.append(
            "SSH authentication failed. Check the username, SSH key selection, agent state, and remote authorized_keys."
        )
    if "could not resolve hostname" in stderr:
        hints.append(
            "SSH could not resolve the hostname. Check DNS, the host/IP value, or your SSH config aliases."
        )
    if "connection refused" in stderr:
        hints.append(
            "The host is reachable but refusing SSH connections. Confirm sshd is running and listening on the expected port."
        )
    if (
        "operation timed out" in stderr
        or "connection timed out" in stderr
        or "no route to host" in stderr
    ):
        hints.append(
            "SSH could not reach the host. Check network routing, VPN/LAN reachability, firewall rules, and the target IP."
        )
    if "host key verification failed" in stderr or "authenticity of host" in stderr:
        hints.append(
            "Noninteractive mode is enabled by default via BatchMode=yes, so trust prompts fail fast instead of hanging."
        )
    for hint in hints:
        sys.stderr.write(f"hint: {hint}\n")


def run_ssh(
    host: str,
    remote_command: str,
    ssh_options: list[str],
    *,
    stdin_bytes: bytes | None = None,
    verbose: bool = False,
) -> int:
    completed = run_ssh_capture(
        host,
        remote_command,
        ssh_options,
        stdin_bytes=stdin_bytes,
        verbose=verbose,
        text=False,
    )
    emit_completed_process(completed, text=False)
    return completed.returncode


def remote_bash_stdin_command(extra_args: list[str] | None = None) -> str:
    parts = ["bash", "-seu", "-o", "pipefail"]
    if extra_args:
        parts.append("--")
        parts.extend(extra_args)
    return shell_join(parts)


def stream_pipe(
    producer_argv: list[str],
    consumer_argv: list[str],
    *,
    verbose: bool = False,
    producer_env: dict[str, str] | None = None,
    consumer_env: dict[str, str] | None = None,
) -> int:
    if verbose:
        print_command(producer_argv)
        print_command(consumer_argv)
    producer_is_ssh = pathlib.Path(producer_argv[0]).name == "ssh"
    consumer_is_ssh = pathlib.Path(consumer_argv[0]).name == "ssh"
    try:
        with subprocess.Popen(  # noqa: S603 -- validated tar/ssh pipeline producer list argv, no shell
            producer_argv, stdout=subprocess.PIPE, env=producer_env
        ) as producer:
            try:
                if producer.stdout is None:
                    die("failed to open producer stdout pipe", exit_code=3)
                with subprocess.Popen(  # noqa: S603 -- validated tar/ssh pipeline consumer list argv, no shell
                    consumer_argv, stdin=producer.stdout, env=consumer_env
                ) as consumer:
                    try:
                        producer.stdout.close()
                        consumer_rc = consumer.wait()
                    except BaseException:
                        with suppress(OSError):
                            consumer.kill()
                        raise
                producer_rc = producer.wait()
            except BaseException:
                with suppress(OSError):
                    producer.kill()
                raise
    except FileNotFoundError as exc:
        die(f"required local command not found: {exc.filename}", exit_code=3)
    if producer_is_ssh and producer_rc == 255:
        return 255
    if consumer_is_ssh and consumer_rc == 255:
        return 255
    if producer_rc != 0 and producer_rc not in (-signal.SIGPIPE, 128 + signal.SIGPIPE):
        return producer_rc
    if consumer_rc != 0:
        return consumer_rc
    return producer_rc
