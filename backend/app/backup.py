import os
import shutil
import sqlite3
from contextlib import closing
from datetime import date, datetime
from pathlib import Path
from threading import Lock

from .database import get_db_path
from .settings import load_settings

_backup_lock = Lock()
_last_error: str | None = None
_last_backup: str | None = None


def _snapshot_database(destination: Path) -> None:
    temp_path = destination.with_suffix(".db.tmp")
    temp_path.unlink(missing_ok=True)
    with (
        closing(sqlite3.connect(get_db_path())) as source,
        closing(sqlite3.connect(temp_path)) as target,
    ):
        source.backup(target)
    os.replace(temp_path, destination)


def _copy_daily(latest: Path, daily: Path) -> None:
    temp = daily.with_suffix(".db.tmp")
    temp.unlink(missing_ok=True)
    try:
        shutil.copy2(latest, temp)
        os.replace(temp, daily)
    finally:
        temp.unlink(missing_ok=True)


def _daily_files(folder: Path) -> list[Path]:
    files = []
    for path in folder.glob("oc11_????-??-??.db"):
        try:
            day = date.fromisoformat(path.stem[5:])
        except ValueError:
            continue
        if path.name == f"oc11_{day}.db" and not path.is_symlink() and path.is_file():
            files.append(path)
    return sorted(files, reverse=True)


def _prune_daily_backups(folder: Path, today: date) -> None:
    # Keep the newest 30 days and the last available day of each older month.
    files = [path for path in _daily_files(folder) if path.name <= f"oc11_{today}.db"]
    months = set()
    for index, path in enumerate(files):
        month = path.name[5:12]
        if index >= 30 and month in months and not path.samefile(get_db_path()):
            path.unlink()
        months.add(month)


def backup_database(reason: str = "manual") -> dict:
    global _last_error, _last_backup

    with _backup_lock:
        settings = {}
        try:
            settings = load_settings()
            if settings.get("backup_enabled", True):
                folder = Path(settings["backup_folder"])
                folder.mkdir(parents=True, exist_ok=True)
                now = datetime.now()
                latest = folder / "oc11_latest.db"
                daily = folder / f"oc11_{now:%Y-%m-%d}.db"

                _snapshot_database(latest)
                _copy_daily(latest, daily)
                _last_backup = now.isoformat(timespec="seconds")
                _prune_daily_backups(folder, now.date())
                _last_error = None
        except Exception as exc:  # Backup errors must never break business writes.
            _last_error = str(exc)

        return _status(settings, reason)


def get_backup_status(reason: str | None = None) -> dict:
    with _backup_lock:
        try:
            settings = load_settings()
        except Exception as exc:
            return _status({}, reason, str(exc))
        return _status(settings, reason)


def _status(settings: dict, reason: str | None, error: str | None = None) -> dict:
    # Do not retry a failed settings read or let a disconnected drive break the response.
    folder = settings.get("backup_folder")
    latest_modified = None
    daily_count = 0
    if folder:
        try:
            latest = Path(folder) / "oc11_latest.db"
            if latest.exists():
                latest_modified = datetime.fromtimestamp(
                    latest.stat().st_mtime
                ).isoformat(timespec="seconds")
            daily_count = len(_daily_files(Path(folder)))
        except Exception as exc:
            error = str(exc)

    return {
        "enabled": bool(settings.get("backup_enabled", True)),
        "folder": str(folder or ""),
        "google_drive_configured": bool(settings.get("google_drive_configured", False)),
        "latest_backup": _last_backup or latest_modified,
        "latest_file_exists": latest_modified is not None,
        "daily_backup_count": daily_count,
        "last_error": error or _last_error,
        "reason": reason,
    }
