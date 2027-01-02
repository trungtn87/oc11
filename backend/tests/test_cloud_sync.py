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


def test_debounce_wakeup_override_for_open_orders(tmp_path: Path, monkeypatch) -> None:
    db_path = tmp_path / "test_debounce_wake.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))
    init_db()

    assert cloud_sync.OPEN_ORDER_DEBOUNCE_NORMAL_SECONDS == 2.0
    assert cloud_sync.OPEN_ORDER_DEBOUNCE_CONSERVE_SECONDS == 8.0

    with connect() as db, db:
        _seed_basic(db)
        cloud_sync.enqueue_outbox(
            db,
            op_type="SALE_ORDER_SYNC",
            entity_type="SALES_ORDER",
            entity_uid="uid-open-now",
            payload={"order_code": "BH000888", "status": "OPEN", "total_amount": 50000},
            occurred_at=cloud_sync.vietnam_now(),
        )

    calls: list[tuple[str, str]] = []

    def mock_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        calls.append((method, url))
        if method == "GET" and "/api/cloud-sync/pull" in url:
            return 200, {}, json.dumps({"latest_seq": 0, "open_conflicts": 0, "events": []}).encode("utf-8")
        raise AssertionError(f"OPEN order should have been debounced, got {method} {url}")

    worker = cloud_sync.CloudSyncWorker(transport=mock_transport)
    status = worker.sync_once()
    assert status["online"] is True
    assert status["pending_outbox"] == 1
    assert worker._next_wakeup_override is not None
    assert 0.25 <= worker._next_wakeup_override <= 2.5
    assert all("/push" not in url for _, url in calls)


def test_hard_error_quarantine_and_per_row_backoff(tmp_path: Path, monkeypatch) -> None:
    import time as _time

    db_path = tmp_path / "test_quarantine.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))
    init_db()

    with connect() as db, db:
        _seed_basic(db)
        bad_id = cloud_sync.enqueue_outbox(
            db,
            op_type="FUND_TX_SYNC",
            entity_type="FUND_TRANSACTION",
            entity_uid="uid-poison-1",
            payload={"transaction": {"category_id": 99}},
            occurred_at="2020-01-01T10:00:00",
        )
        good_id = cloud_sync.enqueue_outbox(
            db,
            op_type="SALE_ORDER_SYNC",
            entity_type="SALES_ORDER",
            entity_uid="uid-good-1",
            payload={"order_code": "BH000101", "status": "PAID", "total_amount": 100000},
            occurred_at="2020-01-01T10:00:01",
        )

    push_attempts: list[list[str]] = []

    def mock_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        if method == "POST" and url.endswith("/api/cloud-sync/push"):
            data = json.loads(body.decode("utf-8"))
            push_attempts.append([op["client_sync_id"] for op in data["operations"]])
            results = []
            for op in data["operations"]:
                if op["client_sync_id"] == bad_id:
                    results.append(
                        {
                            "client_sync_id": bad_id,
                            "status": "ERROR",
                            "error": "FOREIGN KEY constraint failed",
                        }
                    )
                else:
                    results.append(
                        {
                            "client_sync_id": op["client_sync_id"],
                            "status": "APPLIED",
                            "server_seq": 50,
                        }
                    )
            return 200, {}, json.dumps({"results": results}).encode("utf-8")
        if method == "GET" and "/api/cloud-sync/pull" in url:
            return 200, {}, json.dumps({"latest_seq": 50, "open_conflicts": 0, "events": []}).encode("utf-8")
        raise AssertionError(f"Unexpected call: {method} {url}")

    worker = cloud_sync.CloudSyncWorker(transport=mock_transport)
    # Attempt 1: bad fails (retry_count=1, backoff set), good succeeds
    worker.sync_once()
    with connect() as db:
        bad_row = db.execute("SELECT id, status, retry_count, last_error FROM sync_outbox WHERE client_sync_id = ?", (bad_id,)).fetchone()
        good_row = db.execute("SELECT status FROM sync_outbox WHERE client_sync_id = ?", (good_id,)).fetchone()
        assert bad_row["status"] == "PENDING"
        assert bad_row["retry_count"] == 1
        assert good_row["status"] == "SYNCED"
        bad_db_id = int(bad_row["id"])
    assert bad_db_id in worker._row_retry_after

    # Immediate second sync skips backed-off poison row
    old_activity = worker._last_activity_mono
    worker.sync_once()
    assert len(push_attempts) == 1
    assert worker._last_activity_mono == old_activity

    # Force expiry through retries 2..5 -> quarantined to FAILED without advancing _last_activity_mono
    for expected_retry in range(2, cloud_sync.MAX_HARD_ERROR_RETRIES + 1):
        worker._row_retry_after[bad_db_id] = _time.monotonic() - 1.0
        worker.sync_once()
        with connect() as db:
            row = db.execute("SELECT status, retry_count FROM sync_outbox WHERE id = ?", (bad_db_id,)).fetchone()
            assert row["retry_count"] == expected_retry
            if expected_retry < cloud_sync.MAX_HARD_ERROR_RETRIES:
                assert row["status"] == "PENDING"
            else:
                assert row["status"] == "FAILED"
        assert worker._last_activity_mono == old_activity
    assert bad_db_id not in worker._row_retry_after


