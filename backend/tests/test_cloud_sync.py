"""Tests for Hybrid Local-First Cloudflare Sync (outbox, push, pull, conflicts, LAN printers intact)."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from fastapi.testclient import TestClient

from backend.app import cloud_sync
from backend.app.database import connect, init_db
from backend.app.pos_printing import unsent_items
from backend.app.purchase_receipts import PurchaseReceiptInput, purchase_hash
from backend.app.stocktake import StocktakeBatchInput, fingerprint


def _seed_basic(db: sqlite3.Connection) -> None:
    db.execute("INSERT INTO item_groups(id, name, is_active) VALUES (1, 'Hải sản', 1)")
    db.execute("INSERT INTO units(id, name, is_active) VALUES (1, 'kg', 1), (2, 'g', 1)")
    db.execute(
        "INSERT INTO items(id, name, item_group_id, default_unit_id, smallest_unit_id, is_active, is_stock_tracked) "
        "VALUES (1, 'Ốc hương', 1, 1, 2, 1, 1)"
    )
    db.execute(
        "INSERT INTO item_unit_conversions(item_id, unit_id, quantity_in_smallest_unit, is_active) "
        "VALUES (1, 1, 1000, 1), (1, 2, 1, 1)"
    )
    db.execute("INSERT INTO suppliers(id, name) VALUES (1, 'Chợ hải sản')")
    db.execute(
        "INSERT INTO fund_accounts(id, name, type, current_balance, is_active, is_default) "
        "VALUES (1, 'Tiền mặt', 'CASH', 5000000, 1, 1)"
    )
    db.execute(
        "INSERT INTO app_meta(key, value) VALUES ('cloud_sync_enabled', '1'), "
        "('cloud_sync_url', 'https://oc11-sync-api.test.workers.dev'), "
        "('cloud_sync_token', '" + ("a" * 64) + "')"
    )


def test_offline_outbox_push_and_pull_android_events(tmp_path: Path, monkeypatch) -> None:
    db_path = tmp_path / "test_cloud.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))
    init_db()

    with connect() as db, db:
        _seed_basic(db)
        # 1. Simulate offline sale order queued inside local transaction
        db.execute(
            """
            INSERT INTO sales_orders (
                order_code, order_time, business_day, status, total_amount, version,
                order_type, settlement_status
            ) VALUES ('BH000001', '2026-12-29T18:00:00', '2026-12-29', 'OPEN', 120000, 1, 'DINE_IN', 'DEBT')
            """
        )
        order_id = db.execute("SELECT id FROM sales_orders WHERE order_code = 'BH000001'").fetchone()[0]
        sync_id = cloud_sync.enqueue_sale_order(db, order_id)
        assert sync_id is not None

    # Mock remote Worker transport
    pushed_batches: list[dict] = []
    purchase_doc = {
        "client_sync_id": "mb-cloud-pr-001",
        "supplier_id": 1,
        "receipt_time": "2026-12-29T09:00",
        "description": "Nhập chợ sáng",
        "shipping_fee": 30000,
        "goods_payable_amount": 450000,
        "payment_status": "DEBT",
        "items": [{"item_id": 1, "unit_id": 1, "quantity": 2.0, "unit_price": 225500}],
    }
    pr_hash = purchase_hash(PurchaseReceiptInput.model_validate(purchase_doc))

    stk_doc = {
        "client_sync_id": "mb-cloud-stk-001",
        "reason": "Kiểm kho trưa",
        "items": [{"item_id": 1, "expected_quantity": 2000.0, "expected_revision": 1, "actual_quantity": 1900.0}],
    }
    stk_hash = fingerprint(StocktakeBatchInput.model_validate(stk_doc))

    remote_events = [
        {
            "server_seq": 10,
            "client_sync_id": "mb-cloud-pr-001",
            "device_id": "and-1",
            "entity_type": "PURCHASE_RECEIPT",
            "op_type": "ANDROID_PURCHASE_CREATE",
            "payload": {
                "receipt_code": "NK-MB-20261229-001",
                "payload": purchase_doc,
                "payload_hash": pr_hash,
            },
        },
        {
            "server_seq": 11,
            "client_sync_id": "mb-cloud-stk-001",
            "device_id": "and-1",
            "entity_type": "STOCKTAKE",
            "op_type": "ANDROID_STOCKTAKE_CREATE",
            "payload": {
                "adjustment_code": "KK-MB-20261229-001",
                "adjustment_time": "2026-12-29T12:00:00",
                "payload": stk_doc,
                "payload_hash": stk_hash,
                "items_resolved": [
                    {"item_id": 1, "currentQty": 2000.0, "actualQty": 1900.0, "delta": -100.0}
                ],
            },
        },
    ]

    def mock_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        assert headers.get("User-Agent") == "OC11-POS/1.0"
        if method == "POST" and url.endswith("/api/cloud-sync/push"):
            data = json.loads(body.decode("utf-8"))
            pushed_batches.append(data)
            return (
                200,
                {},
                json.dumps(
                    {
                        "results": [
                            {
                                "client_sync_id": op["client_sync_id"],
                                "status": "APPLIED",
                                "server_seq": 9,
                            }
                            for op in data["operations"]
                        ]
                    }
                ).encode("utf-8"),
            )
        if method == "GET" and "/api/cloud-sync/pull" in url:
            return (
                200,
                {},
                json.dumps({"latest_seq": 11, "open_conflicts": 0, "events": remote_events}).encode("utf-8"),
            )
        raise AssertionError(f"Unexpected call: {method} {url}")

    worker = cloud_sync.CloudSyncWorker(transport=mock_transport)
    status = worker.sync_once()
    assert status["online"] is True
    assert status["pending_outbox"] == 0
    assert status["last_seq"] == 11
    assert len(pushed_batches) == 1

    # Verify pulled purchase (with DEBT rounding -1000) & stocktake landed accurately
    with connect() as db:
        pr = db.execute(
            "SELECT receipt_code, goods_total, goods_rounding_amount, total_amount, actual_paid_amount "
            "FROM purchase_receipts WHERE client_sync_id = 'mb-cloud-pr-001'"
        ).fetchone()
        assert pr is not None
        assert pr["receipt_code"] == "NK-MB-20261229-001"
        assert pr["goods_total"] == 451000
        assert pr["goods_rounding_amount"] == -1000
        assert pr["total_amount"] == 481000
        assert pr["actual_paid_amount"] is None

        sa = db.execute(
            "SELECT adjustment_code FROM stock_adjustments WHERE client_sync_id = 'mb-cloud-stk-001'"
        ).fetchone()
        assert sa["adjustment_code"] == "KK-MB-20261229-001"

        qty = db.execute("SELECT SUM(quantity_delta) FROM inventory_movements WHERE item_id = 1").fetchone()[0]
        assert qty == 1900.0

        # Pulled Android events MUST NOT echo back into sync_outbox
        outbox_rows = db.execute("SELECT client_sync_id, status FROM sync_outbox").fetchall()
        assert len(outbox_rows) == 1
        assert outbox_rows[0]["status"] == "SYNCED"

    # Second pull of same events must be idempotent (no duplicate stock movement)
    worker.sync_once()
    with connect() as db:
        qty2 = db.execute("SELECT SUM(quantity_delta) FROM inventory_movements WHERE item_id = 1").fetchone()[0]
        assert qty2 == 1900.0


def test_offline_failure_keeps_outbox_pending_and_lan_printing_unaffected(tmp_path: Path, monkeypatch) -> None:
    db_path = tmp_path / "test_offline.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))
    init_db()

    with connect() as db, db:
        _seed_basic(db)
        cloud_sync.enqueue_outbox(
            db,
            op_type="SALE_ORDER_SYNC",
            entity_type="SALES_ORDER",
            entity_uid="uid-offline-1",
            payload={"order_code": "BH000099"},
        )

    def offline_transport(*args, **kwargs):
        raise OSError("Network unreachable")

    worker = cloud_sync.CloudSyncWorker(transport=offline_transport)
    status = worker.sync_once()
    assert status["online"] is False
    assert status["pending_outbox"] == 1
    assert "Network unreachable" in (status["last_error"] or "")

    # LAN kitchen printing helper still works identically with zero cloud dependency
    pending = unsent_items(
        [{"menu_item_id": 1, "menu_item_option_id": None, "name": "Ốc hương", "quantity": 2}],
        [{"items": [{"menu_item_id": 1, "menu_item_option_id": None, "name": "Ốc hương", "quantity": 1}]}],
    )
    assert len(pending) == 1 and pending[0]["quantity"] == 1.0


def test_pull_manager_menu_update_applies_without_echo(tmp_path: Path, monkeypatch) -> None:
    db_path = tmp_path / "test_mgr_menu.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))
    init_db()

    with connect() as db, db:
        _seed_basic(db)
        db.execute("INSERT INTO menu_groups(id, name, display_order, is_active) VALUES (1, 'Ốc xào', 1, 1)")
        db.execute("INSERT INTO units(id, name, is_active) VALUES (3, 'Phần', 1)")
        db.execute("INSERT INTO service_options(id, name, display_order, is_active) VALUES (1, 'Sốt bơ tỏi', 1, 1)")
        db.execute(
            """
            INSERT INTO menu_items(
                id, name, menu_group_id, sale_unit_id, base_price, is_active, sync_uid, row_version
            ) VALUES (1, 'Ốc hương', 1, 3, 75000, 1, 'legacy-menu_items-1', 1)
            """
        )
        db.execute(
            """
            INSERT INTO menu_item_options(
                id, menu_item_id, service_option_id, extra_price, is_active
            ) VALUES (1, 1, 1, 10000, 1)
            """
        )

    pull_events = [
        {
            "server_seq": 25,
            "client_sync_id": "mgr-menu-abc123",
            "device_id": "manager-web",
            "entity_type": "MENU_ITEM",
            "op_type": "MANAGER_MENU_UPDATE",
            "entity_uid": "legacy-menu_items-1",
            "payload": {
                "menu_item_id": 1,
                "sync_uid": "legacy-menu_items-1",
                "name": "Ốc hương lớn",
                "base_price": 85000,
                "is_active": True,
                "note": "Cập nhật giá từ xa",
                "row_version": 2,
                "options": [
                    {"id": 1, "service_option_id": 1, "extra_price": 15000, "is_active": True}
                ],
            },
        }
    ]

    def mock_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        if method == "GET" and "/api/cloud-sync/pull" in url:
            return (
                200,
                {},
                json.dumps({"latest_seq": 25, "open_conflicts": 0, "events": pull_events}).encode("utf-8"),
            )
        raise AssertionError(f"Unexpected call: {method} {url}")

    worker = cloud_sync.CloudSyncWorker(transport=mock_transport)
    status = worker.sync_once()
    assert status["online"] is True
    assert status["last_seq"] == 25

    with connect() as db:
        mi = db.execute(
            "SELECT name, base_price, is_active, note, row_version FROM menu_items WHERE id = 1"
        ).fetchone()
        assert mi["name"] == "Ốc hương lớn"
        assert mi["base_price"] == 85000
        assert mi["is_active"] == 1
        assert mi["note"] == "Cập nhật giá từ xa"
        assert mi["row_version"] == 2

        mio = db.execute("SELECT extra_price, is_active FROM menu_item_options WHERE id = 1").fetchone()
        assert mio["extra_price"] == 15000
        assert mio["is_active"] == 1

        # No echo row pushed into sync_outbox
        assert db.execute("SELECT COUNT(*) FROM sync_outbox").fetchone()[0] == 0


def test_phase5_coalescing_debounce_deferred_quota_and_restore_guard(tmp_path: Path, monkeypatch) -> None:
    from backend.app.backup import _export_sanitized_printer_settings

    db_path = tmp_path / "test_phase5.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))
    init_db()

    with connect() as db, db:
        _seed_basic(db)
        # 1. Coalescing: 2 rapid updates to same OPEN SALE_ORDER_SYNC -> 1 PENDING row
        id1 = cloud_sync.enqueue_outbox(
            db,
            op_type="SALE_ORDER_SYNC",
            entity_type="SALES_ORDER",
            entity_uid="uid-coalesce-1",
            payload={"order_code": "BH000777", "status": "OPEN", "total_amount": 10000},
            occurred_at="2020-01-01T10:00:00",
        )
        id2 = cloud_sync.enqueue_outbox(
            db,
            op_type="SALE_ORDER_SYNC",
            entity_type="SALES_ORDER",
            entity_uid="uid-coalesce-1",
            payload={"order_code": "BH000777", "status": "OPEN", "total_amount": 25000},
            occurred_at="2020-01-01T10:00:01",
        )
        assert id1 == id2
        cnt = db.execute("SELECT COUNT(*) FROM sync_outbox WHERE status = 'PENDING'").fetchone()[0]
        assert cnt == 1
        latest_payload = json.loads(
            db.execute("SELECT payload_json FROM sync_outbox WHERE client_sync_id = ?", (id1,)).fetchone()[0]
        )
        assert latest_payload["total_amount"] == 25000

    # 2. DEFERRED_QUOTA keeps row PENDING without incrementing retry_count
    def defer_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        if method == "POST" and url.endswith("/api/cloud-sync/push"):
            data = json.loads(body.decode("utf-8"))
            return (
                200,
                {},
                json.dumps(
                    {
                        "quota_mode": "PROTECT",
                        "results": [
                            {"client_sync_id": op["client_sync_id"], "status": "DEFERRED_QUOTA", "server_seq": 0}
                            for op in data["operations"]
                        ],
                    }
                ).encode("utf-8"),
            )
        if method == "GET" and "/api/cloud-sync/pull" in url:
            return (
                200,
                {},
                json.dumps({"latest_seq": 0, "open_conflicts": 0, "quota_mode": "PROTECT", "events": []}).encode("utf-8"),
            )
        raise AssertionError(f"Unexpected call: {method} {url}")

    worker = cloud_sync.CloudSyncWorker(transport=defer_transport)
    status = worker.sync_once()
    assert status["online"] is True
    assert status["quota_mode"] == "PROTECT"
    assert status["pending_outbox"] == 1
    with connect() as db:
        row = db.execute("SELECT status, retry_count, last_error FROM sync_outbox WHERE client_sync_id = ?", (id1,)).fetchone()
        assert row["status"] == "PENDING"
        assert row["retry_count"] == 0
        assert row["last_error"] == "DEFERRED_QUOTA"

    # 3. Zombie-Sync Guard: pause_cloud_sync_after_restore disables sync & marks stale PENDING failed
    with connect() as db, db:
        cloud_sync.pause_cloud_sync_after_restore(db)
        assert cloud_sync._is_enabled(db) is False
        assert db.execute("SELECT value FROM app_meta WHERE key = 'cloud_sync_paused_reason'").fetchone()[0] == "RESTORED_BACKUP"
        assert db.execute("SELECT COUNT(*) FROM sync_outbox WHERE status = 'PENDING'").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM sync_outbox WHERE status = 'FAILED'").fetchone()[0] == 1

    # 4. Sanitized printer settings export strips tokens/secrets
    out_dir = tmp_path / "bkp"
    out_dir.mkdir()
    _export_sanitized_printer_settings(
        out_dir,
        {
            "kitchen_printer_name": "EOM-200",
            "cashier_printer_ip": "192.168.1.201",
            "cloud_sync_token": "SECRET-MUST-NOT-LEAK",
            "api_key": "NOPE",
        },
    )
    saved = json.loads((out_dir / "settings_printers.json").read_text(encoding="utf-8"))
    assert saved == {"kitchen_printer_name": "EOM-200", "cashier_printer_ip": "192.168.1.201"}


def test_phase5_d1_daily_backup_local_drill(tmp_path: Path) -> None:
    import subprocess
    import sys

    dump = tmp_path / "mini.sql"
    dump.write_text(
        """
        CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO app_meta VALUES ('cloud_schema_version', '20');
        CREATE TABLE sales_orders (id INTEGER PRIMARY KEY, order_code TEXT);
        INSERT INTO sales_orders VALUES (1, 'BH000001');
        CREATE TABLE purchase_receipts (id INTEGER PRIMARY KEY);
        CREATE TABLE fund_transactions (id INTEGER PRIMARY KEY);
        CREATE TABLE inventory_movements (id INTEGER PRIMARY KEY);
        CREATE TABLE items (id INTEGER PRIMARY KEY);
        CREATE TABLE menu_items (id INTEGER PRIMARY KEY);
        CREATE TABLE fund_accounts (id INTEGER PRIMARY KEY);
        """,
        encoding="utf-8",
    )
    out_dir = tmp_path / "backup_out"
    script = Path(__file__).resolve().parents[2] / "scripts" / "d1_daily_backup.py"
    res = subprocess.run(
        [sys.executable, str(script), "--local-sql", str(dump), "--out-dir", str(out_dir), "--skip-upload", "--skip-heartbeat"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert res.returncode == 0
    manifests = list(out_dir.glob("oc11_d1_*.manifest.json"))
    assert len(manifests) == 1
    manifest = json.loads(manifests[0].read_text(encoding="utf-8"))
    assert manifest["drill"]["drill_ok"] is True
    assert manifest["drill"]["cloud_schema_version"] == 20
    assert manifest["drill"]["table_counts"]["sales_orders"] == 1
    assert (out_dir / manifest["sql_gz_name"]).exists()
    assert (out_dir / manifest["db_gz_name"]).exists()


def test_pull_stocktake_camelcase_reconciles_local_drift_and_single_adjust_enqueues(tmp_path: Path, monkeypatch) -> None:
    from backend.app.inventory import StockAdjustmentInput, create_stock_adjustment

    db_path = tmp_path / "test_stk_drift.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))
    init_db()

    with connect() as db, db:
        _seed_basic(db)
        # Local POS has 3 initial + 40 from local purchases missing on Cloud = 43 cans.
        db.execute(
            "INSERT INTO inventory_movements(item_id, movement_time, quantity_delta, source_type, note) "
            "VALUES (1, '2026-12-27T10:00:00', 3, 'SALE_VOID', 'old'), "
            "(1, '2026-12-28T10:00:00', 40, 'PURCHASE_RECEIPT', 'NK local')"
        )

    # Cloud emits camelCase keys (as old Worker did) with stale delta +37 (from 3 -> 40).
    pull_events = [
        {
            "server_seq": 16,
            "client_sync_id": "stk-cloud-tiger-1",
            "device_id": "and-1",
            "entity_type": "STOCKTAKE",
            "op_type": "ANDROID_STOCKTAKE_CREATE",
            "payload": {
                "adjustment_code": "KK-MB-20261230-001",
                "adjustment_time": "2026-12-30T14:39:54.975000",
                "payload": {
                    "client_sync_id": "stk-cloud-tiger-1",
                    "reason": "Kiểm kho Android",
                    "note": None,
                    "items": [{"item_id": 1, "expected_quantity": 3, "expected_revision": 1, "actual_quantity": 40}],
                },
                "payload_hash": "abc",
                "items_resolved": [{"itemId": 1, "currentQty": 3, "actualQty": 40, "delta": 37}],
            },
        }
    ]

    def mock_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        if method == "GET" and "/api/cloud-sync/pull" in url:
            return (
                200,
                {},
                json.dumps({"latest_seq": 16, "open_conflicts": 0, "events": pull_events}).encode("utf-8"),
            )
        raise AssertionError(f"Unexpected call: {method} {url}")

    worker = cloud_sync.CloudSyncWorker(transport=mock_transport)
    status = worker.sync_once()
    assert status["online"] is True
    assert status["last_seq"] == 16

    with connect() as db:
        # Must land at physical count 40 (delta = -3), NOT 43 + 37 = 80!
        qty = db.execute("SELECT SUM(quantity_delta) FROM inventory_movements WHERE item_id = 1").fetchone()[0]
        assert qty == 40.0
        sai = db.execute(
            "SELECT system_quantity, actual_quantity, quantity_delta FROM stock_adjustment_items WHERE item_id = 1"
        ).fetchone()
        assert (sai["system_quantity"], sai["actual_quantity"], sai["quantity_delta"]) == (43.0, 40.0, -3.0)
        assert db.execute("SELECT COUNT(*) FROM audit_log WHERE action = 'STOCK_ADJUST'").fetchone()[0] == 1

    # Single-item POS adjustment must enqueue STOCKTAKE_SYNC inside the committed transaction
    create_stock_adjustment(StockAdjustmentInput(item_id=1, actual_quantity=39, reason="Kiểm tay"))
    with connect() as db:
        outbox = db.execute("SELECT op_type, status FROM sync_outbox").fetchall()
        assert len(outbox) == 1
        assert outbox[0]["op_type"] == "STOCKTAKE_SYNC"
        assert outbox[0]["status"] == "PENDING"


def test_pull_android_transfer_event_updates_balances_idempotently(tmp_path: Path, monkeypatch) -> None:
    db_path = tmp_path / "test_trf_pull.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))
    init_db()

    with connect() as db, db:
        _seed_basic(db)
        db.execute(
            "INSERT INTO fund_accounts(id, name, type, current_balance, is_active, is_default) "
            "VALUES (3, 'Đi chợ', 'CASH', 1000000, 1, 0)"
        )

    pull_events = [
        {
            "server_seq": 30,
            "client_sync_id": "trf-cloud-001",
            "device_id": "and-1",
            "entity_type": "FUND_TRANSACTION",
            "op_type": "ANDROID_TRANSFER_CREATE",
            "payload": {
                "client_sync_id": "trf-cloud-001",
                "group_id": "TRF-AABBCCDD1122",
                "out_reference": "PC-20261230-010",
                "in_reference": "PT-20261230-010",
                "business_day": "2026-12-30",
                "payload_hash": "hash123",
                "payload": {
                    "client_sync_id": "trf-cloud-001",
                    "from_fund_account_id": 1,
                    "to_fund_account_id": 3,
                    "amount": 500000,
                    "transaction_time": "2026-12-30T15:20:00",
                    "description": "Chuyển tiền đi chợ từ Android",
                    "note": "Chợ chiều",
                },
            },
        }
    ]

    def mock_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        if method == "GET" and "/api/cloud-sync/pull" in url:
            return (
                200,
                {},
                json.dumps({"latest_seq": 30, "open_conflicts": 0, "events": pull_events}).encode("utf-8"),
            )
        raise AssertionError(f"Unexpected call: {method} {url}")

    worker = cloud_sync.CloudSyncWorker(transport=mock_transport)
    assert worker.sync_once()["last_seq"] == 30
    assert worker.sync_once()["last_seq"] == 30

    with connect() as db:
        b1 = db.execute("SELECT current_balance FROM fund_accounts WHERE id = 1").fetchone()[0]
        b3 = db.execute("SELECT current_balance FROM fund_accounts WHERE id = 3").fetchone()[0]
        assert b1 == 4500000
        assert b3 == 1500000
        assert db.execute("SELECT COUNT(*) FROM fund_transactions WHERE transaction_type = 'TRANSFER'").fetchone()[0] == 2
        assert db.execute("SELECT COUNT(*) FROM sync_outbox").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM audit_log WHERE action = 'VOUCHER_CREATE'").fetchone()[0] == 1


def test_pay_order_with_item_surcharges_and_einvoice_enqueues_cloud_sync(tmp_path: Path, monkeypatch) -> None:
    from backend.app.main import app
    from backend.tests.test_einvoice import enable
    from backend.tests.test_sales import seed_sale_data

    db_path = tmp_path / "test_surcharge_sync.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))

    with TestClient(app) as client:
        ids = seed_sale_data(db_path)
        enable(client)
        with connect() as db, db:
            db.execute(
                "INSERT INTO app_meta(key, value) VALUES "
                "('cloud_sync_enabled', '1'), "
                "('cloud_sync_url', 'https://oc11-sync-api.test.workers.dev'), "
                "('cloud_sync_token', '" + ("a" * 64) + "')"
            )
        created = client.post("/api/sales/orders", json={
            "items": [{
                "menu_item_id": ids["menu_item_id"],
                "quantity": 1,
                "surcharges": [{"name": "Thêm sốt", "amount": 60000}],
            }],
        })
        assert created.status_code == 201, created.text
        order_id = created.json()["id"]

        paid = client.post(f"/api/sales/orders/{order_id}/pay", json={
            "payment_method": "CASH",
            "fund_account_id": ids["fund_account_id"],
            "actual_received_amount": created.json()["total_amount"],
            "request_einvoice": True,
        })
        assert paid.status_code == 200, paid.text
        assert paid.json()["einvoice_requested"] is True

        preview = client.get(f"/api/einvoice/orders/{order_id}/preview").json()
        assert preview["invoice"]["status"] == "DRAFT"
        assert preview["customer"]["name"] == "Bán cho người tiêu dùng"

    with connect() as db:
        outbox_rows = db.execute(
            "SELECT op_type, payload_json FROM sync_outbox WHERE op_type = 'SALE_ORDER_SYNC' ORDER BY id DESC"
        ).fetchall()
        assert outbox_rows
        payload = json.loads(outbox_rows[0]["payload_json"])
        assert payload["surcharges"] == [
            {"item_line_index": 0, "name": "Thêm sốt", "amount": 60000}
        ]
