from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from backend.app import daily_close, pos_reports
from backend.app.database import connect, init_db
from backend.app.main import app
from backend.app.report_queries import VIEWS
from backend.tests.test_purchase_receipts import (
    create_cash_account, create_item, create_supplier, receipt_payload,
)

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
    ) == (200000, 30000, 20000, 280000, 56)
    assert report(client, "profit", categories="")["profit"] == 300000
    assert report(client, "profit", categories="1,3")["profit"] == 280000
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
    totals = client.get(REPORTS + "/closing", params={"day": DAY}).json()["totals"]
    assert (totals["buying"], totals["freight"]) == (230000, 30000)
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


def resolve_open_order(client):
    assert client.post("/api/sales/orders/5/void").status_code == 200


def test_close_rechecks_open_orders_including_earlier_days(client):
    url = REPORTS + "/closing"
    token = client.get(url, params={"day": DAY}).json()["token"]
    with connect() as db:
        db.execute("INSERT INTO restaurant_areas(name) VALUES ('Sân')")
        db.execute("INSERT INTO restaurant_tables(area_id,name) VALUES (1,'Bàn 7')")
        db.execute(
            """INSERT INTO sales_orders(order_code,order_time,order_type,table_id)
               VALUES ('BH06',?,'DINE_IN',1),('BH07','2025-11-13T01:00','TAKEAWAY',NULL)""",
            (YESTERDAY + "T22:50",),
        )
    blocked = client.post(url, json=dict(day=DAY, token=token, counts={"1": 1240000}))
    assert blocked.status_code == 409
    detail = blocked.json()["detail"]
    assert detail["code"] == "OPEN_ORDERS"
    current = client.get(url, params={"day": DAY}).json()
    assert current["history"] == [] and not current["is_closed"]
    assert current["totals"]["open_orders"] == 2
    assert current["open_orders"] == detail["open_orders"] == [
        dict(order_code="BH06", order_time=YESTERDAY + "T22:50", table_name="Bàn 7", area_name="Sân"),
        dict(order_code="BH05", order_time=DAY + "T20:00", table_name=None, area_name=None),
    ]


def test_reopen_requires_reason_latest_record_and_invalidates_token(client):
    resolve_open_order(client)
    url = REPORTS + "/closing"

    def read():
        return client.get(url, params={"day": DAY}).json()

    form = dict(day=DAY, token=read()["token"], counts={"1": 1240000})
    saved = client.post(url, json=form).json()["id"]
    with connect() as db:
        original = tuple(db.execute("SELECT * FROM daily_reconciliations").fetchone())
    locked = read()
    assert locked["is_closed"]
    reopen = dict(day=DAY, reconciliation_id=saved)
    assert client.post(url + "/reopen", json=reopen).status_code == 422
    assert client.post(url + "/reopen", json=dict(reopen, reason="  ")).status_code == 422
    reopen["reason"] = "  Bổ sung phiếu nhập  "
    assert client.post(url + "/reopen", json=dict(reopen, day=YESTERDAY)).status_code == 409
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: client.post(url + "/reopen", json=reopen), range(2)))
    assert sorted(r.status_code for r in results) == [201, 409]
    init_db()
    opened = read()
    assert not opened["is_closed"] and opened["token"] != locked["token"]
    entry, = opened["history"]
    assert entry["reopened_at"] and entry["reopen_reason"] == "Bổ sung phiếu nhập"
    assert not entry["changed"]
    assert client.post(url, json=dict(form, token=locked["token"])).status_code == 409
    assert client.post(url, json=dict(form, token=opened["token"])).status_code == 201
    assert client.post(url + "/reopen", json=reopen).status_code == 409
    again = read()
    assert again["is_closed"] and again["history"][1] == entry
    assert again["history"][0]["reopened_at"] is None
    with connect() as db:
        assert tuple(db.execute("SELECT * FROM daily_reconciliations WHERE id=?", (saved,)).fetchone()) == original
        assert db.execute("SELECT COUNT(*) FROM daily_reopenings").fetchone()[0] == 1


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
    resolve_open_order(client)
    data = dict(day=DAY, token=read()["token"], counts={"2": 400000})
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
    resolve_open_order(client)
    url = REPORTS + "/closing"
    token = client.get(url, params=dict(day=DAY)).json()["token"]
    form = dict(day=DAY, token=token, counts={"1": 1240000})
    with ThreadPoolExecutor(max_workers=2) as pool:
        statuses = list(pool.map(lambda _: client.post(url, json=form).status_code, range(2)))
    assert sorted(statuses) == [201, 409]
    assert len(client.get(url, params=dict(day=DAY)).json()["history"]) == 1