def test_catalog_sync_priority_before_orders_and_fund_tx(tmp_path: Path, monkeypatch) -> None:
    db_path = tmp_path / "test_catalog_prio.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))
    init_db()

    with connect() as db, db:
        _seed_basic(db)
        sale_id = cloud_sync.enqueue_outbox(
            db,
            op_type="SALE_ORDER_SYNC",
            entity_type="SALES_ORDER",
            entity_uid="uid-sale-first",
            payload={"order_code": "BH000201", "status": "PAID"},
            occurred_at="2020-01-01T10:00:00",
        )
        tx_id = cloud_sync.enqueue_outbox(
            db,
            op_type="FUND_TX_SYNC",
            entity_type="FUND_TRANSACTION",
            entity_uid="uid-tx-second",
            payload={"transaction": {"amount": 10000}},
            occurred_at="2020-01-01T10:00:01",
        )
        cat_id = cloud_sync.enqueue_outbox(
            db,
            op_type="CATALOG_SYNC",
            entity_type="CUSTOMERS",
            entity_uid="uid-cat-third",
            payload={"table": "customers", "local_id": 1, "record": {"name": "Anh A"}},
            occurred_at="2020-01-01T10:00:02",
        )

    sent_order: list[str] = []

    def mock_transport(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        if method == "POST" and url.endswith("/api/cloud-sync/push"):
            data = json.loads(body.decode("utf-8"))
            sent_order.extend(op["client_sync_id"] for op in data["operations"])
            return (
                200,
                {},
                json.dumps(
                    {
                        "results": [
                            {"client_sync_id": op["client_sync_id"], "status": "APPLIED", "server_seq": i + 1}
                            for i, op in enumerate(data["operations"])
                        ]
                    }
                ).encode("utf-8"),
            )
        if method == "GET" and "/api/cloud-sync/pull" in url:
            return 200, {}, json.dumps({"latest_seq": 3, "open_conflicts": 0, "events": []}).encode("utf-8")
        raise AssertionError(f"Unexpected call: {method} {url}")

    worker = cloud_sync.CloudSyncWorker(transport=mock_transport)
    worker.sync_once()
    assert sent_order == [cat_id, sale_id, tx_id]


def test_repair_outbox_enqueues_prerequisites_and_resets_rows(tmp_path: Path, monkeypatch) -> None:
    from backend.app.main import app

    db_path = tmp_path / "test_repair.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))

    with TestClient(
        app,
        base_url="http://127.0.0.1:8000",
        client=("127.0.0.1", 50000),
        headers={"x-oc11-local": "1"},
    ) as client:
        with connect() as db, db:
            _seed_basic(db)
            db.execute("INSERT INTO menu_groups(id, name, display_order, is_active) VALUES (1, 'Ốc', 1, 1)")
            db.execute("INSERT INTO units(id, name, is_active) VALUES (3, 'Phần', 1)")
            db.execute(
                "INSERT INTO menu_items(id, name, menu_group_id, sale_unit_id, base_price, is_active) "
                "VALUES (7, 'Ốc len', 1, 3, 60000, 1)"
            )
            db.execute(
                "INSERT INTO fund_transaction_categories(id, name, direction, is_active, sort_order) "
                "VALUES (12, 'Chi gas', 'OUT', 1, 0)"
            )
            db.execute(
                "INSERT INTO customers(id, customer_code, customer_type, name, is_active) "
                "VALUES (4, 'KH000004', 'PERSON', 'Chị Mai', 1)"
            )
            db.execute(
                """
                INSERT INTO sync_outbox (
                    client_sync_id, op_type, entity_type, entity_uid,
                    payload_json, payload_hash, occurred_at, status, retry_count, last_error
                ) VALUES (
                    'op-broken-fk-1', 'SALE_ORDER_SYNC', 'SALES_ORDER', 'uid-broken-1',
                    ?, 'h1', '2026-12-29T10:00:00', 'FAILED', 5, 'FOREIGN KEY constraint failed'
                )
                """,
                (
                    json.dumps(
                        {
                            "order_code": "BH000301",
                            "customer_id": 4,
                            "items": [{"menu_item_id": 7, "quantity": 1}],
                            "inventory_deltas": [{"item_id": 1, "quantity_delta": -100}],
                            "fund_transactions": [{"category_id": 12, "fund_account_id": 1, "amount": 60000}],
                        }
                    ),
                ),
            )
            broken_id = int(
                db.execute("SELECT id FROM sync_outbox WHERE client_sync_id = 'op-broken-fk-1'").fetchone()[0]
            )
        cloud_sync.worker._row_retry_after[broken_id] = 999999999.0

        resp = client.post("/api/cloud-sync/repair-outbox")
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert data["repaired_outbox_ids"] == [broken_id]
        assert data["enqueued_catalog"] == {
            "fund_transaction_categories": [12],
            "customers": [4],
            "menu_items": [7],
            "items": [1],
        }
        assert broken_id not in cloud_sync.worker._row_retry_after

    with connect() as db:
        repaired = db.execute(
            "SELECT status, retry_count, last_error FROM sync_outbox WHERE id = ?", (broken_id,)
        ).fetchone()
        assert (repaired["status"], repaired["retry_count"], repaired["last_error"]) == ("PENDING", 0, None)
        cat_rows = db.execute(
            "SELECT entity_type FROM sync_outbox WHERE op_type = 'CATALOG_SYNC' AND status = 'PENDING'"
        ).fetchall()
        assert {r["entity_type"] for r in cat_rows} == {
            "FUND_TRANSACTION_CATEGORIES",
            "CUSTOMERS",
            "MENU_ITEMS",
            "ITEMS",
        }


def test_fund_categories_and_customers_enqueue_catalog_sync(tmp_path: Path, monkeypatch) -> None:
    from backend.app.main import app

    db_path = tmp_path / "test_catalog_hooks.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))

    with TestClient(app) as client:
        with connect() as db, db:
            _seed_basic(db)

        c_resp = client.post(
            "/api/fund-transaction-categories",
            json={"name": "Mua đá viên", "direction": "OUT", "is_active": True, "sort_order": 5},
        )
        assert c_resp.status_code == 201, c_resp.text
        cat_id = c_resp.json()["id"]

        u_resp = client.put(
            f"/api/fund-transaction-categories/{cat_id}",
            json={"name": "Mua đá sạch", "direction": "OUT", "is_active": True, "sort_order": 6},
        )
        assert u_resp.status_code == 200, u_resp.text

        cust_resp = client.post(
            "/api/pos/customers",
            json={"customer_type": "PERSON", "name": "Anh Tuấn", "phone": "0909123456"},
        )
        assert cust_resp.status_code == 201, cust_resp.text
        cust_id = cust_resp.json()["id"]

    with connect() as db:
        rows = db.execute(
            "SELECT op_type, entity_type, payload_json FROM sync_outbox WHERE op_type = 'CATALOG_SYNC' ORDER BY id"
        ).fetchall()
        by_type = {r["entity_type"]: json.loads(r["payload_json"]) for r in rows}
        assert "FUND_TRANSACTION_CATEGORIES" in by_type
        assert by_type["FUND_TRANSACTION_CATEGORIES"]["local_id"] == cat_id
        assert by_type["FUND_TRANSACTION_CATEGORIES"]["record"]["name"] == "Mua đá sạch"
        assert "CUSTOMERS" in by_type
        assert by_type["CUSTOMERS"]["local_id"] == cust_id
        assert by_type["CUSTOMERS"]["record"]["name"] == "Anh Tuấn"


def test_pull_mobile_pos_order_upsert_open_paid_void_idempotent(tmp_path: Path, monkeypatch) -> None:
    db_path = tmp_path / "test_mobile_order_pull.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))
    init_db()

    with connect() as db, db:
        _seed_basic(db)
        db.execute("INSERT INTO menu_groups(id, name, display_order, is_active) VALUES (1, 'Ốc', 1, 1)")
        db.execute("INSERT INTO units(id, name, is_active) VALUES (3, 'Phần', 1)")
        db.execute(
            "INSERT INTO menu_items(id, name, menu_group_id, sale_unit_id, base_price, is_active) "
            "VALUES (1, 'Ốc hương', 1, 3, 75000, 1)"
        )

    base_order = {
        "sync_uid": "mb-order-001",
        "order_code": "MB-20261230-001",
        "order_time": "2026-12-30T19:00:00",
        "business_day": "2026-12-30",
        "order_type": "DINE_IN",
        "guest_count": 2,
        "total_amount": 150000,
        "discount_amount": 10000,
        "discount_reason": "Khách quen",
        "items": [
            {
                "menu_item_id": 1,
                "item_name_snapshot": "Ốc hương",
                "unit_name_snapshot": "Phần",
                "quantity": 2,
                "unit_price": 75000,
                "line_total": 150000,
                "print_to_kitchen": 1,  # Must be forced to 0 on pull
            }
        ],
    }

    # 1. OPEN create
    cloud_sync._apply_mobile_pos_order_event(
        {
            "server_seq": 100,
            "op_type": "MOBILE_POS_ORDER_UPSERT",
            "entity_uid": "mb-order-001",
            "payload": {**base_order, "status": "OPEN", "settlement_status": "DEBT", "version": 1},
        }
    )
    with connect() as db:
        so = db.execute("SELECT * FROM sales_orders WHERE order_code = 'MB-20261230-001'").fetchone()
        assert so is not None
        assert so["status"] == "OPEN"
        assert so["discount_amount"] == 10000
        assert so["version"] == 1
        soi = db.execute("SELECT print_to_kitchen, quantity FROM sales_order_items WHERE sales_order_id = ?", (so["id"],)).fetchall()
        assert len(soi) == 1 and soi[0]["print_to_kitchen"] == 0 and soi[0]["quantity"] == 2.0
        assert db.execute("SELECT COUNT(*) FROM sync_outbox").fetchone()[0] == 0

    # 2. PAID update with fund_transactions & inventory_deltas (+ replay idempotency)
    paid_event = {
        "server_seq": 101,
        "op_type": "MOBILE_POS_ORDER_UPSERT",
        "entity_uid": "mb-order-001",
        "payload": {
            **base_order,
            "status": "PAID",
            "settlement_status": "PAID",
            "fund_account_id": 1,
            "actual_received_amount": 140000,
            "received_difference": 0,
            "payment_reference_code": "PT-MB-001",
            "paid_at": "2026-12-30T19:30:00",
            "version": 2,
            "fund_transactions": [
                {
                    "sync_uid": "mb-ft-001",
                    "fund_account_id": 1,
                    "transaction_time": "2026-12-30T19:30:00",
                    "business_day": "2026-12-30",
                    "transaction_type": "SALE",
                    "direction": "IN",
                    "amount": 140000,
                    "reference_code": "PT-MB-001",
                    "description": "Thu tiền đơn MB-20261230-001",
                }
            ],
            "inventory_deltas": [
                {
                    "item_id": 1,
                    "movement_time": "2026-12-30T19:30:00",
                    "quantity_delta": -500.0,
                    "source_type": "SALE",
                    "note": "Trừ kho đơn di động",
                }
            ],
        },
    }
    cloud_sync._apply_mobile_pos_order_event(paid_event)
    cloud_sync._apply_mobile_pos_order_event(paid_event)  # replay MUST be idempotent

    with connect() as db:
        so = db.execute("SELECT * FROM sales_orders WHERE order_code = 'MB-20261230-001'").fetchone()
        assert so["status"] == "PAID"
        assert so["settlement_status"] == "PAID"
        assert so["actual_received_amount"] == 140000
        bal = db.execute("SELECT current_balance FROM fund_accounts WHERE id = 1").fetchone()[0]
        assert bal == 5140000  # Added exactly once, never double-counted
        ft_cnt = db.execute("SELECT COUNT(*) FROM fund_transactions WHERE sync_uid = 'mb-ft-001'").fetchone()[0]
        assert ft_cnt == 1
        inv_sum = db.execute(
            "SELECT SUM(quantity_delta) FROM inventory_movements WHERE source_type = 'SALE' AND source_id = ?",
            (str(so["id"]),),
        ).fetchone()[0]
        assert inv_sum == -500.0
        assert db.execute("SELECT print_to_kitchen FROM sales_order_items WHERE sales_order_id = ?", (so["id"],)).fetchone()[0] == 0

    # 3. VOID update
    cloud_sync._apply_mobile_pos_order_event(
        {
            "server_seq": 102,
            "op_type": "MOBILE_POS_ORDER_UPSERT",
            "entity_uid": "mb-order-001",
            "payload": {
                **base_order,
                "status": "VOID",
                "void_reason": "Khách đổi ý",
                "voided_at": "2026-12-30T19:45:00",
                "version": 3,
                "inventory_deltas": [
                    {
                        "item_id": 1,
                        "movement_time": "2026-12-30T19:45:00",
                        "quantity_delta": 0.0,
                        "source_type": "SALE_VOID",
                        "note": "Hủy đơn di động",
                    }
                ],
            },
        }
    )
    with connect() as db:
        so = db.execute("SELECT * FROM sales_orders WHERE order_code = 'MB-20261230-001'").fetchone()
        assert so["status"] == "VOID"
        assert so["void_reason"] == "Khách đổi ý"
        assert so["version"] == 3
        inv_rows = db.execute(
            "SELECT source_type, quantity_delta FROM inventory_movements WHERE source_id = ?",
            (str(so["id"]),),
        ).fetchall()
        assert len(inv_rows) == 1 and inv_rows[0]["source_type"] == "SALE_VOID"
        assert db.execute("SELECT COUNT(*) FROM sync_outbox").fetchone()[0] == 0


def test_enqueue_catalog_row_without_sync_uid_and_mobile_ref_collision(tmp_path: Path, monkeypatch) -> None:
    db_path = tmp_path / "test_opt_catalog_collision.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))
    init_db()
    with connect() as db, db:
        _seed_basic(db)
        db.execute("INSERT INTO app_meta (key, value) VALUES ('cloud_sync_enabled', '1') ON CONFLICT(key) DO UPDATE SET value='1'")
        db.execute("INSERT INTO app_meta (key, value) VALUES ('cloud_sync_url', 'https://example.workers.dev') ON CONFLICT(key) DO UPDATE SET value='https://example.workers.dev'")
        db.execute("INSERT INTO app_meta (key, value) VALUES ('cloud_sync_token', 'tok') ON CONFLICT(key) DO UPDATE SET value='tok'")
        db.execute("INSERT INTO units (id, name, is_active) VALUES (3, 'Đĩa', 1)")
        db.execute("INSERT INTO menu_groups (id, name, display_order, is_active) VALUES (1, 'Hải sản', 1, 1)")
        db.execute("INSERT INTO menu_items (id, name, menu_group_id, sale_unit_id, base_price, display_order, is_active) VALUES (1, 'Ốc điếu', 1, 3, 60000, 1, 1)")
        db.execute("INSERT INTO service_options (id, name) VALUES (5, 'Me')")
        db.execute("INSERT INTO menu_item_options (id, menu_item_id, service_option_id, extra_price, display_order, is_active) VALUES (98, 1, 5, 0, 1, 1)")

        # enqueue_catalog_row must succeed on tables without sync_uid/row_version
        sid_svc = cloud_sync.enqueue_catalog_row(db, "service_options", 5)
        sid_opt = cloud_sync.enqueue_catalog_row(db, "menu_item_options", 98)
        assert sid_svc is not None and sid_opt is not None

        # Existing PC sale receipt with reference_code PT-20270102-001
        db.execute(
            """INSERT INTO fund_transactions (
                fund_account_id, transaction_time, business_day, transaction_type,
                direction, amount, source_type, source_id, reference_code, description, is_void
            ) VALUES (1, '2027-01-02T17:00:00', '2027-01-02', 'NORMAL', 'IN', 300000, 'SALE', '999', 'PT-20270102-001', 'PC sale', 0)"""
        )

    # Mobile POS event with SAME reference_code but distinct sync_uid/order must still insert & credit fund!
    cloud_sync._apply_mobile_pos_order_event(
        {
            "server_seq": 50,
            "op_type": "MOBILE_POS_ORDER_UPSERT",
            "entity_uid": "mb-collision-001",
            "payload": {
                "order_code": "MB000099",
                "order_time": "2027-01-02T10:00:00",
                "business_day": "2027-01-02",
                "status": "PAID",
                "settlement_status": "PAID",
                "order_type": "TAKEAWAY",
                "fund_account_id": 1,
                "total_amount": 250000,
                "actual_received_amount": 250000,
                "payment_reference_code": "PT-20270102-001",
                "version": 1,
                "items": [],
                "fund_transactions": [
                    {
                        "sync_uid": "sale-ft-MB000099-PT-20270102-001",
                        "fund_account_id": 1,
                        "transaction_time": "2027-01-02T10:00:00",
                        "business_day": "2027-01-02",
                        "transaction_type": "NORMAL",
                        "direction": "IN",
                        "amount": 250000,
                        "reference_code": "PT-20270102-001",
                        "description": "Thu tiền đơn MB000099",
                    }
                ],
            },
        }
    )

    with connect() as db:
        assert db.execute("SELECT current_balance FROM fund_accounts WHERE id = 1").fetchone()[0] == 5250000
        assert db.execute("SELECT COUNT(*) FROM fund_transactions WHERE sync_uid = 'sale-ft-MB000099-PT-20270102-001'").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM sync_outbox WHERE op_type = 'CATALOG_SYNC' AND entity_type IN ('SERVICE_OPTIONS', 'MENU_ITEM_OPTIONS')").fetchone()[0] == 2
        assert db.execute("SELECT COUNT(*) FROM sync_outbox WHERE op_type = 'CATALOG_SYNC' AND entity_uid = 'menu_item_options-98'").fetchone()[0] == 1


def _enabled_db(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "sync.db"))
    monkeypatch.setenv("OC11_SETTINGS_PATH", str(tmp_path / "settings.json"))
    init_db()
    with connect() as db, db:
        _seed_basic(db)
        for key, value in (("enabled", "1"), ("url", "https://example.workers.dev"), ("token", "tok")):
            cloud_sync._meta_set(db, f"cloud_sync_{key}", value)
        db.execute("INSERT INTO units (id, name, is_active) VALUES (3, 'Đĩa', 1)")
        db.execute("INSERT INTO menu_groups (id, name, display_order, is_active) VALUES (1, 'Hải sản', 1, 1)")
        db.execute("INSERT INTO service_options (id, name) VALUES (5, 'Me')")


