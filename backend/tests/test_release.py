import hashlib
from zipfile import ZipFile

import pytest
import yaml

from backend.app.main import app
from backend.app.version import COMMIT, ROOT, VERSION, read_commit, read_version
from scripts import portable


def test_runtime_identifies_version_and_commit_without_changing_fingerprint(cashier_client, monkeypatch):
    monkeypatch.setenv("OC11_BUILD_VERSION", "1798000000000")
    runtime = cashier_client(app).get("/api/runtime").json()
    assert runtime["version"] == app.version == (ROOT / "VERSION").read_text().strip()
    assert runtime["commit"] == COMMIT and COMMIT in app.description
    assert runtime["build_version"] == "1798000000000"


@pytest.mark.parametrize("invalid", ["1.2", "01.2.3", "1.2.3-rc", "v1.2.3", "1.2.3\n4.5.6"])
def test_reject_invalid_release_version(tmp_path, invalid):
    (tmp_path / "VERSION").write_text(invalid)
    with pytest.raises(ValueError, match="MAJOR.MINOR.PATCH"):
        read_version(tmp_path)


def test_tag_and_source_must_match_before_build(tmp_path, monkeypatch):
    monkeypatch.setattr(portable, "COMMIT", "abc12345")
    folder = tmp_path / "OC11-Portable"
    with pytest.raises(ValueError, match="Tag"):
        portable.prepare(folder, f"refs/tags/v{VERSION}.1", "abc12345" * 5)
    with pytest.raises(ValueError, match="GITHUB_SHA"):
        portable.prepare(folder, "refs/heads/main", "f" * 40)
    assert not folder.exists()


def test_versioned_archive_and_checksum(tmp_path, monkeypatch):
    monkeypatch.setattr(portable, "COMMIT", "abc12345")
    folder = tmp_path / "OC11-Portable"
    output = tmp_path / "release"
    assert read_commit(tmp_path, frozen=False) == "unknown"
    portable.prepare(folder, f"refs/tags/v{VERSION}", "abc12345" * 5)
    assert read_version(folder) == VERSION
    assert read_commit(folder, frozen=True) == "abc12345"
    for name in ("OC11.exe", "OC11-POS.exe", "python-packages.txt"):
        (folder / name).write_bytes(b"fixture")
    portable.package(folder, output)
    filename = f"OC11-Portable-v{VERSION}.zip"
    archive = output / filename
    checksum = hashlib.sha256(archive.read_bytes()).hexdigest()
    assert (output / "SHA256SUMS.txt").read_bytes() == f"{checksum}  {filename}\n".encode()
    with ZipFile(archive) as package:
        assert package.testzip() is None
        for path in folder.iterdir():
            assert package.read(f"OC11-Portable/{path.name}") == path.read_bytes()


def test_checks_gate_packaging_and_only_tag_release_can_write():
    workflows = ROOT / ".github/workflows"
    ci = yaml.load((workflows / "ci.yml").read_text(), Loader=yaml.BaseLoader)
    workflow = yaml.load((workflows / "portable.yml").read_text(), Loader=yaml.BaseLoader)
    assert set(ci["on"]) == {"workflow_call"}
    assert workflow["on"]["push"]["tags"] == ["v*"]
    jobs = workflow["jobs"]
    assert jobs["checks"]["uses"] == "./.github/workflows/ci.yml"
    assert jobs["build-portable"]["needs"] == "checks"
    assert "if" not in jobs["build-portable"]
    assert jobs["release"]["needs"] == "build-portable"
    assert jobs["release"]["if"] == "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')"
    for config in (ci, workflow):
        assert config["permissions"] == {"contents": "read"}
        for name, job in config["jobs"].items():
            assert job.get("permissions", config["permissions"])["contents"] == (
                "write" if name == "release" else "read"
            )
