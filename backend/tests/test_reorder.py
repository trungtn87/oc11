import sqlite3

import pytest

from backend.app import database, inventory
from backend.app.database import connect
from backend.app.main import app
from backend.tests.test_inventory import create_purchase, setup_inventory_master
from backend.tests.test_items import create_group, create_unit, item_payload

URL = "/api/inventory/reorder"
NOW = "2026-06-14T11:00:00.000000"


@pytest.fixture
def client(cashier_client, monkeypatch):
    database.init_db()
    monkeypatch.setattr(inventory, "vietnam_now", lambda: NOW)
    return cashier_client(app)


def movement(db, item, when, delta, source="SALE"):
    db.execute("""INSERT INTO inventory_movements(item_id, movement_time, quantity_delta, source_type)
                  VALUES (?, ?, ?, ?)""", (item, when, delta, source))


def test_upgrade_preserves_old_items_and_enforces_levels(client):
    _, _, _, item, _ = setup_inventory_master(client)
    with connect() as db:
        db.execute("ALTER TABLE items DROP COLUMN target_stock_quantity")
        db.execute("ALTER TABLE items DROP COLUMN min_stock_quantity")
        db.execute("PRAGMA user_version=11")
        movement(db, item["id"], "2026-06-10", -2)
    database.init_db()
    assert client.get("/api/items").json() == [item]
    assert client.get(URL).json() == []
    with connect() as db:
        for minimum, target in ((-1, None), (None, -1), (2, 1)):
            with pytest.raises(sqlite3.IntegrityError):
                db.execute("UPDATE items SET min_stock_quantity=?, target_stock_quantity=?", (minimum, target))
        db.execute("UPDATE items SET min_stock_quantity=0, target_stock_quantity=10")
    database.init_db()
    row, = client.get(URL).json()
    assert row["stock_quantity"] == -2 and row["needed_quantity"] == 12
    assert row["target_stock_quantity"] == 10
    assert all(row[key] is None for key in (
        "last_purchase_unit_price", "last_purchase_unit_name", "suggested_quantity",
        "average_daily_usage", "supplier_id", "supplier_name",
    ))


def test_item_validation_legacy_update_and_clear(client):
    group = create_group(client)
    unit = create_unit(client, "kg")
    base = item_payload(group["id"], unit["id"], unit["id"])
    for minimum, target in ((-1, None), ("NaN", 2), (None, "Infinity"), (1.2, 1), (0, -1)):
        response = client.post("/api/items", json=dict(base, min_stock_quantity=minimum, target_stock_quantity=target))
        assert response.status_code == 422
    created = client.post("/api/items", json=dict(base, min_stock_quantity=0.5, target_stock_quantity=1.5))
    assert created.status_code == 201
    url = f"/api/items/{created.json()['id']}"
    saved = client.put(url, json=dict(base, note="Cũ")).json()
    assert (saved["min_stock_quantity"], saved["target_stock_quantity"]) == (0.5, 1.5)
    assert client.put(url, json=dict(base, min_stock_quantity=2)).status_code == 422
    assert client.put(url, json=dict(base, target_stock_quantity=0)).status_code == 422
    assert client.get(URL).json()[0]["needed_quantity"] == 1.5
    assert client.put(url, json=dict(base, min_stock_quantity=None)).is_success
    assert client.get(URL).json() == []
    assert client.put(url, json=dict(base, target_stock_quantity=None, min_stock_quantity=0)).is_success
    row, = client.get(URL).json()
    assert row["needed_quantity"] == 0 and row["target_stock_quantity"] is None


def test_dashboard_and_list_share_scope_and_include_equality(client):
    group = create_group(client)
    unit = create_unit(client, "lon")
    for name, active, tracked, minimum, quantity in (
        ("inactive", False, True, 1, 0), ("untracked", True, False, 1, -4),
        ("none", True, True, None, -2), ("above", True, True, 1, 2),
        ("equal", True, True, 0, 0), ("low", True, True, 4, 3),
    ):
        payload = item_payload(group["id"], unit["id"], unit["id"], name, is_active=active)
        item = client.post("/api/items", json=dict(payload, min_stock_quantity=minimum, is_stock_tracked=tracked)).json()
        with connect() as db:
            movement(db, item["id"], "2025-01-01", quantity, "STOCK_ADJUSTMENT")
    assert {r["item_name"] for r in client.get(URL).json()} == {"equal", "low"}
    summary = client.get("/api/dashboard/summary?from_date=2024-01-01&to_date=2024-01-01").json()
    assert summary["reorder_count"] == 2