def test_purchase_freight_flows_through_menu_cost_once():
    with TestClient(app) as client:
        supplier = create_supplier(client)
        item, unit = create_item(client)
        cash = create_cash_account(client)
        payment = {"account_type": "CASH", "fund_account_id": cash["id"]}
        receipt = receipt_payload(
            supplier["id"], item["id"], unit["id"], quantity=1, unit_price=100_000,
            shipping_fee=20_000, payment_status="PAID", payment=payment,
        )
        receipt["shipping_payment"] = payment
        day = receipt["receipt_time"][:10]
        purchase = client.post("/api/purchase-receipts", json=receipt)
        assert purchase.status_code == 201, purchase.text
        group = client.post("/api/menu/groups", json={"name": "Ốc"}).json()
        dish = client.post("/api/menu/items", json={
            "name": "Ốc hương hấp", "menu_group_id": group["id"],
            "sale_unit_id": unit["id"], "base_price": 300_000,
            "ingredients": [{"item_id": item["id"], "unit_id": unit["id"], "quantity": 1}],
        })
        assert dish.status_code == 201, dish.text
        order = client.post("/api/sales/orders", json={
            "order_time": day + "T12:00",
            "items": [{"menu_item_id": dish.json()["id"], "quantity": 1}],
        })
        assert order.status_code == 201, order.text
        paid = client.post(f"/api/sales/orders/{order.json()['id']}/pay", json={
            "fund_account_id": cash["id"], "actual_received_amount": 300_000,
        })
        assert paid.status_code == 200, paid.text
        assert paid.json()["items"][0]["cost_total_snapshot"] == 120_000
        current = client.get(REPORTS + "/summary", params={
            "report": "profit", "start": day, "end": day,
        }).json()["current"]
        for row in (current["totals"], current["days"][0]):
            assert (row["revenue"], row["shipping"], row["cost"], row["profit"]) == (
                300_000, 20_000, 120_000, 180_000
            )
        assert sum(part["amount"] for part in current["parts"]) == 120_000


def test_void_receipt_reference_does_not_hide_operating_expense(client):
    with connect() as db:
        db.execute("UPDATE purchase_receipts SET is_void=1, payment_reference_code='PC03' WHERE id=2")
    assert report(client, "profit")["operating"] == 20_000
    assert table(client, "flows", operating=True)["items"][0]["code"] == "PC03"
    assert client.get(REPORTS + "/payments/PURCHASE_RECEIPT/2").json() == []


def test_linked_goods_take_precedence_over_reused_operating_code(client):
    with connect() as db:
        db.execute("UPDATE purchase_receipts SET payment_reference_code='PC03' WHERE id=1")
    assert report(client, "profit")["operating"] == 20_000
    linked = client.get(REPORTS + "/payments/PURCHASE_RECEIPT/1").json()
    assert [r["code"] for r in linked] == ["PC01", "PC02"]


def test_close_uses_vietnam_calendar_day(client, monkeypatch):
    resolve_open_order(client)
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2025, 11, 11, 17, 15, tzinfo=timezone.utc).astimezone(tz)

    monkeypatch.setattr(daily_close, "datetime", Clock)
    url = REPORTS + "/closing"
    for day, status in [(DAY, 201), ("2025-11-13", 422)]:
        token = client.get(url, params={"day": day}).json()["token"]
        form = {"day": day, "token": token, "counts": {"1": 1_240_000}}
        assert client.post(url, json=form).status_code == status


def test_closed_day_requires_confirmation_and_audits_only_committed_changes(client):
    resolve_open_order(client)
    url = REPORTS + "/closing"
    token = client.get(url, params={"day": DAY}).json()["token"]
    form = {"day": DAY, "token": token, "counts": {"1": 1_240_000}}
    assert client.post(url, json=form).status_code == 201

    vouchers = "/api/fund-transactions"
    payload = {
        "fund_account_id": 1, "account_type": "CASH", "transaction_type": "NORMAL",
        "category_id": 3, "direction": "OUT", "amount": 50_000,
        "transaction_time": YESTERDAY + "T18:00:00Z",
    }
    locked = client.post(vouchers, json=payload)
    assert locked.status_code == 409
    assert locked.json()["detail"] == {
        "code": "DAY_CLOSED", "day": DAY,
        "message": f"Ngày {DAY} đã chốt sổ. Vào Web quản lý → Báo cáo → Chốt ngày → Mở lại ngày để thay đổi.",
    }
    override = {"allow_closed_day": True, "closed_day_reason": "  Sửa phiếu  "}
    blank = {**payload, **override, "closed_day_reason": "  "}
    assert client.post(vouchers, json=blank).status_code == 422
    failed = client.post(vouchers, json={**payload, **override, "amount": 2_000_000})
    assert failed.status_code == 409
    created = client.post(vouchers, json={**payload, **override})
    assert created.status_code == 201, created.text
    assert created.json()["reference_codes"] == ["PC-20251112-001"]
    key = created.json()["created_ids"][0]
    voucher = f"{vouchers}/{key}"

    def stored_time():
        with connect() as db:
            return db.execute("SELECT transaction_time FROM fund_transactions WHERE id=?", (key,)).fetchone()[0]

    assert stored_time() == DAY + "T01:00:00"
    move = {**payload, "transaction_time": YESTERDAY + "T11:00"}
    assert client.put(voucher, json=move).status_code == 409
    assert client.put(voucher, json={**move, **override}).status_code == 200
    move["transaction_time"] = DAY + "T04:00:00+09:00"
    assert client.put(voucher, json=move).status_code == 409
    assert client.put(voucher, json={**move, **override}).status_code == 200
    assert stored_time() == DAY + "T02:00:00"
    assert client.delete(voucher).status_code == 409
    assert client.delete(voucher, params={"allow_closed_day": True}).status_code == 422
    assert client.delete(voucher, params=override).status_code == 200
    with connect() as db:
        audit = db.execute("SELECT * FROM closed_day_overrides ORDER BY id").fetchall()
        assert [r["entity_type"] for r in audit] == [
            "FUND_TRANSACTION_CREATE", "FUND_TRANSACTION_UPDATE",
            "FUND_TRANSACTION_UPDATE", "FUND_TRANSACTION_VOID",
        ]
        for row in audit:
            assert (row["business_day"], row["entity_id"], row["reason"]) == (DAY, str(key), "Sửa phiếu")
            assert row["created_at"]
        assert db.execute("SELECT current_balance FROM fund_accounts WHERE id=1").fetchone()[0] == 1_240_000


