from fastapi.testclient import TestClient
import pytest

from backend.app.database import connect, init_db
from backend.app.main import app


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "test.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    init_db()
    return TestClient(app)


DAY = "2025-02-10"


def summary(client, day=DAY):
    response = client.get("/api/dashboard/summary", params={"from_date": day, "to_date": day})
    assert response.status_code == 200
    return response.json()


def test_closed_sales_and_cash_follow_different_dates(client):
    with connect() as db:
        db.execute("INSERT INTO fund_accounts(name,type,current_balance) VALUES ('Cash','CASH',555)")
        db.executemany("""INSERT INTO sales_orders(order_code,order_time,status,settlement_status,total_amount,
                       actual_received_amount) VALUES (?,?,?,?,?,?)""", [
            ("open", DAY + "T08:00", "OPEN", "DEBT", 800, None),
            ("void", DAY + "T09:00", "VOID", "PAID", 900, 900),
            ("old-debt", DAY + "T00:00", "PAID", "PAID", 120, 107),
            ("debt", DAY + "T23:59:59", "PAID", "DEBT", 150, None),
            ("legacy", "2025-02-11T00:20:00+07:00", "PAID", "PAID", 80, None),
            ("next", "2025-02-11T00:00:00", "PAID", "PAID", 66, 62),
        ])
        db.executemany("""INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,
                       direction,amount,is_void,source_type,source_id) VALUES (1,?,?,?,?,?,?,?)""", [
            ("2025-02-11T10:00", "NORMAL", "IN", 107, 0, "SALE", "3"),
            (DAY, "NORMAL", "IN", 80, 0, "SALE", "5"),
            (DAY, "NORMAL", "OUT", 20, 0, None, None),
            (DAY, "TRANSFER", "OUT", 90, 0, None, None),
            (DAY, "OPENING_BALANCE", "IN", 900, 0, None, None),
            (DAY, "ADJUSTMENT", "OUT", 70, 0, None, None),
            (DAY, "NORMAL", "IN", 77, 1, None, None),
        ])
    report = summary(client)
    assert report["sales"] == dict(count=3, revenue=350, collected=187, debt=150, debt_count=1)
    assert report["cash"] == dict(income=80, expense=20)
    assert report["funds"] == dict(count=1, balance=555)
    assert len(report["recent_transactions"]) == 2
    tomorrow = summary(client, "2025-02-11")
    assert tomorrow["sales"]["revenue"] == 66
    assert tomorrow["cash"]["income"] == 107
    old_filter = client.get("/api/sales/orders", params={"status": "PAID", "from_date": DAY, "to_date": DAY}).json()
    assert {r["order_code"] for r in old_filter} == {"old-debt", "legacy"}


