import sqlite3

import pytest
from fastapi.testclient import TestClient

from backend.app.main import app
from backend.tests.test_purchase_receipts import (
    create_cash_account, create_item, create_supplier, receipt_payload,
)


@pytest.fixture
def purchase(tmp_path, monkeypatch):
    db = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db))
    with TestClient(app) as client:
        supplier = create_supplier(client)
        item, unit = create_item(client)
        cash = create_cash_account(client)["id"]
        bank = client.post("/api/fund-accounts", json={
            "name": "BIDV test", "type": "BANK", "bank_name": "BIDV",
            "account_number": "123456789", "account_name": "OC11", "is_active": True,
        }).json()["id"]
        assert client.post("/api/fund-transactions", json={
            "account_type": "BANK", "fund_account_id": bank, "direction": "IN",
            "transaction_type": "OPENING_BALANCE", "transaction_time": "2026-10-05T07:10",
            "amount": 200_000,
        }).status_code == 201
        category = next(c["id"] for c in client.get("/api/fund-transaction-categories").json()
                        if c["name"] == "Thanh toán nhà cung cấp")
        payload = receipt_payload(supplier["id"], item["id"], unit["id"], quantity=2,
                                  unit_price=100_000, shipping_fee=30_000)
        receipt = client.post("/api/purchase-receipts", json=payload).json()
        payment = {
            "account_type": "BANK", "fund_account_id": bank, "direction": "OUT",
            "transaction_type": "NORMAL", "transaction_time": "2026-10-08T10:15",
            "category_id": category, "amount": 230_000, "description": receipt["receipt_code"],
            "source_type": "PURCHASE_RECEIPT", "source_id": str(receipt["id"]),
            "shipping_fund_account_id": cash, "expected_shipping_fee": 30_000, "note": "Trả sau",
        }
        yield client, db, payload, payment, bank, cash


def balances(client):
    return {f["id"]: f["current_balance"] for f in client.get("/api/fund-accounts").json()}


def test_debt_split_linked_to_receipt_and_void_refunds_both(purchase):
    client, db, _, payment, bank, cash = purchase
    url = "/api/purchase-receipts/" + payment["source_id"]
    result = client.post("/api/fund-transactions", json=payment)
    assert result.status_code == 201, result.text
    refs = result.json()["reference_codes"]
    assert len(result.json()["created_ids"]) == len(set(refs)) == 2
    assert client.post("/api/fund-transactions", json=payment).status_code == 409
    receipt = client.get(url).json()
    assert receipt["payment_status"] == "PAID"
    assert receipt["actual_paid_amount"] == 230_000
    assert receipt["payment_reference_code"] == refs[0]
    assert receipt["shipping_payment_reference_code"] == refs[1]
    assert receipt["payment_fund_account_id"] == bank
    assert receipt["shipping_payment_fund_account_id"] == cash
    assert balances(client) == {bank: 0, cash: 970_000}
    with sqlite3.connect(db) as connection:
        assert connection.execute("""
            SELECT source_component, amount, transaction_time, note FROM fund_transactions
            WHERE source_type = 'PURCHASE_RECEIPT' AND source_id = ? AND direction = 'OUT'
            ORDER BY id
        """, (payment["source_id"],)).fetchall() == [
            ("GOODS", 200_000, payment["transaction_time"], "Trả sau"),
            ("SHIPPING", 30_000, payment["transaction_time"], "Trả sau"),
        ]
    assert client.post(url + "/void-for-reentry").status_code == 200
    assert balances(client) == {bank: 200_000, cash: 1_000_000}
    assert client.post("/api/fund-transactions", json=payment).status_code == 409


@pytest.mark.parametrize("change, code", [
    ({"expected_shipping_fee": 20_000}, 409), ({"amount": 200_000}, 422),
    ({"direction": "IN"}, 422), ({"transaction_type": "TRANSFER"}, 422),
    ({"shipping_fund_account_id": 999}, 404), ({"source_type": None}, 422),
    ({"shipping_fund_account_id": "same"}, 409),
])
def test_debt_rejects_invalid_or_unfunded_payment_atomically(purchase, change, code):
    client, db, _, payment, bank, cash = purchase
    if change.get("shipping_fund_account_id") == "same":
        change = {"shipping_fund_account_id": bank}
    response = client.post("/api/fund-transactions", json={**payment, **change})
    assert response.status_code == code, response.text
    assert balances(client) == {bank: 200_000, cash: 1_000_000}
    assert client.get("/api/purchase-receipts/" + payment["source_id"]).json()["payment_status"] == "DEBT"
    with sqlite3.connect(db) as connection:
        assert connection.execute("SELECT count(*) FROM fund_transactions WHERE direction = 'OUT'").fetchone()[0] == 0


@pytest.mark.parametrize("fee, count", [(0, 1), (30_000, 2)])
def test_legacy_debt_payment_uses_one_fund_but_splits_shipping(purchase, fee, count):
    client, _, payload, payment, bank, cash = purchase
    url = "/api/purchase-receipts/" + payment["source_id"]
    if not fee:
        assert client.put(url, json={**payload, "shipping_fee": 0}).status_code == 200
    payment.pop("shipping_fund_account_id")
    payment.pop("expected_shipping_fee")
    payment.update(account_type="CASH", fund_account_id=cash, amount=200_000 + fee)
    result = client.post("/api/fund-transactions", json=payment)
    assert result.status_code == 201, result.text
    assert len(result.json()["created_ids"]) == count
    assert balances(client) == {bank: 200_000, cash: 800_000 - fee}
    assert client.get(url).json()["shipping_payment_fund_account_id"] == (cash if fee else None)


def test_shipping_only_receipt_posts_no_zero_goods_voucher(purchase):
    client, _, payload, payment, bank, cash = purchase
    url = "/api/purchase-receipts/" + payment["source_id"]
    payload["items"][0]["unit_price"] = 0
    assert client.put(url, json=payload).status_code == 200
    payment.pop("shipping_fund_account_id")
    payment.update(account_type="CASH", fund_account_id=cash, amount=30_000)
    response = client.post("/api/fund-transactions", json=payment)
    assert response.status_code == 201
    assert len(response.json()["created_ids"]) == 1
    receipt = client.get(url).json()
    assert receipt["payment_reference_code"] is None
    assert receipt["shipping_payment_reference_code"] == response.json()["reference_codes"][0]
    assert balances(client) == {bank: 200_000, cash: 970_000}