@pytest.mark.parametrize(
    "component,previous_kind,same_day_kind,old_debt",
    [
        ("SALE_PAYMENT", "Bán hàng", "Bán hàng", 0),
        ("DEBT_COLLECTION", "Thu nợ bán hàng", "Thu nợ bán hàng", 890_000),
        (None, "Thu nợ bán hàng", "Bán hàng", 500_000),
    ],
)
def test_sale_flows_use_receipt_component_before_dates(client, component, previous_kind, same_day_kind, old_debt):
    with connect() as db:
        db.execute("UPDATE fund_transactions SET source_component=? WHERE source_type='SALE'", (component,))
    flows = table(client, "flows")["items"]
    assert {r["origin"]: r["kind"] for r in flows if r["source_type"] == "SALE"} == {
        "BH01": previous_kind, "BH02": same_day_kind,
    }
    totals = client.get(REPORTS + "/closing", params={"day": DAY}).json()["totals"]
    assert totals["old_debt"] == old_debt
    assert (totals["cash_sales"], totals["bank_sales"], totals["income"]) == (390_000, 500_000, 890_000)
    assert (totals["closing"], totals["revenue"]) == (1_640_000, 500_000)

    receipt, = client.get(REPORTS + "/payments/SALE/1").json()
    assert (receipt["kind"], receipt["origin"], receipt["code"]) == (previous_kind, "BH01", "PT01")
    vouchers = "/api/fund-transactions"
    ledger = client.get(vouchers, params={"account_type": "BANK"}).json()
    row, = [r for r in ledger["items"] if r["id"] == receipt["id"]]
    assert row["source_reference_code"] == "BH01" and not row["can_edit"]
    url = f"{vouchers}/{row['id']}"
    edit = dict(fund_account_id=2, transaction_time=DAY + "T16:00", category_id=2, amount=400_000)
    assert client.put(url, json=edit).status_code == 409
    assert client.delete(url).status_code == 409


def test_manual_receipt_category_cannot_inflate_sale_debt(client):
    with connect() as db:
        category = db.execute(
            "INSERT INTO fund_transaction_categories(name,direction) VALUES ('Thu nợ bán hàng','IN')"
        ).lastrowid
        db.execute(
            """INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,
                   direction,amount,category_id) VALUES (1,?,'NORMAL','IN',10000,?)""",
            (DAY + "T09:00", category),
        )
    totals = client.get(REPORTS + "/closing", params={"day": DAY}).json()["totals"]
    assert (totals["income"], totals["old_debt"]) == (900_000, 500_000)


def test_partial_debt_and_legacy_payment_differences(client):
    with connect() as db:
        db.execute("UPDATE sales_orders SET actual_received_amount=40000 WHERE order_code='BH03'")
        db.execute("""INSERT INTO sales_orders(order_code,order_time,status,settlement_status,
            total_amount,actual_received_amount,fund_account_id,paid_at)
            VALUES ('BH06',?,'PAID','PAID',100000,101000,2,?)""", (DAY, DAY + "T23:00"))
    sale = report(client, "revenue")
    assert (sale["collected"], sale["debt"], sale["difference"]) == (531000, 60000, -9000)
    orders = table(client, "orders", search="BH03")["items"]
    assert (orders[0]["collected"], orders[0]["debt"]) == (40000, 60000)
    exported, _ = pos_reports.snapshot(datetime.fromisoformat(DAY + "T23:59"))
    assert exported[DAY][-1] == 60000
    differences = table(client, "differences")["items"]
    assert [(r["code"], r["stamp"], r["difference"], r["account"]) for r in differences] == [
        ("BH06", DAY + "T23:00", 1000, "HDK"), ("BH02", DAY + "T18:00", -10000, "Quán"),
    ]