def test_actual_purchase_paid_and_replacement(client):
    with connect() as db:
        db.execute("INSERT INTO suppliers(name) VALUES ('A')")
        db.execute("INSERT INTO fund_accounts(name,type) VALUES ('C','CASH')")
        db.executemany("""INSERT INTO purchase_receipts(receipt_code,supplier_id,receipt_time,total_amount,
                       shipping_fee,actual_paid_amount,payment_status,is_void,replaces_receipt_id,payment_reference_code)
                       VALUES (?,1,?,100,10,?,?,?,?,?)""", [
            ("void", DAY, 99, "PAID", 1, None, None),
            ("replacement", DAY, 89, "PAID", 0, 1, None),
            ("debt-with-shipping", DAY, None, "DEBT", 0, None, None),
            ("legacy-header", DAY, None, "PAID", 0, None, None),
            ("paid-later", DAY, None, "PAID", 0, None, "PC5"),
            ("legacy-ref", DAY, None, "PAID", 0, None, "old"),
        ])
        db.executemany("""INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,
                         direction,amount,source_type,source_id,source_component,reference_code,is_void)
                         VALUES (1,?,'NORMAL','OUT',?,'PURCHASE_RECEIPT',?,?,?,?)""", [
            (DAY, 79, "2", "GOODS", "goods", 0), (DAY, 10, "2", "SHIPPING", "ship", 0),
            (DAY, 10, "3", "SHIPPING", "ps3", 0), (DAY, 20, "3", "SHIPPING", "void", 1),
            ("2025-02-11", 100, "5", None, "PC5", 0), (DAY, 10, "5", "SHIPPING", "ps5", 0),
            (DAY, 10, "6", "SHIPPING", "s6", 0),
        ])
        # Only the unlinked legacy voucher belongs to receipt 6, despite the reused code.
        db.executemany("""INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,
                         direction,amount,source_type,source_id,reference_code)
                         VALUES (1,?,'NORMAL','OUT',?,?,?,'old')""", [
            (DAY, 86, None, None), (DAY, 7, "PURCHASE_RECEIPT", "999"),
        ])
    actual = summary(client)
    assert actual["purchases"] == dict(count=5, total=500, paid=405, debt=90, debt_count=1)
    assert actual["cash"]["expense"] == 212
    assert summary(client, "2025-02-11")["cash"]["expense"] == 100
    assert "void" not in [r["receipt_code"] for r in actual["recent_receipts"]]


def test_inventory_scope_value_unit_and_alert_limit(client):
    with connect() as db:
        db.execute("INSERT INTO units(name) VALUES ('g'),('kg')")
        db.execute("INSERT INTO item_groups(name) VALUES ('Test')")
        db.execute("INSERT INTO suppliers(name) VALUES ('Test')")
        for i in range(1, 29):
            db.execute("""INSERT INTO items(name,item_group_id,smallest_unit_id,default_unit_id,is_active,is_stock_tracked)
                          VALUES (?,1,1,2,?,?)""", (f"item{i}", i != 26, i != 27))
            db.execute("INSERT INTO item_unit_conversions VALUES (NULL,?,2,1000,1)", (i,))
        db.executemany("""INSERT INTO inventory_movements(item_id,movement_time,source_type,quantity_delta)
                          VALUES (?,?,'OTHER',?)""", [(1, DAY, -500), (2, DAY, 1000), (26, DAY, 100), (27, DAY, -40),
                                                        (28, "2999-01-01", 42)])
        db.execute("""INSERT INTO purchase_receipts(receipt_code,supplier_id,receipt_time,payment_status)
                      VALUES ('p',1,?,'DEBT')""", (DAY,))
        db.executemany("""INSERT INTO purchase_receipt_items(purchase_receipt_id,item_id,unit_id,quantity,conversion_factor,
                          quantity_in_smallest_unit,unit_price,line_total) VALUES (1,?,2,1,1000,1000,120,120)""", [(2,), (26,)])
    actual = summary(client)
    assert actual["stock"] == dict(positive=1, negative=1, zero=24, estimated_value=132)
    assert len(actual["alerts"]) == 20
    assert actual["alerts"][0] == dict(id=1, name="item1", quantity=-0.5, unit="kg", unit_price=None)


def test_pagination_search_and_text_source_identity(client):
    with connect() as db:
        db.execute("INSERT INTO suppliers(name) VALUES ('A')")
        db.execute("INSERT INTO fund_accounts(name,type) VALUES ('C','CASH')")
        db.executemany("""INSERT INTO purchase_receipts(receipt_code,supplier_id,receipt_time,total_amount,payment_status)
                          VALUES (?,1,?,10,'DEBT')""", [(f"P{i:03}", DAY) for i in range(65)])
        db.executemany("""INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,
                          direction,amount,source_type,source_id) VALUES (1,?,'NORMAL','OUT',1,'PURCHASE_RECEIPT',?)""",
                       [(DAY, s) for s in ["1", "1x", "01", "1.0"]])
    base = "/api/purchase-receipts"
    page = client.get(base + "/page?page=3").json()
    assert page["total_count"] == 65 and len(page["items"]) == 5
    assert page["items"][-1] == client.get(base + "/1").json()
    assert client.get(base + "/page?search=P063").json()["items"][0]["id"] == 64
    assert len(client.get(base).json()) == 65
    assert summary(client)["purchases"]["total"] == 650
    ledger = client.get("/api/fund-transactions?account_type=CASH").json()["items"]
    assert [r["source_reference_code"] for r in ledger] == ["P000", None, None, None]


