from datetime import date, timedelta

import pytest
from fastapi.testclient import TestClient

from backend.app.database import connect, init_db
from backend.app.main import app
from backend.app.report_queries import VIEWS

DAY = "2025-11-12"
YESTERDAY = "2025-11-11"
REPORTS = "/api/reports"


def seed(day=DAY):
    prev = (date.fromisoformat(day) - timedelta(days=1)).isoformat()
    with connect() as db:
        db.execute(
            "INSERT INTO fund_accounts(name,type,current_balance) VALUES('Quán','CASH',1240000),('HDK','BANK',300000)"
        )
        db.execute("INSERT INTO fund_transaction_categories(name,direction) VALUES('Gas','OUT')")
        db.execute("INSERT INTO suppliers(name) VALUES ('Vựa ốc')")
        db.execute("INSERT INTO units(name) VALUES ('g'),('kg')")
        db.execute("INSERT INTO item_groups(name) VALUES ('Ốc')")
        db.execute(
            "INSERT INTO items(name,item_group_id,default_unit_id,smallest_unit_id,is_stock_tracked) VALUES ('Ốc hương',1,2,1,1)"
        )
        db.execute("INSERT INTO item_unit_conversions VALUES(NULL,1,2,1000,1)")
        db.executemany(
            """INSERT INTO sales_orders(order_code,order_time,status,settlement_status,
            total_amount,actual_received_amount,fund_account_id) VALUES (?,?,?,?,?,?,?)""",
            [
                ("BH01", prev + "T19:00", "PAID", "PAID", 500000, 500000, 2),
                ("BH02", day + "T18:00", "PAID", "PAID", 400000, 390000, 1),
                ("BH03", day + "T19:00", "PAID", "DEBT", 100000, None, None),
                ("BH04", day + "T19:00", "VOID", "PAID", 60000, 60000, 1),
                ("BH05", day + "T20:00", "OPEN", "DEBT", 70000, None, None),
            ],
        )
        db.executemany(
            """INSERT INTO sales_order_items(sales_order_id,item_name_snapshot,
                unit_name_snapshot,quantity,unit_price,line_total,cost_total_snapshot)
                VALUES (?,'Ốc hương rang muối','Đĩa',?,100000,?,?)""",
            [
                (1, 5, 500000, 200000),
                (2, 4, 400000, 160000),
                (3, 1, 100000, 40000),
                (4, 1, 60000, 40000),
            ],
        )
        db.executemany(
            """INSERT INTO purchase_receipts(receipt_code,supplier_id,receipt_time,goods_total,
                shipping_fee,total_amount,payment_status) VALUES (?,1,?,200000,30000,230000,?)""",
            [("PN01", prev + "T06:00", "PAID"), ("PN02", day + "T06:00", "DEBT")],
        )
        db.execute("""INSERT INTO purchase_receipt_items(purchase_receipt_id,item_id,unit_id,quantity,
                   conversion_factor,quantity_in_smallest_unit,unit_price,line_total)
                   VALUES (1,1,2,2,1000,2000,100000,200000),(2,1,2,2,1000,2000,100000,200000)""")
        db.executemany(
            """INSERT INTO inventory_movements(item_id,movement_time,source_type,quantity_delta,source_id)
                VALUES (1,?,?,?,?)""",
            [
                (prev + "T06:00", "PURCHASE_RECEIPT", 2000, "1"),
                (day + "T06:00", "PURCHASE_RECEIPT", 2000, "2"),
                (day + "T18:01", "SALE", -900, "2"),
                (day + "T19:20", "STOCK_ADJUSTMENT", -100, None),
                ("2099-12-01T00:00", "OTHER", 900, None),
            ],
        )
        db.executemany(
            """INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,
                   direction,amount,source_type,source_id,source_component,reference_code,category_id)
                   VALUES (?,?,?,?,?,?,?,?,?,?)""",
            [
                (
                    1,
                    prev + "T08:00",
                    "OPENING_BALANCE",
                    "IN",
                    1000000,
                    None,
                    None,
                    None,
                    "SD",
                    None,
                ),
                (1, day + "T18:00", "NORMAL", "IN", 390000, "SALE", "2", None, "PT02", 2),
                (2, day + "T16:00", "NORMAL", "IN", 500000, "SALE", "1", None, "PT01", 2),
                (
                    2,
                    day + "T17:00",
                    "NORMAL",
                    "OUT",
                    200000,
                    "PURCHASE_RECEIPT",
                    "1",
                    "GOODS",
                    "PC01",
                    1,
                ),
                (
                    1,
                    day + "T17:00",
                    "NORMAL",
                    "OUT",
                    30000,
                    "PURCHASE_RECEIPT",
                    "1",
                    "SHIPPING",
                    "PC02",
                    1,
                ),
                (1, day + "T17:20", "NORMAL", "OUT", 20000, None, None, None, "PC03", 3),
                (1, day + "T19:00", "TRANSFER", "OUT", 100000, None, None, None, "CQ1", None),
                (2, day + "T19:00", "TRANSFER", "IN", 100000, None, None, None, "CQ2", None),
            ],
        )
        db.execute("UPDATE fund_accounts SET current_balance=400000 WHERE id=2")


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "test.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    init_db()
    seed()
    return TestClient(app)


