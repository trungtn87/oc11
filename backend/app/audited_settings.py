"""Coordinate local JSON changes with SQLite, including recovery after an interrupted commit."""
import json
import logging
import os
from collections.abc import Callable
from contextlib import closing
from copy import deepcopy
from pathlib import Path
from sqlite3 import Connection

from . import settings
from .audit import record
from .backup import request_backup
from .database import connect

logger = logging.getLogger(__name__)


def recover_file(db: Connection, path: Path) -> None:
    """Use the committed audit row as the decision for a pending file replacement."""
    undo = path.with_suffix(".undo")
    if not undo.exists():
        return
    pending = json.loads(undo.read_text("utf8"))
    if not db.execute("SELECT 1 FROM audit_log WHERE request_id=?", (pending["request_id"],)).fetchone():
        if pending["original"] is None:
            path.unlink(missing_ok=True)
        else:
            temp = path.with_suffix(".tmp")
            temp.write_text(pending["original"], encoding="utf8")
            os.replace(temp, path)
    undo.unlink()


def recover_pending_settings() -> None:
    # Resolve against the original database before any scheduled restore or backup.
    paths = [settings.get_settings_path(), settings.get_data_dir() / "android-sync" / "devices.json"]
    if any(path.with_suffix(".undo").exists() for path in paths):
        with closing(connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            for path in paths:
                recover_file(db, path)


def commit_file(db: Connection, path: Path, save: Callable[[], object], group: str, **summary) -> None:
    """Caller holds the file lock and a SQLite write transaction until commit or recovery."""
    identifier = record(db, "SETTINGS_CHANGE", "SETTINGS", group, **summary)
    original = path.read_text("utf8") if path.exists() else None
    undo = path.with_suffix(".undo")
    temp = path.with_suffix(".undo.tmp")
    temp.write_text(json.dumps({"request_id": identifier, "original": original}), encoding="utf8")
    os.replace(temp, undo)
    try:
        save()
        db.commit()
    except BaseException:
        db.rollback()
        recover_file(db, path)
        raise
    try:
        undo.unlink()
    except OSError:
        logger.warning("Will clean up committed settings journal on next open")
    request_backup(reason="settings-changed")


def update_settings(group: str, mutator: Callable[[dict], None]) -> dict:
    # Match document writers' lock order: database first, then settings.
    with closing(connect()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        with settings._settings_lock:
            path = settings.get_settings_path()
            recover_file(db, path)
            previous = settings.load_settings()
            current = deepcopy(previous)
            mutator(current)
            changed = sorted(key for key in current if previous.get(key) != current[key])
            if changed:
                commit_file(db, path, lambda: settings.save_settings(current), group, fields=changed)
            return current
