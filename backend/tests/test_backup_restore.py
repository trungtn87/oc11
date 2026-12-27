import os
import shutil
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

from backend.app import backup_restore, database, main, settings
from backend.tests.test_sales import seed_sale_data

RESTORE = "/api/backup/restore"
FILES = "/api/backup/files"
STATUS = "/api/backup/status"
LATEST = "oc11_latest.db"
YESTERDAY = "oc11_2026-10-06.db"


def request(client, name=LATEST, confirm="KHOI PHUC"):
    return client.post(RESTORE, json={"file": name, "confirm": confirm})


def order_count(path):
    assert path.exists()
    with closing(sqlite3.connect(path)) as db:
        return db.execute("SELECT COUNT(*) FROM sales_orders").fetchone()[0]


def test_restore_paid_sale_on_next_startup(cashier_client):
    folder = settings.default_backup_folder()
    live = database.get_db_path()
    staged = settings.get_data_dir() / "restore"
    with cashier_client(main.app) as client:
        ids = seed_sale_data(live)
        created = client.post("/api/sales/orders", json={
            "order_time": "2026-10-06T18:00:00",
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 2}],
        })
        assert created.status_code == 201
        order_url = f"/api/sales/orders/{created.json()['id']}"
        paid = client.post(order_url + "/pay", json={
            "fund_account_id": ids["fund_account_id"], "actual_received_amount": 300_000,
        })
        assert paid.status_code == 200
        receipt = client.get(order_url + "/receipt.png").content
        assert receipt.startswith(b"\x89PNG")
        assert client.post("/api/backup/run").json()["last_error"] is None
        shutil.copyfile(folder / LATEST, folder / YESTERDAY)

        assert client.post(order_url + "/void").status_code == 200
        files = client.get(FILES).json()
        item = next(f for f in files if f["name"] == YESTERDAY)
        assert item["modified_at"] and item["size_bytes"] == (folder / YESTERDAY).stat().st_size
        assert item["order_count"] == 1 and item["latest_order_date"] == "2026-10-06"
        assert item["quick_check"] == "ok" and item["user_version"] == database.SCHEMA_VERSION
        response = request(client, YESTERDAY)
        assert response.status_code == 200
        assert response.json()["message"] == "Đóng và mở lại OC11 để hoàn tất"
        assert client.get(STATUS).json()["pending_restore"] == YESTERDAY
        assert (staged / "pending.json").exists() and (staged / "pending.db").exists()
        assert client.get(order_url).json()["status"] == "VOID"
        (folder / YESTERDAY).unlink()  # The chosen backup need not remain online.

    with cashier_client(main.app) as client:
        assert client.get(order_url).json()["status"] == "PAID"
        stock = client.get("/api/inventory/stock").json()
        assert next(i for i in stock if i["item_id"] == ids["item_id"])["stock_quantity"] == 9
        funds = client.get("/api/fund-accounts").json()
        assert next(f for f in funds if f["id"] == ids["fund_account_id"])["current_balance"] == 300_000
        assert client.get(order_url + "/receipt.png").content == receipt
        assert client.get(STATUS).json()["pending_restore"] is None
        assert not list(staged.glob("pending.*"))
        before, = folder.glob("oc11_before-restore_*.db")
        with closing(sqlite3.connect(before)) as db:
            assert db.execute("SELECT status FROM sales_orders").fetchone()[0] == "VOID"
        with closing(database.connect()) as db:
            assert not db.execute("PRAGMA foreign_key_check").fetchall()

    with cashier_client(main.app):
        assert list(folder.glob("oc11_before-restore_*.db")) == [before]


def test_only_listed_compatible_files_are_allowed(cashier_client):
    folder = settings.default_backup_folder()
    with cashier_client(main.app) as client:
        for name in ("other.db", "oc11_2026-02-30.db", "oc11_preserved_.._daily.db",
                     "oc11_preserved_20261006-100000_latest.db", "oc11_before-upgrade_v0-v1_20261006-100000.db"):
            shutil.copyfile(folder / LATEST, folder / name)
        (folder / "oc11_2026-10-01.db").write_bytes(b"not a database")
        (folder / "oc11_2026-10-02.db").touch()
        with closing(sqlite3.connect(folder / "oc11_2026-10-03.db")) as db:
            db.execute("CREATE TABLE unrelated(id INTEGER)")
        future = folder / "oc11_2026-10-04.db"
        shutil.copyfile(folder / LATEST, future)
        with closing(sqlite3.connect(future)) as db:
            db.execute(f"PRAGMA user_version={database.SCHEMA_VERSION + 1}")
        files = {f["name"]: f for f in client.get(FILES).json()}
        assert "oc11_preserved_20261006-100000_latest.db" in files
        assert "oc11_before-upgrade_v0-v1_20261006-100000.db" in files
        assert files[LATEST]["order_count"] == 0 and files[LATEST]["latest_order_date"] is None
        for name in ("../" + LATEST, "backups/" + LATEST, ".\\" + LATEST, str(folder / LATEST),
                     "other.db", "oc11_2026-02-30.db", "oc11_preserved_.._daily.db"):
            assert name not in files
            assert request(client, name).status_code == 400
        for day in range(1, 5):
            name = f"oc11_2026-10-0{day}.db"
            assert files[name]["error"]
            assert request(client, name).status_code == 400
        assert "mới hơn" in files[future.name]["error"]
        assert request(client, confirm="khoi phuc").status_code == 422
        assert not (settings.get_data_dir() / "restore/pending.json").exists()


def test_symlinks_are_not_candidates(cashier_client):
    folder = settings.default_backup_folder()
    with cashier_client(main.app) as client:
        try:
            (folder / YESTERDAY).symlink_to(folder / LATEST)
        except OSError:
            pytest.skip("Symlinks are unavailable")
        assert YESTERDAY not in [entry["name"] for entry in client.get(FILES).json()]
        assert request(client, YESTERDAY).status_code == 400


