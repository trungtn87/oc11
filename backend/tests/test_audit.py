import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor

import pytest

from backend.app import audit, audited_settings, database, settings
from backend.app.database import connect
from backend.app.main import app
from backend.tests.test_fund_vouchers import add_account, add_category, add_voucher
from backend.tests.test_purchase_receipts import create_cash_account, create_item, create_supplier, receipt_payload
from backend.tests.test_sales import ORDERS, close_days, seed_sale_data
from backend.tests.test_tax_ledger import BASE, seed_orders

LOG = "/api/audit-log"
PAYMENTS = "/api/settings/payments"
CHANNEL = "X-OC11-Channel"


@pytest.fixture
def client(cashier_client):
    database.init_db()
    return cashier_client(app, raise_server_exceptions=False)


def event(response, action):
    assert response.is_success, response.text
    with connect() as db:
        row, = db.execute("SELECT * FROM audit_log WHERE request_id=?", (response.headers["X-Request-ID"],))
    assert row["action"] == action and row["actor"] == "Quản lý"
    return json.loads(row["summary_json"])


def test_upgrade_preserves_data_immutable_log_and_read_only_api(client, cashier_client):
    with connect() as db:
        db.execute("DROP TABLE audit_log")
        db.execute("PRAGMA user_version=10")
        db.execute("INSERT INTO units(name) VALUES('Khay')")
    database.init_db()
    with connect() as db:
        db.execute("BEGIN")
        audit.record(db, "TEST", "UNIT", 1)
    database.init_db()
    with connect() as db:
        assert db.execute("SELECT name FROM units").fetchone()[0] == "Khay"
        for statement in ("UPDATE audit_log SET actor='someone'", "DELETE FROM audit_log",
                          "INSERT OR REPLACE INTO audit_log SELECT * FROM audit_log"):
            with pytest.raises(sqlite3.IntegrityError, match="append-only"):
                db.execute(statement)
    entry, = client.get(LOG).json()["items"]
    assert entry["actor"] is None and entry["channel"] == "SYSTEM"
    for method in ("POST", "PUT", "PATCH", "DELETE"):
        assert client.request(method, LOG).status_code == 405
    remote = cashier_client(app, client=("192.168.1.4", 50000))
    assert remote.get(LOG, headers={CHANNEL: "MANAGER"}).status_code == 403


