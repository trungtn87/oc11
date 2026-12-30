import json
import logging
import os
import re
import shutil
import sqlite3
from contextlib import closing
from datetime import date, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Condition, Lock, Thread
from time import monotonic

from .database import SCHEMA_VERSION, get_db_path
from .settings import default_backup_folder, load_settings

logger = logging.getLogger(__name__)
_backup_lock = Lock()

QUIET_SECONDS = 5
MAX_DELAY_SECONDS = 30
MAX_RETRY_SECONDS = 300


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

    logger.info("Upgrading schema", extra={
        "event": "schema_upgrade", "schema_from": version, "schema_to": SCHEMA_VERSION,
    })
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
            logger.exception("Pre-upgrade backup failed", extra={"event": "upgrade_backup_failed"})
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


# Strict allowlist of non-sensitive LAN printer / print template settings backed up alongside the DB.
PRINTER_SETTINGS_ALLOWLIST = (
    "kitchen_printer_name",
    "kitchen_printer_ip",
    "kitchen_printer_port",
    "cashier_printer_name",
    "cashier_printer_ip",
    "cashier_printer_port",
    "receipt_printer_name",
    "receipt_printer_ip",
    "receipt_printer_port",
    "print_reduce_ticket",
    "print_template",
    "receipt_template",
    "business_day_cutoff",
)


def _export_sanitized_printer_settings(folder: Path, settings: dict) -> None:
    sanitized = {
        key: settings[key]
        for key in PRINTER_SETTINGS_ALLOWLIST
        if key in settings
    }
    dest = folder / "settings_printers.json"
    temp = dest.with_suffix(".tmp")
    temp.write_text(json.dumps(sanitized, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temp, dest)


def _copy_database(settings: dict) -> None:
    folder = Path(settings["backup_folder"])
    folder.mkdir(parents=True, exist_ok=True)
    now = datetime.now()
    latest = folder / "oc11_latest.db"
    daily = folder / f"oc11_{now:%Y-%m-%d}.db"
    _write_backup(latest, kind="latest")
    _write_backup(daily, kind="daily", copy_from=latest)
    _prune_daily_backups(folder, now.date())
    try:
        _export_sanitized_printer_settings(folder, settings)
    except OSError:
        logger.warning("Không lưu được bản sao settings_printers.json", exc_info=True)


class BackupWorker:
    def __init__(self, clock=monotonic):
        self.clock = clock
        self.condition = Condition()
        self._thread: Thread | None = None
        self._stopping = False
        self._enabled = True
        self._first: float | None = None
        self._last = 0.0
        self._reason = ""
        self._retry_at: float | None = None
        self._retry_delay = QUIET_SECONDS
        self._active = False
        self._error: str | None = None
        self._success: datetime | None = None

    def start(self) -> None:
        with self.condition:
            if self._thread and self._thread.is_alive():
                return
            self._stopping = False
            self._thread = Thread(target=self._loop, name="oc11-backup", daemon=True)
            self._thread.start()

    def stop(self) -> None:
        with self.condition:
            self._stopping = True
            self.condition.notify_all()
        if self._thread:
            self._thread.join()

    def request(self, reason: str) -> None:
        # Never take the disk lock here, even while Drive is unavailable.
        with self.condition:
            if not self._enabled:
                return
            self._last = self.clock()
            if self._first is None:
                self._first = self._last
            self._reason = reason
            self.condition.notify_all()

    def status(self) -> dict:
        with self.condition:
            return {
                "pending": self._active or self._first is not None or self._retry_at is not None,
                "last_error": self._error,
                "last_success_at": self._success.isoformat(timespec="seconds") if self._success else None,
            }

    def _delay(self) -> float | None:
        # Fresh writes must not defeat backoff during an outage.
        if self._retry_at is not None:
            due = self._retry_at
        elif self._first is not None:
            due = min(self._last + QUIET_SECONDS, self._first + MAX_DELAY_SECONDS)
        else:
            return None
        return 0 if self._stopping else max(0, due - self.clock())

    def _loop(self) -> None:
        while True:
            with self.condition:
                delay = self._delay()
                if self._stopping and delay is None:
                    return
                if delay != 0:
                    self.condition.wait(delay)
                    continue
            with _backup_lock:
                with self.condition:
                    # A manual copy may have consumed this batch while we waited.
                    if self._delay() != 0:
                        continue
                    final = self._stopping
                    reason = self._reason
                    self._claim()
                self._run(reason)
                if final:
                    return  # One last attempt, even if Drive is still offline.

    def _claim(self) -> None:
        # Detach the batch before copying. Writes during I/O form a new batch.
        self._active = True
        # A synchronous folder change can re-enable backups mid-copy.
        self._enabled = True
        self._first = self._retry_at = None

    def run_now(self, reason: str) -> dict:
        with _backup_lock:
            with self.condition:
                if reason == "startup":
                    self._success = None
                    self._retry_delay = QUIET_SECONDS
                self._claim()
            settings = self._run(reason)
            return _status(settings, reason)

    def _run(self, reason: str) -> dict:
        settings = {}
        error = None
        enabled = True
        success = None
        try:
            settings = load_settings()
            enabled = settings.get("backup_enabled", True)
            if reason == "startup":
                # Capture the previous timestamp before a partial copy could replace latest.
                latest = Path(settings["backup_folder"]) / "oc11_latest.db"
                try:
                    if latest.is_file() and not latest.is_symlink():
                        success = datetime.fromtimestamp(latest.stat().st_mtime).astimezone()
                except OSError:
                    pass
            if enabled:
                _copy_database(settings)
                success = datetime.now().astimezone()
        except Exception as exc:
            error = str(exc) or type(exc).__name__
            logger.exception("Backup failed", extra={"event": "backup_failed"})

        with self.condition:
            self._active = False
            self._enabled = enabled
            self._error = error
            if success is not None:
                self._success = success
            if error:
                self._reason = reason
                self._retry_at = self.clock() + self._retry_delay
                self._retry_delay = min(self._retry_delay * 2, MAX_RETRY_SECONDS)
            else:
                self._retry_delay = QUIET_SECONDS
                if not enabled:
                    self._first = None
            self.condition.notify_all()
        return settings


worker = BackupWorker()


def request_backup(reason: str) -> None:
    worker.request(reason)


def backup_database(reason: str = "manual") -> dict:
    return worker.run_now(reason)


def get_backup_status(reason: str | None = None) -> dict:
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
                ).astimezone().isoformat(timespec="seconds")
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

    state = worker.status()
    last_success = state["last_success_at"]
    return {
        "enabled": bool(settings.get("backup_enabled", True)),
        "folder": str(folder or ""),
        "google_drive_configured": bool(settings.get("google_drive_configured", False)),
        "latest_backup": last_success or latest_modified,
        "last_success_at": last_success,
        "pending": state["pending"],
        "latest_file_exists": latest_modified is not None,
        "daily_backup_count": daily_count,
        "preserved_files": preserved_files,
        "last_error": error or state["last_error"],
        "reason": reason,
    }