def test_negative_stock_replenishes_to_target_in_last_purchase_unit(client):
    _, _, single, item, supplier = setup_inventory_master(client)
    create_purchase(client, supplier_id=supplier["id"], item_id=item["id"], unit_id=single["id"],
                    receipt_time="2026-06-01T09:00", quantity=1, unit_price=15000)
    with connect() as db:
        db.execute("UPDATE items SET min_stock_quantity=0, target_stock_quantity=10")
        movement(db, item["id"], "2026-06-02", -3)
    row, = client.get(URL).json()
    assert (row["stock_quantity"], row["target_stock_quantity"], row["suggested_quantity"]) == (-2, 10, 12)
    assert row["last_purchase_unit_name"] == "lon"


def test_last_valid_receipt_pack_price_supplier_and_round_up(client):
    _, box, single, item, supplier = setup_inventory_master(client)
    other = client.post("/api/suppliers", json={"name": "Nhà cung cấp khác"}).json()
    key = item["id"]

    def receive(day, seller, unit, price):
        return create_purchase(client, supplier_id=seller["id"], item_id=key, unit_id=unit["id"],
                               receipt_time=day + "T09:00", quantity=1, unit_price=price)

    receive("2026-05-12", other, single, 15000)
    receive("2026-06-01", supplier, box, 240000)
    voided = receive("2026-06-05", other, single, 18000)
    receive("2026-06-15", other, single, 20000)
    with connect() as db:
        db.execute("UPDATE purchase_receipts SET is_void=1 WHERE id=?", (voided["id"],))
        movement(db, key, "2026-06-06", -1, "PURCHASE_RECEIPT_VOID")
        movement(db, key, "2026-06-07", -27)
        db.execute("UPDATE items SET min_stock_quantity=0, target_stock_quantity=23")
        # A later catalog change must not reprice the last receipt or change its pack size.
        db.execute("UPDATE item_unit_conversions SET quantity_in_smallest_unit=12 WHERE unit_id=?", (box["id"],))
    row, = client.get(URL).json()
    assert (row["stock_quantity"], row["needed_quantity"], row["suggested_quantity"]) == (-2, 25, 2)
    assert row["supplier_id"] == supplier["id"] and row["supplier_name"] == supplier["name"]
    assert (row["last_purchase_unit_name"], row["last_purchase_unit_price"]) == ("thùng", 240000)
    assert row["last_purchase_conversion_factor"] == 24
    with connect() as db:
        db.execute("UPDATE items SET min_stock_quantity=22, target_stock_quantity=NULL")
    assert client.get(URL).json()[0]["suggested_quantity"] == 1


def test_usage_window_and_missing_history(client):
    _, _, _, item, _ = setup_inventory_master(client)
    key = item["id"]
    with connect() as db:
        db.execute("UPDATE items SET min_stock_quantity=50")
        movement(db, key, "2026-06-08T10:00", -22)
        movement(db, key, "2026-06-08T13:00", 2, "SALE_VOID")
        movement(db, key, "2026-06-12", 10, "STOCK_ADJUSTMENT")
        movement(db, key, "2026-06-14T12:00", -12)
    assert client.get(URL).json()[0]["average_daily_usage"] is None
    with connect() as db:
        movement(db, key, "2026-05-31T23:59:59", -30)
        movement(db, key, "2026-06-01T00:00:00", -8)
    row, = client.get(URL).json()
    assert row["average_daily_usage"] == 2 and row["stock_quantity"] == -48


def test_read_only_and_no_per_item_database_calls(client, monkeypatch):
    setup_inventory_master(client)
    with connect() as db:
        db.executemany("""INSERT INTO items(name,item_group_id,default_unit_id,smallest_unit_id,min_stock_quantity)
                          VALUES (?,1,1,1,0)""", [(f"Hàng {i}",) for i in range(100)])
    statements = []

    def traced():
        db = connect()
        db.execute("PRAGMA query_only=ON")
        db.set_trace_callback(statements.append)
        return db

    monkeypatch.setattr(inventory, "connect", traced)
    assert len(client.get(URL).json()) == 100
    assert len(statements) == 1
    assert client.post(URL).status_code == 405
