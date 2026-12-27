import json
import os
import re
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import date, timedelta
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from threading import Event
from unittest.mock import Mock, patch

import pytest
from fastapi import routing
from fastapi.testclient import TestClient

from backend.app import backup, database, settings
from backend.app.main import app


def test_startup_uses_only_temporary_data(tmp_path, cashier_client):
    repo_data = Path(__file__).resolve().parents[1] / "data"

    def snapshot():
        return {p: p.stat().st_mtime_ns for p in [repo_data, *repo_data.rglob("*")] if p.exists()}

    before = snapshot()
    assert database.get_db_path().is_relative_to(tmp_path)
    assert settings.get_data_dir().is_relative_to(tmp_path)
    with cashier_client(app) as client:
        assert client.get("/api/health").status_code == 200
    assert database.get_db_path().is_file()
    assert settings.get_settings_path().is_file()
    assert (settings.default_backup_folder() / "oc11_latest.db").is_file()
    assert snapshot() == before


def test_sqlite_migrates_referenced_items_during_startup():
    with database.connect() as db:
        assert db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        assert db.execute("PRAGMA busy_timeout").fetchone()[0] == 10000
        db.executescript("""
            CREATE TABLE units (id INTEGER PRIMARY KEY);
            CREATE TABLE item_groups (id INTEGER PRIMARY KEY);
            INSERT INTO units VALUES (1);
            INSERT INTO item_groups VALUES (2);
            CREATE TABLE items (id INTEGER PRIMARY KEY, name, item_group_id, unit_id, note, is_active);
            CREATE TABLE child (item_id REFERENCES items(id) ON DELETE CASCADE);
            INSERT INTO items VALUES (3, 'A', 2, 1, NULL, 1);
        """)
        db.execute("INSERT INTO child VALUES (3)")
        assert db.in_transaction
        database.migrate_legacy_items(db)
        assert db.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert db.execute("SELECT item_id FROM child").fetchone()[0] == 3
        assert tuple(db.execute("SELECT default_unit_id, smallest_unit_id FROM items").fetchone()) == (1, 1)
        assert not db.execute("PRAGMA foreign_key_check").fetchall()


@pytest.mark.parametrize("failure", ["settings", "folder"])
def test_failed_backup_does_not_break_startup_or_payment(monkeypatch, tmp_path, failure, cashier_client):
    from backend.tests.test_sales import seed_sale_data

    if failure == "settings":
        monkeypatch.setattr(backup, "load_settings", Mock(side_effect=PermissionError("denied")))
    else:
        blocked = tmp_path / "blocked"
        blocked.touch()
        settings.update_settings(lambda data: data.update(backup_folder=str(blocked / "drive")))

    with cashier_client(app) as client:
        ids = seed_sale_data(database.get_db_path())
        order = client.post("/api/sales/orders", json={
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        })
        assert order.status_code == 201
        paid = client.post(f"/api/sales/orders/{order.json()['id']}/pay", json={
            "fund_account_id": ids["fund_account_id"], "actual_received_amount": 150_000,
        })
        assert paid.status_code == 200
        assert paid.json()["status"] == "PAID"
        assert client.get("/api/backup/status").json()["last_error"]
    with database.connect() as db:
        balance = db.execute(
            "SELECT current_balance FROM fund_accounts WHERE id = ?", (ids["fund_account_id"],)
        ).fetchone()[0]
        assert balance == 150_000


def test_failed_daily_copy_preserves_previous_backup(monkeypatch):
    database.init_db()
    assert backup.backup_database()["last_error"] is None
    daily, = settings.default_backup_folder().glob("oc11_????-??-??.db")
    previous = daily.read_bytes()

    def interrupt(source, destination):
        destination.write_bytes(b"partial")
        raise OSError("disk full")

    monkeypatch.setattr(backup.shutil, "copy2", interrupt)
    assert backup.backup_database()["last_error"] == "disk full"
    assert daily.read_bytes() == previous
    assert not daily.with_suffix(".db.tmp").exists()


