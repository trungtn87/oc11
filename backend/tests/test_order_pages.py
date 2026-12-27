import json
from contextlib import closing

import pytest

from backend.app import database
from backend.app.inventory import STOCK_SNAPSHOT
from backend.app.main import app

ORDERS = "/api/sales/orders"
DAY = "2025-01-05"


@pytest.fixture
def client(cashier_client):
    database.init_db()
    return cashier_client(app)


def test_default_limit_and_pos_open_orders(client):
    with closing(database.connect()) as db, db:
        db.executemany("INSERT INTO sales_orders(order_code,order_time) VALUES (?,?)",
                       [(f"BH{i}", DAY) for i in range(525)])
    for query in ("", "?search=%20&status=%20", "?limit=500"):
        response = client.get(ORDERS + query)
        assert response.headers["X-Has-More"] == "1"
        assert [row["id"] for row in response.json()] == list(range(525, 325, -1))
    assert len(client.get(ORDERS + "?before_id=326").json()) == 200
    assert len(client.get(ORDERS + "?status=OPEN&limit=500").json()) == 500
    pos = client.get(ORDERS + "?status=OPEN")
    assert "X-Has-More" not in pos.headers
    assert [row["id"] for row in pos.json()] == list(range(525, 0, -1))


@pytest.mark.parametrize("query", ["limit=0", "limit=501", "before_id=-1", "before_id=42"])
def test_invalid_page(client, query):
    assert client.get(ORDERS + "?" + query).status_code == 422


def test_cursor_ties_backdating_and_business_day_filters(client):
    with closing(database.connect()) as db, db:
        db.executemany("""INSERT INTO sales_orders(order_code,order_time,business_day) VALUES (?,?,?)""", [
            ("BH1", "2025-01-06T01:00", DAY), ("BH2", DAY + "T17:00", DAY),
            ("BH3", "2025-01-06T01:00", DAY), ("BH4", DAY + "T22:00", DAY),
            ("BH5", DAY + "T02:00", "2025-01-04"), ("OTHER", DAY + "T22:00", DAY),
        ])
    params = dict(from_date=DAY, to_date=DAY, search="BH", status="OPEN", limit=1)
    for index, expected in enumerate([3, 1, 4, 2]):
        response = client.get(ORDERS, params=params)
        assert [row["id"] for row in response.json()] == [expected]
        assert (response.headers.get("X-Has-More") == "1") == (index < 3)
        params["before_id"] = expected
    assert client.get(ORDERS, params=params).json() == []


def test_totals_span_pages_and_respect_split_receipts(client):
    with closing(database.connect()) as db, db:
        db.execute("INSERT INTO fund_accounts(name,type) VALUES ('Cash','CASH'),('Bank','BANK')")
        db.executemany("""INSERT INTO sales_orders(order_code,order_time,status,settlement_status,
                           total_amount,actual_received_amount,fund_account_id) VALUES (?,?,?,?,?,?,?)""", [
            ("split", DAY, "PAID", "DEBT", 500, 300, 2),
            ("legacy", DAY, "PAID", "PAID", 100, None, 1),
            ("void", DAY, "VOID", "PAID", 200, 200, 1),
        ])
        db.executemany("""INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,
                            direction,amount,source_type,source_id,source_component,is_void)
                            VALUES (?,?,'NORMAL','IN',?,'SALE','1','DEBT_COLLECTION',?)""", [
            (1, DAY, 80, 0), (1, DAY, 15, 1), (2, DAY, 220, 0),
        ])
    for fund, count, total, received in [(None, 2, 600, 400), (1, 2, 600, 180), (2, 1, 500, 220)]:
        params = dict(limit=1, include_totals=True)
        if fund:
            params["fund_account_id"] = fund
        response = client.get(ORDERS, params=params)
        assert len(response.json()) == 1
        assert json.loads(response.headers["X-Order-Totals"]) == {
            "count": count, "total": total, "received": received,
        }


def test_upgrade_replaces_stock_index_and_keeps_data_and_reports(client):
    with closing(database.connect()) as db, db:
        db.execute("DROP INDEX idx_inventory_movements_item_time_qty")
        db.execute("DROP INDEX idx_sales_orders_day_time")
        db.execute("CREATE INDEX idx_inventory_movements_item_time ON inventory_movements(item_id,movement_time)")
        db.execute("PRAGMA user_version=7")
        db.execute("INSERT INTO units(name) VALUES ('kg')")
        db.execute("INSERT INTO item_groups(name) VALUES ('Seafood')")
        db.execute("INSERT INTO items(name,item_group_id,default_unit_id,smallest_unit_id) VALUES ('Fish',1,1,1)")
        db.execute("INSERT INTO suppliers(name) VALUES ('Vendor')")
        db.execute("""INSERT INTO purchase_receipts(receipt_code,supplier_id,receipt_time,total_amount,
                       payment_status) VALUES ('PN1',1,?,100,'DEBT')""", (DAY,))
        db.execute("""INSERT INTO purchase_receipt_items(purchase_receipt_id,item_id,unit_id,quantity,
                       conversion_factor,quantity_in_smallest_unit,unit_price,line_total)
                       VALUES (1,1,1,5,1,5,20,100)""")
        db.executemany("""INSERT INTO inventory_movements(item_id,movement_time,quantity_delta,source_type)
                           VALUES (1,?,?,?)""", [(DAY, 5, "PURCHASE_RECEIPT"), (DAY, -1.25, "SALE")])

    def results():
        stock = client.get("/api/inventory/stock", params={"as_of": DAY}).json()
        totals = client.get("/api/dashboard/summary", params=dict(from_date=DAY, to_date=DAY)).json()["stock"]
        report = client.get("/api/reports/summary", params=dict(report="stock", start=DAY, end=DAY)).json()
        assert stock[0]["stock_quantity"] == 3.75
        assert totals["estimated_value"] == 75 and "current" in report
        return stock, totals, report

    original = results()
    for _ in range(2):
        database.init_db()
        assert results() == original
        with closing(database.connect()) as db:
            assert db.execute("PRAGMA user_version").fetchone()[0] == database.SCHEMA_VERSION
            indexes = {r["name"] for r in db.execute("PRAGMA index_list(inventory_movements)")}
            assert "idx_inventory_movements_item_time" not in indexes
            plan = db.execute("EXPLAIN QUERY PLAN " + STOCK_SNAPSHOT, {"as_of": DAY})
            assert any("COVERING INDEX idx_inventory_movements_item_time_qty" in r["detail"] for r in plan)