def report(client, key, start=DAY, end=DAY, **kw):
    result = client.get(REPORTS + "/summary", params=dict(report=key, start=start, end=end, **kw))
    assert result.status_code == 200, result.text
    return result.json()["current"]["totals"]


def table(client, key, start=DAY, end=DAY, **kw):
    result = client.get(REPORTS + "/rows", params=dict(view=key, start=start, end=end, **kw))
    assert result.status_code == 200, result.text
    return result.json()


def test_day_vs_cash_and_profit(client):
    sale = report(client, "revenue")
    assert (
        sale["orders"],
        sale["revenue"],
        sale["collected"],
        sale["debt"],
        sale["difference"],
    ) == (2, 500000, 390000, 100000, -10000)
    cash = report(client, "cash")
    assert (cash["income"], cash["expense"], cash["net"]) == (890000, 250000, 640000)
    profit = report(client, "profit")
    assert (
        profit["cost"],
        profit["shipping"],
        profit["operating"],
        profit["profit"],
        profit["margin"],
    ) == (200000, 30000, 20000, 250000, 50)
    assert report(client, "profit", categories="")["profit"] == 270000
    assert report(client, "profit", categories="1,3")["profit"] == 250000
    assert table(client, "flows", operating=True)["total"] == 1
    dash = client.get("/api/dashboard/summary", params=dict(from_date=DAY, to_date=DAY)).json()
    assert dash["sales"]["revenue"] == sale["revenue"]
    assert dash["cash"]["expense"] == cash["expense"]


def test_no_double_count_and_legacy(client):
    p = report(client, "purchases", YESTERDAY)
    assert (p["receipts"], p["paid"], p["due"], p["purchases"]) == (2, 230000, 230000, 460000)
    assert table(client, "suppliers", YESTERDAY)["items"][0]["shipping"] == 60000
    url = REPORTS + "/payments/PURCHASE_RECEIPT/1"
    assert [(x["kind"], x["expense"]) for x in client.get(url).json()] == [
        ("Tiền hàng", 200000),
        ("Vận chuyển", 30000),
    ]
    with connect() as db:
        db.execute("UPDATE fund_transactions SET is_void=1 WHERE reference_code='PC02'")
        db.execute(
            "UPDATE fund_transactions SET amount=230000,source_id=NULL,source_type=NULL,source_component=NULL WHERE reference_code='PC01'"
        )
        db.execute("UPDATE purchase_receipts SET payment_reference_code='PC01' WHERE id=1")
    assert [r["kind"] for r in client.get(url).json()] == ["Chi gộp nhập hàng"]
    assert client.get(REPORTS + "/closing", params={"day": DAY}).json()["totals"]["buying"] == 230000
    assert report(client, "purchases", YESTERDAY)["paid"] == 230000
    assert report(client, "profit")["operating"] == 20000


