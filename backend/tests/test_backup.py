import sqlite3
from contextlib import closing
from datetime import datetime
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient

from backend.app import backup, database, settings
from backend.app.backup import backup_database
from backend.app.main import app


def test_backup_creates_latest_and_daily_files(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    db_path = data_dir / "oc11.db"
    backup_dir = tmp_path / "drive" / "OC11_Backup"

    monkeypatch.setenv("OC11_DATA_DIR", str(data_dir))
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    data_dir.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(db_path) as connection:
        connection.execute("CREATE TABLE demo (id INTEGER PRIMARY KEY, value TEXT)")
        connection.execute("INSERT INTO demo (value) VALUES ('ok')")
        connection.commit()

    settings_path = data_dir / "settings.json"
    settings_path.write_text(
        (
            "{"
            "\"backup_enabled\": true,"
            f"\"backup_folder\": {str(backup_dir)!r},"
            "\"google_drive_configured\": true"
            "}"
        ).replace("'", '"'),
        encoding="utf-8",
    )

    result = backup_database()

    assert result["last_error"] is None
    assert (backup_dir / "oc11_latest.db").exists()
    assert len(list(backup_dir.glob("oc11_????-??-??.db"))) == 1

    with sqlite3.connect(backup_dir / "oc11_latest.db") as connection:
        assert connection.execute("SELECT value FROM demo").fetchone()[0] == "ok"


def test_item_group_write_triggers_backup(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    db_path = data_dir / "oc11.db"
    backup_dir = tmp_path / "backup"

    monkeypatch.setenv("OC11_DATA_DIR", str(data_dir))
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    data_dir.mkdir(parents=True, exist_ok=True)
    (data_dir / "settings.json").write_text(
        (
            "{"
            "\"backup_enabled\": true,"
            f"\"backup_folder\": {str(backup_dir)!r},"
            "\"google_drive_configured\": false"
            "}"
        ).replace("'", '"'),
        encoding="utf-8",
    )

    with TestClient(app) as client:
        response = client.post(
            "/api/item-groups",
            json={
                "name": "Hải sản",
                "note": None,
                "is_active": True,
            },
        )

        assert response.status_code == 201
        assert client.get("/api/backup/status").json()["pending"]
    with closing(sqlite3.connect(backup_dir / "oc11_latest.db")) as db:
        assert db.execute("SELECT name FROM item_groups WHERE name='Hải sản'").fetchone()


def add_orders(count):
    with closing(database.connect()) as db, db:
        db.executemany(
            "INSERT INTO sales_orders(order_code, order_time) VALUES (?, CURRENT_TIMESTAMP)",
            [(f"order-{index}",) for index in range(count)],
        )


def order_count(path):
    with closing(sqlite3.connect(path)) as db:
        return db.execute("SELECT COUNT(*) FROM sales_orders").fetchone()[0]


def test_missing_database_preserves_both_backups_across_new_sales(cashier_client):
    folder = settings.default_backup_folder()
    with cashier_client(app):
        add_orders(5)
        assert backup_database()["last_error"] is None
    latest = folder / "oc11_latest.db"
    daily, = folder.glob("oc11_????-??-??.db")
    assert order_count(latest) == order_count(daily) == 5
    for path in database.get_db_path().parent.glob("oc11.db*"):
        path.unlink()

    with cashier_client(app) as client:
        status = client.get("/api/backup/status").json()
        assert status["last_error"] is None
        assert status["daily_backup_count"] == 1
        assert order_count(latest) == order_count(daily) == 0
        preserved = status["preserved_files"]
        assert len(preserved) == 2
        assert {file["name"].split("_")[-1] for file in preserved} == {"latest.db", "daily.db"}
        for file in preserved:
            path = folder / file["name"]
            assert path.name.startswith("oc11_preserved_")
            assert file["size_bytes"] == path.stat().st_size
            assert datetime.fromisoformat(file["modified_at"])
            assert order_count(path) == 5

        add_orders(6)
        assert backup_database()["preserved_files"] == preserved
        assert backup_database()["last_error"] is None
        assert order_count(latest) == order_count(daily) == 6
        assert all(order_count(folder / file["name"]) == 5 for file in preserved)


def test_different_ids_preserved_even_with_same_sequence_and_timestamp(monkeypatch):
    class FixedTime(datetime):
        @classmethod
        def now(cls):
            return cls(2026, 12, 25, 12, 34, 56)

    monkeypatch.setattr(backup, "datetime", FixedTime)
    database.init_db()
    add_orders(1)
    for _ in range(3):
        with closing(database.connect()) as db, db:
            db.execute("UPDATE app_meta SET value=? WHERE key='database_id'", (str(uuid4()),))
        status = backup_database()
        assert status["last_error"] is None
    assert len(status["preserved_files"]) == 4
    ids = []
    for path in settings.default_backup_folder().glob("oc11_*.db"):
        with closing(sqlite3.connect(path)) as db:
            ids.append(UUID(db.execute("SELECT value FROM app_meta WHERE key='database_id'").fetchone()[0]))
    assert len(set(ids)) == 3


@pytest.mark.parametrize("new_seq,expected", [(4, 2), (5, 0), (6, 0)])
def test_legacy_backup_compares_sales_sequence_not_row_count(new_seq, expected):
    database.init_db()
    add_orders(5)
    with closing(database.connect()) as db, db:
        db.execute("DROP TABLE app_meta")
        db.execute("DELETE FROM sales_orders")
    assert backup_database()["last_error"] is None
    database.init_db()
    with closing(database.connect()) as db, db:
        db.execute("UPDATE sqlite_sequence SET seq=? WHERE name='sales_orders'", (new_seq,))
    status = backup_database()
    assert status["last_error"] is None
    assert len(status["preserved_files"]) == expected


@pytest.mark.parametrize("failure", ["quick_check", "truncated", "daily"])
def test_bad_snapshot_never_replaces_good_backup(monkeypatch, failure):
    database.init_db()
    add_orders(1)
    assert backup_database()["last_error"] is None
    folder = settings.default_backup_folder()
    previous = {path: path.read_bytes() for path in folder.glob("*.db")}
    with closing(database.connect()) as db, db:
        db.execute("DELETE FROM sales_orders")

    if failure == "daily":
        monkeypatch.setattr(backup.shutil, "copy2", lambda src, dest: dest.write_bytes(b"bad"))
    elif failure == "truncated":
        monkeypatch.setattr(backup, "_snapshot_database", lambda temp: temp.write_bytes(b""))
    else:
        snapshot = backup._snapshot_database

        def corrupt_freelist(temp):
            snapshot(temp)
            # SQLite header offset 36 stores the number of free pages.
            with temp.open("r+b") as file:
                file.seek(36)
                file.write((999999).to_bytes(4, "big"))

        monkeypatch.setattr(backup, "_snapshot_database", corrupt_freelist)

    status = backup_database()
    assert status["last_error"]
    if failure == "quick_check":
        assert "quick_check" in status["last_error"]
    assert not status["preserved_files"]
    assert not list(folder.glob("*.tmp"))
    for path, content in previous.items():
        if failure != "daily" or path.name != "oc11_latest.db":
            assert path.read_bytes() == content


def test_failed_replace_restores_previous_name(monkeypatch):
    database.init_db()
    add_orders(1)
    assert backup_database()["last_error"] is None
    folder = settings.default_backup_folder()
    latest = folder / "oc11_latest.db"
    previous = latest.read_bytes()
    with closing(database.connect()) as db, db:
        db.execute("UPDATE app_meta SET value=? WHERE key='database_id'", (str(uuid4()),))

    def fail_replace(src, dest):
        assert dest == latest
        assert not latest.exists()
        raise PermissionError("locked")

    monkeypatch.setattr(backup.os, "replace", fail_replace)
    assert backup_database()["last_error"] == "locked"
    assert latest.read_bytes() == previous
    assert not list(folder.glob("*.tmp"))