def test_order_workflow_and_both_debt_collection_paths(client):
    ids = seed_sale_data(database.get_db_path())
    customer = client.post("/api/pos/customers", json={"name": "Khách quen"}).json()
    body = {"items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}], "customer_id": customer["id"]}
    order = client.post(ORDERS, json=body).json()
    url = f"{ORDERS}/{order['id']}"
    payment = {"fund_account_id": ids["fund_account_id"]}
    event(client.put(url, json=body, headers={CHANNEL: "POS", "X-OC11-Actor": "fake"}), "ORDER_EDIT")
    assert client.post(url + "/pay", json={"payment_method": "DEBT"}).is_success
    partial = client.post(url + "/pay", json={**payment, "actual_received_amount": 10000})
    assert event(partial, "DEBT_COLLECT")["collected"] == 10000
    paid = client.put(url, json={**body, **payment, "settlement_target": "PAID"})
    assert event(paid, "DEBT_COLLECT")["collected"] == 140000
    event(client.put(url, json={**body, "settlement_target": "OPEN", "allow_reopen_paid": True,
                                "expected_version": paid.json()["version"]}), "ORDER_REOPEN")
    event(client.delete(url, headers={CHANNEL: "MANAGER"}), "ORDER_VOID")
    assert client.post(url + "/void").status_code == 409
    events = client.get(LOG, params={"document": order["order_code"].lower()}).json()["items"]
    assert [row["channel"] for row in events] == ["MANAGER", "SYSTEM", "SYSTEM", "SYSTEM", "POS"]


def test_failure_on_insert_and_after_insert_rolls_back_both_sides(client):
    seed_sale_data(database.get_db_path())
    body = {"items": [{"menu_item_id": 1, "quantity": 1}]}
    order = client.post(ORDERS, json=body).json()
    url = f"{ORDERS}/{order['id']}"
    with connect() as db:
        db.execute("""CREATE TRIGGER fail_log AFTER INSERT ON audit_log
                      BEGIN SELECT RAISE(ABORT, 'test'); END""")
    assert client.post(url + "/void").status_code == 500
    assert client.get(url).json() == order
    assert client.get(LOG).json()["total"] == 0
    with connect() as db:
        db.execute("DROP TRIGGER fail_log")
    with pytest.raises(ValueError), connect() as db:
        db.execute("UPDATE sales_orders SET status='VOID'")
        audit.record(db, "ORDER_VOID", "ORDER", order["id"])
        raise ValueError()
    assert client.get(url).json() == order
    assert client.get(LOG).json()["total"] == 0


def test_voucher_and_transfer_are_one_event_each(client):
    cash, _ = add_account(client, "Quỹ", "CASH", 1000000)
    bank, _ = add_account(client, "NH", "BANK", 100000)
    category = add_category(client, "OUT")
    key = add_voucher(client, cash, "OUT", category, 10000)
    url = f"/api/fund-transactions/{key}"
    update = dict(fund_account_id=cash["id"], transaction_time="2026-10-12T09:00",
                  category_id=category, amount=20000)
    event(client.put(url, json=update), "VOUCHER_EDIT")
    code = event(client.delete(url), "VOUCHER_VOID")["code"]
    assert client.get(LOG, params={"document": code}).json()["total"] == 3
    transfer = client.post("/api/fund-transactions", json={
        **update, "transaction_type": "TRANSFER", "account_type": "CASH", "direction": "OUT",
        "related_fund_account_id": bank["id"],
    })
    assert len(event(transfer, "VOUCHER_CREATE")["ids"]) == 2
    for reference in transfer.json()["reference_codes"]:
        assert client.get(LOG, params={"document": reference}).json()["total"] == 1


def test_purchase_stock_and_day(client):
    supplier = create_supplier(client)
    item, unit = create_item(client)
    cash = create_cash_account(client)
    body = receipt_payload(supplier["id"], item["id"], unit["id"], quantity=2, unit_price=5000,
                           payment_status="PAID", payment={"account_type": "CASH", "fund_account_id": cash["id"]})
    receipt = client.post("/api/purchase-receipts", json=body)
    event(receipt, "PURCHASE_PAYMENT")
    void = client.post(f"/api/purchase-receipts/{receipt.json()['id']}/void-for-reentry")
    assert event(void, "PURCHASE_VOID")["code"] == receipt.json()["receipt_code"]
    adjustment = client.post("/api/inventory/adjustments", json={"item_id": item["id"], "actual_quantity": 5})
    assert event(adjustment, "STOCK_ADJUST")["actual"] == 5
    close_days("2026-10-01")
    reopen = client.post("/api/reports/closing/reopen", json={
        "day": "2026-10-01", "reconciliation_id": 1, "reason": "Đối chiếu lại",
    })
    assert event(reopen, "DAY_REOPEN")["code"] == "2026-10-01"


def test_menu_prices_only_log_real_changes(client):
    seed_sale_data(database.get_db_path())
    with connect() as db:
        key = db.execute("INSERT INTO service_options(name) VALUES('Hấp')").lastrowid
    url = "/api/menu/items/1"
    body = client.get(url).json()
    assert client.put(url, json={**body, "note": "Ghi chú"}).is_success
    assert client.get(LOG).json()["total"] == 0
    body.update(base_price=200000, options=[{"service_option_id": key, "extra_price": 5000}])
    assert event(client.put(url, json=body), "MENU_PRICE")["previous"] == 150000
    body["options"][0]["extra_price"] = 6000
    change = event(client.put(url, json=body), "MENU_PRICE")
    assert change["options"] == [{"option": key, "before": 5000, "after": 6000}]


def test_tax_single_bulk_noop_and_filter_by_second_order(client):
    seed_orders()
    body = {"decision": "EXCLUDE", "reason": "Đối chiếu lại"}
    event(client.put(BASE + "/orders/1", json=body), "TAX_EXCLUDE")
    bulk = {**body, "order_ids": [1, 2, 3, 3]}
    assert event(client.post(BASE + "/orders/bulk", json=bulk), "TAX_EXCLUDE")["ids"] == [2, 3]
    assert client.post(BASE + "/orders/bulk", json=bulk).is_success
    assert client.get(LOG).json()["total"] == 2
    for term in ("BH03", "3"):
        assert client.get(LOG, params={"document": term}).json()["total"] == 1


def test_concurrent_request_context_and_filters(client, monkeypatch):
    monkeypatch.setattr(audit, "vietnam_now", lambda: "2026-11-01T23:59:59.999999")

    def change(i):
        hint = ["POS", "MANAGER", "unknown"][i % 3]
        response = client.put(PAYMENTS, json={"max_received_shortfall": i}, headers={CHANNEL: hint})
        event(response, "SETTINGS_CHANGE")
        return response.headers["X-Request-ID"], hint if hint != "unknown" else "SYSTEM"

    with ThreadPoolExecutor(max_workers=3) as pool:
        expected = dict(pool.map(change, range(6)))
    query = {"start": "2026-11-01", "end": "2026-11-01", "action": "SETTINGS_CHANGE", "page_size": 3}
    rows = []
    for page in (1, 2):
        result = client.get(LOG, params={**query, "page": page}).json()
        assert result["total"] == 6
        rows.extend(result["items"])
    assert [r["id"] for r in rows] == list(range(6, 0, -1))
    assert {r["request_id"]: r["channel"] for r in rows} == expected
    assert client.get(LOG + "?start=2026-11-02").json()["total"] == 0
    assert client.get(LOG + "?action=ORDER_VOID").json()["total"] == 0
    assert client.get(LOG + "?start=2026-11-02&end=2026-11-01").status_code == 422
    assert client.get(LOG + "?page_size=101").status_code == 422


def test_settings_only_log_keys_and_recover_on_failure(client, monkeypatch):
    path = settings.get_settings_path()
    before = settings.load_settings()
    save = settings.save_settings

    def fail_after_replace(data):
        save(data)
        raise OSError("interrupted")

    with monkeypatch.context() as patch:
        patch.setattr(settings, "save_settings", fail_after_replace)
        assert client.put(PAYMENTS, json={"max_received_shortfall": 10}).status_code == 500
    assert settings.load_settings() == before and client.get(LOG).json()["total"] == 0
    payload = {"cashier_printer_name": "Private Printer"}
    result = client.put("/api/pos/settings", json=payload)
    assert "Private Printer" not in str(event(result, "SETTINGS_CHANGE"))
    assert client.put("/api/pos/settings", json=payload).is_success
    assert client.get(LOG).json()["total"] == 1
    undo = path.with_suffix(".undo")
    for identifier, expected in ((result.headers["X-Request-ID"], "Private Printer"), ("uncommitted", None)):
        undo.write_text(json.dumps({"request_id": identifier, "original": json.dumps(before)}))
        audited_settings.recover_pending_settings()
        assert settings.load_settings().get("cashier_printer_name") == expected and not undo.exists()


def test_deferred_commit_error_restores_settings_and_rolls_back_audit(client):
    before = settings.load_settings()
    with connect() as db:
        db.execute("""CREATE TABLE fail_at_commit(
            parent INTEGER REFERENCES units(id) DEFERRABLE INITIALLY DEFERRED
        )""")
        db.execute("""CREATE TRIGGER reject_settings AFTER INSERT ON audit_log
                      BEGIN INSERT INTO fail_at_commit VALUES(-1); END""")
    response = client.put(PAYMENTS, json={"max_received_shortfall": 50})
    assert response.status_code == 500
    assert client.get(LOG).json()["total"] == 0
    assert settings.load_settings() == before
    assert not settings.get_settings_path().with_suffix(".undo").exists()
