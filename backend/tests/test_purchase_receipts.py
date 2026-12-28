import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

from fastapi.testclient import TestClient

from backend.app import database, purchase_receipts, settings
from backend.app.database import get_db_path
from backend.app.main import app


def create_supplier(client: TestClient):
    response = client.post("/api/suppliers", json={"name": "Hải sản A"})
    assert response.status_code == 201
    return response.json()


def create_item(client: TestClient):
    group = client.post(
        "/api/item-groups",
        json={"name": "Hải sản", "note": None, "is_active": True},
    ).json()
    unit = client.post(
        "/api/units",
        json={"name": "kg", "is_active": True},
    ).json()
    response = client.post(
        "/api/items",
        json={
            "name": "Ốc hương",
            "item_group_id": group["id"],
            "default_unit_id": unit["id"],
            "smallest_unit_id": unit["id"],
            "note": None,
            "is_active": True,
            "conversions": [],
        },
    )
    assert response.status_code == 201
    return response.json(), unit


def create_cash_account(client: TestClient):
    response = client.post(
        "/api/fund-accounts",
        json={
            "name": "Quỹ chính",
            "type": "CASH",
            "is_active": True,
        },
    )
    assert response.status_code == 201
    account = response.json()

    opening = client.post(
        "/api/fund-transactions",
        json={
            "account_type": "CASH",
            "fund_account_id": account["id"],
            "direction": "IN",
            "transaction_type": "OPENING_BALANCE",
            "transaction_time": "2026-10-05T07:00",
            "amount": 1_000_000,
            "description": "Số dư đầu kỳ",
        },
    )
    assert opening.status_code == 201
    return account


def create_funded_cash_account(
    client: TestClient,
    *,
    name: str,
    amount: int = 1_000_000,
):
    response = client.post(
        "/api/fund-accounts",
        json={
            "name": name,
            "type": "CASH",
            "is_active": True,
        },
    )
    assert response.status_code == 201
    account = response.json()

    opening = client.post(
        "/api/fund-transactions",
        json={
            "account_type": "CASH",
            "fund_account_id": account["id"],
            "direction": "IN",
            "transaction_type": "OPENING_BALANCE",
            "transaction_time": "2026-10-05T07:05",
            "amount": amount,
            "description": "Số dư đầu kỳ",
        },
    )
    assert opening.status_code == 201
    return account


def receipt_payload(
    supplier_id: int,
    item_id: int,
    unit_id: int,
    *,
    quantity: float,
    unit_price: int,
    shipping_fee: int = 0,
    actual_paid_amount=None,
    payment_status: str = "DEBT",
    payment=None,
    replaces_receipt_id=None,
):
    return {
        "supplier_id": supplier_id,
        "receipt_time": "2026-10-05T08:00",
        "description": "Nhập hàng test",
        "shipping_fee": shipping_fee,
        "actual_paid_amount": actual_paid_amount,
        "payment_status": payment_status,
        "payment": payment,
        "replaces_receipt_id": replaces_receipt_id,
        "items": [
            {
                "item_id": item_id,
                "unit_id": unit_id,
                "quantity": quantity,
                "unit_price": unit_price,
                "note": None,
            }
        ],
    }


