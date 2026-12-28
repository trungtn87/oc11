import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from backend.app import database, sales, settings
from backend.app.main import app
from backend.tests.test_sales import assert_closed, close_days, seed_sale_data


CHECKOUT = "/api/sales/checkout"
ORDERS = "/api/sales/orders"


def paid_sale(ids):
    return {
        "client_sync_id": str(uuid4()), "settlement": "CASH",
        "order_time": "2026-10-06T18:00:00", "expected_total_amount": 300_000,
        "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 2}],
        "fund_account_id": ids["fund_account_id"], "actual_received_amount": 300_000,
    }


@pytest.fixture
def checkout():
    with TestClient(app) as client:
        yield client, paid_sale(seed_sale_data(database.get_db_path()))


def posting():
    with database.connect() as db:
        return tuple(db.execute("""
            SELECT (SELECT COUNT(*) FROM sales_orders),
                   (SELECT SUM(quantity_delta) FROM inventory_movements),
                   (SELECT SUM(current_balance) FROM fund_accounts),
                   (SELECT COUNT(*) FROM fund_transactions),
                   (SELECT COUNT(*) FROM audit_log WHERE action IN ('SALE_PAYMENT', 'DEBT_COLLECT')),
                   (SELECT COUNT(*) FROM sales_checkout_requests)
        """).fetchone())


def test_concurrent_checkout_and_retry_after_close_only_post_once(checkout, monkeypatch):
    client, payload = checkout
    calls = []
    monkeypatch.setattr(sales.receipt_image, "sync_archive", lambda order: calls.append(order.id) or True)
    monkeypatch.setattr(sales, "request_backup", lambda reason: calls.append(reason))
    start = Barrier(2, timeout=10)

    def submit():
        start.wait()
        return client.post(CHECKOUT, json=payload)

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(submit) for _ in range(2)]
        results = [f.result() for f in futures]
    assert all(r.status_code == 201 for r in results)
    order = results[0].json()
    assert order["id"] == results[1].json()["id"] and order["settlement_status"] == "PAID"
    assert order["payments"] == results[1].json()["payments"] and len(order["payments"]) == 1
    close_days(order["business_day"])
    retry = client.post(CHECKOUT, json=payload)
    assert retry.status_code == 201 and retry.json()["order_code"] == order["order_code"]
    assert posting() == (1, 9, 300_000, 1, 1, 1)
    assert calls == [order["id"], "sale-order-paid"]


@pytest.mark.parametrize("settlement", ["OPEN", "DEBT"])
def test_unpaid_retry_creates_no_money_and_never_reverts_a_later_payment(checkout, settlement):
    client, paid = checkout
    customer = client.post("/api/pos/customers", json={"name": "Khách A"}).json()
    payload = dict(paid, settlement=settlement, customer_id=customer["id"],
                   fund_account_id=None, actual_received_amount=None)
    first = client.post(CHECKOUT, json=payload)
    assert first.status_code == 201
    order = first.json()
    assert order["status"] == ("OPEN" if settlement == "OPEN" else "PAID")
    assert order["debt_remaining"] == (0 if settlement == "OPEN" else 300_000)
    assert client.post(CHECKOUT, json=payload).json() == order
    assert posting() == (1, 9, 0, 0, 0, 1)
    url = f"{ORDERS}/{order['id']}/pay"
    amount = 50_000 if settlement == "DEBT" else 300_000
    assert client.post(url, json={"fund_account_id": paid["fund_account_id"],
                                 "actual_received_amount": amount}).status_code == 200
    assert client.post(CHECKOUT, json=payload).status_code == 409
    assert posting() == (1, 9, amount, 1, 1, 1)


def test_changed_cart_or_voided_order_requires_review_and_new_key_for_new_sale(checkout):
    client, payload = checkout
    order = client.post(CHECKOUT, json=payload).json()
    for change in ({"actual_received_amount": 299_000}, {"settlement": "BANK"},
                   {"items": [dict(payload["items"][0], quantity=3)]}):
        result = client.post(CHECKOUT, json={**payload, **change})
        assert result.status_code == 409
        assert result.json()["detail"]["code"] == "SALE_CHECKOUT_CONFLICT"
        assert order["order_code"] in result.json()["detail"]["message"]
    assert posting() == (1, 9, 300_000, 1, 1, 1)
    assert client.post(f"{ORDERS}/{order['id']}/void").status_code == 200
    assert client.post(CHECKOUT, json=payload).status_code == 409
    assert posting()[:3] == (1, 10, 0)
    other = client.post(CHECKOUT, json=dict(payload, client_sync_id=str(uuid4())))
    assert other.status_code == 201 and other.json()["id"] != order["id"]
    assert posting()[:3] == (2, 9, 300_000)