@pytest.mark.parametrize("params", [{}, {"from_date": DAY}, {"from_date": "bad", "to_date": DAY},
                                    {"from_date": DAY, "to_date": "2025-02-09"}])
def test_invalid_ranges(client, params):
    assert client.get("/api/dashboard/summary", params=params).status_code == 422


def test_summary_read_count_and_payload_are_bounded(client, monkeypatch):
    from backend.app import dashboard

    reads = []

    def traced():
        db = connect()
        db.set_trace_callback(lambda sql: reads.append(sql) if sql.lstrip().startswith(("SELECT", "WITH")) else None)
        return db

    monkeypatch.setattr(dashboard, "connect", traced)
    assert summary(client)["sales"]["count"] == 0
    empty_reads = len(reads)
    with connect() as db:
        db.executemany("""INSERT INTO sales_orders(order_code,order_time,status,settlement_status,total_amount)
                          VALUES (?,?,'PAID','DEBT',7)""", [(f"S{i}", DAY) for i in range(1200)])
    reads.clear()
    response = client.get("/api/dashboard/summary", params={"from_date": DAY, "to_date": DAY})
    assert response.json()["sales"]["revenue"] == 8400
    assert len(reads) == empty_reads <= 10
    assert len(response.content) < 2048


def test_dashboard_can_include_each_current_account_without_changing_default_limit(client):
    with connect() as db:
        db.executemany(
            """INSERT INTO fund_accounts(name, type, bank_name, current_balance, is_active)
               VALUES (?, ?, ?, ?, ?)""",
            [
                (f"Quỹ {number:02d}", "CASH", None, number * 1000, 1) for number in range(21)
            ] + [("Tài khoản cũ", "BANK", "BIDV", -500, 0)],
        )

    default = summary(client)
    full = client.get("/api/dashboard/summary", params={
        "from_date": "2025-02-09", "to_date": "2025-02-09", "include_all_accounts": True,
    }).json()

    assert len(default["accounts"]) == 20
    assert len(full["accounts"]) == full["funds"]["count"] == 22
    assert full["funds"] == default["funds"]
    accounts = {account["name"]: account for account in full["accounts"]}
    assert accounts["Quỹ 00"]["current_balance"] == 0
    assert accounts["Quỹ 20"]["current_balance"] == 20_000
    assert accounts["Tài khoản cũ"]["bank_name"] == "BIDV"
    assert accounts["Tài khoản cũ"]["current_balance"] == -500
    assert accounts["Tài khoản cũ"]["is_active"] is False


def test_partial_debt_counts_only_the_remaining_balance(client):
    with connect() as db:
        db.execute("""INSERT INTO sales_orders(order_code,order_time,status,settlement_status,
            total_amount,actual_received_amount) VALUES ('BH1',?,'PAID','DEBT',300000,100000)""", (DAY,))
    assert summary(client)["sales"] == dict(count=1, revenue=300000, collected=100000, debt=200000, debt_count=1)


