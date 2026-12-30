"""Stage a verified backup locally and install it only during startup."""

import hashlib
import json
import logging
import os
import re
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Callable
from uuid import UUID, uuid4

from .backup import _backup_lock, _daily_files, _open_readonly, _write_backup
from .database import SCHEMA_VERSION, get_db_path
from .settings import get_data_dir, load_settings

logger = logging.getLogger(__name__)
_SPECIAL = re.compile(
    r"oc11_(?:latest|preserved_\d{8}-\d{6}(?:_\d+)?_(?:latest|daily)"
    r"|before-upgrade_v\d+-v\d+_\d{8}-\d{6}(?:-\d{6})?)\.db"
)


def _directory() -> Path:
    return get_data_dir() / "restore"


def _candidates() -> list[Path]:
    folder = Path(load_settings()["backup_folder"])
    daily = set(_daily_files(folder))
    live = get_db_path()
    return [
        path for path in folder.glob("oc11_*.db")
        if (path in daily or _SPECIAL.fullmatch(path.name))
        and not path.is_symlink() and path.is_file()
        and not (live.exists() and path.samefile(live))
    ]


def _inspect(path: Path) -> dict:
    stat = path.stat()
    info = {
        "name": path.name, "size_bytes": stat.st_size,
        "modified_at": datetime.fromtimestamp(stat.st_mtime).isoformat(timespec="seconds"),
        "quick_check": None, "user_version": None, "order_count": None,
        "latest_order_date": None, "error": None,
    }
    try:
        with closing(_open_readonly(path, snapshot=True)) as db:
            if not stat.st_size:
                raise ValueError("Tệp rỗng.")
            info["quick_check"] = db.execute("PRAGMA quick_check").fetchone()[0]
            if info["quick_check"] != "ok":
                raise ValueError("Kiểm tra SQLite không đạt.")
            version = db.execute("PRAGMA user_version").fetchone()[0]
            info["user_version"] = version
            tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if not {"sales_orders", "fund_accounts", "inventory_movements"} <= tables:
                raise ValueError("Tệp không phải bản sao lưu OC11.")
            info["order_count"], info["latest_order_date"] = db.execute(
                "SELECT COUNT(*), substr(MAX(order_time), 1, 10) FROM sales_orders"
            ).fetchone()
            if version > SCHEMA_VERSION:
                raise ValueError("Bản sao lưu thuộc phiên bản OC11 mới hơn.")
    except (sqlite3.Error, ValueError) as exc:
        info["error"] = str(exc)
    return info


def list_backups() -> list[dict]:
    files = []
    for path in _candidates():
        try:
            files.append(_inspect(path))
        except FileNotFoundError:
            continue  # A concurrent backup may rotate a file during enumeration.
    return sorted(files, key=lambda item: item["modified_at"], reverse=True)


def _verify(path: Path) -> str:
    if path.is_symlink() or not path.is_file():
        raise ValueError("Không tìm thấy bản sao lưu hợp lệ.")
    error = _inspect(path)["error"]
    if error:
        raise ValueError(error)
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def restore_status() -> dict:
    directory = _directory()
    marker = directory / "pending.json"
    error = directory / "error.txt"
    return {
        "pending_restore": json.loads(marker.read_text(encoding="utf-8"))["file"] if marker.exists() else None,
        "restore_error": error.read_text(encoding="utf-8") if error.exists() else None,
    }


def request_restore(name: str) -> None:
    with _backup_lock:
        directory = _directory()
        marker = directory / "pending.json"
        if marker.exists():
            raise ValueError("Đã có yêu cầu khôi phục. Hãy hủy yêu cầu cũ trước.")
        # Compare against enumerated names. Never join a client path to the folder.
        source = next((p for p in _candidates() if p.name == name), None)
        if source is None:
            raise ValueError("Tệp không có trong danh sách sao lưu.")
        directory.mkdir(parents=True, exist_ok=True)
        pending = directory / "pending.db"
        temp = marker.with_suffix(".tmp")
        try:
            _write_backup(pending, copy_from=source)
            request = {"file": name, "id": uuid4().hex, "digest": _verify(pending)}
            with temp.open("w", encoding="utf-8") as stream:
                json.dump(request, stream)
                stream.flush()
                os.fsync(stream.fileno())
            (directory / "error.txt").unlink(missing_ok=True)
            os.replace(temp, marker)
        except Exception:
            temp.unlink(missing_ok=True)
            pending.unlink(missing_ok=True)
            raise


def cancel_restore() -> None:
    with _backup_lock:
        directory = _directory()
        (directory / "pending.json").unlink(missing_ok=True)
        (directory / "pending.db").unlink(missing_ok=True)


def _remove_sidecars(path: Path) -> None:
    for suffix in ("-wal", "-shm"):
        Path(str(path) + suffix).unlink(missing_ok=True)


def _prepare_rollback(live: Path, rollback: Path) -> None:
    # Flush committed WAL frames before removing sidecars, even if the swap fails.
    with closing(sqlite3.connect(live.resolve().as_uri() + "?mode=rw", uri=True)) as db:
        if db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0]:
            raise RuntimeError("Database đang được sử dụng.")
    folder = Path(load_settings()["backup_folder"])
    folder.mkdir(parents=True, exist_ok=True)
    before = folder / f"oc11_before-restore_{datetime.now():%Y%m%d-%H%M%S-%f}.db"
    # Keep the rollback local even if the backup drive disconnects.
    _write_backup(rollback)
    _write_backup(before, copy_from=rollback)


def initialize_database(initialize: Callable[[], None]) -> None:
    """Run before serving requests. The marker is removed only after initialization."""
    directory = _directory()
    marker = directory / "pending.json"
    if not marker.exists():
        initialize()
        return

    pending = directory / "pending.db"
    live = get_db_path()
    rollback = None
    swapped = False
    try:
        request = json.loads(marker.read_text(encoding="utf-8"))
        token = UUID(request["id"]).hex
        rollback = live.with_name(f".{live.name}.{token}.rollback")
        if rollback.exists():
            # A previous process stopped between preparing rollback and committing.
            swapped = True
            raise RuntimeError("Lần khôi phục trước bị gián đoạn.")
        if _verify(pending) != request["digest"]:
            raise ValueError("Tệp chờ khôi phục đã thay đổi.")
        _prepare_rollback(live, rollback)
        _remove_sidecars(live)
        os.replace(pending, live)
        swapped = True
        initialize()
        # Zombie-Sync Guard: pause Cloud Sync after restoring an old backup
        # so stale local records never overwrite newer cloud data.
        from .cloud_sync import pause_cloud_sync_after_restore
        with closing(sqlite3.connect(live)) as db, db:
            pause_cloud_sync_after_restore(db)
        marker.unlink()
    except Exception as exc:
        if swapped:
            # If rollback itself fails, leave the marker and stop startup for retry.
            _verify(rollback)
            _remove_sidecars(live)
            os.replace(rollback, live)
        message = f"Không thể khôi phục dữ liệu. {exc}"
        logger.exception(message)
        (directory / "error.txt").write_text(message, encoding="utf-8")
        marker.unlink(missing_ok=True)
        pending.unlink(missing_ok=True)
        initialize()
    if rollback is not None:
        try:
            rollback.unlink(missing_ok=True)
        except OSError:
            logger.warning("Không dọn được bản dự phòng %s", rollback, exc_info=True)
