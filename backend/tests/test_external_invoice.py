"""Invoices issued in MISA are noted on the sale and bring it into the S2a book."""
import sqlite3

import pytest

from backend.tests.test_matbao_env import _create_paid_order, enable_einvoice, local_client
from backend.tests.test_sales import seed_sale_data
from backend.app import einvoice

MISA = {"invoice_series": "2c27mab", "invoice_number": "00000125", "invoice_date": "2027-01-01"}


@pytest.fixture
def shop(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(einvoice, "vietnam_now", lambda: "2027-01-02T08:00:00")
    with local_client() as client:
        yield client, seed_sale_data(db_path), db_path


def note(client, order_id, **changes):
    return client.post(f"/api/einvoice/orders/{order_id}/external", json={**MISA, **changes})


def ledger(client, day):
    res = client.get(f"/api/reports/tax-ledger/summary?start={day}&end={day}&mode=ORDER")
    assert res.status_code == 200, res.text
    return res.json()


def test_misa_invoice_enters_s2a_on_its_date_and_can_be_undone(shop):
    client, ids, db_path = shop  # requests are switched off: noting an invoice must still work
    order = _create_paid_order(client, ids, request_einvoice=False)
    day = MISA["invoice_date"]
    with sqlite3.connect(db_path) as db:
        db.execute("UPDATE sales_orders SET order_time='2027-01-01T01:00:00'")
    before = ledger(client, day)
    saved = note(client, order["id"])
    assert saved.status_code == 200, saved.text
    after = ledger(client, day)
    total = order["total_amount"]
    assert before["totals"]["ledger_revenue"] == 0 and before["totals"]["uninvoiced_revenue"] == total
    assert after["totals"]["ledger_revenue"] == total and after["totals"]["uninvoiced_orders"] == 0
    assert before["totals"]["pos_revenue"] == after["totals"]["pos_revenue"] == total
    assert [row["document_no"] for row in after["rows"]] == ["2C27MAB-125"]

    now = client.get(f"/api/sales/orders/{order['id']}").json()
    assert now["has_einvoice"] is True and now["can_edit"] is False and now["einvoice_issued_at"] == "2027-01-01"
    assert client.delete(f"/api/sales/orders/{order['id']}?version={now['version']}&reason=x").status_code == 409
    assert note(client, order["id"], invoice_number="126").status_code == 409

    invoice_id = saved.json()["id"]
    assert client.delete(f"/api/einvoice/records/{invoice_id}/external").json()["status"] == "DRAFT"
    assert ledger(client, day) == before
    assert client.get(f"/api/sales/orders/{order['id']}").json()["can_edit"] is True
    assert client.delete(f"/api/einvoice/records/{invoice_id}/external").status_code == 409


def test_misa_invoice_validation_and_duplicates(shop):
    client, ids, _ = shop
    first, second = (_create_paid_order(client, ids, request_einvoice=False)["id"] for _ in range(2))
    for bad in ({"invoice_series": "ABC"}, {"invoice_number": "12a"}, {"invoice_number": "0"},
                {"invoice_date": "2027-01-03"}, {"invoice_series": "2C26MAB"}):
        assert note(client, first, **bad).status_code == 422, bad
    assert client.get("/api/einvoice/records").json()["total"] == 0
    assert note(client, first).status_code == 200
    repeated = note(client, second, invoice_number="125")
    assert repeated.status_code == 409 and "BH" in repeated.json()["detail"]
    opened = client.post("/api/sales/orders", json={"items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}]})
    assert note(client, opened.json()["id"], invoice_number="9").status_code == 409


@pytest.mark.parametrize(("environment", "status", "expected"), [
    ("DEMO", "ISSUED", 200), ("PRODUCTION", "DRAFT", 409), ("PRODUCTION", "ISSUED", 409)])
def test_misa_invoice_replaces_demo_but_never_a_sent_official_one(shop, environment, status, expected):
    client, ids, db_path = shop
    enable_einvoice(client)
    order = _create_paid_order(client, ids)
    with sqlite3.connect(db_path) as db:
        db.execute("""UPDATE electronic_invoices SET provider='MATBAO', environment=?, status=?, lookup_code='REF',
                      invoice_series='C26MTT', invoice_number='88', tax_authority_code='X', tax_status=4,
                      issued_at=CASE WHEN ?='ISSUED' THEN '2026-12-30' END""", (environment, status, status))
    assert note(client, order["id"]).status_code == expected
    row = client.get("/api/einvoice/records").json()["rows"][0]
    if expected == 200:
        assert (row["provider"], row["invoice_number"], row["lookup_code"], row["tax_authority_code"]) == (
            "MISA", "125", None, None)
    else:
        assert row["invoice_number"] == "88" and row["lookup_code"] == "REF"