def _catalog_outbox() -> list[tuple[str, dict]]:
    with connect() as db, db:
        rows = [
            (r["entity_type"], json.loads(r["payload_json"]))
            for r in db.execute("SELECT * FROM sync_outbox WHERE status = 'PENDING' ORDER BY id")
        ]
        db.execute("UPDATE sync_outbox SET status = 'SYNCED'")
    return rows


def test_menu_options_sync_after_their_dish_and_removal_is_sent(tmp_path: Path, monkeypatch) -> None:
    from backend.app import cost_recipes, menu

    _enabled_db(tmp_path, monkeypatch)
    dish = dict(name="Ốc", menu_group_id=1, sale_unit_id=3, base_price=60000, display_order=1, is_active=True)
    option = dict(service_option_id=5, extra_price=10000, display_order=1, is_active=True, components=[])
    item = menu.create_menu_item(menu.MenuItemInput(**dish, options=[option]))
    rows = _catalog_outbox()
    assert [t for t, _ in rows] == ["MENU_ITEMS", "SERVICE_OPTIONS", "MENU_ITEM_OPTIONS"]
    option_id = rows[2][1]["local_id"]
    assert rows[2][1]["known_seq"] == 0

    menu.update_menu_item(item.id, menu.MenuItemInput(**dish, options=[]))
    assert ("MENU_ITEM_OPTIONS", {"table": "menu_item_options", "local_id": option_id, "deleted": True}) in _catalog_outbox()

    cost_recipes.update_service_option(5, cost_recipes.ServiceOptionInput(name="Me cay"))
    rows = _catalog_outbox()
    assert [(t, p["record"]["name"]) for t, p in rows] == [("SERVICE_OPTIONS", "Me cay")]


