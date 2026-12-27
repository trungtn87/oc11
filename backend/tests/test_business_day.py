import csv
import sqlite3
from contextlib import closing
from datetime import date, datetime

import pytest
from fastapi.testclient import TestClient

from backend.app import business_day_settings, daily_close, database, pos_reports, sales, settings
from backend.app.business_time import VIETNAM, business_day
from backend.app.main import app
from backend.tests.test_purchase_receipts import create_supplier, receipt_payload
from backend.tests.test_reports import report
from backend.tests.test_sales import assert_closed, close_days, seed_sale_data

SETTINGS = "/api/settings/business-day"
ORDERS = "/api/sales/orders"
LEDGER = "/api/fund-transactions"
CLOSING = "/api/reports/closing"
RECEIPTS = "/api/purchase-receipts"
D1, D2 = "2025-10-31", "2025-11-01"
LINE = {"menu_item_id": 1, "quantity": 1}


@pytest.fixture
def client():
    with TestClient(app) as client:
        seed_sale_data(database.get_db_path())
        yield client


def cutoff(client, value):
    result = client.put(SETTINGS, json={"business_day_cutoff": value})
    assert result.status_code == 200, result.text
    assert result.json()["business_day_cutoff"] == value


def test_cutoff_settings_and_server_day(client, monkeypatch, cashier_client):
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2025, 11, 1, 3, 59, tzinfo=VIETNAM)

    monkeypatch.setattr(business_day_settings, "datetime", Clock)
    monkeypatch.setattr(daily_close, "datetime", Clock)
    assert client.get(SETTINGS).json()["business_day_cutoff"] == "00:00"
    settings.update_settings(lambda s: s.update(kitchen_printer_name="Printer"))
    cutoff(client, "08:00")
    cutoff(client, "04:00")
    result = client.get(SETTINGS).json()
    assert (result["calendar_day"], result["business_day"]) == (D2, D1)
    for invalid in ["4:00", "04:60", "08:01", "09:00", "-1:00", "04:00:00", 4, None]:
        assert client.put(SETTINGS, json={"business_day_cutoff": invalid}).status_code == 422
    remote = cashier_client(app, client=("192.168.1.55", 50000))
    assert remote.put(SETTINGS, json={"business_day_cutoff": "07:15"}).status_code == 403
    assert settings.load_settings()["kitchen_printer_name"] == "Printer"
    assert business_day("2025-10-31T20:59:59Z") == date.fromisoformat(D1)
    assert business_day("2025-10-31T21:00:00Z") == date.fromisoformat(D2)
    for day, status in [(D2, 422), (D1, 201)]:
        data = client.get(CLOSING, params={"day": day}).json()
        result = client.post(CLOSING, json=dict(day=day, counts={"1": 0}, token=data["token"]))
        assert result.status_code == status


