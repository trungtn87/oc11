import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
from pathlib import Path
from threading import Event
from unittest.mock import Mock

import pytest

from backend.app import backup, database, settings
from backend.app.main import app
from backend.tests.test_sales import seed_sale_data


class Clock:
    now = 0

    def advance(self, seconds):
        with backup.worker.condition:
            self.now += seconds
            backup.worker.condition.notify_all()


@pytest.fixture
def clock(monkeypatch):
    clock = Clock()
    monkeypatch.setattr(backup.worker, "clock", lambda: clock.now)
    return clock


def wait_until(predicate):
    with backup.worker.condition:
        assert backup.worker.condition.wait_for(predicate, timeout=10), backup.worker.status()


def idle():
    return not backup.worker.status()["pending"]


def write_group(client, index):
    response = client.post("/api/item-groups", json={"name": f"Group {index}", "is_active": True})
    assert response.status_code == 201, response.text


def groups(path):
    with closing(sqlite3.connect(path)) as db:
        return {row[0] for row in db.execute("SELECT name FROM item_groups WHERE name LIKE 'Group %'")}


def test_burst_coalesces_and_includes_every_write(cashier_client, clock, monkeypatch):
    latest = settings.default_backup_folder() / "oc11_latest.db"
    with cashier_client(app) as client:
        snapshot = Mock(wraps=backup._snapshot_database)
        monkeypatch.setattr(backup, "_snapshot_database", snapshot)
        for i in range(50):
            write_group(client, i)
            clock.advance(0.05)
        clock.advance(4)
        assert client.get("/api/backup/status").json()["pending"]
        snapshot.assert_not_called()
        clock.advance(1)
        wait_until(idle)
        status = client.get("/api/backup/status").json()
        assert not status["pending"] and not status["last_error"]
        assert datetime.fromisoformat(status["last_success_at"]).tzinfo
        assert groups(latest) == {f"Group {i}" for i in range(50)}
    snapshot.assert_called_once()


def test_continuous_writes_cannot_postpone_backup_past_30_seconds(cashier_client, clock):
    with cashier_client(app) as client:
        for i in range(10):
            write_group(client, i)
            clock.advance(3)
        wait_until(idle)
        assert groups(settings.default_backup_folder() / "oc11_latest.db") == {
            f"Group {i}" for i in range(10)
        }


@pytest.mark.parametrize("manual", [False, True])
def test_writes_during_copy_are_not_lost_or_blocked(cashier_client, clock, monkeypatch, manual):
    snapshot = backup._snapshot_database
    entered, release, manual_started = Event(), Event(), Event()
    copies = []

    def paused_snapshot(temp):
        snapshot(temp)
        copies.append(groups(temp))
        if len(copies) == 1:
            entered.set()
            assert release.wait(10)

    def run_manual():
        manual_started.set()
        return backup.backup_database()

    with cashier_client(app) as client, ThreadPoolExecutor(max_workers=1) as pool:
        monkeypatch.setattr(backup, "_snapshot_database", paused_snapshot)
        write_group(client, 1)
        clock.advance(5)
        assert entered.wait(10)
        try:
            assert client.get("/api/backup/status").json()["pending"]
            write_group(client, 2)
            if manual:
                result = pool.submit(run_manual)
                assert manual_started.wait(10)
                assert not result.done()
            else:
                clock.advance(5)
            assert copies == [{"Group 1"}]
        finally:
            release.set()
        if manual:
            assert result.result(timeout=10)["last_error"] is None
        wait_until(idle)
    assert copies == [{"Group 1"}, {"Group 1", "Group 2"}]