def test_repair_resends_the_current_option_price(tmp_path: Path, monkeypatch) -> None:
    _enabled_db(tmp_path, monkeypatch)
    with connect() as db, db:
        db.execute("INSERT INTO menu_items (id, name, menu_group_id, sale_unit_id, base_price) VALUES (1, 'Ốc', 1, 3, 60000)")
        db.execute("INSERT INTO menu_item_options (id, menu_item_id, service_option_id, extra_price) VALUES (98, 1, 5, 10000)")
        cloud_sync.enqueue_catalog_row(db, "menu_item_options", 98)
        db.execute("UPDATE sync_outbox SET status = 'FAILED'")
        db.execute("UPDATE menu_item_options SET extra_price = 15000 WHERE id = 98")
    cloud_sync.repair_cloud_sync_outbox()
    assert [p["record"]["extra_price"] for _, p in _catalog_outbox()] == [15000]


def test_order_paid_on_both_devices_keeps_the_pc_order_and_receipt_together(tmp_path: Path, monkeypatch) -> None:
    _enabled_db(tmp_path, monkeypatch)
    with connect() as db, db:
        order_id = db.execute(
            """INSERT INTO sales_orders (order_code, order_time, business_day, status, order_type, total_amount,
                   settlement_status, fund_account_id, payment_reference_code, version, sync_uid)
               VALUES ('BH000001', '2027-01-02T18:00:00', '2027-01-02', 'PAID', 'TAKEAWAY', 250000, 'PAID', 1, 'PT-1', 4, 'so-1')"""
        ).lastrowid
        db.execute(
            """INSERT INTO fund_transactions (fund_account_id, transaction_time, business_day, transaction_type,
                   direction, amount, source_type, source_id, reference_code, is_void)
               VALUES (1, '2027-01-02T18:00:00', '2027-01-02', 'NORMAL', 'IN', 250000, 'SALE', ?, 'PT-1', 0)""",
            (str(order_id),),
        )
        before = [tuple(r) for r in db.execute("SELECT id, current_balance FROM fund_accounts ORDER BY id")]
    for version, status in ((4, "PAID"), (5, "VOID")):
        cloud_sync._apply_mobile_pos_order_event({
            "server_seq": version, "entity_uid": "so-1",
            "payload": {
                "order_code": "BH000001", "sync_uid": "so-1", "order_time": "2027-01-02T18:00:00",
                "status": status, "order_type": "TAKEAWAY", "fund_account_id": 2, "total_amount": 250000,
                "payment_reference_code": "PT-MB-1", "version": version, "items": [],
                "fund_transactions": [] if status == "VOID" else [{
                    "sync_uid": "sale-ft-BH000001-PT-MB-1", "fund_account_id": 2, "direction": "IN",
                    "amount": 250000, "reference_code": "PT-MB-1",
                }],
            },
        })
    with connect() as db:
        order = db.execute("SELECT status, fund_account_id, payment_reference_code FROM sales_orders").fetchone()
        assert tuple(order) == ("PAID", 1, "PT-1")
        assert db.execute("SELECT COUNT(*) FROM fund_transactions").fetchone()[0] == 1
        assert [tuple(r) for r in db.execute("SELECT id, current_balance FROM fund_accounts ORDER BY id")] == before