def test_restore_routes_are_local_only(cashier_client):
    with cashier_client(main.app, client=("192.168.1.42", 50000)) as client:
        assert client.get(FILES).status_code == 403
        assert request(client).status_code == 403
        assert client.delete(RESTORE).status_code == 403


def queue_empty_backup_then_add_order(client):
    assert request(client).status_code == 200
    with closing(database.connect()) as db, db:
        db.execute("INSERT INTO sales_orders(order_code, order_time) VALUES ('new', CURRENT_TIMESTAMP)")
    assert client.post("/api/backup/run").status_code == 200
    assert order_count(settings.get_data_dir() / "restore/pending.db") == 0
    assert order_count(settings.default_backup_folder() / LATEST) == 1


def test_cancel_removes_files_and_prevents_restore(cashier_client):
    with cashier_client(main.app) as client:
        queue_empty_backup_then_add_order(client)
        assert request(client).status_code == 400
        assert client.delete(RESTORE).status_code == 200
        assert not list((settings.get_data_dir() / "restore").glob("pending.*"))
        assert client.get(STATUS).json()["pending_restore"] is None
    with cashier_client(main.app):
        assert order_count(database.get_db_path()) == 1
        assert not list(settings.default_backup_folder().glob("oc11_before-restore_*.db"))


@pytest.mark.parametrize("failure", ["swap", "init", "changed", "snapshot"])
def test_failed_restore_keeps_current_data_and_reports_error(cashier_client, monkeypatch, failure):
    with cashier_client(main.app) as client:
        queue_empty_backup_then_add_order(client)
    live = database.get_db_path()
    pending = settings.get_data_dir() / "restore/pending.db"
    replace = os.replace

    def fail_replace(src, dest):
        if (failure == "swap" and Path(dest) == live) or (
            failure == "snapshot" and Path(dest).name.startswith("oc11_before-restore_")
        ):
            raise OSError("simulated outage")
        replace(src, dest)

    monkeypatch.setattr(os, "replace", fail_replace)
    if failure == "changed":
        shutil.copyfile(settings.default_backup_folder() / LATEST, pending)
    if failure == "init":
        def fail_after_install():
            if order_count(live) == 0:
                with closing(database.connect()) as db, db:
                    db.execute("DROP TABLE sales_orders")
                raise RuntimeError("migration failed")
            database.init_db()

        monkeypatch.setattr(main, "init_db", fail_after_install)

    with cashier_client(main.app) as client:
        assert order_count(live) == 1
        assert client.get("/api/health").status_code == 200
        status = client.get(STATUS).json()
        assert status["pending_restore"] is None
        assert "Không thể khôi phục" in status["restore_error"]
        assert not pending.exists()
    with cashier_client(main.app):
        assert order_count(live) == 1


def test_interrupted_after_replace_recovers_on_next_startup(cashier_client, monkeypatch):
    with cashier_client(main.app) as client:
        queue_empty_backup_then_add_order(client)
    live = database.get_db_path()
    replace = os.replace

    def interrupt_after_replace(src, dest):
        replace(src, dest)
        if Path(dest) == live:
            raise SystemExit("power loss")

    with monkeypatch.context() as patch:
        patch.setattr(os, "replace", interrupt_after_replace)
        with pytest.raises(SystemExit):
            backup_restore.initialize_database(main._upgrade_and_initialize)
    assert order_count(live) == 0
    with cashier_client(main.app) as client:
        assert order_count(live) == 1
        assert "gián đoạn" in client.get(STATUS).json()["restore_error"]
        assert not list(live.parent.glob("*.rollback"))


def test_restore_legacy_snapshot_runs_pre_upgrade_backup(cashier_client):
    folder = settings.default_backup_folder()
    with cashier_client(main.app) as client:
        shutil.copyfile(folder / LATEST, folder / YESTERDAY)
        with closing(sqlite3.connect(folder / YESTERDAY)) as db, db:
            db.execute("DROP TABLE app_meta")
            db.execute("PRAGMA user_version=0")
        assert request(client, YESTERDAY).status_code == 200
    with cashier_client(main.app):
        old, = folder.glob("oc11_before-upgrade_*.db")
        with closing(sqlite3.connect(old)) as db:
            assert db.execute("PRAGMA user_version").fetchone()[0] == 0
        with closing(database.connect()) as db:
            assert db.execute("PRAGMA user_version").fetchone()[0] == database.SCHEMA_VERSION
            assert db.execute("SELECT value FROM app_meta WHERE key='database_id'").fetchone()


def test_restore_captures_committed_wal_before_swap(cashier_client, tmp_path):
    live = database.get_db_path()
    wal = Path(str(live) + "-wal")
    with cashier_client(main.app) as client:
        assert request(client).status_code == 200

    # Recreate the disk state of a process that exited before its last checkpoint.
    with closing(database.connect()) as db:
        db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        db.execute("INSERT INTO sales_orders(order_code, order_time) VALUES ('WAL', CURRENT_TIMESTAMP)")
        db.commit()
        shutil.copyfile(live, tmp_path / "base")
        shutil.copyfile(wal, tmp_path / "wal")
    assert order_count(tmp_path / "base") == 0
    shutil.copyfile(tmp_path / "base", live)
    shutil.copyfile(tmp_path / "wal", wal)
    with cashier_client(main.app) as client:
        assert client.get(STATUS).json()["restore_error"] is None
        assert order_count(live) == 0
        before, = settings.default_backup_folder().glob("oc11_before-restore_*.db")
        assert order_count(before) == 1
