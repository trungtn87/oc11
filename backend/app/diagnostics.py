"""Local support bundle. Never copy settings, SQLite files or raw error messages."""
import json
import sqlite3
from contextlib import closing
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile

from .backup import _open_readonly, get_backup_status
from .database import get_db_path
from .logging_setup import BACKUPS, EVENT_FIELDS, MAX_BYTES, POS_LOG, SERVER_LOG, build_version
from .settings import get_data_dir
from .version import COMMIT, VERSION


def _database_status() -> dict:
    path = get_db_path()
    status = {"size_bytes": None, "quick_check": "unavailable"}
    try:
        status["size_bytes"] = path.stat().st_size
        with closing(_open_readonly(path)) as db:
            result = db.execute("PRAGMA quick_check(1)").fetchone()
            status["quick_check"] = "ok" if result == ("ok",) else "failed"
    except (OSError, sqlite3.Error):
        pass
    return status


def _diagnostic_lines(content: bytes) -> bytes:
    # Accept complete OC11 records only. Skip legacy text and unrelated JSON.
    required = {"time", "level", "event"}
    allowed = required.union(EVENT_FIELDS, {"request_id", "exception", "Traceback"})
    result = BytesIO()
    for line in content.splitlines(keepends=True):
        if not line.endswith(b"\n"):
            continue
        try:
            data = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if isinstance(data, dict) and required <= data.keys() <= allowed:
            result.write(line)
    return result.getvalue()


def _add_logs(archive: ZipFile) -> None:
    try:
        folder = get_data_dir() / "logs"
        if folder.is_symlink():
            return
    except OSError:
        return
    for base in (SERVER_LOG, POS_LOG):
        for index in range(BACKUPS + 1):
            path = folder / (f"{base}.{index}" if index else base)
            try:
                if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1:
                    continue
                with path.open("rb") as source:
                    content = source.read(MAX_BYTES)
            except OSError:
                continue  # Log disabled, locked or rotated during export.
            archive.writestr(f"logs/{path.name}", _diagnostic_lines(content))


def diagnostics_zip() -> bytes:
    state = get_backup_status()
    summary = {
        "version": VERSION,
        "commit": COMMIT,
        "build_version": build_version(),
        "database": _database_status(),
        "backup": {
            "enabled": state["enabled"],
            "pending": state["pending"],
            "last_success_at": state["last_success_at"],
            "latest_file_exists": state["latest_file_exists"],
            "has_error": bool(state["last_error"]),
        },
    }
    output = BytesIO()
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        archive.writestr("diagnostics.json", json.dumps(summary, indent=2))
        _add_logs(archive)
    return output.getvalue()