def test_insights_cover_all_pages_keep_current_debt_and_distinguish_payment_day(client):
    with connect() as db:
        db.execute("INSERT INTO fund_accounts(name,type) VALUES ('Cash','CASH'),('Bank','BANK')")
        db.executemany("""INSERT INTO sales_orders(order_code,order_time,status,settlement_status,total_amount)
            VALUES (?,?,'PAID','PAID',100)""", [(f"BH{i}", DAY) for i in range(501)])
        db.execute("""INSERT INTO sales_order_items(sales_order_id,item_name_snapshot,unit_name_snapshot,
            quantity,unit_price,line_total,cost_total_snapshot) SELECT id,'Fish','kg',1,100,100,20 FROM sales_orders""")
        db.execute("""INSERT INTO sales_order_item_surcharges(sales_order_item_id,name,amount)
            VALUES (1,'Salt',5),(1,'Sauce',10)""")
        db.execute("""INSERT INTO sales_orders(order_code,order_time,status,settlement_status,total_amount,
            actual_received_amount) VALUES ('old','2024-01-02','PAID','DEBT',700,100),
            ('open','2024-01-02','OPEN','DEBT',10,NULL),('void','2024-01-02','VOID','DEBT',40,NULL)""")
        db.executemany("""INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,
            direction,amount,source_type,source_id) VALUES (?,?,'NORMAL','IN',?,'SALE',?)""",
            [(1, DAY, 100, "502"), (2, DAY, 60, "1"), (1, "2025-02-11", 50, "2")])

    def insights():
        response = client.get("/api/dashboard/insights", params=dict(from_date=DAY, to_date=DAY))
        assert response.status_code == 200 and len(response.content) < 2048
        return response.json()

    detail = insights()
    assert (detail["debt_count"], detail["customer_debt"], detail["open_count"]) == (1, 600, 1)
    assert (detail["cash"], detail["bank"]) == (100, 60)
    assert detail["cost"] == 10020
    assert detail["top_items"] == detail["performance"] == [
        dict(key="1", name="Fish", unit="kg", amount=50115, quantity=501, cost=10020)
    ]
    assert detail["trend"] == [dict(date=DAY, amount=50100, peak=50100)]
    with connect() as db:
        db.execute("UPDATE sales_order_items SET cost_total_snapshot=NULL WHERE id=1")
    detail = insights()
    assert detail["cost"] is None and detail["performance"][0]["cost"] is None


def insight(client, day=DAY, **params):
    response = client.get("/api/dashboard/insights", params={"from_date": day, "to_date": day, **params})
    assert response.status_code == 200
    return response.json()


def test_manager_reconciles_transfers_collections_supplier_debt_and_profit(client):
    from backend.tests.test_reports import seed, report

    seed(DAY)
    with connect() as db:
        # One purchase still marked DEBT has separately prepaid shipping.
        db.execute("""INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,
            direction,amount,source_type,source_id,source_component)
            VALUES (1,?,'NORMAL','OUT',30000,'PURCHASE_RECEIPT','2','SHIPPING')""", (DAY,))
        db.execute("""INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,
            direction,amount,is_void) VALUES (1,?,'TRANSFER','OUT',9000,1)""", (DAY,))
        db.execute("""INSERT INTO purchase_receipts(receipt_code,supplier_id,receipt_time,total_amount,payment_status,is_void)
                      VALUES ('cancelled',1,?,300000,'DEBT',1)""", (DAY,))
    base = summary(client)
    detail = insight(client)
    profit = report(client, "profit", DAY, DAY)
    assert base["sales"] == dict(count=2, revenue=500000, collected=390000, debt=100000, debt_count=1)
    assert (detail["revenue"], detail["cash"], detail["bank"], detail["collections"]) == (500000, 390000, 500000, 500000)
    assert base["cash"] == dict(income=890000, expense=280000)
    assert detail["transfer"] == 100000
    assert detail["open_count"] == 1 and detail["customer_debt"] == 100000
    assert detail["supplier_debt"] == base["purchases"]["debt"] == profit["due"] == 200000
    assert detail["purchase_count"] == 1
    assert [detail[k] for k in ("cost", "gross", "operating", "profit")] == [
        profit["cost"], profit["gross"], profit["operating"], profit["profit"]
    ] == [200000, 300000, 20000, 280000]
    custom = insight(client, categories="")
    assert custom["profit"] == report(client, "profit", DAY, DAY, categories="")["profit"] == 300000
    assert custom["excluded"] == report(client, "profit", DAY, DAY, categories="")["excluded"] == 20000
    assert insight(client, "2024-01-01")["supplier_debt"] == 200000
    assert client.get(f"/api/dashboard/insights?from_date={DAY}&to_date={DAY}&categories=-1").status_code == 422