def test_drive_failure_retries_with_backoff_and_recovers(cashier_client, tmp_path, clock, monkeypatch):
    drive = tmp_path / "drive"
    folder = drive / "OC11_Backup"
    settings.update_settings(lambda data: data.update(backup_folder=str(folder)))
    with cashier_client(app) as client:
        ids = seed_sale_data(database.get_db_path())
        previous = client.get("/api/backup/status").json()["last_success_at"]
        drive.rename(tmp_path / "offline")
        drive.touch()
        copy = Mock(wraps=backup._copy_database)
        monkeypatch.setattr(backup, "_copy_database", copy)
        backup.request_backup("change")
        clock.advance(5)
        wait_until(lambda: backup.worker.status()["last_error"])
        status = client.get("/api/backup/status").json()
        assert status["pending"] and status["last_error"]
        assert status["last_success_at"] == previous
        assert client.get("/api/backup-health").json() == {
            "last_success_at": previous, "has_error": True,
        }
        order = client.post("/api/sales/orders", json={
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        })
        assert order.status_code == 201
        for attempt, delay in enumerate([5, 10, 20, 40, 80, 160, 300, 300], 1):
            with backup.worker.condition:
                assert backup.worker._delay() == delay
            clock.advance(delay)
            wait_until(lambda: copy.call_count > attempt and not backup.worker._active)
        drive.unlink()
        clock.advance(300)
        wait_until(idle)
        assert not client.get("/api/backup-health").json()["has_error"]
        assert client.get("/api/backup/status").json()["last_error"] is None
        with closing(sqlite3.connect(folder / "oc11_latest.db")) as db:
            assert db.execute("SELECT id FROM sales_orders").fetchone() == (order.json()["id"],)


def test_startup_error_retries_without_writes_and_shutdown_attempts_once(cashier_client, clock, monkeypatch):
    copy = Mock(side_effect=OSError("offline"))
    monkeypatch.setattr(backup, "_copy_database", copy)
    with cashier_client(app):
        assert copy.call_count == 1
        clock.advance(5)
        wait_until(lambda: copy.call_count == 2 and not backup.worker._active)
    assert copy.call_count == 3
    assert backup.worker.status()["last_error"] == "offline"


def test_forced_exit_keeps_committed_changes_for_next_startup(cashier_client):
    # Like taskkill /F, os._exit skips lifespan shutdown, finally and atexit.
    subprocess.run([sys.executable, "-c", """
import os
from fastapi.testclient import TestClient
from backend.app import backup
from backend.app.main import app

backup.worker.clock = lambda: 0
with TestClient(app, base_url="http://127.0.0.1:8000", client=("127.0.0.1", 50000),
                headers={"X-OC11-Local": "1"}) as client:
    assert client.post("/api/auth/setup", json={"pin": "001234"}).status_code == 201
    assert client.post("/api/item-groups", json={"name": "Group 1", "is_active": True}).status_code == 201
    assert backup.worker.status()["pending"]
    os._exit(0)
"""], cwd=Path(__file__).resolve().parents[2], check=True, timeout=30)
    latest = settings.default_backup_folder() / "oc11_latest.db"
    assert groups(latest) == set()
    assert groups(database.get_db_path()) == {"Group 1"}
    with cashier_client(app):
        assert groups(latest) == {"Group 1"}


def test_disabled_backups_ignore_writes_until_folder_selection(cashier_client, clock):
    settings.update_settings(lambda data: data.update(backup_enabled=False))
    latest = settings.default_backup_folder() / "oc11_latest.db"
    with cashier_client(app) as client:
        write_group(client, 1)
        assert idle() and not latest.exists()
        status = client.post("/api/backup/use-local-folder").json()
        assert status["last_success_at"] and not status["pending"]
        assert groups(latest) == {"Group 1"}
        write_group(client, 2)
        assert not idle()
    assert groups(latest) == {"Group 1", "Group 2"}


def test_partial_startup_backup_does_not_report_success(cashier_client, monkeypatch):
    monkeypatch.setattr(backup.shutil, "copy2", Mock(side_effect=OSError("disk full")))
    with cashier_client(app) as client:
        status = client.get("/api/backup/status").json()
        assert status["latest_file_exists"] and status["pending"]
        assert status["last_success_at"] is None
        remote = cashier_client(app, client=("192.168.1.42", 50000))
        assert remote.get("/api/backup/status").status_code == 403
        assert remote.get("/api/backup-health").json() == {"has_error": True, "last_success_at": None}