@pytest.mark.parametrize("boundary", ["00:00", "04:00"])
def test_overnight_dashboard_reports_ledger_tax_and_gemini(client, boundary, monkeypatch, tmp_path):
    cutoff(client, boundary)
    for start, end in [
        (D1 + "T23:20", D2 + "T00:15"),
        (D1 + "T23:59", D1 + "T23:59"),
        (D2 + "T03:59", D2 + "T03:59"),
        (D2 + "T04:00", D2 + "T04:00"),
    ]:
        monkeypatch.setattr(sales, "vietnam_now", lambda: end)
        order = client.post(ORDERS, json={"items": [LINE], "order_time": start}).json()
        assert client.post(f"{ORDERS}/{order['id']}/pay", json={"fund_account_id": 1}).status_code == 200
    supplier = create_supplier(client)
    payload = receipt_payload(supplier["id"], 1, 1, quantity=1, unit_price=10_000,
                              payment_status="PAID", payment={"account_type": "CASH", "fund_account_id": 1})
    payload["receipt_time"] = D2 + "T03:59"
    assert client.post(RECEIPTS, json=payload).status_code == 201

    drive = tmp_path / "Drive"
    daily = drive / "CSV theo ngày"
    daily.mkdir(parents=True)
    (drive / "05 — Báo cáo đã lưu").mkdir()
    stamp = datetime(2025, 11, 1, 4, tzinfo=VIETNAM)
    assert pos_reports.refresh(drive, stamp)["status"] == "saved"
    for day in [D1, D2]:
        first = day == D1
        if boundary == "00:00":
            count, payments = (2, 1) if first else (2, 3)
        else:
            count = payments = 3 if first else 1
        revenue, income = count * 150_000, payments * 150_000
        expense = 10_000 if (boundary == "04:00") == first else 0
        dates = {"from_date": day, "to_date": day}
        dash = client.get("/api/dashboard/summary", params=dates).json()
        assert dash["sales"]["revenue"] == report(client, "revenue", day, day)["revenue"] == revenue
        assert dash["purchases"]["total"] == report(client, "purchases", day, day)["purchases"] == expense
        assert dash["cash"] == {"income": income, "expense": expense}
        assert report(client, "profit", day, day)["dish_revenue"] == revenue
        totals = client.get(CLOSING, params={"day": day}).json()["totals"]
        assert (totals["revenue"], totals["income"], totals["expense"], totals["old_debt"]) == (
            revenue, income, expense, 0,
        )
        orders = client.get(ORDERS, params=dates).json()
        assert len(orders) == count and all(o["business_day"] == day for o in orders)
        ledger = client.get(LEDGER, params=dict(dates, account_type="CASH")).json()
        assert ledger["total_in"] == income and ledger["total_out"] == expense
        assert ledger["closing_balance"] == totals["closing"]
        tax = client.get("/api/reports/tax-ledger/summary", params=dict(start=day, end=day, mode="DAILY"))
        assert tax.json()["totals"]["pos_revenue"] == 300_000
        with (daily / f"oc11_daily_{day}.csv").open(encoding="utf-8-sig") as f:
            row, = csv.DictReader(f)
        assert [int(row[k]) for k in ("sales.revenue", "cash.income", "cash.expense", "purchases.total")] == [
            revenue, income, expense, expense,
        ]


def test_cutoff_change_keeps_old_sale_and_payment_days_and_locks(client, monkeypatch):
    cutoff(client, "04:00")
    monkeypatch.setattr(sales, "vietnam_now", lambda: D2 + "T03:59")
    body = {"items": [LINE], "order_time": D2 + "T01:00"}
    order = client.post(ORDERS, json=body).json()
    url = f"{ORDERS}/{order['id']}"
    assert client.post(url + "/pay", json={"fund_account_id": 1}).status_code == 200
    cutoff(client, "00:00")
    edited = client.put(url, json=dict(body, actual_received_amount=140_000)).json()
    assert edited["business_day"] == D1
    assert report(client, "cash", D1, D1)["income"] == 140_000
    moved = client.put(url, json=dict(body, order_time=D2 + "T01:01")).json()
    assert moved["business_day"] == D2
    close_days(D1)
    assert_closed(client.post(url + "/void"), D1)
    assert_closed(client.put(url, json=body), D1)
    assert client.post(ORDERS, json=body).json()["business_day"] == D2
    cutoff(client, "04:00")
    assert_closed(client.post(ORDERS, json=body), D1)


def test_voucher_day_on_edit_and_cutoff_change(client):
    cutoff(client, "04:00")
    category = client.post("/api/fund-transaction-categories", json={"name": "Khác", "direction": "IN"}).json()
    values = dict(fund_account_id=1, amount=50000, category_id=category["id"], transaction_time=D2 + "T03:59")
    form = dict(values, account_type="CASH", transaction_type="NORMAL", direction="IN")
    key, = client.post(LEDGER, json=form).json()["created_ids"]
    url = f"{LEDGER}/{key}"
    cutoff(client, "00:00")
    assert client.put(url, json=dict(values, note="Kiểm tra")).status_code == 200
    assert report(client, "cash", D1, D1)["income"] == 50000
    assert client.put(url, json=dict(values, transaction_time=D2 + "T04:00")).status_code == 200
    assert report(client, "cash", D2, D2)["income"] == 50000
    cutoff(client, "04:00")
    close_days(D1)
    assert_closed(client.put(url, json=values), D1)
    assert_closed(client.post(LEDGER, json=form), D1)


