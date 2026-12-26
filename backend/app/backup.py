import logging
import os
import re
import shutil
import sqlite3
from contextlib import closing
from datetime import date, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock

from .database import SCHEMA_VERSION, get_db_path
from .settings import default_backup_folder, load_settings

logger = logging.getLogger(__name__)
_backup_lock = Lock()
_last_error: str | None = None
_last_backup: str | None = None


def _open_readonly(path: Path, *, snapshot: bool = False) -> sqlite3.Connection:
    # Only standalone backups may ignore WAL and avoid creating sidecar files.
    options = "mode=ro&immutable=1" if snapshot else "mode=ro"
    return sqlite3.connect(f"{path.resolve().as_uri()}?{options}", uri=True)


def _snapshot_database(temp: Path) -> None:
    with (
        closing(_open_readonly(get_db_path())) as source,
        closing(sqlite3.connect(temp)) as target,
    ):
        source.backup(target)


def _identity(path: Path, *, verify: bool = False) -> tuple[str | None, int]:
    with closing(_open_readonly(path, snapshot=True)) as db:
        if verify:
            # SQLite also accepts a zero-byte file as a new, empty database.
            result = db.execute("PRAGMA quick_check").fetchone()
            if not path.stat().st_size:
                raise sqlite3.DatabaseError("Tệp sao lưu rỗng.")
            if result != ("ok",):
                raise sqlite3.DatabaseError(f"Bản sao lưu không đạt quick_check: {result}")
        tables = {row[0] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE name IN ('app_meta', 'sqlite_sequence')"
        )}
        identity = None
        sequence = None
        if "app_meta" in tables:
            identity = db.execute("SELECT value FROM app_meta WHERE key='database_id'").fetchone()
        if "sqlite_sequence" in tables:
            sequence = db.execute("SELECT seq FROM sqlite_sequence WHERE name='sales_orders'").fetchone()
        return (identity[0] if identity else None, sequence[0] if sequence else 0)


def _needs_preservation(destination: Path, new_id: str | None, new_seq: int) -> bool:
    if not destination.exists():
        return False
    if destination.is_symlink() or not destination.is_file():
        raise ValueError(f"Đích sao lưu không phải tệp thông thường: {destination}")
    if destination.samefile(get_db_path()):
        raise ValueError("Không thể ghi đè database đang sử dụng.")
    try:
        old_id, old_seq = _identity(destination)
    except sqlite3.DatabaseError:
        # An unreadable backup may still contain recoverable data.
        return True
    return new_id != old_id if old_id else new_seq < old_seq


def _preserved_path(folder: Path, kind: str) -> Path:
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    path = folder / f"oc11_preserved_{stamp}_{kind}.db"
    index = 0
    while path.exists():
        index += 1
        path = folder / f"oc11_preserved_{stamp}_{index}_{kind}.db"
    return path


def _write_backup(
    destination: Path, *, kind: str | None = None, copy_from: Path | None = None
) -> None:
    with NamedTemporaryFile(dir=destination.parent, suffix=".db.tmp", delete=False) as handle:
        temp = Path(handle.name)
    try:
        if copy_from is None:
            _snapshot_database(temp)
        else:
            shutil.copy2(copy_from, temp)
        identity = _identity(temp, verify=True)
        preserved = None
        if kind and _needs_preservation(destination, *identity):
            preserved = destination.rename(_preserved_path(destination.parent, kind))
        try:
            os.replace(temp, destination)
        except OSError:
            if preserved is not None:
                preserved.rename(destination)
            raise
    finally:
        temp.unlink(missing_ok=True)


def _prune_upgrade_backups(current: Path) -> None:
    # Keep the new snapshot even if the system clock or Drive timestamps changed.
    files = [
        path for path in current.parent.glob("oc11_before-upgrade_*.db")
        if re.fullmatch(r"oc11_before-upgrade_v\d+-v\d+_\d{8}-\d{6}(-\d{6})?\.db", path.name)
        and path != current and not path.is_symlink() and path.is_file()
        and not path.samefile(get_db_path())
    ]
    for path in sorted(files, key=lambda p: p.stat().st_mtime_ns, reverse=True)[4:]:
        path.unlink()


def backup_before_upgrade() -> None:
    path = get_db_path()
    if not path.exists():
        return
    with closing(_open_readonly(path)) as db:
        version = db.execute("PRAGMA user_version").fetchone()[0]
    if version >= SCHEMA_VERSION:
        return

    # Mandatory even if routine backups were disabled.
    name = f"oc11_before-upgrade_v{version}-v{SCHEMA_VERSION}_{datetime.now():%Y%m%d-%H%M%S-%f}.db"
    try:
        folder = Path(load_settings()["backup_folder"])
    except (OSError, KeyError, TypeError, ValueError):
        folder = default_backup_folder()
    errors = []
    for target in dict.fromkeys((folder, default_backup_folder())):
        try:
            target.mkdir(parents=True, exist_ok=True)
            _write_backup(target / name)
        except (OSError, sqlite3.Error, ValueError) as exc:
            errors.append(f"{target}: {exc}")
            continue
        try:
            _prune_upgrade_backups(target / name)
        except OSError:
            logger.warning("Không dọn được bản sao lưu trước nâng cấp tại %s", target, exc_info=True)
        return
    raise RuntimeError("Dừng nâng cấp vì không thể sao lưu database. " + " | ".join(errors))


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

                _write_backup(latest, kind="latest")
                _write_backup(daily, kind="daily", copy_from=latest)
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
    preserved_files = []
    if folder:
        try:
            latest = Path(folder) / "oc11_latest.db"
            if latest.exists():
                latest_modified = datetime.fromtimestamp(
                    latest.stat().st_mtime
                ).isoformat(timespec="seconds")
            daily_count = len(_daily_files(Path(folder)))
            for path in sorted(Path(folder).glob("oc11_preserved_*.db"), reverse=True):
                if path.is_symlink() or not path.is_file():
                    continue
                info = path.stat()
                preserved_files.append({
                    "name": path.name,
                    "modified_at": datetime.fromtimestamp(info.st_mtime).isoformat(timespec="seconds"),
                    "size_bytes": info.st_size,
                })
        except Exception as exc:
            error = str(exc)

    return {
        "enabled": bool(settings.get("backup_enabled", True)),
        "folder": str(folder or ""),
        "google_drive_configured": bool(settings.get("google_drive_configured", False)),
        "latest_backup": _last_backup or latest_modified,
        "latest_file_exists": latest_modified is not None,
        "daily_backup_count": daily_count,
        "preserved_files": preserved_files,
        "last_error": error or _last_error,
        "reason": reason,
    }
