"""Audit each PEP 723 lock independently, including scripts outside skills/."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path

VIDEO = Path("skills/dogfood/scripts/analyze-video.py")
ADVISORY = "CVE-2026-137940"
# Reserve a distinct status: Python startup and unhandled exceptions also exit 1.
ACTIVE = 42


def locked_scripts() -> list[Path]:
    files = subprocess.run(
        [
            "git",
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
            "--",
            "*.py.lock",
        ],
        check=True,
        stdout=subprocess.PIPE,
    )
    return [
        Path(os.fsdecode(p)).with_suffix("") for p in files.stdout.split(b"\0") if p
    ]


def pillow_status(result: subprocess.CompletedProcess[bytes]) -> int:
    """Only the exact, unpatched Pillow finding can keep the waiver active."""
    report: object = json.loads(result.stdout)
    if not isinstance(report, dict) or not isinstance(report.get("dependencies"), list):
        raise ValueError("missing pip-audit dependencies")
    findings = []
    for package in report["dependencies"]:
        if not isinstance(package, dict) or not isinstance(package.get("vulns"), list):
            raise ValueError("incomplete pip-audit result")
        if (
            "skip_reason" in package
            or not package.get("name")
            or not package.get("version")
        ):
            raise ValueError("unaudited dependency")
        findings.extend((package, issue) for issue in package["vulns"])
    if result.returncode == 0 and not findings and report["dependencies"]:
        return 0
    if result.returncode == 1 and len(findings) == 1:
        package, issue = findings[0]
        if not isinstance(issue, dict) or not isinstance(issue.get("id"), str):
            raise ValueError("malformed pip-audit finding")
        aliases = issue.get("aliases", [])
        if (
            package["name"] == "pillow"
            and package["version"] == "13.0.0"
            and isinstance(aliases, list)
            and (issue["id"] == ADVISORY or ADVISORY in aliases)
            and issue["fix_versions"] == []
        ):
            return ACTIVE
    sys.stderr.buffer.write(result.stdout)
    raise ValueError("unexpected audit findings or tool failure; review Pillow waiver")


def audit(script: Path, *, offline: bool) -> int:
    with tempfile.TemporaryDirectory() as directory:
        lock = Path(directory, "pylock.toml")
        subprocess.run(  # noqa: S603 -- fixed uv flags, Git path bound to --script and private output
            [
                "uv",
                "export",
                "--locked",
                "--format",
                "pylock.toml",
                f"--script={script}",
                "--output-file",
                str(lock),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
        )
        with lock.open("rb") as manifest:
            packages = tomllib.load(manifest)["packages"]
        if not isinstance(packages, list):
            raise ValueError(f"{script}: expected a packages list")
        if not packages or offline:
            reason = "packages = []" if not packages else "--offline"
            sys.stderr.write(f"skipping pip-audit for {script}: {reason}\n")
            return 0
        command = [
            "uv",
            "tool",
            "run",
            "--from",
            "pip-audit==2.10.1",
            "pip-audit",
            "--strict",
            "--locked",
        ]
        video = script == VIDEO
        if video:
            command.extend(["--format", "json", "--aliases", "on"])
        result = subprocess.run(  # noqa: S603 -- fixed audit command and private export directory, no shell
            [*command, directory],
            check=not video,
            stdout=subprocess.PIPE if video else None,
        )
        return pillow_status(result) if video else 0


def require_pillow_waiver() -> None:
    with Path(".fitchhub/standards-record.json").open("rb") as record:
        waivers = json.load(record)["waivers"]
    for waiver in waivers:
        if (
            isinstance(waiver, dict)
            and waiver.get("id") == "pip-audit-pillow-cve-2026-137940"
            and waiver.get("rule") == "python/5.2-pip-audit-clean"
            and waiver.get("scope") == f"{VIDEO.as_posix()}.lock"
            and waiver.get("decisionRef") == "V19-PAS-12"
        ):
            return
    raise ValueError(f"{VIDEO}: {ADVISORY} has no matching waiver")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--offline", action="store_true")
    mode.add_argument("--probe-pillow", action="store_true")
    args = parser.parse_args()
    if args.probe_pillow:
        return audit(VIDEO, offline=False)
    for script in locked_scripts():
        if audit(script, offline=args.offline) == ACTIVE:
            require_pillow_waiver()
            sys.stderr.write(f"{script}: {ADVISORY} covered by V19-PAS-12\n")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        sys.stderr.write(f"Lock audit failed: {error}\n")
        sys.exit(2)