def test_receipt_and_payment_days_remain_independent_on_edit(client):
    cutoff(client, "04:00")
    supplier = create_supplier(client)
    assert client.post(LEDGER, json=dict(
        fund_account_id=1, amount=50000, transaction_time=D1 + "T20:10", account_type="CASH",
        transaction_type="OPENING_BALANCE", direction="IN",
    )).status_code == 201
    body = receipt_payload(supplier["id"], 1, 1, quantity=1, unit_price=10_000,
                           payment_status="PAID", payment={"account_type": "CASH", "fund_account_id": 1})
    body["receipt_time"] = D2 + "T03:59"
    receipt = client.post(RECEIPTS, json=body).json()
    url = f"{RECEIPTS}/{receipt['id']}"
    cutoff(client, "00:00")
    body["actual_paid_amount"] = 9_000
    assert client.put(url, json=body).status_code == 200
    assert report(client, "purchases", D1, D1)["purchases"] == 10_000
    assert report(client, "cash", D1, D1)["expense"] == 9_000
    body["receipt_time"] = D2 + "T04:00"
    assert client.put(url, json=body).status_code == 200
    assert report(client, "purchases", D2, D2)["purchases"] == 10_000
    close_days(D1)
    assert_closed(client.put(url, json=body), D1)
    assert_closed(client.post(url + "/void-for-reentry"), D1)


@pytest.mark.parametrize("version", [2, 4])
def test_upgrade_keeps_calendar_days_and_closed_record_after_restart(tmp_path, version):
    database.init_db()
    folder = tmp_path / "backups"
    settings.update_settings(lambda s: s.update(backup_folder=str(folder), business_day_cutoff="04:00"))
    columns = [
        ("sales_orders", "order_time", "sales"),
        ("purchase_receipts", "receipt_time", "receipts"),
        ("fund_transactions", "transaction_time", "cash"),
    ]
    with closing(database.connect()) as db, db:
        db.execute("DROP INDEX idx_sales_orders_day_time")
        for table, stamp, name in columns:
            db.execute(f"DROP TRIGGER {table}_legacy_day")
            db.execute(f"DROP INDEX idx_dashboard_{name}_day")
            db.execute(f"ALTER TABLE {table} DROP COLUMN business_day")
            db.execute(f"CREATE INDEX idx_dashboard_{name}_day ON {table}(date({stamp}))")
        if version == 2:
            db.execute("DROP TABLE sepay_test_runs")
        db.execute(f"PRAGMA user_version={version}")
        db.execute("INSERT INTO fund_accounts(name,type) VALUES ('Quỹ','CASH')")
        db.execute("INSERT INTO suppliers(name) VALUES ('Vựa')")
        db.execute("INSERT INTO sales_orders(order_code,order_time) VALUES ('BH01',?)", (D2 + "T01:00",))
        db.execute("INSERT INTO purchase_receipts(receipt_code,supplier_id,receipt_time,payment_status) "
                   "VALUES ('PN01',1,?,'DEBT')", (D2 + "T02:00",))
        db.execute("INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,direction,amount) "
                   "VALUES (1,?,'NORMAL','IN',100)", (D2 + "T03:00",))
        db.execute("INSERT INTO daily_reconciliations(business_day,recorded_at,snapshot,counts,note) "
                   "VALUES (?,CURRENT_TIMESTAMP,'{}','{}','Đã chốt')", (D2,))
        original = tuple(db.execute("SELECT * FROM daily_reconciliations").fetchone())

    for _ in range(2):
        with TestClient(app) as api, closing(database.connect()) as db:
            for table, _, name in columns:
                assert db.execute(f"SELECT business_day FROM {table}").fetchone()[0] == D2
                assert db.execute(f"PRAGMA index_info(idx_dashboard_{name}_day)").fetchone()["name"] == "business_day"
            assert tuple(db.execute("SELECT * FROM daily_reconciliations").fetchone()) == original
            assert_closed(api.post(ORDERS + "/1/void"), D2)
            assert_closed(api.delete(LEDGER + "/1"), D2)
            assert api.get(CLOSING, params={"day": D2}).json()["is_closed"]
    snapshot, = folder.glob(f"oc11_before-upgrade_v{version}-v{database.SCHEMA_VERSION}_*.db")
    with closing(sqlite3.connect(snapshot)) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == version
        assert db.execute("SELECT * FROM daily_reconciliations").fetchone() == original


