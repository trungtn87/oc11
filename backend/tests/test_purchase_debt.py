import sqlite3

import pytest
from fastapi.testclient import TestClient

from backend.app.main import app
from backend.tests.test_purchase_receipts import (
    close_purchase_days, create_cash_account, create_item, create_supplier, receipt_payload,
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
    ({"expected_supplier_id": 999}, 409), ({"expected_shipping_fee": 2**63}, 422),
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


@pytest.fixture
def batch_payment(purchase):
    client, db, payload, payment, bank, cash = purchase
    first = client.get("/api/purchase-receipts/" + payment["source_id"]).json()
    second = client.post("/api/purchase-receipts", json={**payload, "shipping_fee": 0}).json()
    batch = {
        "supplier_id": payload["supplier_id"],
        "receipts": [
            {key: row[key] for key in ("id", "total_amount", "shipping_fee")}
            for row in (first, second)
        ],
    }
    payment = {**payment, "account_type": "CASH", "fund_account_id": cash, "amount": 430_000,
               "source_type": "PURCHASE_RECEIPT_BATCH", "purchase_batch": batch}
    for key in ("source_id", "shipping_fund_account_id", "expected_shipping_fee"):
        del payment[key]
    return client, db, payload, payment, bank, cash


@pytest.mark.parametrize("field", ["total_amount", "shipping_fee"])
def test_batch_money_stays_in_sqlite_range(batch_payment, field):
    client, _, _, payment, _, _ = batch_payment
    payment["purchase_batch"]["receipts"][0][field] = 2**63
    assert client.post("/api/fund-transactions", json=payment).status_code == 422


def test_one_voucher_for_supplier_debts(batch_payment):
    client, _, payload, payment, bank, cash = batch_payment
    extra = client.post("/api/purchase-receipts", json=payload).json()
    result = client.post("/api/fund-transactions", json=payment)
    assert result.status_code == 201, result.text
    goods_id, shipping_id = result.json()["created_ids"]
    goods_ref, shipping_ref = result.json()["reference_codes"]
    assert goods_ref != shipping_ref
    assert client.post("/api/fund-transactions", json=payment).status_code == 409
    assert client.delete(f"/api/fund-transactions/{goods_id}").status_code == 409
    assert client.delete(f"/api/fund-transactions/{shipping_id}").status_code == 409
    assert client.get(f"/api/purchase-receipts/{extra['id']}").json()["payment_status"] == "DEBT"
    selected = payment["purchase_batch"]["receipts"]
    for item in selected:
        url = f"/api/purchase-receipts/{item['id']}"
        receipt = client.get(url).json()
        assert receipt["batch_payment_id"] == goods_id
        assert receipt["payment_status"] == "PAID"
        assert receipt["actual_paid_amount"] == item["total_amount"]
        assert receipt["payment_reference_code"] == goods_ref
        assert receipt["payment_fund_account_id"] == cash
        assert receipt["shipping_payment_fund_account_id"] == (cash if item["shipping_fee"] else None)
        assert receipt["shipping_payment_reference_code"] == (shipping_ref if item["shipping_fee"] else None)
        linked = client.get(f"/api/reports/payments/PURCHASE_RECEIPT/{item['id']}").json()
        assert [row["id"] for row in linked] == [goods_id, shipping_id]
        assert client.put(url, json={**payload, "payment_status": "PAID"}).status_code == 409
        assert client.post(url + "/void-for-reentry").status_code == 409
    ledger = client.get("/api/fund-transactions?account_type=CASH").json()
    assert ledger["total_out"] == 430_000
    vouchers = [t for t in ledger["items"] if t["direction"] == "OUT"]
    assert [(v["source_component"], v["amount"], v["can_edit"]) for v in vouchers] == [
        ("GOODS", 400_000, False),
        ("SHIPPING", 30_000, False),
    ]
    for voucher in vouchers:
        assert {r["id"] for r in voucher["batch_receipts"]} == {r["id"] for r in selected}
    assert balances(client) == {bank: 200_000, cash: 570_000}
    totals = client.get("/api/reports/closing?day=2026-10-08").json()["totals"]
    assert totals["buying"] == totals["expense"] == 430_000
    assert totals["freight"] == 30_000
    assert totals["operating"] == 0


def test_batch_splits_goods_and_shipping_across_funds_and_voids_from_either(batch_payment):
    client, db, _, payment, bank, cash = batch_payment
    # Move 200_000 from cash to bank so bank covers 400_000 goods and cash covers 30_000 shipping.
    assert client.post("/api/fund-transactions", json={
        "account_type": "CASH", "fund_account_id": cash, "direction": "OUT",
        "transaction_type": "TRANSFER", "transaction_time": "2026-10-07T08:00",
        "related_fund_account_id": bank, "amount": 200_000,
    }).status_code == 201
    split_payment = {
        **payment, "account_type": "BANK", "fund_account_id": bank,
        "shipping_fund_account_id": cash, "expected_shipping_fee": 30_000,
    }
    result = client.post("/api/fund-transactions", json=split_payment)
    assert result.status_code == 201, result.text
    goods_id, shipping_id = result.json()["created_ids"]
    goods_ref, shipping_ref = result.json()["reference_codes"]
    assert balances(client) == {bank: 0, cash: 770_000}

    first, second = payment["purchase_batch"]["receipts"]
    r1 = client.get(f"/api/purchase-receipts/{first['id']}").json()
    r2 = client.get(f"/api/purchase-receipts/{second['id']}").json()
    assert (r1["payment_fund_account_id"], r1["payment_reference_code"]) == (bank, goods_ref)
    assert (r1["shipping_payment_fund_account_id"], r1["shipping_payment_reference_code"]) == (cash, shipping_ref)
    assert (r2["payment_fund_account_id"], r2["payment_reference_code"]) == (bank, goods_ref)
    assert (r2["shipping_payment_fund_account_id"], r2["shipping_payment_reference_code"]) == (None, None)

    totals = client.get("/api/reports/closing?day=2026-10-08").json()["totals"]
    assert totals["buying"] == totals["expense"] == 430_000
    assert totals["freight"] == 30_000

    # Voiding from the shipping voucher ID voids both vouchers and refunds each fund.
    voided = client.post(f"/api/fund-transactions/{shipping_id}/void-purchase-batch")
    assert voided.status_code == 200, voided.text
    assert balances(client) == {bank: 400_000, cash: 800_000}
    with sqlite3.connect(db) as connection:
        assert connection.execute(
            "SELECT is_void FROM fund_transactions WHERE id IN (?, ?) ORDER BY id", (goods_id, shipping_id)
        ).fetchall() == [(1,), (1,)]
        assert connection.execute(
            "SELECT payment_status, batch_payment_id FROM purchase_receipts ORDER BY id"
        ).fetchall() == [("DEBT", None), ("DEBT", None)]


def test_legacy_combined_batch_voucher_remains_voidable(batch_payment):
    client, db, _, payment, bank, cash = batch_payment
    goods_id, shipping_id = client.post("/api/fund-transactions", json=payment).json()["created_ids"]
    # Convert the stored split batch into a legacy single-row combined batch voucher.
    with sqlite3.connect(db) as connection:
        connection.execute("DELETE FROM fund_transactions WHERE id = ?", (shipping_id,))
        connection.execute(
            "UPDATE fund_transactions SET source_component = NULL, group_id = NULL, amount = 430000 WHERE id = ?",
            (goods_id,),
        )
    totals = client.get("/api/reports/closing?day=2026-10-08").json()["totals"]
    assert totals["buying"] == 430_000
    assert totals["freight"] == 30_000
    preview = client.get(f"/api/fund-transactions/{goods_id}/purchase-batch")
    assert preview.status_code == 200, preview.text
    assert preview.json()["amount"] == 430_000
    voided = client.post(f"/api/fund-transactions/{goods_id}/void-purchase-batch")
    assert voided.status_code == 200, voided.text
    assert balances(client) == {bank: 200_000, cash: 1_000_000}


@pytest.mark.parametrize("case,code", [
    ("duplicate", 422), ("supplier", 422), ("missing", 404), ("void", 409), ("paid", 409),
    ("stale_amount", 409), ("stale_shipping", 409), ("stale_expected_shipping", 409),
    ("total", 422), ("insufficient", 409), ("shipping_without_fee", 422),
    ("direction", 422), ("type", 422), ("ambiguous", 422),
])
def test_batch_rejected_without_partial_payment(batch_payment, case, code):
    client, db, payload, payment, bank, cash = batch_payment
    batch = payment["purchase_batch"]
    first, second = batch["receipts"]
    if case == "duplicate":
        batch["receipts"].append(first)
    elif case == "supplier":
        supplier = client.post("/api/suppliers", json={"name": "Hải sản B"}).json()
        assert client.put(f"/api/purchase-receipts/{second['id']}", json={
            **payload, "shipping_fee": 0, "supplier_id": supplier["id"],
        }).status_code == 200
    elif case == "missing":
        second["id"] += 100
    elif case in ("void", "paid"):
        with sqlite3.connect(db) as connection:
            connection.execute("UPDATE purchase_receipts SET is_void=?, payment_status='PAID' WHERE id=?",
                               (case == "void", second["id"]))
    elif case == "stale_amount":
        first["total_amount"] -= 100
        second["total_amount"] += 100
    elif case == "stale_shipping":
        first["shipping_fee"] -= 100
    elif case == "stale_expected_shipping":
        payment["expected_shipping_fee"] = 29_000
    elif case == "total":
        payment["amount"] -= 1
    elif case == "insufficient":
        payment.update(account_type="BANK", fund_account_id=bank)
    elif case == "shipping_without_fee":
        assert client.put(f"/api/purchase-receipts/{first['id']}", json={
            **payload, "shipping_fee": 0,
        }).status_code == 200
        first["shipping_fee"] = 0
        first["total_amount"] = 200_000
        payment["amount"] = 400_000
        payment["shipping_fund_account_id"] = cash
    elif case == "direction":
        payment["direction"] = "IN"
    elif case == "type":
        payment["transaction_type"] = "TRANSFER"
    elif case == "ambiguous":
        payment["source_id"] = str(first["id"])
    result = client.post("/api/fund-transactions", json=payment)
    assert result.status_code == code, result.text
    assert balances(client) == {bank: 200_000, cash: 1_000_000}
    assert client.get(f"/api/purchase-receipts/{first['id']}").json()["payment_status"] == "DEBT"
    with sqlite3.connect(db) as connection:
        assert not connection.execute("SELECT 1 FROM fund_transactions WHERE direction='OUT'").fetchone()


def test_partial_batch_update_rolls_back_voucher_and_balance(batch_payment):
    client, db, _, payment, bank, cash = batch_payment
    with sqlite3.connect(db) as connection:
        connection.execute("""
            CREATE TRIGGER skip_one BEFORE UPDATE OF batch_payment_id ON purchase_receipts
            WHEN OLD.shipping_fee = 0 BEGIN SELECT RAISE(IGNORE); END
        """)
    result = client.post("/api/fund-transactions", json=payment)
    assert result.status_code == 409
    assert balances(client) == {bank: 200_000, cash: 1_000_000}
    with sqlite3.connect(db) as connection:
        assert not connection.execute("SELECT 1 FROM fund_transactions WHERE direction='OUT'").fetchone()
        assert connection.execute("""
            SELECT payment_status, batch_payment_id, payment_reference_code FROM purchase_receipts
        """).fetchall() == [("DEBT", None, None)] * 2


def test_void_batch_restores_each_debt_and_allows_new_payment(batch_payment):
    client, db, payload, payment, bank, cash = batch_payment
    extra = client.post("/api/purchase-receipts", json=payload).json()
    created = client.post("/api/fund-transactions", json=payment).json()
    goods_id, shipping_id = created["created_ids"]
    url = f"/api/fund-transactions/{goods_id}"
    preview = client.get(url + "/purchase-batch").json()
    selected = payment["purchase_batch"]["receipts"]
    assert preview["amount"] == 430_000
    assert preview["reference_code"] == created["reference_codes"][0]
    assert preview["fund_account_id"] == cash
    assert [row["id"] for row in preview["receipts"]] == [item["id"] for item in selected]
    assert [(p["source_component"], p["amount"]) for p in preview["payments"]] == [
        ("GOODS", 400_000), ("SHIPPING", 30_000),
    ]
    assert client.get(f"/api/fund-transactions/{shipping_id}/purchase-batch").json() == preview
    assert balances(client) == {bank: 200_000, cash: 570_000}
    with sqlite3.connect(db) as connection:
        stock = connection.execute("SELECT * FROM inventory_movements ORDER BY id").fetchall()

    response = client.post(url + "/void-purchase-batch")
    assert response.status_code == 200, response.text
    assert response.json() == preview
    assert client.post(url + "/void-purchase-batch").status_code == 409
    assert client.post(f"/api/fund-transactions/{shipping_id}/void-purchase-batch").status_code == 409
    assert client.get(url + "/purchase-batch").status_code == 409
    assert balances(client) == {bank: 200_000, cash: 1_000_000}
    assert client.get(f"/api/purchase-receipts/{extra['id']}").json() == extra
    for item in selected:
        receipt = client.get(f"/api/purchase-receipts/{item['id']}").json()
        assert not receipt["is_void"] and receipt["payment_status"] == "DEBT"
        for field in ("actual_paid_amount", "goods_paid_amount", "batch_payment_id",
                      "payment_reference_code", "payment_fund_account_id",
                      "shipping_payment_reference_code", "shipping_payment_fund_account_id"):
            assert receipt[field] is None
        assert client.get(f"/api/reports/payments/PURCHASE_RECEIPT/{item['id']}").json() == []
    ledger = client.get("/api/fund-transactions?account_type=CASH").json()
    assert ledger["total_out"] == 0 and ledger["closing_balance"] == 1_000_000
    totals = client.get("/api/reports/closing?day=2026-10-08").json()["totals"]
    assert totals["buying"] == totals["expense"] == totals["freight"] == 0
    with sqlite3.connect(db) as connection:
        assert connection.execute("SELECT * FROM inventory_movements ORDER BY id").fetchall() == stock
        assert connection.execute(
            "SELECT is_void FROM fund_transactions WHERE id IN (?, ?) ORDER BY id", (goods_id, shipping_id)
        ).fetchall() == [(1,), (1,)]
        assert connection.execute(
            "SELECT json_array_length(snapshot, '$.receipts') FROM purchase_batch_voids WHERE transaction_id=?",
            (goods_id,),
        ).fetchone() == (2,)

    new = client.post("/api/fund-transactions", json=payment)
    assert new.status_code == 201
    assert set(new.json()["reference_codes"]).isdisjoint(created["reference_codes"])
    assert client.post(url + "/void-purchase-batch").status_code == 409
    assert balances(client)[cash] == 570_000


@pytest.mark.parametrize("case", ["wrong_amount", "wrong_ref", "missing_link", "partial_update"])
def test_void_batch_is_atomic_on_invalid_data_or_partial_update(batch_payment, case):
    client, db, _, payment, bank, cash = batch_payment
    goods_id, shipping_id = client.post("/api/fund-transactions", json=payment).json()["created_ids"]
    with sqlite3.connect(db) as connection:
        if case == "partial_update":
            connection.execute("""
                CREATE TRIGGER skip_one BEFORE UPDATE OF batch_payment_id ON purchase_receipts
                WHEN NEW.batch_payment_id IS NULL AND OLD.shipping_fee = 0
                BEGIN SELECT RAISE(IGNORE); END
            """)
        else:
            change = {
                "wrong_amount": "actual_paid_amount=1",
                "wrong_ref": "payment_reference_code='other'",
                "missing_link": "batch_payment_id=NULL",
            }[case]
            connection.execute(f"UPDATE purchase_receipts SET {change} WHERE shipping_fee=0")
        before = connection.execute("SELECT * FROM purchase_receipts ORDER BY id").fetchall()
    assert client.post(f"/api/fund-transactions/{goods_id}/void-purchase-batch").status_code == 409
    assert balances(client) == {bank: 200_000, cash: 570_000}
    with sqlite3.connect(db) as connection:
        assert connection.execute("SELECT * FROM purchase_receipts ORDER BY id").fetchall() == before
        assert connection.execute(
            "SELECT is_void FROM fund_transactions WHERE id IN (?, ?) ORDER BY id", (goods_id, shipping_id)
        ).fetchall() == [(0,), (0,)]
        assert not connection.execute("SELECT 1 FROM purchase_batch_voids").fetchone()


def test_void_batch_rejects_single_and_missing_vouchers(purchase):
    client, _, _, payment, bank, cash = purchase
    ids = client.post("/api/fund-transactions", json=payment).json()["created_ids"]
    for transaction_id in ids:
        assert client.post(f"/api/fund-transactions/{transaction_id}/void-purchase-batch").status_code == 409
    assert client.post("/api/fund-transactions/99999/void-purchase-batch").status_code == 404
    assert balances(client) == {bank: 0, cash: 970_000}


def test_concurrent_void_refunds_bank_once_without_reversing_other_entries(batch_payment):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    client, _, _, payment, bank, cash = batch_payment
    transfer = {
        "account_type": "CASH", "fund_account_id": cash, "related_fund_account_id": bank,
        "direction": "OUT", "transaction_type": "TRANSFER", "transaction_time": "2026-10-07T08:00",
        "amount": 300_000,
    }
    assert client.post("/api/fund-transactions", json=transfer).status_code == 201
    payment.update(account_type="BANK", fund_account_id=bank)
    goods_id, shipping_id = client.post("/api/fund-transactions", json=payment).json()["created_ids"]
    transfer.update(amount=10_000, transaction_time="2026-10-08T11:00")
    assert client.post("/api/fund-transactions", json=transfer).status_code == 201
    assert balances(client) == {bank: 80_000, cash: 690_000}

    ready = Barrier(2)

    def cancel(target_id):
        ready.wait(timeout=5)
        return client.post(f"/api/fund-transactions/{target_id}/void-purchase-batch").status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        requests = [pool.submit(cancel, target_id) for target_id in (goods_id, shipping_id)]
        assert sorted(request.result() for request in requests) == [200, 409]
    assert balances(client) == {bank: 510_000, cash: 690_000}


def paid_edit(payload, bank, cash):
    return dict(payload, payment_status="PAID",
                payment={"account_type": "BANK", "fund_account_id": bank},
                shipping_payment={"account_type": "CASH", "fund_account_id": cash})


def test_stale_paid_edit_and_void_cannot_reverse_new_shipping(purchase):
    client, db, payload, payment, bank, cash = purchase
    url = "/api/purchase-receipts/" + payment["source_id"]
    assert client.post("/api/fund-transactions", json=payment).status_code == 201
    assert client.put(url, json=dict(payload, expected_version=0)).status_code == 409
    edit = paid_edit(payload, bank, cash)
    updated = client.put(url, json=dict(edit, shipping_fee=80_000, expected_version=1))
    assert updated.status_code == 200
    assert updated.json()["version"] == 2
    assert balances(client) == {bank: 0, cash: 920_000}

    def snapshot():
        with sqlite3.connect(db) as connection:
            return [connection.execute(f"SELECT * FROM {table} ORDER BY id").fetchall() for table in (
                "purchase_receipts", "purchase_receipt_items", "inventory_movements", "fund_transactions",
                "fund_accounts", "audit_log", "closed_day_overrides",
            )]

    close_purchase_days("2026-10-05")
    before = snapshot()
    override = {"allow_closed_day": True, "closed_day_reason": "Kiểm tra lại"}
    stale = client.put(url, json=dict(edit, description="Ghi chú", expected_version=1, **override))
    cancel = client.post(url + "/void-for-reentry", params=dict(expected_version=1, **override))
    for response in (stale, cancel):
        assert response.status_code == 409
        assert response.json()["detail"]["code"] == "PURCHASE_RECEIPT_CHANGED"
    assert snapshot() == before
    assert client.post(url + "/void-for-reentry?expected_version=2").json()["detail"]["code"] == "DAY_CLOSED"
    assert client.get(url).json() == updated.json()
    voided = client.post(url + "/void-for-reentry", params=dict(expected_version=2, **override))
    assert voided.status_code == 200 and voided.json()["version"] == 3
    assert balances(client) == {bank: 200_000, cash: 1_000_000}
    with sqlite3.connect(db) as connection:
        assert connection.execute("SELECT SUM(quantity_delta) FROM inventory_movements").fetchone()[0] == 0
        assert connection.execute("SELECT COUNT(*) FROM audit_log WHERE action='PURCHASE_VOID'").fetchone()[0] == 1


def test_pay_and_cancel_batch_invalidates_old_edits_even_when_back_in_debt(batch_payment):
    client, _, doc, payment, _, _ = batch_payment
    urls = [f"/api/purchase-receipts/{item['id']}" for item in payment["purchase_batch"]["receipts"]]
    paid = client.post("/api/fund-transactions", json=payment).json()
    for url in urls:
        assert client.get(url).json()["version"] == 1
        assert client.post(url + "/void-for-reentry?expected_version=1").status_code == 409
    assert client.post(f"/api/fund-transactions/{paid['created_ids'][0]}/void-purchase-batch").status_code == 200
    for url in urls:
        assert client.get(url).json()["version"] == 2
        assert client.put(url, json=dict(doc, expected_version=0)).status_code == 409


def test_debt_paid_metadata_edit_keeps_vouchers_then_removes_shipping(purchase):
    client, db, payload, payment, bank, cash = purchase
    url = "/api/purchase-receipts/" + payment["source_id"]
    assert client.post("/api/fund-transactions", json=payment).status_code == 201
    query = "SELECT * FROM fund_transactions WHERE direction='OUT' ORDER BY id"
    with sqlite3.connect(db) as connection:
        original = connection.execute(query).fetchall()
    assert len(original) == 2
    edit = paid_edit(payload, bank, cash)
    edit["description"] = "Ghi chú mới"
    assert client.put(url, json=edit).status_code == 200
    edit["items"][0]["note"] = "Đã kiểm"
    assert client.put(url, json=edit).json()["items"][0]["note"] == "Đã kiểm"
    with sqlite3.connect(db) as connection:
        assert connection.execute(query).fetchall() == original
    edit.update(shipping_fee=0, shipping_payment=None)
    result = client.put(url, json=edit)
    assert result.status_code == 200
    for row in (result.json(), client.get(url).json(), client.get("/api/purchase-receipts").json()[0]):
        assert row["shipping_payment_reference_code"] is None
        assert row["shipping_payment_fund_account_id"] is None
        assert row["shipping_payment_account_type"] is None
    assert balances(client) == {bank: 0, cash: 1_000_000}
    with sqlite3.connect(db) as connection:
        assert connection.execute(query).fetchall()[0] == original[0]
        assert connection.execute(
            "SELECT transaction_time FROM fund_transactions WHERE direction='OUT' AND is_void=0"
        ).fetchall() == [(payment["transaction_time"],)]


def test_paid_edit_preserves_distinct_payment_dates_and_checks_closed_days(purchase):
    client, db, payload, payment, bank, cash = purchase
    url = "/api/purchase-receipts/" + payment["source_id"]
    assert client.post("/api/fund-transactions", json=payment).status_code == 201
    shipping_time = "2026-10-09T13:30"
    with sqlite3.connect(db) as connection:
        connection.execute(
            "UPDATE fund_transactions SET transaction_time=?, business_day=? WHERE source_component='SHIPPING'",
            (shipping_time, "2026-10-09"),
        )
    edit = paid_edit(payload, bank, cash)
    edit.update(receipt_time="2026-10-06T07:00", goods_paid_amount=190_000, shipping_fee=25_000)
    close_purchase_days("2026-10-09")
    for response in (client.put(url, json=edit), client.post(url + "/void-for-reentry")):
        assert response.status_code == 409
        assert response.json()["detail"]["code"] == "DAY_CLOSED"
        assert response.json()["detail"]["day"] == "2026-10-09"
    edit.update(allow_closed_day=True, closed_day_reason="Điều chỉnh phí")
    assert client.put(url, json=edit).status_code == 200
    assert balances(client) == {bank: 10_000, cash: 975_000}
    with sqlite3.connect(db) as connection:
        assert connection.execute("""
            SELECT source_component, transaction_time, amount FROM fund_transactions
            WHERE direction='OUT' AND is_void=0 ORDER BY source_component
        """).fetchall() == [
            ("GOODS", payment["transaction_time"], 190_000),
            ("SHIPPING", shipping_time, 25_000),
        ]
        assert connection.execute("SELECT business_day FROM closed_day_overrides").fetchall() == [
            ("2026-10-09",)
        ]


@pytest.mark.parametrize("goods", [0, 200_000])
def test_single_fund_edit_preserves_split_debt_vouchers(purchase, goods):
    client, db, payload, payment, _, cash = purchase
    url = "/api/purchase-receipts/" + payment["source_id"]
    if not goods:
        payload["items"][0]["unit_price"] = 0
        assert client.put(url, json=payload).status_code == 200

    payment.pop("shipping_fund_account_id")
    payment.update(account_type="CASH", fund_account_id=cash, amount=goods + 30_000)
    assert client.post("/api/fund-transactions", json=payment).status_code == 201
    query = "SELECT * FROM fund_transactions WHERE direction='OUT' ORDER BY id"
    with sqlite3.connect(db) as connection:
        before = connection.execute(query).fetchall()

    # Older clients send one account even when the ledger has a shipping voucher.
    edit = dict(payload, payment_status="PAID", description="Đối chiếu",
                payment={"account_type": "CASH", "fund_account_id": cash})
    response = client.put(url, json=edit)
    assert response.status_code == 200, response.text
    assert response.json()["shipping_payment_fund_account_id"] == cash
    with sqlite3.connect(db) as connection:
        assert connection.execute(query).fetchall() == before


@pytest.mark.parametrize("fixture_name", ["purchase", "batch_payment"])
def test_replaying_debt_payment_returns_original_vouchers_without_paying_twice(request, fixture_name):
    client, db, _, payment, _, _ = request.getfixturevalue(fixture_name)
    payment["client_sync_id"] = "501badfa-b14c-46ce-aa21-a9b98fbdc595"
    first = client.post("/api/fund-transactions", json=payment)
    assert first.status_code == 201
    expected = balances(client)
    again = client.post("/api/fund-transactions", json=payment)
    assert again.json() == {**first.json(), "replayed": True}
    assert balances(client) == expected
    with sqlite3.connect(db) as conn:
        count = conn.execute("SELECT COUNT(*) FROM fund_transactions WHERE direction='OUT'").fetchone()[0]
        assert count == len(first.json()["created_ids"])
        assert conn.execute("SELECT COUNT(*) FROM purchase_receipts WHERE payment_status='DEBT'").fetchone()[0] == 0


def test_debt_receipt_goods_rounding_flows_through_single_and_batch_payment(purchase):
    client, db, payload, payment, bank, cash = purchase
    receipt_id = int(payment["source_id"])
    url = f"/api/purchase-receipts/{receipt_id}"

    # Reject goods_payable_amount on PAID receipts and reject <= 0 when goods_total > 0.
    assert client.put(url, json={**payload, "goods_payable_amount": 0}).status_code == 422
    assert client.post("/api/purchase-receipts", json={
        **payload, "payment_status": "PAID", "goods_payable_amount": 195_000,
        "payment": {"account_type": "CASH", "fund_account_id": cash},
    }).status_code == 422

    # Trim 5_000 off goods (200_000 -> 195_000), shipping stays 30_000 -> payable 225_000.
    edited = client.put(url, json={**payload, "goods_payable_amount": 195_000})
    assert edited.status_code == 200, edited.text
    r1 = edited.json()
    assert r1["goods_total"] == 200_000
    assert r1["goods_rounding_amount"] == -5_000
    assert r1["payable_goods_amount"] == 195_000
    assert r1["total_amount"] == 230_000
    assert r1["payable_amount"] == 225_000
    assert r1["actual_paid_amount"] is None

    # Updating shipping fee preserves goods rounding when goods_total is unchanged.
    edited_ship = client.put(url, json={**payload, "shipping_fee": 40_000})
    assert edited_ship.status_code == 200, edited_ship.text
    assert edited_ship.json()["goods_rounding_amount"] == -5_000
    assert edited_ship.json()["payable_amount"] == 235_000
    edited_back = client.put(url, json={**payload, "shipping_fee": 30_000})
    assert edited_back.status_code == 200

    # Supplier debt report reflects the trimmed payable amount.
    rows_resp = client.get("/api/reports/rows?view=receipts&start=2026-10-01&end=2026-10-31").json()
    debt_row = next(row for row in rows_resp["items"] if row["id"] == receipt_id)
    assert debt_row["due"] == 225_000

    # Paying the original unrounded amount (230_000) is rejected; payable 225_000 succeeds.
    assert client.post("/api/fund-transactions", json={**payment, "amount": 230_000}).status_code == 422
    paid_single = client.post("/api/fund-transactions", json={**payment, "amount": 225_000})
    assert paid_single.status_code == 201, paid_single.text
    assert balances(client) == {bank: 5_000, cash: 970_000}
    assert client.get(url).json()["actual_paid_amount"] == 225_000

    # Create a second receipt with 3_000 trimmed and verify batch payment + void preserves rounding.
    r2 = client.post("/api/purchase-receipts", json={**payload, "shipping_fee": 0, "goods_payable_amount": 197_000}).json()
    r3 = client.post("/api/purchase-receipts", json={**payload, "shipping_fee": 10_000}).json()
    assert r2["payable_amount"] == 197_000
    batch_pay = {
        "account_type": "CASH", "fund_account_id": cash, "direction": "OUT",
        "transaction_type": "NORMAL", "transaction_time": "2026-10-08T10:30",
        "category_id": payment["category_id"], "amount": 407_000,
        "source_type": "PURCHASE_RECEIPT_BATCH", "shipping_fund_account_id": cash,
        "expected_shipping_fee": 10_000,
        "purchase_batch": {
            "supplier_id": payload["supplier_id"],
            "receipts": [
                {"id": r2["id"], "total_amount": 197_000, "shipping_fee": 0},
                {"id": r3["id"], "total_amount": 210_000, "shipping_fee": 10_000},
            ],
        },
    }
    res = client.post("/api/fund-transactions", json=batch_pay)
    assert res.status_code == 201, res.text
    goods_tx, shipping_tx = res.json()["created_ids"]
    with sqlite3.connect(db) as conn:
        assert conn.execute(
            "SELECT source_component, amount FROM fund_transactions WHERE id IN (?, ?) ORDER BY id",
            (goods_tx, shipping_tx),
        ).fetchall() == [("GOODS", 397_000), ("SHIPPING", 10_000)]

    # Voiding restores DEBT and keeps goods_rounding_amount intact.
    voided = client.post(f"/api/fund-transactions/{goods_tx}/void-purchase-batch")
    assert voided.status_code == 200, voided.text
    restored = client.get(f"/api/purchase-receipts/{r2['id']}").json()
    assert restored["payment_status"] == "DEBT"
    assert restored["actual_paid_amount"] is None
    assert restored["goods_rounding_amount"] == -3_000
    assert restored["payable_amount"] == 197_000
