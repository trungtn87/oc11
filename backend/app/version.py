"""OC11 version and source revision, independent of the EXE timestamp."""
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def read_version(root: Path) -> str:
    version = (root / "VERSION").read_text(encoding="utf-8").strip()
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        raise ValueError("VERSION must contain MAJOR.MINOR.PATCH")
    return version


def read_commit(root: Path, *, frozen: bool) -> str:
    if frozen:
        return (root / "COMMIT").read_text(encoding="ascii").strip()
    # Running from a source archive without Git is supported.
    if not (root / ".git").exists():
        return "unknown"
    try:
        return subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=root, text=True,
            stderr=subprocess.DEVNULL, timeout=3,
        ).strip()[:8]
    except (OSError, subprocess.SubprocessError):
        return "unknown"


VERSION = read_version(ROOT)
COMMIT = read_commit(ROOT, frozen=getattr(sys, "frozen", False))