def test_cutoff_preserves_reconciliation_and_rejects_moving_orders_into_closed_day(client, monkeypatch):
    cutoff(client, "04:00")
    monkeypatch.setattr(sales, "vietnam_now", lambda: D2 + "T03:59")
    order = client.post(ORDERS, json={"items": [LINE]}).json()
    url = f"{ORDERS}/{order['id']}"
    assert client.get(CLOSING, params={"day": D1}).json()["totals"]["open_orders"] == 1
    assert client.post(url + "/pay", json={"fund_account_id": 1}).status_code == 200
    original = client.get(CLOSING, params={"day": D1}).json()
    form = dict(day=D1, token=original["token"], counts={"1": 150000})
    assert client.post(CLOSING, json=form).status_code == 201
    closed = client.get(CLOSING, params={"day": D1}).json()
    cutoff(client, "00:00")
    database.init_db()
    assert client.get(CLOSING, params={"day": D1}).json() == closed
    assert_closed(client.post(url + "/void"), D1)
    new = client.post(ORDERS, json={"items": [LINE]}).json()
    assert new["business_day"] == D2
    cutoff(client, "04:00")
    move = client.put(f"{ORDERS}/{new['id']}", json={"items": [LINE], "order_time": D2 + "T03:00"})
    assert_closed(move, D1)
    assert client.get(f"{ORDERS}/{new['id']}").json()["business_day"] == D2


def test_gemini_turns_over_at_cutoff_without_closing_the_month_early(client, tmp_path, monkeypatch):
    cutoff(client, "04:00")
    monkeypatch.setattr(sales, "vietnam_now", lambda: D2 + "T03:59")
    order = client.post(ORDERS, json={"items": [LINE]}).json()
    assert client.post(f"{ORDERS}/{order['id']}/pay", json={"fund_account_id": 1}).status_code == 200
    daily = tmp_path / "CSV theo ngày"
    archive = tmp_path / "05 — Báo cáo đã lưu"
    daily.mkdir()
    archive.mkdir()
    before = datetime(2025, 11, 1, 3, 59, tzinfo=VIETNAM)
    assert pos_reports.refresh(tmp_path, before, check_yesterday=True)["status"] == "empty"
    pos_reports.refresh(tmp_path, before)
    assert (daily / f"oc11_daily_{D1}.csv").exists()
    assert not (daily / f"oc11_daily_{D2}.csv").exists()
    month = archive / f"Ốc 11 - Báo cáo tháng kết thúc {D1}.txt"
    assert not month.exists()
    # One last order is paid after the previous export but before the cutoff.
    monkeypatch.setattr(sales, "vietnam_now", lambda: D2 + "T03:59:58")
    last = client.post(ORDERS, json={"items": [LINE]}).json()
    assert client.post(f"{ORDERS}/{last['id']}/pay", json={"fund_account_id": 1}).status_code == 200
    pos_reports.refresh(tmp_path, before.replace(hour=4, minute=0))
    assert "Doanh thu: 300.000 đ" in month.read_text(encoding="utf-8-sig")
    with (daily / f"oc11_daily_{D1}.csv").open(encoding="utf-8-sig") as f:
        row, = csv.DictReader(f)
    assert row["sales.revenue"] == row["cash.income"] == "300000"