def test_failed_checkout_rolls_back_order_stock_and_key_then_allows_correction(checkout, monkeypatch):
    client, payload = checkout
    monkeypatch.setattr(sales, "load_settings", lambda: {"allow_sale_without_recipe": False,
                                                        "max_received_shortfall": 0})
    for change, status in [
        ({"client_sync_id": "bad"}, 422), ({"expected_total_amount": 200_000}, 409),
        ({"settlement": "BANK"}, 422), ({"settlement": "OPEN"}, 422),
        ({"settlement": "DEBT", "actual_received_amount": None, "fund_account_id": None}, 422),
        ({"actual_received_amount": 299_000}, 422),
    ]:
        assert client.post(CHECKOUT, json={**payload, **change}).status_code == status
        assert posting() == (0, 10, 0, 0, 0, 0)
    assert client.post(CHECKOUT, json=payload).status_code == 201
    assert posting() == (1, 9, 300_000, 1, 1, 1)


def test_closed_payment_day_leaves_no_open_order(checkout, monkeypatch):
    client, payload = checkout
    monkeypatch.setattr(sales, "vietnam_now", lambda: "2026-10-07T12:00:00")
    close_days("2026-10-07")
    assert_closed(client.post(CHECKOUT, json=payload), "2026-10-07")
    assert posting() == (0, 10, 0, 0, 0, 0)


def test_v14_upgrade_preserves_old_sales_and_checkout_key_across_restart(tmp_path):
    folder = tmp_path / "backup"
    settings.update_settings(lambda data: data.update(backup_folder=str(folder)))
    with TestClient(app) as client:
        payload = paid_sale(seed_sale_data(database.get_db_path()))
        legacy = client.post(ORDERS, json={"items": payload["items"]}).json()
    with database.connect() as db:
        db.execute("DROP TABLE IF EXISTS sales_checkout_requests")
        db.execute("PRAGMA user_version=14")
    with TestClient(app) as client:
        result = client.post(CHECKOUT, json=payload)
        assert result.status_code == 201
    with TestClient(app) as client:
        assert client.get(f"{ORDERS}/{legacy['id']}").json() == legacy
        assert client.post(CHECKOUT, json=payload).json()["id"] == result.json()["id"]
        assert posting() == (2, 8, 300_000, 1, 1, 1)
    snapshot, = folder.glob(f"oc11_before-upgrade_v14-v{database.SCHEMA_VERSION}_*.db")
    with sqlite3.connect(snapshot) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 14
        assert db.execute("SELECT order_code FROM sales_orders").fetchall() == [(legacy["order_code"],)]


def test_bank_checkout_uses_actual_receipt_and_keeps_price_and_surcharges_on_retry(checkout):
    client, payload = checkout
    bank = client.post("/api/fund-accounts", json={
        "name": "BIDV test", "type": "BANK", "bank_name": "BIDV",
        "account_number": "123456789", "account_name": "OC11", "is_active": True,
    }).json()
    payload.update(settlement="BANK", fund_account_id=bank["id"], expected_total_amount=321_000,
                   surcharges=[{"name": "Giao hàng", "amount": 20_000}], actual_received_amount=320_500)
    payload["items"][0]["surcharges"] = [{"name": "Thêm sốt", "amount": 1_000}]
    first = client.post(CHECKOUT, json=payload)
    assert first.status_code == 201, first.text
    order = first.json()
    assert order["total_amount"] == 321_000 and order["received_difference"] == -500
    assert order["payments"][0]["fund_account_id"] == bank["id"]
    with database.connect() as db:
        db.execute("UPDATE menu_items SET base_price = 200000")
    assert client.post(CHECKOUT, json=payload).json()["payments"] == order["payments"]
    assert client.post(CHECKOUT, json=dict(payload, client_sync_id=str(uuid4()))).status_code == 409
    assert posting() == (1, 9, 320_500, 1, 1, 1)


def test_failed_request_record_cannot_leave_a_payment_or_audit_entry(checkout):
    client, payload = checkout
    with database.connect() as db:
        db.execute("""CREATE TRIGGER reject_checkout BEFORE INSERT ON sales_checkout_requests
                      BEGIN SELECT RAISE(ABORT, 'disk error'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="disk error"):
        sales.checkout_sale(sales.SaleCheckoutInput(**payload))
    assert posting() == (0, 10, 0, 0, 0, 0)


def test_edited_open_sale_cannot_be_replayed_as_original_cart(checkout):
    client, paid = checkout
    payload = dict(paid, settlement="OPEN", fund_account_id=None, actual_received_amount=None)
    order = client.post(CHECKOUT, json=payload).json()
    url = f"{ORDERS}/{order['id']}"
    edited = client.put(url, json={"expected_version": order["version"], "items": paid["items"],
                                   "note": "Đã giao hàng"})
    assert edited.status_code == 200
    assert client.post(CHECKOUT, json=payload).status_code == 409
    assert client.get(url).json() == edited.json()
    assert posting() == (1, 9, 0, 0, 0, 1)