def test_manager_never_guesses_profit_when_cost_or_classification_is_missing(client):
    from backend.tests.test_reports import seed

    seed(DAY)
    with connect() as db:
        db.execute("UPDATE fund_transactions SET category_id=NULL WHERE reference_code='PC03'")
    detail = insight(client)
    assert detail["unclassified"] == 20000 and detail["profit"] is None and detail["gross"] == 300000
    with connect() as db:
        db.execute("UPDATE sales_order_items SET cost_total_snapshot=NULL WHERE sales_order_id=2")
    detail = insight(client)
    assert detail["cost"] is detail["profit"] is detail["gross"] is None and detail["missing"] == 1
    assert detail["performance"][0]["cost"] is None
    with connect() as db:
        db.execute("DELETE FROM sales_order_items WHERE sales_order_id=2")
    detail = insight(client)
    assert detail["no_lines"] == 1 and detail["cost"] is detail["profit"] is None


def test_manager_valuation_and_negative_stock_share_snapshot_with_pos(client):
    from backend.tests.test_reports import seed

    seed(DAY)

    def manager():
        return client.get(f"/api/dashboard/summary?from_date={DAY}&to_date={DAY}&include_all_accounts=true").json()

    with connect() as db:
        db.execute("""INSERT INTO items(name,item_group_id,default_unit_id,smallest_unit_id)
                      VALUES ('Sò',1,1,1), ('Hàu',1,1,1)""")
        db.executemany("""INSERT INTO inventory_movements(item_id,movement_time,source_type,quantity_delta)
                          VALUES (?,?,'SALE',?)""", [(2, DAY, -4), (3, DAY, 4)])
    result = manager()
    assert result["alerts"][0]["quantity"] == -4 and result["stock"]["negative"] == 1
    assert result["active_stock"] == {"unpriced": 1, "value": None}
    assert "active_stock" not in summary(client)
    with connect() as db:
        db.execute("UPDATE items SET is_active=0 WHERE id=3")
    assert manager()["active_stock"] == {"unpriced": 0, "value": 300000}


def test_insights_keep_whole_year_and_limit_both_dish_rankings(client, monkeypatch):
    from backend.app import dashboard
    from datetime import date, timedelta

    with connect() as db:
        db.executemany("""INSERT INTO sales_orders(order_code,order_time,status,settlement_status,total_amount)
                          VALUES (?,?,'PAID','PAID',100)""",
                       [(f"BH{i}", (date(2024, 1, 1) + timedelta(days=i)).isoformat()) for i in range(366)])
        db.execute("""INSERT INTO sales_order_items(sales_order_id,item_name_snapshot,unit_name_snapshot,
            quantity,unit_price,line_total,cost_total_snapshot)
            SELECT id,order_code,'kg',id,100,100,0.55 FROM sales_orders""")
    reads = []

    def traced():
        db = connect()
        db.execute("PRAGMA query_only=ON")
        db.set_trace_callback(reads.append)
        return db

    monkeypatch.setattr(dashboard, "connect", traced)
    result = insight(client, "2024-01-01", to_date="2024-12-31")
    assert len(reads) <= 10
    assert len(result["trend"]) == 366 and result["trend"][0]["date"] == "2024-01-01"
    assert result["cost"] == 366  # round by day, just like the profit report
    assert len(result["top_items"]) == len(result["performance"]) == 5
    assert result["top_items"][0]["name"] == "BH365"
    assert result["performance"][0]["name"] == "BH0"