def test_retention_keeps_recent_days_month_ends_and_unrelated_files(tmp_path, monkeypatch):
    today = date(2026, 4, 30)
    days = [today - timedelta(days=n) for n in range(90)]
    protected = {
        "oc11_preserved_20260401-000000_daily.db", "oc11_latest.db",
        "oc11_2026-02-30.db", "oc11_2026-05-01.db", "other.db",
    }
    for name in protected | {f"oc11_{day}.db" for day in days}:
        (tmp_path / name).touch()
    # An explicitly configured live database must never be pruned.
    protected.add("oc11_2026-02-01.db")
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11_2026-02-01.db"))
    backup._prune_daily_backups(tmp_path, today)
    assert {p.name for p in tmp_path.glob("*.db")} == (
        protected | {f"oc11_{day}.db" for day in days[:30]}
        | {"oc11_2026-03-31.db", "oc11_2026-02-28.db", "oc11_2026-01-31.db"}
    )


def test_initial_and_recovered_settings_are_atomic(caplog):
    path = settings.get_settings_path()
    with patch.object(os, "replace", wraps=os.replace) as replace:
        defaults = settings.load_settings()
        replace.assert_called_once_with(path.with_suffix(".tmp"), path)
    path.write_text("{broken", encoding="utf-8")
    assert settings.load_settings() == defaults
    bad, = path.parent.glob("settings.json.*.bad")
    assert bad.read_text(encoding="utf-8") == "{broken"
    assert bad.name in caplog.text
    assert json.loads(path.read_text(encoding="utf-8")) == defaults


def test_settings_updates_are_serialized():
    first_started, second_started = Event(), Event()

    def change_printer(data):
        first_started.set()
        assert second_started.wait(5)
        data["kitchen_printer_name"] = "Kitchen"

    def change_folder():
        assert first_started.wait(5)
        second_started.set()
        settings.update_settings(lambda data: data.update(backup_folder="Drive"))

    with ThreadPoolExecutor(max_workers=2) as pool:
        printer = pool.submit(settings.update_settings, change_printer)
        folder = pool.submit(change_folder)
        printer.result()
        folder.result()
    saved = settings.load_settings()
    assert saved["kitchen_printer_name"] == "Kitchen"
    assert saved["backup_folder"] == "Drive"


@pytest.mark.parametrize("method,path", [
    ("GET", "/api/backup/status"), ("POST", "/api/backup/select-folder"),
    ("POST", "/api/backup/run"), ("POST", "/api/backup/pos-reports"),
    ("POST", "/api/backup/use-local-folder"), ("GET", "/api/pos/settings"),
    ("PUT", "/api/pos/settings"), ("GET", "/api/employees"), ("POST", "/api/employees"),
    ("PUT", "/api/employees/NV01"), ("POST", "/api/employees/NV01/stop"), ("GET", "/api/payroll"),
])
def test_sensitive_routes_reject_remote_clients(method, path, cashier_client):
    client = cashier_client(app, client=("192.168.1.42", 50000))
    assert client.request(method, path).status_code == 403


def test_local_checks_and_runtime(monkeypatch, cashier_client):
    monkeypatch.setenv("OC11_RUNTIME_TOKEN", "private")
    with cashier_client(app) as client:
        assert "runtime_token" not in client.get("/api/runtime").json()
        assert client.get("/api/backup/status").status_code == 200
        for headers in ({"Host": "other.example"}, {"Sec-Fetch-Site": "cross-site"}, {"X-OC11-Local": ""}):
            assert client.get("/api/backup/status", headers=headers).status_code == 403


