"""Runtime invoice settings, connection profiles and atomic local-only drafts."""
import sqlite3

import pytest
from fastapi.testclient import TestClient

from backend.app.main import app
from backend.tests.test_sales import seed_sale_data


def local_client():
    return TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 1234),
                      headers={"X-OC11-Local": "1"})


def enable(client):
    result = client.put("/api/einvoice/settings", json={
        "enabled": True, "seller_name": "Ốc 11", "company_tax_code": "4800123456",
        "seller_address": "Cao Bằng",
    })
    assert result.status_code == 200, result.text
    return result.json()


def _create_paid_order(client, ids, *, customer_id=None, request_einvoice=False):
    created = client.post(
        "/api/sales/orders",
        json={"items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}]},
    )
    assert created.status_code == 201, created.text
    order = created.json()
    paid = client.post(
        f"/api/sales/orders/{order['id']}/pay",
        json={
            "fund_account_id": ids["fund_account_id"],
            "actual_received_amount": order["total_amount"],
            "customer_id": customer_id,
            "request_einvoice": request_einvoice,
        },
    )
    assert paid.status_code == 200, paid.text
    return paid.json()


def _database_snapshot(db_path):
    # Include orders, customer links, stock, funds, drafts and settings so a
    # rejected invoice request cannot partially settle a sale or change history.
    with sqlite3.connect(db_path) as connection:
        return tuple(connection.iterdump())


def test_paused_einvoice_preserves_history_and_settings_and_rejects_writes(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    with local_client() as client:
        ids = seed_sale_data(db_path)
        customer = client.post("/api/pos/customers", json={"name": "Khách cũ"}).json()
        historical_order = _create_paid_order(client, ids, customer_id=customer["id"])
        new_order = _create_paid_order(client, ids, customer_id=customer["id"])
        with sqlite3.connect(db_path) as connection:
            invoice_id = connection.execute(
                "INSERT INTO electronic_invoices (sales_order_id, status) VALUES (?, 'DRAFT')",
                (historical_order["id"],),
            ).lastrowid
            connection.execute(
                """UPDATE einvoice_integration_settings
                   SET environment = 'PRODUCTION', company_tax_code = '4800123456',
                       invoice_series = '1C26TAA' WHERE id = 1"""
            )
        before = _database_snapshot(db_path)

        settings = client.get("/api/einvoice/settings")
        assert settings.status_code == 200
        assert settings.json()["enabled"] is False
        assert settings.json()["company_tax_code"] == "4800123456"
        assert settings.json()["invoice_series"] == "1C26TAA"
        assert settings.json()["environment"] == "PRODUCTION"
        assert settings.json()["live_enabled"] is False
        assert settings.json()["sandbox_publish_enabled"] is False
        assert "tạm dừng" in settings.json()["message"]

        orders = client.get("/api/einvoice/orders")
        assert orders.status_code == 200
        by_id = {row["sales_order_id"]: row for row in orders.json()}
        assert by_id[historical_order["id"]]["invoice_status"] == "DRAFT"
        assert by_id[new_order["id"]]["invoice_status"] == "NOT_REQUESTED"
        preview = client.get(f"/api/einvoice/orders/{historical_order['id']}/preview")
        assert preview.status_code == 200
        assert preview.json()["invoice"]["id"] == invoice_id
        assert preview.json()["can_publish"] is False
        assert any("tạm dừng" in warning for warning in preview.json()["warnings"])

        update = client.put("/api/einvoice/settings", json={
            "environment": "SANDBOX",
            "company_tax_code": "9999999999",
            "invoice_series": "1C26TBB",
        })
        assert update.status_code == 422
        for order in (historical_order, new_order):
            rejected = client.post(f"/api/einvoice/orders/{order['id']}/request")
            assert rejected.status_code == 409
            assert "tạm dừng" in rejected.json()["detail"]

        assert client.put("/api/einvoice/settings", json={"enabled": True}).status_code == 422
        assert client.post("/api/einvoice/publish", json={}).status_code == 404
        assert _database_snapshot(db_path) == before


@pytest.mark.parametrize("method,invoice_flag", [("CASH", None), ("BANK", False), ("DEBT", False)])
def test_paused_invoice_payment_has_no_side_effects_and_normal_retry_succeeds(
    tmp_path, monkeypatch, method, invoice_flag
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    with local_client() as client:
        ids = seed_sale_data(db_path)
        customer = client.post("/api/pos/customers", json={"name": "Khách thanh toán"}).json()
        created = client.post("/api/sales/orders", json={
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        })
        assert created.status_code == 201
        order = created.json()
        payload = {
            "payment_method": method,
            "customer_id": customer["id"],
            "expected_total_amount": order["total_amount"],
            "request_einvoice": True,
        }
        if method == "BANK":
            bank = client.post("/api/fund-accounts", json={"name": "Ngân hàng", "type": "BANK"})
            assert bank.status_code == 201
            payload["fund_account_id"] = bank.json()["id"]
        elif method == "CASH":
            payload["fund_account_id"] = ids["fund_account_id"]
        if method != "DEBT":
            payload["actual_received_amount"] = order["total_amount"]
        before = _database_snapshot(db_path)

        rejected = client.post(f"/api/sales/orders/{order['id']}/pay", json=payload)
        assert rejected.status_code == 409
        assert "tạm dừng" in rejected.json()["detail"]
        assert _database_snapshot(db_path) == before

        if invoice_flag is None:
            del payload["request_einvoice"]
        else:
            payload["request_einvoice"] = invoice_flag
        paid = client.post(f"/api/sales/orders/{order['id']}/pay", json=payload)
        assert paid.status_code == 200, paid.text
        assert paid.json()["status"] == "PAID"
        assert paid.json()["settlement_status"] == ("DEBT" if method == "DEBT" else "PAID")
        assert paid.json()["customer_id"] == customer["id"]
        assert paid.json()["einvoice_requested"] is False
        assert paid.json()["has_einvoice"] is False
        with sqlite3.connect(db_path) as connection:
            assert connection.execute("SELECT COUNT(*) FROM electronic_invoices").fetchone()[0] == 0
            assert connection.execute(
                "SELECT COUNT(*) FROM fund_transactions WHERE source_type = 'SALE' AND is_void = 0"
            ).fetchone()[0] == (0 if method == "DEBT" else 1)


def test_einvoice_settings_are_nonsecret_and_never_activate_issuer(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    with local_client() as client:
        initial = enable(client)
        assert initial["enabled"] is True
        assert initial["issuance_source"] == "MANUAL"
        assert initial["connection_id"] is None
        assert initial["live_enabled"] is False
        assert "access_token" not in initial
        assert client.put(
            "/api/einvoice/settings",
            json={"issuance_source": "OC11", "live_enabled": True},
        ).status_code == 422
        assert client.post("/api/einvoice/publish", json={}).status_code == 404
    with sqlite3.connect(db_path) as connection:
        assert connection.execute(
            "SELECT company_tax_code FROM einvoice_integration_settings"
        ).fetchone()[0] == "4800123456"


def test_einvoice_draft_created_once_after_paid_sale_and_preview(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    with local_client() as client:
        enable(client)
        ids = seed_sale_data(db_path)
        customer = client.post(
            "/api/pos/customers",
            json={
                "customer_type": "ORGANIZATION",
                "name": "Khách thử",
                "tax_code": "0101234567",
                "address": "Cao Bằng",
            },
        )
        assert customer.status_code == 201, customer.text
        order = _create_paid_order(client, ids, customer_id=customer.json()["id"])
        rows = client.get("/api/einvoice/orders").json()
        assert len(rows) == 1
        assert rows[0]["invoice_status"] == "NOT_REQUESTED"

        first = client.post(f"/api/einvoice/orders/{order['id']}/request")
        assert first.status_code == 201, first.text
        assert first.json()["can_publish"] is False
        duplicate = client.post(f"/api/einvoice/orders/{order['id']}/request")
        assert duplicate.status_code == 409
        preview = client.get(f"/api/einvoice/orders/{order['id']}/preview")
        assert preview.status_code == 200
        data = preview.json()
        assert data["customer"]["tax_code"] == "0101234567"
        assert data["total_amount"] == order["total_amount"]
        assert data["items"][0]["item_name_snapshot"] == "Mực hấp"
        assert data["can_publish"] is False
        assert data["warnings"] == []
        rows_after = client.get("/api/einvoice/orders").json()
        assert rows_after[0]["invoice_status"] == "DRAFT"

    with sqlite3.connect(db_path) as connection:
        rows = connection.execute(
            "SELECT status, issued_at FROM electronic_invoices WHERE sales_order_id = ?",
            (order["id"],),
        ).fetchall()
        assert rows == [("DRAFT", None)]


def test_order_without_customer_defaults_to_walk_in_buyer(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    with local_client() as client:
        enable(client)
        ids = seed_sale_data(db_path)
        order = _create_paid_order(client, ids)
        created = client.post(f"/api/einvoice/orders/{order['id']}/request")
        assert created.status_code == 201, created.text
        preview = client.get(f"/api/einvoice/orders/{order['id']}/preview").json()
        assert preview["customer"]["id"] is None
        assert preview["customer"]["name"] == "Bán cho người tiêu dùng"
        assert preview["customer"]["address"] == "Bán cho người tiêu dùng"
        assert preview["customer"]["contact_name"] == "Bán cho người tiêu dùng"
        assert preview["customer"]["type"] == "PERSON"
        assert preview["can_publish"] is False


def test_pos_invoice_draft_appears_in_web_and_no_duplicate(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    with local_client() as client:
        enable(client)
        ids = seed_sale_data(db_path)
        customer = client.post("/api/pos/customers", json={"name": "Khách lẻ"}).json()
        order = _create_paid_order(
            client, ids, customer_id=customer["id"], request_einvoice=True
        )
        result = client.get("/api/einvoice/orders").json()
        assert result[0]["sales_order_id"] == order["id"]
        assert result[0]["invoice_status"] == "DRAFT"
        assert client.post(f"/api/einvoice/orders/{order['id']}/request").status_code == 409


@pytest.fixture
def shop(tmp_path, monkeypatch):
    path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    with local_client() as client:
        ids = seed_sale_data(path)
        assert client.get("/api/einvoice/availability").json() == {"enabled": False}
        enable(client)
        yield client, path, ids


def new_order(client, ids):
    result = client.post("/api/sales/orders", json={
        "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1,
                   "surcharges": [{"name": "Sốt", "amount": 3000}]}],
        "surcharges": [{"name": "Dịch vụ", "amount": 7000}],
    })
    assert result.status_code == 201
    return result.json()["id"]


def profile(client, name, environment="PRODUCTION"):
    result = client.post("/api/einvoice/connections", json={
        "provider": name, "name": "Quán " + name, "company_tax_code": "4800123456",
        "template": "1", "invoice_series": "1C26TAA", "invoice_type": "CASH_REGISTER",
        "environment": environment,
    })
    assert result.status_code == 201, result.text
    return {"connection_id": result.json()["id"], "revision": result.json()["revision"]}


def test_connections_frozen_snapshot_and_history_when_disabled(shop):
    client, path, ids = shop
    sandbox = profile(client, "Thử", "SANDBOX")
    assert client.put("/api/einvoice/selection", json=sandbox).status_code == 409
    first = profile(client, "A")
    second = profile(client, "B")
    assert client.put("/api/einvoice/selection", json=first).status_code == 200
    order_id = new_order(client, ids)
    url = f"/api/sales/orders/{order_id}"
    buyer = {"name": "  An  ", "email": "an@example.com"}
    payload = {"fund_account_id": ids["fund_account_id"], "request_einvoice": True,
               "invoice_buyer": buyer, "invoice_request_id": "request-000001"}
    paid = client.post(url + "/pay", json=payload)
    assert paid.status_code == 200, paid.text
    assert paid.json()["customer_id"] is None
    assert client.post(url + "/pay", json=payload).status_code == 200
    assert client.post(url + "/pay", json={**payload, "actual_received_amount": 100}).status_code == 409
    assert client.put("/api/einvoice/selection", json=second).status_code == 200
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT COUNT(*) FROM electronic_invoices").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM fund_transactions WHERE source_type='SALE'").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM customers").fetchone()[0] == 0
    edited = client.put(url, json={
        "fund_account_id": ids["fund_account_id"], "actual_received_amount": 300000,
        "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 2}],
    })
    assert edited.status_code == 200, edited.text
    other = _create_paid_order(client, ids)
    assert client.post(f"/api/einvoice/orders/{other['id']}/request", json=buyer).status_code == 201
    assert client.put("/api/einvoice/settings", json={
        "enabled": False, "company_tax_code": "4800123456", "seller_name": "", "seller_address": ""
    }).status_code == 200
    from backend.app.database import init_db
    init_db()
    assert client.get("/api/einvoice/availability").json() == {"enabled": False}
    result = client.get("/api/einvoice/records?provider=A&q=An").json()
    assert result["total"] == 1
    assert result["rows"][0]["needs_review"]
    assert result["providers"] == ["A", "B"]
    assert client.get("/api/einvoice/records?day=2000-01-01").json()["total"] == 0
    assert client.get("/api/einvoice/records?day=invalid").status_code == 422
    assert client.get("/api/einvoice/records?day_from=2000-01-01&day_to=2099-12-31").json()["total"] == 2
    assert client.get("/api/einvoice/records?day_from=2099-01-01").json()["total"] == 0
    assert client.get("/api/einvoice/records?day_to=2000-01-01").json()["total"] == 0
    assert client.get("/api/einvoice/records?day_from=invalid").status_code == 422
    data = client.get(f"/api/einvoice/orders/{order_id}/preview").json()
    assert data["seller"]["name"] == "Ốc 11"
    assert data["customer"]["name"] == "An"
    assert data["connection"]["provider"] == "A"
    assert data["total_amount"] == 160000
    assert data["items"][0]["surcharges"] == [{"name": "Sốt", "amount": 3000}]
    assert data["order_surcharges"][0]["amount"] == 7000
    assert data["invoice"]["status"] == "DRAFT"
    assert data["can_publish"] is False


@pytest.mark.parametrize("method", ["CASH", "BANK", "DEBT"])
def test_independent_buyer_and_unchecked_flow(shop, method):
    client, path, ids = shop
    customer = client.post("/api/pos/customers", json={"name": "Khách nợ"}).json()
    account = ids["fund_account_id"]
    if method == "BANK":
        account = client.post("/api/fund-accounts", json={"name": "Chuyển khoản", "type": "BANK"}).json()["id"]
    for checked in [False, True]:
        order_id = new_order(client, ids)
        payload = {"payment_method": method, "request_einvoice": checked}
        if checked:
            payload["invoice_buyer"] = {"name": "Người nhận hóa đơn"}
        if method == "DEBT":
            payload["customer_id"] = customer["id"]
        else:
            payload["fund_account_id"] = account
        result = client.post(f"/api/sales/orders/{order_id}/pay", json=payload)
        assert result.status_code == 200, result.text
        assert result.json()["einvoice_requested"] is checked
        if method == "DEBT":
            assert result.json()["customer_id"] == customer["id"]
            assert client.post(f"/api/sales/orders/{order_id}/pay",
                               json={"fund_account_id": account}).status_code == 200
        preview = client.get(f"/api/einvoice/orders/{order_id}/preview").json()
        if checked:
            assert preview["customer"]["name"] == "Người nhận hóa đơn"
            assert preview["payment_method"] == method
            assert preview["connection"] is None
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT COUNT(*) FROM electronic_invoices").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM fund_transactions WHERE source_type='SALE'").fetchone()[0] == 2


def test_failure_to_save_draft_rolls_back_sale(shop, monkeypatch):
    client, path, ids = shop
    order_id = new_order(client, ids)
    payload = {"request_einvoice": True, "fund_account_id": ids["fund_account_id"],
               "invoice_buyer": {"name": "ABC", "customer_type": "ORGANIZATION"}}
    before = _database_snapshot(path)
    assert client.post(f"/api/sales/orders/{order_id}/pay", json=payload).status_code == 422
    assert _database_snapshot(path) == before
    with sqlite3.connect(path) as db:
        db.execute("""CREATE TRIGGER reject_draft BEFORE INSERT ON electronic_invoices
                      BEGIN SELECT RAISE(ABORT, 'draft unavailable'); END""")
    before = _database_snapshot(path)
    payload["invoice_buyer"] = {"name": "ABC"}
    assert client.post(f"/api/sales/orders/{order_id}/pay", json=payload).status_code == 503
    assert _database_snapshot(path) == before


def test_admin_only_and_no_credentials(shop, cashier_client):
    client, path, ids = shop
    other = cashier_client(app, client=("192.168.1.42", 50000))
    assert other.get("/api/einvoice/availability").json() == {"enabled": True}
    for route in ["settings", "connections", "records"]:
        assert other.get("/api/einvoice/" + route).status_code == 403
    assert other.put("/api/einvoice/settings", json={}).status_code == 403
    config = profile(client, "B")
    row = client.get("/api/einvoice/connections").json()[0]
    fields = {k: v for k, v in row.items() if k not in ("id", "updated_at")}
    url = f"/api/einvoice/connections/{row['id']}"
    assert client.put(url, json={**fields, "token": "test"}).status_code == 422
    assert client.put(url, json={**fields, "name": "Mới"}).json()["revision"] == 2
    assert client.put("/api/einvoice/selection", json=config).status_code == 409
    assert client.put(url, json=fields).status_code == 409
    assert client.post("/api/einvoice/publish", json={}).status_code == 404


def test_upgrade_keeps_pre_v2_metadata_and_drafts(tmp_path, monkeypatch):
    from backend.app.database import init_db

    path = tmp_path / "old.db"
    monkeypatch.setenv("OC11_DB_PATH", str(path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    with sqlite3.connect(path) as db:
        db.executescript("""
            CREATE TABLE einvoice_integration_settings (
                id INTEGER PRIMARY KEY, environment TEXT, company_tax_code TEXT,
                invoice_series TEXT, updated_at TEXT
            );
            INSERT INTO einvoice_integration_settings VALUES
                (1, 'PRODUCTION', '0100000000', '1C26TAA', '2026-01-01');
            CREATE TABLE electronic_invoices (
                id INTEGER PRIMARY KEY, sales_order_id INTEGER,
                provider TEXT NOT NULL DEFAULT 'MISA_MEINVOICE', status TEXT,
                invoice_series TEXT, invoice_number TEXT, external_id TEXT,
                issued_at TEXT, created_at TEXT, updated_at TEXT
            );
            INSERT INTO electronic_invoices(id,sales_order_id,status) VALUES(9,99,'DRAFT');
        """)
    init_db()
    init_db()
    with sqlite3.connect(path) as db:
        assert db.execute(
            "SELECT enabled, company_tax_code, invoice_series, connection_id FROM einvoice_integration_settings"
        ).fetchone() == (0, "0100000000", "1C26TAA", None)
        assert db.execute("SELECT id, status, snapshot FROM electronic_invoices").fetchall() == [(9, "DRAFT", None)]
        assert db.execute("SELECT COUNT(*) FROM einvoice_connections").fetchone()[0] == 0


def test_disabled_between_checkout_and_confirmation(shop):
    client, path, ids = shop
    order_id = new_order(client, ids)
    assert client.put("/api/einvoice/settings", json={
        "enabled": False, "company_tax_code": "", "seller_name": "", "seller_address": ""
    }).status_code == 200
    url = f"/api/sales/orders/{order_id}/pay"
    before = _database_snapshot(path)
    blocked = client.post(url, json={"request_einvoice": True, "invoice_buyer": {"name": "An"},
                                     "fund_account_id": ids["fund_account_id"]})
    assert blocked.status_code == 409
    assert _database_snapshot(path) == before
    assert client.post(url, json={"fund_account_id": ids["fund_account_id"]}).status_code == 200
    assert client.get("/api/einvoice/records").json()["total"] == 0


def test_quick_pos_tick_and_web_buyer_update_for_cash_bank_and_debt(shop):
    client, path, ids = shop
    bank = client.post("/api/fund-accounts", json={"name": "Vietcombank", "type": "BANK"}).json()["id"]
    customer = client.post("/api/pos/customers", json={"name": "Khách nợ A"}).json()

    created = {}
    for method in ("CASH", "BANK", "DEBT"):
        oid = new_order(client, ids)
        body = {"payment_method": method, "request_einvoice": True}
        if method == "DEBT":
            body["customer_id"] = customer["id"]
        else:
            body["fund_account_id"] = bank if method == "BANK" else ids["fund_account_id"]
        res = client.post(f"/api/sales/orders/{oid}/pay", json=body)
        assert res.status_code == 200, res.text
        created[method] = oid

    rows = {r["sales_order_id"]: r for r in client.get("/api/einvoice/records").json()["rows"]}
    assert rows[created["CASH"]]["buyer"] == "Bán cho người tiêu dùng"
    assert rows[created["CASH"]]["settlement_status"] == "PAID"
    assert rows[created["BANK"]]["buyer"] == "Bán cho người tiêu dùng"
    assert rows[created["BANK"]]["settlement_status"] == "PAID"
    assert rows[created["DEBT"]]["buyer"] == "Khách nợ A"
    assert rows[created["DEBT"]]["settlement_status"] == "DEBT"

    debt_preview = client.get(f"/api/einvoice/orders/{created['DEBT']}/preview").json()
    assert debt_preview["current_settlement_status"] == "DEBT"
    assert any("ghi nợ" in w.lower() for w in debt_preview["warnings"])

    cash_invoice_id = rows[created["CASH"]]["id"]
    bad = client.put(f"/api/einvoice/records/{cash_invoice_id}/buyer", json={
        "customer_type": "ORGANIZATION", "name": "Công ty Thiếu MST"
    })
    assert bad.status_code == 422

    updated = client.put(f"/api/einvoice/records/{cash_invoice_id}/buyer", json={
        "customer_type": "ORGANIZATION", "name": "Công ty TNHH Ốc 11",
        "tax_code": "0101234567", "address": "Cao Bằng", "email": "kt@oc11.vn",
    })
    assert updated.status_code == 200, updated.text
    assert updated.json()["customer"]["tax_code"] == "0101234567"

    preview_after = client.get(f"/api/einvoice/orders/{created['CASH']}/preview").json()
    assert preview_after["customer"]["name"] == "Công ty TNHH Ốc 11"
    assert preview_after["customer"]["type"] == "ORGANIZATION"
    assert preview_after["customer"]["tax_code"] == "0101234567"

    # Collect the debt and confirm the records queue unlocks it.
    paid_debt = client.post(f"/api/sales/orders/{created['DEBT']}/pay", json={
        "fund_account_id": ids["fund_account_id"]
    })
    assert paid_debt.status_code == 200, paid_debt.text
    rows_after = {r["sales_order_id"]: r for r in client.get("/api/einvoice/records").json()["rows"]}
    assert rows_after[created["DEBT"]]["settlement_status"] == "PAID"

    # Cancelled/issued drafts reject buyer edits with 409.
    assert client.post(f"/api/sales/orders/{created['CASH']}/void").status_code == 200
    assert client.put(f"/api/einvoice/records/{cash_invoice_id}/buyer", json={
        "customer_type": "PERSON", "name": "Không sửa được"
    }).status_code == 409
    with sqlite3.connect(path) as db:
        db.execute(
            "UPDATE electronic_invoices SET status='ISSUED', issued_at='2026-12-30T10:00:00' WHERE id=?",
            (rows[created["BANK"]]["id"],),
        )
    assert client.put(f"/api/einvoice/records/{rows[created['BANK']]['id']}/buyer", json={
        "customer_type": "PERSON", "name": "Không sửa được"
    }).status_code == 409


def test_tax_lookup_success_cache_and_errors(monkeypatch, cashier_client):
    import httpx
    from backend.app import einvoice

    monkeypatch.setattr(einvoice, "_TAX_CACHE", {})
    calls = []

    class FakeResponse:
        def __init__(self, status_code, payload):
            self.status_code = status_code
            self._payload = payload

        def json(self):
            return self._payload

    class FakeClient:
        def __init__(self, behavior):
            self.behavior = behavior

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def get(self, url):
            calls.append(url)
            return self.behavior(url)

    def ok_behavior(_url):
        return FakeResponse(200, {
            "code": "00",
            "desc": "Success",
            "data": {
                "id": "4800105746",
                "name": "CÔNG TY ĐẦU TƯ XÂY DỰNG VÀ THƯƠNG MẠI 3 - 10",
                "address": "Lô 15, MB_TMDV, Tổ dân phố Phan Thanh, Phường Thục Phán, Cao Bằng",
                "internationalName": None,
                "shortName": None,
                "status": "NNT đang hoạt động",
            },
        })

    monkeypatch.setattr(einvoice, "client_for_tax_lookup", lambda: FakeClient(ok_behavior))
    with local_client() as client:
        assert client.get("/api/einvoice/tax-lookup/abc").status_code == 422
        assert client.get("/api/einvoice/tax-lookup/12345").status_code == 422
        first = client.get("/api/einvoice/tax-lookup/4800105746")
        assert first.status_code == 200, first.text
        data = first.json()
        assert data["tax_code"] == "4800105746"
        assert data["name"] == "CÔNG TY ĐẦU TƯ XÂY DỰNG VÀ THƯƠNG MẠI 3 - 10"
        assert data["address"] == "Lô 15, MB_TMDV, Tổ dân phố Phan Thanh, Phường Thục Phán, Cao Bằng"
        assert data["source"] == "vietqr"
        assert data["cached"] is False
        second = client.get("/api/einvoice/tax-lookup/4800105746")
        assert second.status_code == 200
        assert second.json()["cached"] is True
        assert calls == ["https://api.vietqr.io/v2/business/4800105746"]

        def not_found(_url):
            return FakeResponse(200, {"code": "51", "desc": "Not found", "data": None})

        monkeypatch.setattr(einvoice, "client_for_tax_lookup", lambda: FakeClient(not_found))
        assert client.get("/api/einvoice/tax-lookup/0109999999").status_code == 404

        def upstream_down(_url):
            raise httpx.ConnectError("network down")

        monkeypatch.setattr(einvoice, "client_for_tax_lookup", lambda: FakeClient(upstream_down))
        assert client.get("/api/einvoice/tax-lookup/0108888888").status_code == 502

    remote = cashier_client(app, client=("192.168.1.42", 50000))
    assert remote.get("/api/einvoice/tax-lookup/4800105746").status_code == 403


def test_tax_lookup_accepts_branch_and_12_digit_codes(monkeypatch):
    from backend.app import einvoice

    monkeypatch.setattr(einvoice, "_TAX_CACHE", {})
    calls = []

    class FakeResponse:
        def __init__(self, status_code, payload):
            self.status_code = status_code
            self._payload = payload

        def json(self):
            return self._payload

    class FakeClient:
        def __init__(self, behavior):
            self.behavior = behavior

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def get(self, url):
            calls.append(url)
            return self.behavior(url)

    def lookup_behavior(url):
        code = url.rsplit("/", 1)[-1]
        if code == "4800105746-001":
            return FakeResponse(200, {
                "code": "00",
                "desc": "Success",
                "data": {
                    "id": "4800105746-001",
                    "name": "CHI NHÁNH CÔNG TY 3 - 10",
                    "address": "Cao Bằng",
                    "status": "NNT đang hoạt động",
                },
            })
        if code == "004087006349":
            return FakeResponse(200, {
                "code": "00",
                "desc": "Success",
                "data": {
                    "id": "004087006349",
                    "name": "HỘ KINH DOANH NGUYỄN VĂN A",
                    "address": "Phường Sông Bằng, Cao Bằng",
                    "status": "Đang hoạt động",
                },
            })
        return FakeResponse(200, {"code": "51", "desc": "Not found", "data": None})

    monkeypatch.setattr(einvoice, "client_for_tax_lookup", lambda: FakeClient(lookup_behavior))
    with local_client() as client:
        for bad in ("123456789", "12345678901", "1234567890123", "4800105746-01", "004087006348-001"):
            res = client.get(f"/api/einvoice/tax-lookup/{bad}")
            assert res.status_code == 422, bad
            assert "12" in res.json()["detail"]
        assert calls == []

        branch = client.get("/api/einvoice/tax-lookup/4800105746-001")
        assert branch.status_code == 200, branch.text
        assert branch.json()["tax_code"] == "4800105746-001"
        assert branch.json()["name"] == "CHI NHÁNH CÔNG TY 3 - 10"

        hkd_found = client.get("/api/einvoice/tax-lookup/004087006349")
        assert hkd_found.status_code == 200, hkd_found.text
        assert hkd_found.json()["tax_code"] == "004087006349"
        assert hkd_found.json()["name"] == "HỘ KINH DOANH NGUYỄN VĂN A"

        hkd_missing = client.get("/api/einvoice/tax-lookup/004087006348")
        assert hkd_missing.status_code == 404
        assert "12 số" in hkd_missing.json()["detail"]
        assert "nhập tay" in hkd_missing.json()["detail"]

        assert calls == [
            "https://api.vietqr.io/v2/business/4800105746-001",
            "https://api.vietqr.io/v2/business/004087006349",
            "https://api.vietqr.io/v2/business/004087006348",
        ]