def test_debt_receipt_can_be_edited_and_stock_is_replaced(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        supplier = create_supplier(client)
        item, unit = create_item(client)

        created = client.post(
            "/api/purchase-receipts",
            json=receipt_payload(
                supplier["id"],
                item["id"],
                unit["id"],
                quantity=10,
                unit_price=100_000,
            ),
        )
        assert created.status_code == 201
        receipt = created.json()

        updated = client.put(
            f"/api/purchase-receipts/{receipt['id']}",
            json=receipt_payload(
                supplier["id"],
                item["id"],
                unit["id"],
                quantity=12,
                unit_price=110_000,
                shipping_fee=50_000,
            ),
        )
        assert updated.status_code == 200
        body = updated.json()
        assert body["receipt_code"] == receipt["receipt_code"]
        assert body["goods_total"] == 1_320_000
        assert body["shipping_fee"] == 50_000
        assert body["total_amount"] == 1_370_000
        assert body["items"][0]["quantity"] == 12

    with sqlite3.connect(db_path) as connection:
        stock = connection.execute(
            """
            SELECT COALESCE(SUM(quantity_delta), 0)
            FROM inventory_movements
            WHERE item_id = ?
            """,
            (item["id"],),
        ).fetchone()[0]
        line_count = connection.execute(
            "SELECT COUNT(*) FROM purchase_receipt_items WHERE purchase_receipt_id = ?",
            (receipt["id"],),
        ).fetchone()[0]

    assert stock == 12
    assert line_count == 1


def test_paid_receipt_can_edit_metadata_payment_account_and_shipping_without_changing_stock(
    tmp_path,
    monkeypatch,
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        supplier = create_supplier(client)
        item, unit = create_item(client)
        old_account = create_cash_account(client)
        new_account = create_funded_cash_account(
            client,
            name="Quỹ phụ",
            amount=1_000_000,
        )

        payload = receipt_payload(
            supplier["id"],
            item["id"],
            unit["id"],
            quantity=2,
            unit_price=100_000,
            payment_status="PAID",
            payment={
                "account_type": "CASH",
                "fund_account_id": old_account["id"],
            },
        )
        created = client.post("/api/purchase-receipts", json=payload)
        assert created.status_code == 201
        receipt = created.json()
        original_reference = receipt["payment_reference_code"]

        update_payload = {
            **payload,
            "receipt_time": "2026-10-05T09:30",
            "description": "Sửa thông tin, đổi quỹ thanh toán",
            "shipping_fee": 20_000,
            "payment": {
                "account_type": "CASH",
                "fund_account_id": new_account["id"],
            },
        }
        updated = client.put(
            f"/api/purchase-receipts/{receipt['id']}",
            json=update_payload,
        )
        assert updated.status_code == 200
        body = updated.json()
        assert body["receipt_code"] == receipt["receipt_code"]
        assert body["goods_total"] == 200_000
        assert body["shipping_fee"] == 20_000
        assert body["total_amount"] == 220_000
        assert body["payment_reference_code"] == original_reference
        assert body["payment_fund_account_id"] == new_account["id"]
        assert body["payment_account_type"] == "CASH"
        assert body["items"][0]["quantity"] == 2

        accounts = {
            row["id"]: row
            for row in client.get("/api/fund-accounts?type=CASH").json()
        }
        assert accounts[old_account["id"]]["current_balance"] == 1_000_000
        assert accounts[new_account["id"]]["current_balance"] == 780_000

    with sqlite3.connect(db_path) as connection:
        stock = connection.execute(
            """
            SELECT COALESCE(SUM(quantity_delta), 0)
            FROM inventory_movements
            WHERE item_id = ?
            """,
            (item["id"],),
        ).fetchone()[0]
        movement_count = connection.execute(
            """
            SELECT COUNT(*)
            FROM inventory_movements
            WHERE source_type = 'PURCHASE_RECEIPT'
              AND source_id = ?
            """,
            (str(receipt["id"]),),
        ).fetchone()[0]
        movement_time = connection.execute(
            """
            SELECT movement_time
            FROM inventory_movements
            WHERE source_type = 'PURCHASE_RECEIPT'
              AND source_id = ?
            LIMIT 1
            """,
            (str(receipt["id"]),),
        ).fetchone()[0]
        payment = connection.execute(
            """
            SELECT fund_account_id, amount, reference_code, transaction_time
            FROM fund_transactions
            WHERE source_type = 'PURCHASE_RECEIPT'
              AND source_id = ?
              AND is_void = 0
            """,
            (str(receipt["id"]),),
        ).fetchone()

    assert stock == 2
    assert movement_count == 1
    assert movement_time == "2026-10-05T09:30"
    assert payment[0] == new_account["id"]
    assert payment[1] == 220_000
    assert payment[2] == original_reference
    assert payment[3] == payload["receipt_time"]


def test_paid_receipt_rejects_item_quantity_or_price_changes(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        supplier = create_supplier(client)
        item, unit = create_item(client)
        account = create_cash_account(client)

        payload = receipt_payload(
            supplier["id"],
            item["id"],
            unit["id"],
            quantity=2,
            unit_price=100_000,
            payment_status="PAID",
            payment={
                "account_type": "CASH",
                "fund_account_id": account["id"],
            },
        )
        created = client.post("/api/purchase-receipts", json=payload)
        assert created.status_code == 201
        receipt = created.json()

        changed_items = {
            **payload,
            "items": [
                {
                    **payload["items"][0],
                    "quantity": 3,
                }
            ],
        }
        update = client.put(
            f"/api/purchase-receipts/{receipt['id']}",
            json=changed_items,
        )
        assert update.status_code == 409
        assert "Hủy để nhập lại" in update.json()["detail"]

        accounts = client.get("/api/fund-accounts?type=CASH").json()
        assert accounts[0]["current_balance"] == 800_000

    with sqlite3.connect(db_path) as connection:
        stock = connection.execute(
            """
            SELECT COALESCE(SUM(quantity_delta), 0)
            FROM inventory_movements
            WHERE item_id = ?
            """,
            (item["id"],),
        ).fetchone()[0]

    assert stock == 2


def test_void_paid_receipt_reverses_money_and_stock_then_allows_reentry(
    tmp_path,
    monkeypatch,
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        supplier = create_supplier(client)
        item, unit = create_item(client)
        account = create_cash_account(client)

        created = client.post(
            "/api/purchase-receipts",
            json=receipt_payload(
                supplier["id"],
                item["id"],
                unit["id"],
                quantity=2,
                unit_price=100_000,
                shipping_fee=20_000,
                payment_status="PAID",
                payment={
                    "account_type": "CASH",
                    "fund_account_id": account["id"],
                },
            ),
        )
        assert created.status_code == 201
        receipt = created.json()
        assert receipt["total_amount"] == 220_000

        accounts_after_pay = client.get("/api/fund-accounts?type=CASH").json()
        assert accounts_after_pay[0]["current_balance"] == 780_000

        voided = client.post(
            f"/api/purchase-receipts/{receipt['id']}/void-for-reentry"
        )
        assert voided.status_code == 200
        voided_body = voided.json()
        assert voided_body["is_void"] is True
        assert voided_body["payment_account_type"] == "CASH"
        assert voided_body["payment_fund_account_id"] == account["id"]

        accounts_after_void = client.get("/api/fund-accounts?type=CASH").json()
        assert accounts_after_void[0]["current_balance"] == 1_000_000

        replacement = client.post(
            "/api/purchase-receipts",
            json=receipt_payload(
                supplier["id"],
                item["id"],
                unit["id"],
                quantity=3,
                unit_price=100_000,
                payment_status="DEBT",
                replaces_receipt_id=receipt["id"],
            ),
        )
        assert replacement.status_code == 201
        replacement_body = replacement.json()
        assert replacement_body["replaces_receipt_code"] == receipt["receipt_code"]

        old = client.get(f"/api/purchase-receipts/{receipt['id']}").json()
        assert old["replacement_receipt_code"] == replacement_body["receipt_code"]

    with sqlite3.connect(db_path) as connection:
        stock = connection.execute(
            """
            SELECT COALESCE(SUM(quantity_delta), 0)
            FROM inventory_movements
            WHERE item_id = ?
            """,
            (item["id"],),
        ).fetchone()[0]
        active_payment_count = connection.execute(
            """
            SELECT COUNT(*)
            FROM fund_transactions
            WHERE source_type = 'PURCHASE_RECEIPT'
              AND source_id = ?
              AND is_void = 0
            """,
            (str(receipt["id"]),),
        ).fetchone()[0]
        void_movement_time = connection.execute(
            """
            SELECT movement_time
            FROM inventory_movements
            WHERE source_type = 'PURCHASE_RECEIPT_VOID'
              AND source_id = ?
            ORDER BY id DESC
            LIMIT 1
            """,
            (str(receipt["id"]),),
        ).fetchone()[0]

    assert stock == 3
    assert active_payment_count == 0
    assert void_movement_time == voided_body["voided_at"]
    assert void_movement_time != receipt["receipt_time"]


def test_mobile_client_sync_id_is_idempotent(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        supplier = create_supplier(client)
        item, unit = create_item(client)

        payload = receipt_payload(
            supplier["id"],
            item["id"],
            unit["id"],
            quantity=3,
            unit_price=120_000,
        )
        payload["client_sync_id"] = "mobile-test-001"

        first = client.post("/api/purchase-receipts", json=payload)
        second = client.post("/api/purchase-receipts", json=payload)

        assert first.status_code == 201
        assert second.status_code == 201
        assert second.json()["id"] == first.json()["id"]
        assert second.json()["receipt_code"] == first.json()["receipt_code"]

    with sqlite3.connect(db_path) as connection:
        receipt_count = connection.execute(
            "SELECT COUNT(*) FROM purchase_receipts WHERE client_sync_id = ?",
            ("mobile-test-001",),
        ).fetchone()[0]
        stock = connection.execute(
            "SELECT COALESCE(SUM(quantity_delta), 0) FROM inventory_movements WHERE item_id = ?",
            (item["id"],),
        ).fetchone()[0]

    assert receipt_count == 1
    assert stock == 3


def test_paid_receipt_splits_goods_and_shipping_across_different_accounts(
    tmp_path,
    monkeypatch,
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        supplier = create_supplier(client)
        item, unit = create_item(client)
        cash_account = create_cash_account(client)

        bank_response = client.post(
            "/api/fund-accounts",
            json={
                "name": "BIDV test",
                "type": "BANK",
                "bank_name": "BIDV",
                "account_number": "123456789",
                "account_name": "OC11",
                "is_active": True,
            },
        )
        assert bank_response.status_code == 201
        bank_account = bank_response.json()

        bank_opening = client.post(
            "/api/fund-transactions",
            json={
                "account_type": "BANK",
                "fund_account_id": bank_account["id"],
                "direction": "IN",
                "transaction_type": "OPENING_BALANCE",
                "transaction_time": "2026-10-05T07:10",
                "amount": 1_000_000,
                "description": "Số dư đầu kỳ BIDV",
            },
        )
        assert bank_opening.status_code == 201

        payload = receipt_payload(
            supplier["id"],
            item["id"],
            unit["id"],
            quantity=2,
            unit_price=100_000,
            shipping_fee=20_000,
            payment_status="PAID",
            payment={
                "account_type": "BANK",
                "fund_account_id": bank_account["id"],
            },
        )
        payload["shipping_payment"] = {
            "account_type": "CASH",
            "fund_account_id": cash_account["id"],
        }

        created = client.post("/api/purchase-receipts", json=payload)
        assert created.status_code == 201
        receipt = created.json()

        assert receipt["goods_total"] == 200_000
        assert receipt["shipping_fee"] == 20_000
        assert receipt["total_amount"] == 220_000
        assert receipt["payment_account_type"] == "BANK"
        assert receipt["payment_fund_account_id"] == bank_account["id"]
        assert receipt["shipping_payment_account_type"] == "CASH"
        assert receipt["shipping_payment_fund_account_id"] == cash_account["id"]
        assert receipt["payment_reference_code"] is not None
        assert receipt["shipping_payment_reference_code"] is not None
        assert (
            receipt["payment_reference_code"]
            != receipt["shipping_payment_reference_code"]
        )

        # Danh sách phiếu nhập (không tải items) cũng phải trả về cả hai
        # ID nguồn tiền để giao diện hiển thị chính xác ở cột Nguồn tiền.
        listed = client.get("/api/purchase-receipts")
        assert listed.status_code == 200
        in_list = next(
            row for row in listed.json() if row["id"] == receipt["id"]
        )
        assert in_list["items"] == []
        assert in_list["payment_fund_account_id"] == bank_account["id"]
        assert in_list["payment_account_type"] == "BANK"
        assert in_list["shipping_payment_fund_account_id"] == cash_account["id"]
        assert in_list["shipping_payment_account_type"] == "CASH"

        bank_accounts = {
            row["id"]: row
            for row in client.get("/api/fund-accounts?type=BANK").json()
        }
        cash_accounts = {
            row["id"]: row
            for row in client.get("/api/fund-accounts?type=CASH").json()
        }
        assert bank_accounts[bank_account["id"]]["current_balance"] == 800_000
        assert cash_accounts[cash_account["id"]]["current_balance"] == 980_000

    with sqlite3.connect(db_path) as connection:
        payments = connection.execute(
            """
            SELECT source_component, fund_account_id, amount
            FROM fund_transactions
            WHERE source_type = 'PURCHASE_RECEIPT'
              AND source_id = ?
              AND is_void = 0
            ORDER BY id
            """,
            (str(receipt["id"]),),
        ).fetchall()

    assert payments == [
        ("GOODS", bank_account["id"], 200_000),
        ("SHIPPING", cash_account["id"], 20_000),
    ]


def test_goods_paid_amount_is_not_reduced_by_separate_shipping_fee(
    tmp_path, monkeypatch
):
    """Regression for NK000035: 3,675,000 goods + 120,000 shipping."""
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    with TestClient(app) as client:
        supplier = create_supplier(client)
        item, unit = create_item(client)
        cash = create_funded_cash_account(
            client, name="Quỹ đi chợ", amount=5_000_000
        )
        bank = client.post(
            "/api/fund-accounts",
            json={"name": "HDK", "type": "BANK", "is_active": True},
        ).json()
        opening = client.post(
            "/api/fund-transactions",
            json={
                "account_type": "BANK",
                "fund_account_id": bank["id"],
                "direction": "IN",
                "transaction_type": "OPENING_BALANCE",
                "transaction_time": "2026-10-05T07:10",
                "amount": 5_000_000,
                "description": "Số dư đầu kỳ HDK",
            },
        )
        assert opening.status_code == 201

        payload = receipt_payload(
            supplier["id"],
            item["id"],
            unit["id"],
            quantity=15,
            unit_price=245_000,
            shipping_fee=120_000,
            payment_status="PAID",
            payment={"account_type": "BANK", "fund_account_id": bank["id"]},
        )
        payload["goods_paid_amount"] = 3_675_000
        payload["shipping_payment"] = {
            "account_type": "CASH",
            "fund_account_id": cash["id"],
        }

        created = client.post("/api/purchase-receipts", json=payload)
        assert created.status_code == 201, created.text
        receipt = created.json()
        assert receipt["goods_total"] == 3_675_000
        assert receipt["shipping_fee"] == 120_000
        assert receipt["total_amount"] == 3_795_000
        assert receipt["goods_paid_amount"] == 3_675_000
        assert receipt["actual_paid_amount"] == 3_795_000

        def check_accounts(expected_shipping_amount):
            banks = {r["id"]: r for r in client.get("/api/fund-accounts?type=BANK").json()}
            cashes = {r["id"]: r for r in client.get("/api/fund-accounts?type=CASH").json()}
            assert banks[bank["id"]]["current_balance"] == 1_325_000
            assert cashes[cash["id"]]["current_balance"] == 5_000_000 - expected_shipping_amount

            with sqlite3.connect(db_path) as connection:
                transactions = connection.execute(
                    """
                    SELECT source_component, fund_account_id, amount
                    FROM fund_transactions
                    WHERE source_type = 'PURCHASE_RECEIPT'
                      AND source_id = ? AND is_void = 0
                    ORDER BY id
                    """,
                    (str(receipt["id"]),),
                ).fetchall()
            assert transactions == [
                ("GOODS", bank["id"], 3_675_000),
                ("SHIPPING", cash["id"], expected_shipping_amount),
            ]

        check_accounts(120_000)

        # Editing the already-paid receipt must not subtract the fee again.
        payload["shipping_fee"] = 130_000
        updated = client.put(f"/api/purchase-receipts/{receipt['id']}", json=payload)
        assert updated.status_code == 200, updated.text
        assert updated.json()["goods_paid_amount"] == 3_675_000
        assert updated.json()["actual_paid_amount"] == 3_805_000
        check_accounts(130_000)

        # Total-paid legacy field and goods-only field are mutually exclusive.
        invalid_payload = dict(payload, actual_paid_amount=3_805_000)
        rejected = client.post("/api/purchase-receipts", json=invalid_payload)
        assert rejected.status_code == 422


def test_paid_receipt_uses_actual_paid_amount_for_rounded_payment(
    tmp_path,
    monkeypatch,
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        supplier = create_supplier(client)
        item, unit = create_item(client)
        cash_account = create_cash_account(client)

        bank_response = client.post(
            "/api/fund-accounts",
            json={
                "name": "BIDV làm tròn",
                "type": "BANK",
                "bank_name": "BIDV",
                "account_number": "999888777",
                "account_name": "OC11",
                "is_active": True,
            },
        )
        assert bank_response.status_code == 201
        bank_account = bank_response.json()

        bank_opening = client.post(
            "/api/fund-transactions",
            json={
                "account_type": "BANK",
                "fund_account_id": bank_account["id"],
                "direction": "IN",
                "transaction_type": "OPENING_BALANCE",
                "transaction_time": "2026-10-05T07:10",
                "amount": 1_000_000,
                "description": "Số dư đầu kỳ BIDV",
            },
        )
        assert bank_opening.status_code == 201

        payload = receipt_payload(
            supplier["id"],
            item["id"],
            unit["id"],
            quantity=2,
            unit_price=100_000,
            shipping_fee=20_000,
            actual_paid_amount=219_000,
            payment_status="PAID",
            payment={
                "account_type": "BANK",
                "fund_account_id": bank_account["id"],
            },
        )
        payload["shipping_payment"] = {
            "account_type": "CASH",
            "fund_account_id": cash_account["id"],
        }

        created = client.post("/api/purchase-receipts", json=payload)
        assert created.status_code == 201
        receipt = created.json()

        assert receipt["goods_total"] == 200_000
        assert receipt["shipping_fee"] == 20_000
        assert receipt["total_amount"] == 220_000
        assert receipt["actual_paid_amount"] == 219_000

        bank_accounts = {
            row["id"]: row
            for row in client.get("/api/fund-accounts?type=BANK").json()
        }
        cash_accounts = {
            row["id"]: row
            for row in client.get("/api/fund-accounts?type=CASH").json()
        }
        assert bank_accounts[bank_account["id"]]["current_balance"] == 801_000
        assert cash_accounts[cash_account["id"]]["current_balance"] == 980_000

        voided = client.post(
            f"/api/purchase-receipts/{receipt['id']}/void-for-reentry"
        )
        assert voided.status_code == 200

        bank_after_void = {
            row["id"]: row
            for row in client.get("/api/fund-accounts?type=BANK").json()
        }
        cash_after_void = {
            row["id"]: row
            for row in client.get("/api/fund-accounts?type=CASH").json()
        }
        assert bank_after_void[bank_account["id"]]["current_balance"] == 1_000_000
        assert cash_after_void[cash_account["id"]]["current_balance"] == 1_000_000

    with sqlite3.connect(db_path) as connection:
        payments = connection.execute(
            """
            SELECT source_component, amount, is_void
            FROM fund_transactions
            WHERE source_type = 'PURCHASE_RECEIPT'
              AND source_id = ?
            ORDER BY id
            """,
            (str(receipt["id"]),),
        ).fetchall()

    assert payments == [
        ("GOODS", 199_000, 1),
        ("SHIPPING", 20_000, 1),
    ]


RECEIPTS = "/api/purchase-receipts"


@pytest.fixture
def purchase_doc():
    with TestClient(app) as client:
        supplier = create_supplier(client)
        item, unit = create_item(client)
        yield client, receipt_payload(supplier["id"], item["id"], unit["id"],
                                      quantity=0.5, unit_price=10_001)


def test_old_edit_cannot_replace_new_quantity_or_debt(purchase_doc, monkeypatch):
    client, doc = purchase_doc
    doc["items"][0].update(quantity=2, unit_price=100_000)
    doc["shipping_fee"] = 30_000
    created = client.post(RECEIPTS, json=doc).json()
    url = f"{RECEIPTS}/{created['id']}"
    updated = client.put(url, json={**doc, "expected_version": 0, "items": [dict(doc["items"][0], quantity=5)]})
    assert updated.status_code == 200
    calls = []
    monkeypatch.setattr(purchase_receipts, "request_backup", lambda reason: calls.append(reason))
    stale = client.put(url, json={**doc, "description": "Chỉ sửa diễn giải", "expected_version": 0})
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "PURCHASE_RECEIPT_CHANGED"
    assert not calls
    current = client.get(url).json()
    assert current == updated.json()
    assert current["total_amount"] == 530_000
    assert created["version"] == 0 and current["version"] == 1
    assert client.get(RECEIPTS).json()[0]["version"] == 1
    assert client.get(RECEIPTS + "/page").json()["items"][0]["version"] == 1
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute("SELECT quantity_delta FROM inventory_movements").fetchall() == [(5,)]


def test_concurrent_edits_of_same_purchase_have_one_winner(purchase_doc):
    client, doc = purchase_doc
    url = f"{RECEIPTS}/{client.post(RECEIPTS, json=doc).json()['id']}"
    start = Barrier(2, timeout=10)

    def save(quantity):
        data = dict(doc, expected_version=0, items=[dict(doc["items"][0], quantity=quantity)])
        start.wait()
        return client.put(url, json=data)

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(save, (3, 5)))
    assert sorted(response.status_code for response in responses) == [200, 409]
    winner = next(response.json() for response in responses if response.status_code == 200)
    assert client.get(url).json() == winner
    assert winner["version"] == 1


def test_invalid_purchase_versions_are_rejected(purchase_doc):
    client, doc = purchase_doc
    url = f"{RECEIPTS}/{client.post(RECEIPTS, json=doc).json()['id']}"
    for invalid in (-1, True, 0.5):
        assert client.put(url, json=dict(doc, expected_version=invalid)).status_code == 422
    assert client.post(url + "/void-for-reentry?expected_version=-1").status_code == 422
    assert client.get(url).json()["version"] == 0


def test_v13_purchase_upgrade_keeps_sync_keys_and_versions_on_restart(tmp_path):
    folder = tmp_path / "backup"
    settings.update_settings(lambda data: data.update(backup_folder=str(folder)))
    with TestClient(app) as client:
        supplier = create_supplier(client)
        item, unit = create_item(client)
        doc = receipt_payload(supplier["id"], item["id"], unit["id"], quantity=2, unit_price=100_000)
        doc["client_sync_id"] = "mobile-119"
        original = client.post(RECEIPTS, json=doc).json()
        url = f"{RECEIPTS}/{original['id']}"
    with sqlite3.connect(get_db_path()) as db:
        db.execute("ALTER TABLE purchase_receipts DROP COLUMN version")
        db.execute("PRAGMA user_version=13")
    with TestClient(app) as client:
        assert client.post(RECEIPTS, json=doc).json() == original
        assert client.get(url).json()["version"] == 0
        # Legacy editors can still write, but invalidate earlier Web forms.
        assert client.put(url, json=dict(doc, description="Đã sửa")).json()["version"] == 1
    with TestClient(app) as client:
        assert client.get(url).json()["version"] == 1
        assert client.put(url, json=dict(doc, expected_version=0)).status_code == 409
        assert len(client.get(RECEIPTS).json()) == 1
    snapshot, = folder.glob(f"oc11_before-upgrade_v13-v{database.SCHEMA_VERSION}_*.db")
    with sqlite3.connect(snapshot) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 13
        assert db.execute("SELECT client_sync_id, total_amount FROM purchase_receipts").fetchall() == [
            ("mobile-119", 200_000)
        ]


def test_concurrent_purchases_without_sync_id_have_distinct_codes(purchase_doc):
    client, doc = purchase_doc
    account = create_cash_account(client)
    doc.update(payment_status="PAID", payment={"account_type": "CASH", "fund_account_id": account["id"]})
    start = Barrier(8)

    def post(_):
        start.wait(timeout=10)
        response = client.post(RECEIPTS, json=doc)
        assert response.status_code == 201, response.text
        return response.json()

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(post, range(8)))
    assert len({r["receipt_code"] for r in results}) == 8
    assert all(r["receipt_code"].startswith("NK") for r in results)
    assert len({r["payment_reference_code"] for r in results}) == 8
    assert all(r["items"][0]["line_total"] == 5001 for r in results)
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute("SELECT current_balance FROM fund_accounts").fetchone()[0] == 1_000_000 - 8 * 5001


def test_whitespace_sync_ids_and_vietnam_time(purchase_doc):
    client, doc = purchase_doc
    doc.update(client_sync_id="  \t", receipt_time="2026-10-04T18:20:00Z")
    for _ in range(2):
        response = client.post(RECEIPTS, json=doc)
        assert response.status_code == 201
        assert response.json()["receipt_time"] == "2026-10-05T01:20:00"
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute("SELECT client_sync_id, client_payload_hash FROM purchase_receipts").fetchall() == [
            (None, None), (None, None)
        ]
        assert db.execute("SELECT DISTINCT movement_time FROM inventory_movements").fetchall() == [
            ("2026-10-05T01:20:00",)
        ]


def test_zero_total_and_combined_underpayment_rejected_on_create_and_edit(purchase_doc):
    client, doc = purchase_doc
    doc["items"][0]["unit_price"] = 0
    doc["payment_status"] = "PAID"
    created = client.post(RECEIPTS, json=doc)
    assert created.status_code == 201
    url = f"{RECEIPTS}/{created.json()['id']}"
    account = {"account_type": "CASH", "fund_account_id": create_cash_account(client)["id"]}
    for invalid in (
        dict(doc, actual_paid_amount=1),
        dict(doc, actual_paid_amount=9, shipping_fee=10, payment=account),
        dict(doc, goods_paid_amount=2**63 - 1, shipping_fee=1, payment=account),
    ):
        assert client.post(RECEIPTS, json=invalid).status_code == 422
        assert client.put(url, json=invalid).status_code == 422
    assert client.get(url).json()["total_amount"] == 0
    assert len(client.get(RECEIPTS).json()) == 1


def test_purchase_bounds_return_serializable_validation_errors(purchase_doc):
    client, doc = purchase_doc
    for field in ("quantity", "shipping_fee", "actual_paid_amount", "goods_paid_amount", "unit_price"):
        for value in (float("nan"), float("inf"), -float("inf"), 1e300 if field == "quantity" else 2**63):
            if field in {"quantity", "unit_price"}:
                body = dict(doc, items=[dict(doc["items"][0], **{field: value})])
            else:
                body = dict(doc, **{field: value})
            result = client.post(RECEIPTS, content=json.dumps(body), headers={"Content-Type": "application/json"})
            assert result.status_code == 422, (field, value, result.text)
            if field != "quantity":
                assert result.json()["detail"][0]["loc"][-1] == field


def test_reference_sequence_and_legacy_collision_protection(purchase_doc):
    client, doc = purchase_doc
    account = create_cash_account(client)
    doc.update(payment_status="PAID", payment={"account_type": "CASH", "fund_account_id": account["id"]})
    with sqlite3.connect(get_db_path()) as db:
        db.execute("UPDATE fund_transactions SET reference_code='PC-20261005-010'")
    receipt = client.post(RECEIPTS, json=doc).json()
    assert receipt["payment_reference_code"] == "PC-20261005-011"
    url = f"{RECEIPTS}/{receipt['id']}"
    with sqlite3.connect(get_db_path()) as db:
        db.execute("UPDATE fund_transactions SET source_type='SALE', source_id=NULL WHERE direction='OUT'")
    assert client.get(url).json()["payment_fund_account_id"] is None
    assert client.put(url, json=dict(doc, shipping_fee=10)).status_code == 409
    assert client.post(url + "/void-for-reentry").status_code == 409
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute("SELECT is_void FROM fund_transactions WHERE direction='OUT'").fetchone() == (0,)
        db.execute("UPDATE fund_transactions SET source_type=NULL WHERE direction='OUT'")
    assert client.post(url + "/void-for-reentry").status_code == 200
    assert client.get("/api/fund-accounts").json()[0]["current_balance"] == 1_000_000


def close_purchase_days(*days):
    with sqlite3.connect(get_db_path()) as db:
        db.executemany(
            """INSERT INTO daily_reconciliations (business_day, recorded_at, snapshot, counts, note)
               VALUES (?, CURRENT_TIMESTAMP, '{}', '{}', '')""",
            [(day,) for day in days],
        )


def test_closed_purchase_days_require_atomic_audited_overrides(purchase_doc):
    client, doc = purchase_doc
    account = create_cash_account(client)
    doc.update(payment_status="PAID", payment={"account_type": "CASH", "fund_account_id": account["id"]},
               receipt_time="2026-10-04T19:00Z", client_sync_id="  purchase-123  ")
    old, new = "2026-10-05", "2026-10-06"
    close_purchase_days(old, new)
    blocked = client.post(RECEIPTS, json=doc)
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["day"] == old
    assert client.post(RECEIPTS, json=dict(doc, allow_closed_day=True)).status_code == 422
    override = dict(allow_closed_day=True, closed_day_reason="  Sửa phiếu  ")
    created = client.post(RECEIPTS, json={**doc, **override})
    assert created.status_code == 201
    key = str(created.json()["id"])
    replay = client.post(RECEIPTS, json=dict(doc, client_sync_id="purchase-123"))
    assert replay.json()["id"] == created.json()["id"]
    url = f"{RECEIPTS}/{key}"
    moved = dict(doc, receipt_time="2026-10-05T17:30Z")
    assert client.put(url, json=moved).json()["detail"]["day"] == old
    failed = client.put(url, json=dict(moved, **override, actual_paid_amount=1_000_001))
    assert failed.status_code == 409
    assert client.get("/api/fund-accounts").json()[0]["current_balance"] == 1_000_000 - 5001
    updated = client.put(url, json={**moved, **override})
    assert updated.json()["receipt_time"] == "2026-10-06T00:30:00"
    assert client.post(url + "/void-for-reentry").json()["detail"]["day"] == new
    assert client.post(url + "/void-for-reentry", params=override).status_code == 200
    with sqlite3.connect(get_db_path()) as db:
        audit = db.execute(
            "SELECT entity_type, business_day, entity_id, reason FROM closed_day_overrides ORDER BY id"
        ).fetchall()
        assert audit == [
            ("PURCHASE_RECEIPT_CREATE", old, key, "Sửa phiếu"),
            ("PURCHASE_RECEIPT_UPDATE", old, key, "Sửa phiếu"),
            ("PURCHASE_RECEIPT_UPDATE", new, key, "Sửa phiếu"),
            ("PURCHASE_RECEIPT_VOID", new, key, "Sửa phiếu"),
            ("PURCHASE_RECEIPT_VOID", old, key, "Sửa phiếu"),
        ]


def test_combined_payment_survives_manager_prefilling_shipping_fund(purchase_doc):
    client, doc = purchase_doc
    account = {"account_type": "CASH", "fund_account_id": create_cash_account(client)["id"]}
    doc.update(payment_status="PAID", payment=account, shipping_fee=1000)
    receipt = client.post(RECEIPTS, json=doc).json()
    query = "SELECT * FROM fund_transactions WHERE direction='OUT'"
    with sqlite3.connect(get_db_path()) as db:
        original, = db.execute(query).fetchall()
    edit = dict(doc, description="Đã kiểm", goods_paid_amount=5001, shipping_payment=account)
    updated = client.put(f"{RECEIPTS}/{receipt['id']}", json=edit)
    assert updated.status_code == 200
    assert updated.json()["payment_reference_code"] == receipt["payment_reference_code"]
    assert updated.json()["shipping_payment_reference_code"] is None
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute(query).fetchall() == [original]


def test_description_edit_without_amount_preserves_rounded_payment(purchase_doc):
    client, doc = purchase_doc
    account = {"account_type": "CASH", "fund_account_id": create_cash_account(client)["id"]}
    doc.update(payment_status="PAID", payment=account, actual_paid_amount=5000)
    receipt = client.post(RECEIPTS, json=doc).json()
    assert receipt["total_amount"] == 5001
    url = f"{RECEIPTS}/{receipt['id']}"
    doc.pop("actual_paid_amount")
    response = client.put(url, json=dict(doc, description="Đã kiểm"))
    assert response.status_code == 200
    assert response.json()["actual_paid_amount"] == 5000
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute("SELECT amount, is_void FROM fund_transactions WHERE direction='OUT'").fetchall() == [
            (5000, 0)
        ]
    # Changing only shipping leaves the paid goods amount intact.
    assert client.put(url, json=dict(doc, shipping_fee=100)).json()["actual_paid_amount"] == 5100
    # An explicit new payment still takes effect.
    assert client.put(url, json=dict(doc, goods_paid_amount=5001)).json()["actual_paid_amount"] == 5001


def test_legacy_goods_with_new_shipping_can_still_be_voided(purchase_doc):
    client, doc = purchase_doc
    account = {"account_type": "CASH", "fund_account_id": create_cash_account(client)["id"]}
    doc.update(payment_status="PAID", payment=account)
    receipt = client.post(RECEIPTS, json=doc).json()
    url = f"{RECEIPTS}/{receipt['id']}"
    with sqlite3.connect(get_db_path()) as db:
        db.execute("""UPDATE fund_transactions SET source_id=NULL, source_type=NULL, source_component=NULL
                      WHERE direction='OUT'""")
    updated = client.put(url, json=dict(doc, shipping_fee=1000, shipping_payment=account))
    assert updated.status_code == 200
    assert updated.json()["payment_reference_code"] == receipt["payment_reference_code"]
    assert updated.json()["shipping_payment_reference_code"]
    response = client.post(url + "/void-for-reentry")
    assert response.status_code == 200, response.text
    assert client.get("/api/fund-accounts").json()[0]["current_balance"] == 1_000_000


@pytest.mark.parametrize("prior_fee", [0, 1000])
def test_split_shipping_inherits_date_only_if_previously_paid(purchase_doc, prior_fee):
    client, doc = purchase_doc
    cash = create_cash_account(client)
    other = create_funded_cash_account(client, name="Quỹ phụ")
    doc.update(payment_status="PAID", shipping_fee=prior_fee,
               payment={"account_type": "CASH", "fund_account_id": cash["id"]})
    receipt = client.post(RECEIPTS, json=doc).json()
    moved = "2026-10-10T10:00"
    edit = dict(doc, receipt_time=moved, shipping_fee=1000,
                shipping_payment={"account_type": "CASH", "fund_account_id": other["id"]})
    response = client.put(f"{RECEIPTS}/{receipt['id']}", json=edit)
    assert response.status_code == 200
    with sqlite3.connect(get_db_path()) as db:
        times = dict(db.execute("""SELECT source_component, transaction_time FROM fund_transactions
                                  WHERE direction='OUT' AND is_void=0"""))
    assert times == {"GOODS": doc["receipt_time"], "SHIPPING": doc["receipt_time"] if prior_fee else moved}


def test_response_failure_rolls_back_receipt_and_debit(purchase_doc, monkeypatch):
    client, doc = purchase_doc
    account = create_cash_account(client)
    doc.update(payment_status="PAID", payment={"account_type": "CASH", "fund_account_id": account["id"]})

    def fail_output(connection, row):
        raise RuntimeError("receipt output failed")

    monkeypatch.setattr("backend.app.purchase_receipts.row_to_output", fail_output)
    with pytest.raises(RuntimeError, match="receipt output failed"):
        client.post(RECEIPTS, json=doc)
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute("SELECT count(*) FROM purchase_receipts").fetchone()[0] == 0
        assert db.execute("SELECT count(*) FROM inventory_movements").fetchone()[0] == 0
        assert db.execute("SELECT current_balance FROM fund_accounts").fetchone()[0] == 1_000_000