def test_every_api_route_checks_source_before_database():
    # Recent FastAPI versions keep included routers nested in app.routes.
    routes = getattr(routing, "iter_route_contexts", iter)(app.routes)
    protected = {
        (method, route.path)
        for route in routes
        if getattr(route, "path", "").startswith("/api/")
        and route.path not in {"/api/health", "/api/runtime"}
        for method in getattr(route, "methods", None) or ()
    }
    assert {("POST", "/api/sales/orders"), ("GET", "/api/backup/files")} <= protected
    invalid_headers = [
        {},
        {"X-OC11-Local": "1", "Host": "outside.example"},
        {"X-OC11-Local": "1", "Sec-Fetch-Site": "cross-site"},
    ]
    with TestClient(app, base_url="http://localhost:8000", client=("127.0.0.1", 50000)) as client:
        with patch.object(sqlite3, "connect", side_effect=AssertionError("unexpected database access")):
            for method, template in sorted(protected):
                path = re.sub(r"\{[^}]+\}", "1", template)
                for headers in invalid_headers:
                    response = client.request(method, path, headers=headers)
                    assert response.status_code == 403, (method, path, headers, response.text)
                    assert "access-control-allow-origin" not in response.headers


@pytest.mark.parametrize("path", ["/api/health", "/api/runtime"])
def test_launcher_only_needs_allowed_host(path):
    with TestClient(app, base_url="http://127.0.0.1:8000") as client:
        for host in ("localhost", "LOCALHOST:8000", "127.0.0.1:8000", "[::1]:8000"):
            reply = client.get(path, headers={"Host": host})
            assert reply.status_code == 200
            if path == "/api/health":
                assert reply.json() == {"status": "ok"}
            else:
                assert set(reply.json()) == {"app", "pid", "executable", "build_version", "version", "commit"}
        for host in ("testserver", "localhost.example", "localhost:abc", "localhost:65536", ""):
            assert client.get(path, headers={"Host": host}).status_code == 403
        assert client.get(path + "/").status_code == 403


def test_lan_requires_explicit_hosts_and_keeps_cashier_routes_local(monkeypatch, cashier_client):
    with cashier_client(app, client=("192.168.1.42", 50000)) as client:
        headers = {"Host": "oc11.lan:8000", "Sec-Fetch-Site": "same-origin"}
        assert client.get("/api/items", headers=headers).status_code == 403
        monkeypatch.setenv("OC11_ALLOWED_HOSTS", "192.168.1.10, OC11.LAN , ")
        assert client.get("/api/items", headers=headers).status_code == 200
        assert client.get("/api/items", headers={"Host": "192.168.1.10:8000"}).status_code == 200
        assert client.get("/api/health", headers=headers).status_code == 200
        assert client.get("/api/backup/status", headers=headers).status_code == 403
        assert client.get("/api/items", headers={"Host": "other.oc11.lan"}).status_code == 403


def test_invalid_source_headers_are_rejected(cashier_client):
    with cashier_client(app) as client:
        for headers in (
            {"X-OC11-Local": "0"}, {"Sec-Fetch-Site": "same-site"}, {"Sec-Fetch-Site": "none"},
            [("Sec-Fetch-Site", "same-origin"), ("Sec-Fetch-Site", "cross-site")],
            [("X-OC11-Local", "1"), ("X-OC11-Local", "0")],
            [("Host", "localhost"), ("Host", "outside.example")],
        ):
            assert client.get("/api/items", headers=headers).status_code == 403
        assert client.get("/api/not-registered", headers={"X-OC11-Local": ""}).status_code == 403
        assert client.get("/api/not-registered").status_code == 404


