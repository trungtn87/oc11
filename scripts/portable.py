"""Prepare the exact source identity and package the smoke-tested Portable build."""
import argparse
import hashlib
import os
import shutil
from pathlib import Path

from backend.app.version import COMMIT, VERSION

FOLDER = Path("portable/OC11-Portable")
OUTPUT = Path("release")


def prepare(folder: Path, ref: str, sha: str) -> None:
    if ref.startswith("refs/tags/") and ref != f"refs/tags/v{VERSION}":
        raise ValueError(f"Tag must match VERSION (v{VERSION})")
    if COMMIT == "unknown" or COMMIT != sha[:8]:
        raise ValueError("Checked-out commit does not match GITHUB_SHA")
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "VERSION").write_text(VERSION + "\n", encoding="ascii")
    (folder / "COMMIT").write_text(COMMIT + "\n", encoding="ascii")


def package(folder: Path, output: Path) -> None:
    output.mkdir(parents=True, exist_ok=True)
    archive = Path(shutil.make_archive(
        str(output / f"OC11-Portable-v{VERSION}"), "zip", root_dir=folder.parent, base_dir=folder.name,
    ))
    with archive.open("rb") as stream:
        checksum = hashlib.file_digest(stream, "sha256").hexdigest()
    (output / "SHA256SUMS.txt").write_text(
        f"{checksum}  {archive.name}\n", encoding="ascii", newline="\n",
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("step", choices=["prepare", "package"])
    if parser.parse_args().step == "prepare":
        prepare(FOLDER, os.environ["GITHUB_REF"], os.environ["GITHUB_SHA"])
    else:
        package(FOLDER, OUTPUT)