def test_mobile_line_with_a_removed_option_does_not_block_pulling(tmp_path: Path, monkeypatch) -> None:
    _enabled_db(tmp_path, monkeypatch)
    with connect() as db, db:
        db.execute("INSERT INTO menu_items (id, name, menu_group_id, sale_unit_id, base_price) VALUES (1, 'Ốc', 1, 3, 60000)")
    cloud_sync._apply_mobile_pos_order_event({
        "server_seq": 1, "entity_uid": "mb-1",
        "payload": {
            "order_code": "MB000001", "order_time": "2027-01-02T18:00:00", "status": "OPEN", "version": 1,
            "items": [{"menu_item_id": 1, "menu_item_option_id": 999, "item_name_snapshot": "Ốc",
                       "option_name_snapshot": "Me", "quantity": 1, "unit_price": 1, "line_total": 1}],
        },
    })
    with connect() as db:
        line = db.execute("SELECT menu_item_option_id, option_name_snapshot FROM sales_order_items").fetchone()
        assert tuple(line) == (None, "Me")


def test_fund_balances_align_only_when_all_money_moves_are_synced(tmp_path: Path, monkeypatch) -> None:
    _enabled_db(tmp_path, monkeypatch)
    sent: list[dict] = []
    events: list[dict] = []

    def transport(method, url, headers, body, timeout):
        if url.endswith("/align-funds"):
            sent.append(json.loads(body))
            return 200, {}, b'{"aligned": true}'
        return 200, {}, json.dumps({"latest_seq": 500, "open_conflicts": 0, "events": events}).encode()

    worker = cloud_sync.CloudSyncWorker(transport=transport)
    with connect() as db, db:
        db.execute("INSERT INTO sync_outbox (client_sync_id, op_type, entity_type, entity_uid, payload_json, payload_hash, occurred_at, status) "
                   "VALUES ('f1', 'FUND_TX_SYNC', 'FUND_TRANSACTION', 'x', '{}', 'h', '2027-01-02T18:00:00', 'FAILED')")
    worker.sync_once()
    assert sent == []  # a failed voucher is in the PC balance but not on the Cloud
    with connect() as db, db:
        db.execute("DELETE FROM sync_outbox")
        balance = db.execute("SELECT current_balance FROM fund_accounts WHERE id = 1").fetchone()[0]
    worker.sync_once()
    worker.sync_once()
    assert len(sent) == 1 and sent[0]["since_seq"] == 500 and sent[0]["fund_balances"]["1"] == balance

    # A full page of events must not jump to the end and skip the rest.
    with connect() as db, db:
        cloud_sync._meta_set(db, "cloud_sync_last_seq", "0")
    events.extend({"server_seq": n, "op_type": "OTHER", "payload": {}} for n in range(1, cloud_sync.PULL_LIMIT + 1))
    worker.sync_once()
    with connect() as db, db:
        assert cloud_sync._meta_get(db, "cloud_sync_last_seq") == str(cloud_sync.PULL_LIMIT)
        cloud_sync.pause_cloud_sync_after_restore(db)
        cloud_sync._meta_set(db, "cloud_sync_enabled", "1")
    count = len(sent)
    worker._funds_dirty = True
    worker.sync_once()
    assert len(sent) == count  # an old backup never overwrites newer Cloud balances