def test_rejected_order_and_payment_leave_sales_stock_and_funds_intact(cashier_client):
    from backend.tests.test_sales import seed_sale_data

    def snapshot():
        with closing(database.connect()) as db:
            return tuple(db.iterdump())

    with cashier_client(app) as client:
        ids = seed_sale_data(database.get_db_path())
        payload = {"items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}]}
        order = client.post("/api/sales/orders", json=payload)
        assert order.status_code == 201
        pay = f"/api/sales/orders/{order.json()['id']}/pay"
        payment = {"fund_account_id": ids["fund_account_id"], "actual_received_amount": 150_000}
        before = snapshot()
        assert client.post("/api/sales/orders", json=payload, headers={"Host": "bad.example"}).status_code == 403
        assert client.post(pay, json=payment, headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403
        assert client.post(pay, json=payment, headers={"X-OC11-Local": ""}).status_code == 403
        assert snapshot() == before
        assert client.post(pay, json=payment).status_code == 200


def load_module(name, path):
    spec = spec_from_file_location(name, path)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("docs", [False, True])
def test_portable_docs_require_opt_in(monkeypatch, docs):
    monkeypatch.setenv("OC11_PORTABLE_ROOT", str(settings.get_data_dir()))
    monkeypatch.delenv("OC11_ENABLE_DOCS", raising=False)
    if docs:
        monkeypatch.setenv("OC11_ENABLE_DOCS", "1")
    portable = load_module("backend.app.portable", Path(database.__file__).with_name("main.py"))
    client = TestClient(portable.app)
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert client.get(path).status_code == (200 if docs else 404)


def test_launcher_binding_and_takeover(monkeypatch):
    path = Path(__file__).resolve().parents[2] / "launcher.py"
    with patch.dict(os.environ):
        os.environ.pop("OC11_BIND_HOST", None)
        launcher = load_module("launcher", path)
        assert launcher.APP_BIND_HOST == "127.0.0.1"
        os.environ["OC11_BIND_HOST"] = "0.0.0.0"
        assert load_module("launcher", path).APP_BIND_HOST == "0.0.0.0"

    handle = launcher.handle_existing_instance
    terminate = Mock(return_value=True)
    runtime = {"pid": "invalid"}
    image = Mock(return_value="OC11.exe")
    pid = os.getpid() + 10
    monkeypatch.setattr(launcher, "probe_runtime", lambda: runtime)
    monkeypatch.setattr(launcher, "listener_pid", lambda port: pid if port == 8000 else None)
    monkeypatch.setattr(launcher, "process_image_name", image)
    monkeypatch.setattr(launcher, "terminate_process", terminate)
    monkeypatch.setattr(launcher, "notify_error", Mock())
    monkeypatch.setattr(launcher, "wait_for_port_release", lambda: True)
    assert handle(True)
    runtime["pid"] = pid + 1
    assert handle(True)
    runtime["pid"] = pid
    image.return_value = "other.exe"
    assert handle(True)
    terminate.assert_not_called()
    image.return_value = "OC11.EXE"
    assert not handle(True)
    terminate.assert_called_once_with(pid)

    # A legacy server with no runtime response must also match the image.
    monkeypatch.setattr(launcher, "probe_runtime", lambda: None)
    image.return_value = "python.exe"
    assert handle(True)
    terminate.assert_called_once_with(pid)


def create_legacy_db():
    with closing(database.connect()) as db, db:
        db.execute("CREATE TABLE legacy (value TEXT)")
        db.execute("INSERT INTO legacy VALUES ('dữ liệu cũ')")


def assert_legacy_db(path):
    with closing(sqlite3.connect(path)) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 0
        assert db.execute("SELECT value FROM legacy").fetchone()[0] == "dữ liệu cũ"
        assert not db.execute("SELECT 1 FROM sqlite_master WHERE name='app_meta'").fetchone()


def test_upgrade_snapshots_legacy_database_once_and_keeps_id(tmp_path):
    folder = tmp_path / "drive"
    settings.update_settings(lambda data: data.update(backup_folder=str(folder)))
    create_legacy_db()
    ids = []
    for _ in range(2):
        with TestClient(app), closing(database.connect()) as db:
            assert db.execute("PRAGMA user_version").fetchone()[0] == database.SCHEMA_VERSION
            assert db.execute("SELECT value FROM legacy").fetchone()[0] == "dữ liệu cũ"
            ids.append(db.execute("SELECT value FROM app_meta WHERE key='database_id'").fetchone()[0])
        snapshot, = folder.glob(f"oc11_before-upgrade_v0-v{database.SCHEMA_VERSION}_*.db")
        assert_legacy_db(snapshot)
    assert ids[0] == ids[1]


@pytest.mark.parametrize("block_local", [False, True])
def test_upgrade_requires_snapshot_even_when_regular_backup_disabled(tmp_path, block_local):
    blocked = tmp_path / "drive"
    blocked.touch()
    settings.update_settings(lambda data: data.update(backup_enabled=False, backup_folder=str(blocked)))
    create_legacy_db()
    local = settings.default_backup_folder()
    if block_local:
        local.touch()
        with pytest.raises(RuntimeError, match="Dừng nâng cấp") as error:
            with TestClient(app):
                pytest.fail("Startup should stop before changing the schema")
        assert str(local) in str(error.value) and str(blocked) in str(error.value)
        assert_legacy_db(database.get_db_path())
    else:
        with TestClient(app):
            snapshot, = local.glob("oc11_before-upgrade_*.db")
            assert_legacy_db(snapshot)
            assert not (local / "oc11_latest.db").exists()


def test_upgrade_retention_keeps_five_and_leaves_other_backups():
    create_legacy_db()
    folder = settings.default_backup_folder()
    folder.mkdir()
    protected = folder / "oc11_before-upgrade_notes.db"
    protected.touch()
    previous = [folder / f"oc11_before-upgrade_v0-v1_2026010{day}-120000.db" for day in range(1, 7)]
    for index, path in enumerate(previous):
        path.touch()
        os.utime(path, (index, index))
    backup.backup_before_upgrade()
    files = set(folder.glob("*.db"))
    assert files.intersection(previous) == set(previous[2:])
    assert len(files) == 6 and protected in files


def test_failed_migration_does_not_mark_version(monkeypatch):
    create_legacy_db()
    monkeypatch.setattr(database, "init_employee_management", Mock(side_effect=RuntimeError("migration")))
    with pytest.raises(RuntimeError, match="migration"):
        with TestClient(app):
            pytest.fail("Startup should fail")
    assert_legacy_db(database.get_db_path())
    snapshot, = settings.default_backup_folder().glob("oc11_before-upgrade_*.db")
    assert_legacy_db(snapshot)


def test_upgrade_v1_keeps_closed_days_and_reopenings_across_restarts(tmp_path, cashier_client):
    folder = tmp_path / "drive"
    settings.update_settings(lambda data: data.update(backup_folder=str(folder)))
    day = "2025-11-12"
    record = (7, day, day + "T22:30", '{"day":"2025-11-12"}', '{"1":50000}', "Đã đếm")
    database.init_db()
    with closing(database.connect()) as db, db:
        db.execute("DROP TABLE daily_reopenings")
        db.execute("PRAGMA user_version = 1")
        db.execute("INSERT INTO daily_reconciliations VALUES (?,?,?,?,?,?)", record)
    url = "/api/reports/closing"
    with cashier_client(app) as client:
        assert client.get(url, params={"day": day}).json()["is_closed"]
        assert client.post(url + "/reopen", json={
            "day": day, "reconciliation_id": 7, "reason": "Còn bàn mở",
        }).status_code == 201
    with cashier_client(app) as client:
        result = client.get(url, params={"day": day}).json()
        assert not result["is_closed"] and result["history"][0]["reopen_reason"] == "Còn bàn mở"
    snapshot, = folder.glob(f"oc11_before-upgrade_v1-v{database.SCHEMA_VERSION}_*.db")
    with closing(sqlite3.connect(snapshot)) as before, closing(database.connect()) as after:
        assert before.execute("PRAGMA user_version").fetchone()[0] == 1
        assert not before.execute("SELECT 1 FROM sqlite_master WHERE name='daily_reopenings'").fetchone()
        for db in (before, after):
            assert tuple(db.execute("SELECT * FROM daily_reconciliations").fetchone()) == record