def test_missing_cost_suppresses_profit_and_historical_stock(client):
    with connect() as db:
        db.execute("UPDATE sales_order_items SET cost_total_snapshot=NULL WHERE sales_order_id=2")
    assert report(client, "profit")["profit"] is None
    assert table(client, "missing")["items"][0]["code"] == "BH02"
    assert table(client, "dishes")["items"][0]["gross"] is None
    stock = table(client, "stock")["items"][0]
    assert [
        stock[k] for k in ("opening", "incoming", "outgoing", "adjustment", "closing", "valuation")
    ] == [2, 2, 0.9, -0.1, 3, 300000]
    assert report(client, "stock", YESTERDAY, YESTERDAY)["valuation"] == 200000


@pytest.mark.parametrize("key", list(VIEWS))
def test_paged_views_search_sort(client, key):
    result = table(client, key, limit=1, sort="id", descending=False)
    assert len(result["items"]) <= 1
    table(client, key, search="oc")
    assert (
        client.get(
            REPORTS + "/rows",
            params=dict(view=key, start=DAY, end=DAY, sort="id; DELETE FROM items"),
        ).status_code
        == 422
    )


def test_filters_and_dates(client):
    assert table(client, "dishes", search="oc huong")["total"] == 1
    assert table(client, "orders", hour=19, status="Ghi nợ")["total"] == 1
    assert table(client, "orders", dish="Ốc hương rang muối", unit="Đĩa", group="Khác")["total"] == 2
    assert table(client, "flows", fund=2, status="Chi")["total"] == 1
    assert (
        client.get(REPORTS + "/summary?report=profit&start=2026-10-01&end=2026-09-30").status_code
        == 422
    )


def test_close_cash_check_history_and_conflicts(client):
    url = REPORTS + "/closing"

    def read():
        return client.get(url, params=dict(day=DAY)).json()

    original = read()
    t = original["totals"]
    assert (t["opening"], t["closing"], t["transfer"], t["old_debt"], t["open_orders"]) == (
        1000000,
        1640000,
        0,
        500000,
        1,
    )
    assert t["cash_sales"] == 390000 and t["bank_sales"] == 500000 and t["buying"] == 230000
    data = dict(day=DAY, token=original["token"], counts={"2": 400000})
    assert client.post(url, json=data).status_code == 422
    data["counts"] = {"1": 1200000}
    assert client.post(url, json=data).status_code == 422
    data["note"] = "Đối chiếu lại"
    assert client.post(url, json=data).status_code == 201
    assert client.post(url, json=data).status_code == 409
    assert read()["history"][0]["changed"] is False
    data["token"] = read()["token"]
    with connect() as db:
        assert db.execute("SELECT count(*) FROM fund_transactions").fetchone()[0] == 8
        assert (
            db.execute("SELECT current_balance FROM fund_accounts WHERE id=1").fetchone()[0] == 1240000
        )
        db.execute("UPDATE fund_transactions SET is_void=1 WHERE reference_code='PC03'")
    assert client.post(url, json=data).status_code == 409
    after = read()
    assert after["history"][0]["changed"] and after["totals"]["closing"] == 1660000
    assert after["history"][0]["snapshot"]["totals"]["closing"] == 1640000
    assert (
        client.post(url, json={**data, "token": after["token"], "counts": {"1": 1260000}}).status_code
        == 201
    )
    assert len(read()["history"]) == 2


def test_empty_order_and_empty_period(client):
    with connect() as db:
        db.execute("DELETE FROM sales_order_items WHERE sales_order_id=2")
    assert report(client, "profit")["profit"] is None
    assert table(client, "missing")["items"][0]["sale_id"] == 2
    empty = report(client, "profit", "2020-01-01", "2020-01-01")
    assert empty["margin"] is None and empty["profit"] == 0 and empty["revenue"] == 0


def test_concurrent_close(client):
    from concurrent.futures import ThreadPoolExecutor

    url = REPORTS + "/closing"
    token = client.get(url, params=dict(day=DAY)).json()["token"]
    form = dict(day=DAY, token=token, counts={"1": 1240000})
    with ThreadPoolExecutor(max_workers=2) as pool:
        statuses = list(pool.map(lambda _: client.post(url, json=form).status_code, range(2)))
    assert sorted(statuses) == [201, 409]
    assert len(client.get(url, params=dict(day=DAY)).json()["history"]) == 1
