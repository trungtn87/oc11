import sqlite3
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from threading import Barrier

import pytest
from fastapi.testclient import TestClient

from backend.app import business_time, sales
from backend.app.database import get_db_path
from backend.app.main import app


def seed_sale_data(db_path, *, with_ingredient=True):
    with sqlite3.connect(db_path) as connection:
        connection.execute("PRAGMA foreign_keys = ON")

        connection.execute("INSERT INTO units (name, is_active) VALUES ('kg', 1)")
        unit_id = connection.execute(
            "SELECT id FROM units WHERE name = 'kg'"
        ).fetchone()[0]

        connection.execute(
            "INSERT INTO item_groups (name, is_active) VALUES ('Hải sản', 1)"
        )
        item_group_id = connection.execute(
            "SELECT id FROM item_groups WHERE name = 'Hải sản'"
        ).fetchone()[0]

        connection.execute(
            """
            INSERT INTO items (
                name,
                item_group_id,
                default_unit_id,
                smallest_unit_id,
                is_active
            )
            VALUES ('Mực', ?, ?, ?, 1)
            """,
            (item_group_id, unit_id, unit_id),
        )
        item_id = connection.execute(
            "SELECT id FROM items WHERE name = 'Mực'"
        ).fetchone()[0]

        connection.execute(
            """
            INSERT INTO item_unit_conversions (
                item_id,
                unit_id,
                quantity_in_smallest_unit,
                is_active
            )
            VALUES (?, ?, 1, 1)
            """,
            (item_id, unit_id),
        )

        connection.execute(
            """
            INSERT INTO menu_groups (name, display_order, is_active)
            VALUES ('Món mực', 0, 1)
            """
        )
        menu_group_id = connection.execute(
            "SELECT id FROM menu_groups WHERE name = 'Món mực'"
        ).fetchone()[0]

        connection.execute(
            """
            INSERT INTO menu_items (
                name,
                menu_group_id,
                sale_unit_id,
                base_price,
                is_active
            )
            VALUES ('Mực hấp', ?, ?, 150000, 1)
            """,
            (menu_group_id, unit_id),
        )
        menu_item_id = connection.execute(
            "SELECT id FROM menu_items WHERE name = 'Mực hấp'"
        ).fetchone()[0]

        if with_ingredient:
            connection.execute(
                """
                INSERT INTO menu_item_ingredients (
                    menu_item_id,
                    item_id,
                    unit_id,
                    quantity
                )
                VALUES (?, ?, ?, 0.5)
                """,
                (menu_item_id, item_id, unit_id),
            )

        connection.execute(
            """
            INSERT INTO fund_accounts (
                name,
                type,
                current_balance,
                is_active,
                is_default
            )
            VALUES ('Quỹ bán hàng', 'CASH', 0, 1, 1)
            """
        )
        fund_account_id = connection.execute(
            "SELECT id FROM fund_accounts WHERE name = 'Quỹ bán hàng'"
        ).fetchone()[0]

        connection.execute(
            """
            INSERT INTO inventory_movements (
                item_id,
                movement_time,
                quantity_delta,
                source_type,
                source_id,
                source_line_id,
                note
            )
            VALUES (?, '2026-10-06T08:00:00', 10, 'STOCK_ADJUSTMENT', 'seed', 'seed', 'Tồn đầu test')
            """,
            (item_id,),
        )
        connection.commit()

    return {
        "item_id": item_id,
        "menu_item_id": menu_item_id,
        "fund_account_id": fund_account_id,
    }


def test_paid_sale_records_money_and_deducts_stock_then_void_restores_all(
    tmp_path,
    monkeypatch,
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        ids = seed_sale_data(db_path)

        created = client.post(
            "/api/sales/orders",
            json={
                "order_time": "2026-10-06T18:00:00",
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 2,
                    }
                ],
            },
        )
        assert created.status_code == 201
        order = created.json()
        assert order["status"] == "OPEN"
        assert order["fund_account_type"] is None
        assert order["fund_account_name"] is None
        assert order["total_amount"] == 300_000
        assert order["stock_deducted"] is True

        stock_before_payment = client.get("/api/inventory/stock").json()
        mực_before_payment = next(
            row for row in stock_before_payment
            if row["item_id"] == ids["item_id"]
        )
        assert mực_before_payment["stock_quantity"] == 9

        funds_before_payment = client.get(
            "/api/fund-accounts?type=CASH"
        ).json()
        fund_before_payment = next(
            row for row in funds_before_payment
            if row["id"] == ids["fund_account_id"]
        )
        assert fund_before_payment["current_balance"] == 0

        paid = client.post(
            f"/api/sales/orders/{order['id']}/pay",
            json={
                "fund_account_id": ids["fund_account_id"],
                "actual_received_amount": 299_000,
            },
        )
        assert paid.status_code == 200
        paid_order = paid.json()
        assert paid_order["status"] == "PAID"
        assert paid_order["fund_account_type"] == "CASH"
        assert paid_order["fund_account_name"] == "Quỹ bán hàng"
        assert paid_order["actual_received_amount"] == 299_000
        assert paid_order["stock_deducted"] is True
        assert paid_order["payment_reference_code"].startswith("PT-")

        stock = client.get("/api/inventory/stock").json()
        mực = next(row for row in stock if row["item_id"] == ids["item_id"])
        assert mực["stock_quantity"] == 9

        funds = client.get("/api/fund-accounts?type=CASH").json()
        fund = next(row for row in funds if row["id"] == ids["fund_account_id"])
        assert fund["current_balance"] == 299_000

        voided = client.post(
            f"/api/sales/orders/{order['id']}/void?reason=Khách đổi đơn"
        )
        assert voided.status_code == 200
        assert voided.json()["status"] == "VOID"

        stock_after_void = client.get("/api/inventory/stock").json()
        mực_after_void = next(
            row for row in stock_after_void if row["item_id"] == ids["item_id"]
        )
        assert mực_after_void["stock_quantity"] == 10

        funds_after_void = client.get("/api/fund-accounts?type=CASH").json()
        fund_after_void = next(
            row for row in funds_after_void
            if row["id"] == ids["fund_account_id"]
        )
        assert fund_after_void["current_balance"] == 0

    with sqlite3.connect(db_path) as connection:
        sale_movements = connection.execute(
            """
            SELECT source_type, quantity_delta
            FROM inventory_movements
            WHERE source_id = ?
              AND source_type IN ('SALE', 'SALE_VOID')
            ORDER BY id
            """,
            (str(order["id"]),),
        ).fetchall()
        assert sale_movements == [
            ("SALE", -1.0),
            ("SALE_VOID", 1.0),
        ]

        payments = connection.execute(
            """
            SELECT amount, is_void
            FROM fund_transactions
            WHERE source_type = 'SALE'
              AND source_id = ?
            """,
            (str(order["id"]),),
        ).fetchall()
        assert payments == [(299_000, 1)]


def test_sale_save_is_rolled_back_when_menu_has_no_stock_recipe(
    tmp_path,
    monkeypatch,
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        ids = seed_sale_data(db_path, with_ingredient=False)

        created = client.post(
            "/api/sales/orders",
            json={
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 1,
                    }
                ]
            },
        )
        assert created.status_code == 409
        assert "nguyên liệu" in created.json()["detail"].lower()

        orders = client.get("/api/sales/orders").json()
        assert orders == []

        funds = client.get("/api/fund-accounts?type=CASH").json()
        fund = next(row for row in funds if row["id"] == ids["fund_account_id"])
        assert fund["current_balance"] == 0

    with sqlite3.connect(db_path) as connection:
        sale_count = connection.execute(
            """
            SELECT COUNT(*)
            FROM inventory_movements
            WHERE source_type = 'SALE'
            """
        ).fetchone()[0]
        payment_count = connection.execute(
            """
            SELECT COUNT(*)
            FROM fund_transactions
            WHERE source_type = 'SALE'
            """
        ).fetchone()[0]
        order_count = connection.execute(
            "SELECT COUNT(*) FROM sales_orders"
        ).fetchone()[0]

        assert sale_count == 0
        assert payment_count == 0
        assert order_count == 0


def test_unpaid_sale_can_be_edited_then_paid_later_and_filtered(
    tmp_path,
    monkeypatch,
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        ids = seed_sale_data(db_path)

        created = client.post(
            "/api/sales/orders",
            json={
                "order_time": "2026-10-06T12:00:00",
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 2,
                    }
                ],
            },
        )
        assert created.status_code == 201
        order = created.json()
        assert order["status"] == "OPEN"
        assert order["stock_deducted"] is True

        open_orders = client.get("/api/sales/orders?status=OPEN")
        assert open_orders.status_code == 200
        assert [row["id"] for row in open_orders.json()] == [order["id"]]

        stock = client.get("/api/inventory/stock").json()
        mực = next(row for row in stock if row["item_id"] == ids["item_id"])
        assert mực["stock_quantity"] == 9

        edited = client.put(
            f"/api/sales/orders/{order['id']}",
            json={
                "order_time": "2026-10-06T12:00:00",
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 1,
                    }
                ],
            },
        )
        assert edited.status_code == 200
        edited_order = edited.json()
        assert edited_order["status"] == "OPEN"
        assert edited_order["total_amount"] == 150_000
        assert edited_order["stock_deducted"] is True

        stock_after_edit = client.get("/api/inventory/stock").json()
        mực_after_edit = next(
            row for row in stock_after_edit
            if row["item_id"] == ids["item_id"]
        )
        assert mực_after_edit["stock_quantity"] == 9.5

        funds_before_payment = client.get(
            "/api/fund-accounts?type=CASH"
        ).json()
        fund_before_payment = next(
            row for row in funds_before_payment
            if row["id"] == ids["fund_account_id"]
        )
        assert fund_before_payment["current_balance"] == 0

        paid = client.post(
            f"/api/sales/orders/{order['id']}/pay",
            json={
                "fund_account_id": ids["fund_account_id"],
                "actual_received_amount": 149_000,
            },
        )
        assert paid.status_code == 200
        paid_order = paid.json()
        assert paid_order["status"] == "PAID"
        assert paid_order["actual_received_amount"] == 149_000

        stock_after_payment = client.get("/api/inventory/stock").json()
        mực_after_payment = next(
            row for row in stock_after_payment
            if row["item_id"] == ids["item_id"]
        )
        assert mực_after_payment["stock_quantity"] == 9.5

        paid_orders = client.get("/api/sales/orders?status=PAID")
        assert paid_orders.status_code == 200
        assert [row["id"] for row in paid_orders.json()] == [order["id"]]

        open_after_payment = client.get("/api/sales/orders?status=OPEN")
        assert open_after_payment.status_code == 200
        assert open_after_payment.json() == []

        funds_after_payment = client.get(
            "/api/fund-accounts?type=CASH"
        ).json()
        fund_after_payment = next(
            row for row in funds_after_payment
            if row["id"] == ids["fund_account_id"]
        )
        assert fund_after_payment["current_balance"] == 149_000


def test_unpaid_sale_delete_restores_stock_without_creating_money_entry(
    tmp_path,
    monkeypatch,
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        ids = seed_sale_data(db_path)

        created = client.post(
            "/api/sales/orders",
            json={
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 1,
                    }
                ]
            },
        )
        assert created.status_code == 201
        order = created.json()

        stock = client.get("/api/inventory/stock").json()
        mực = next(row for row in stock if row["item_id"] == ids["item_id"])
        assert mực["stock_quantity"] == 9.5

        deleted = client.delete(
            f"/api/sales/orders/{order['id']}?reason=Khách hủy trước thanh toán"
        )
        assert deleted.status_code == 200
        assert deleted.json()["status"] == "VOID"

        stock_after_delete = client.get("/api/inventory/stock").json()
        mực_after_delete = next(
            row for row in stock_after_delete
            if row["item_id"] == ids["item_id"]
        )
        assert mực_after_delete["stock_quantity"] == 10

        funds = client.get("/api/fund-accounts?type=CASH").json()
        fund = next(row for row in funds if row["id"] == ids["fund_account_id"])
        assert fund["current_balance"] == 0

    with sqlite3.connect(db_path) as connection:
        payments = connection.execute(
            """
            SELECT COUNT(*)
            FROM fund_transactions
            WHERE source_type = 'SALE'
              AND source_id = ?
            """,
            (str(order["id"]),),
        ).fetchone()[0]
        assert payments == 0


def test_sale_surcharges_are_added_to_total_without_extra_stock_deduction(
    tmp_path,
    monkeypatch,
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        ids = seed_sale_data(db_path)

        created = client.post(
            "/api/sales/orders",
            json={
                "order_time": "2026-10-06T19:00:00",
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 2,
                        "surcharges": [
                            {
                                "name": "Thêm sốt đặc biệt",
                                "amount": 20_000,
                            }
                        ],
                    }
                ],
                "surcharges": [
                    {
                        "name": "Phụ thu phục vụ",
                        "amount": 10_000,
                    }
                ],
            },
        )
        assert created.status_code == 201
        order = created.json()
        assert order["total_amount"] == 330_000
        assert order["surcharge_total"] == 30_000
        assert order["surcharges"] == [
            {
                "id": order["surcharges"][0]["id"],
                "name": "Phụ thu phục vụ",
                "amount": 10_000,
            }
        ]

        line = order["items"][0]
        assert line["line_total"] == 300_000
        assert line["surcharge_total"] == 20_000
        assert line["total_with_surcharges"] == 320_000
        assert line["surcharges"][0]["name"] == "Thêm sốt đặc biệt"
        assert line["surcharges"][0]["amount"] == 20_000

        paid = client.post(
            f"/api/sales/orders/{order['id']}/pay",
            json={
                "fund_account_id": ids["fund_account_id"],
                "actual_received_amount": 330_000,
            },
        )
        assert paid.status_code == 200

        stock = client.get("/api/inventory/stock").json()
        mực = next(row for row in stock if row["item_id"] == ids["item_id"])
        assert mực["stock_quantity"] == 9

        funds = client.get("/api/fund-accounts?type=CASH").json()
        fund = next(row for row in funds if row["id"] == ids["fund_account_id"])
        assert fund["current_balance"] == 330_000

    with sqlite3.connect(db_path) as connection:
        item_surcharges = connection.execute(
            """
            SELECT name, amount
            FROM sales_order_item_surcharges
            ORDER BY id
            """
        ).fetchall()
        order_surcharges = connection.execute(
            """
            SELECT name, amount
            FROM sales_order_surcharges
            ORDER BY id
            """
        ).fetchall()
        assert item_surcharges == [("Thêm sốt đặc biệt", 20_000)]
        assert order_surcharges == [("Phụ thu phục vụ", 10_000)]

def test_paid_sale_can_be_edited_and_deleted_before_einvoice(
    tmp_path,
    monkeypatch,
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        ids = seed_sale_data(db_path)

        created = client.post(
            "/api/sales/orders",
            json={
                "order_time": "2026-10-06T18:00:00",
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 2,
                    }
                ],
            },
        )
        assert created.status_code == 201
        order = created.json()

        paid = client.post(
            f"/api/sales/orders/{order['id']}/pay",
            json={
                "fund_account_id": ids["fund_account_id"],
                "actual_received_amount": 300_000,
            },
        )
        assert paid.status_code == 200

        edited = client.put(
            f"/api/sales/orders/{order['id']}",
            json={
                "order_time": "2026-10-06T18:00:00",
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 1,
                        "surcharges": [
                            {
                                "name": "Phụ thu món",
                                "amount": 20_000,
                            }
                        ],
                    }
                ],
                "fund_account_id": ids["fund_account_id"],
                "actual_received_amount": 170_000,
            },
        )
        assert edited.status_code == 200
        edited_order = edited.json()
        assert edited_order["status"] == "PAID"
        assert edited_order["total_amount"] == 170_000
        assert edited_order["actual_received_amount"] == 170_000
        assert edited_order["has_einvoice"] is False
        assert edited_order["can_edit"] is True
        assert edited_order["can_delete"] is True

        stock = client.get("/api/inventory/stock").json()
        mực = next(row for row in stock if row["item_id"] == ids["item_id"])
        assert mực["stock_quantity"] == 9.5

        funds = client.get("/api/fund-accounts?type=CASH").json()
        fund = next(row for row in funds if row["id"] == ids["fund_account_id"])
        assert fund["current_balance"] == 170_000

        deleted = client.delete(
            f"/api/sales/orders/{order['id']}?reason=Khách hủy"
        )
        assert deleted.status_code == 200
        deleted_order = deleted.json()
        assert deleted_order["status"] == "VOID"
        assert deleted_order["can_edit"] is False
        assert deleted_order["can_delete"] is False

        stock_after_delete = client.get("/api/inventory/stock").json()
        mực_after_delete = next(
            row for row in stock_after_delete if row["item_id"] == ids["item_id"]
        )
        assert mực_after_delete["stock_quantity"] == 10

        funds_after_delete = client.get("/api/fund-accounts?type=CASH").json()
        fund_after_delete = next(
            row for row in funds_after_delete
            if row["id"] == ids["fund_account_id"]
        )
        assert fund_after_delete["current_balance"] == 0

    with sqlite3.connect(db_path) as connection:
        payments = connection.execute(
            """
            SELECT amount, is_void
            FROM fund_transactions
            WHERE source_type = 'SALE'
              AND source_id = ?
            ORDER BY id
            """,
            (str(order["id"]),),
        ).fetchall()
        assert payments == [
            (300_000, 1),
            (170_000, 1),
        ]

        revisions = connection.execute(
            """
            SELECT action, previous_total_amount, new_total_amount
            FROM sales_order_revisions
            WHERE sales_order_id = ?
            ORDER BY id
            """,
            (order["id"],),
        ).fetchall()
        assert revisions == [
            ("UPDATE", 300_000, 170_000),
            ("DELETE", 170_000, None),
        ]


def test_paid_sale_can_be_changed_back_to_debt_without_restoring_stock(
    tmp_path,
    monkeypatch,
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        ids = seed_sale_data(db_path)

        created = client.post(
            "/api/sales/orders",
            json={
                "order_time": "2026-10-06T18:00:00",
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 1,
                    }
                ],
            },
        )
        assert created.status_code == 201
        order = created.json()
        assert order["status"] == "OPEN"
        assert order["stock_deducted"] is True

        paid = client.post(
            f"/api/sales/orders/{order['id']}/pay",
            json={
                "fund_account_id": ids["fund_account_id"],
                "actual_received_amount": 150_000,
            },
        )
        assert paid.status_code == 200
        assert paid.json()["status"] == "PAID"

        changed = client.put(
            f"/api/sales/orders/{order['id']}",
            json={
                "order_time": "2026-10-06T18:00:00",
                "payment_status": "DEBT",
                "expected_version": paid.json()["version"],
                "allow_reopen_paid": True,
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 1,
                    }
                ],
            },
        )
        assert changed.status_code == 200
        debt = changed.json()
        assert debt["status"] == "OPEN"
        assert debt["fund_account_id"] is None
        assert debt["actual_received_amount"] is None
        assert debt["payment_reference_code"] is None
        assert debt["paid_at"] is None
        assert debt["stock_deducted"] is True

        stock = client.get("/api/inventory/stock").json()
        mực = next(row for row in stock if row["item_id"] == ids["item_id"])
        assert mực["stock_quantity"] == 9.5

        funds = client.get("/api/fund-accounts?type=CASH").json()
        fund = next(row for row in funds if row["id"] == ids["fund_account_id"])
        assert fund["current_balance"] == 0

        paid_again = client.put(
            f"/api/sales/orders/{order['id']}",
            json={
                "order_time": "2026-10-06T18:00:00",
                "payment_status": "PAID",
                "fund_account_id": ids["fund_account_id"],
                "actual_received_amount": 149_000,
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 1,
                    }
                ],
            },
        )
        assert paid_again.status_code == 200
        paid_again_order = paid_again.json()
        assert paid_again_order["status"] == "PAID"
        assert paid_again_order["actual_received_amount"] == 149_000
        assert paid_again_order["stock_deducted"] is True

        stock_after = client.get("/api/inventory/stock").json()
        mực_after = next(
            row for row in stock_after if row["item_id"] == ids["item_id"]
        )
        assert mực_after["stock_quantity"] == 9.5

        funds_after = client.get("/api/fund-accounts?type=CASH").json()
        fund_after = next(
            row for row in funds_after if row["id"] == ids["fund_account_id"]
        )
        assert fund_after["current_balance"] == 149_000


def test_issued_einvoice_locks_sale_edit_and_delete(
    tmp_path,
    monkeypatch,
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        ids = seed_sale_data(db_path)

        created = client.post(
            "/api/sales/orders",
            json={
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 1,
                    }
                ]
            },
        )
        assert created.status_code == 201
        order = created.json()

        with sqlite3.connect(db_path) as connection:
            connection.execute(
                """
                INSERT INTO electronic_invoices (
                    sales_order_id,
                    provider,
                    status,
                    invoice_series,
                    invoice_number,
                    issued_at
                )
                VALUES (?, 'MISA_MEINVOICE', 'ISSUED', '1C26TAA', '00000001', ?)
                """,
                (order["id"], "2026-10-06T20:00:00"),
            )
            connection.commit()

        fresh = client.get(f"/api/sales/orders/{order['id']}")
        assert fresh.status_code == 200
        locked = fresh.json()
        assert locked["has_einvoice"] is True
        assert locked["can_edit"] is False
        assert locked["can_delete"] is False

        edited = client.put(
            f"/api/sales/orders/{order['id']}",
            json={
                "items": [
                    {
                        "menu_item_id": ids["menu_item_id"],
                        "quantity": 2,
                    }
                ]
            },
        )
        assert edited.status_code == 409
        assert "hóa đơn điện tử" in edited.json()["detail"].lower()

        deleted = client.delete(f"/api/sales/orders/{order['id']}")
        assert deleted.status_code == 409
        assert "hóa đơn điện tử" in deleted.json()["detail"].lower()

        unchanged = client.get(f"/api/sales/orders/{order['id']}").json()
        assert unchanged["status"] == "OPEN"
        assert unchanged["total_amount"] == 150_000



def test_sales_order_list_exposes_bank_fund_type_and_keeps_filter(
    tmp_path, monkeypatch
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        ids = seed_sale_data(db_path)
        with sqlite3.connect(db_path) as connection:
            cursor = connection.execute(
                """
                INSERT INTO fund_accounts (
                    name, type, current_balance, is_active, is_default
                ) VALUES ('BIDV', 'BANK', 0, 1, 1)
                """
            )
            bank_id = cursor.lastrowid

        created = client.post(
            "/api/sales/orders",
            json={
                "order_time": "2026-10-06T19:00:00",
                "items": [
                    {"menu_item_id": ids["menu_item_id"], "quantity": 1}
                ],
            },
        )
        assert created.status_code == 201
        order_id = created.json()["id"]
        assert created.json()["fund_account_type"] is None

        paid = client.post(
            f"/api/sales/orders/{order_id}/pay",
            json={
                "fund_account_id": bank_id,
                "actual_received_amount": 150_000,
            },
        )
        assert paid.status_code == 200, paid.text
        assert paid.json()["fund_account_name"] == "BIDV"
        assert paid.json()["fund_account_type"] == "BANK"

        listed = client.get("/api/sales/orders")
        assert listed.status_code == 200
        order = next(x for x in listed.json() if x["id"] == order_id)
        assert order["fund_account_type"] == "BANK"
        assert order["fund_account_name"] == "BIDV"

        bank_filtered = client.get(
            "/api/sales/orders", params={"fund_account_id": bank_id}
        )
        assert bank_filtered.status_code == 200
        assert [x["id"] for x in bank_filtered.json()] == [order_id]

        cash_filtered = client.get(
            "/api/sales/orders",
            params={"fund_account_id": ids["fund_account_id"]},
        )
        assert cash_filtered.status_code == 200
        assert cash_filtered.json() == []



def test_shared_web_and_pos_debt_closes_sale_without_fund_receipt(tmp_path, monkeypatch):
    """The Web edit path and POS checkout share the same receivable status."""
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    with TestClient(app) as client:
        ids = seed_sale_data(db_path)
        customer = client.post("/api/pos/customers", json={
            "name": "Khách ghi nợ", "phone": "0911888999",
        })
        assert customer.status_code == 201, customer.text
        customer_id = customer.json()["id"]
        created = client.post("/api/sales/orders", json={
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        })
        assert created.status_code == 201
        order = created.json()
        assert order["status"] == "OPEN"
        assert client.get("/api/sales/orders?status=DEBT").json() == []

        missing_customer = client.put(f"/api/sales/orders/{order['id']}", json={
            "settlement_target": "DEBT",
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        })
        assert missing_customer.status_code == 422
        assert client.get(f"/api/sales/orders/{order['id']}").json()["status"] == "OPEN"

        closed = client.put(f"/api/sales/orders/{order['id']}", json={
            "settlement_target": "DEBT",
            "customer_id": customer_id,
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        })
        assert closed.status_code == 200, closed.text
        debt = closed.json()
        assert debt["status"] == "PAID"
        assert debt["settlement_status"] == "DEBT"
        assert debt["customer_id"] == customer_id
        assert debt["fund_account_id"] is None
        assert debt["paid_at"] is None
        assert client.get("/api/sales/orders?status=OPEN").json() == []
        assert [row["id"] for row in client.get("/api/sales/orders?status=DEBT").json()] == [order["id"]]
        assert client.get("/api/sales/orders?status=PAID").json() == []

        with sqlite3.connect(db_path) as connection:
            assert connection.execute(
                "SELECT COUNT(*) FROM fund_transactions WHERE source_type='SALE' AND is_void=0"
            ).fetchone()[0] == 0

        # The existing POS /pay contract collects this same Web debt exactly once.
        paid = client.post(f"/api/sales/orders/{order['id']}/pay", json={
            "payment_method": "CASH",
            "fund_account_id": ids["fund_account_id"],
            "expected_total_amount": 150_000,
        })
        assert paid.status_code == 200, paid.text
        assert paid.json()["settlement_status"] == "PAID"
        assert len(client.get("/api/sales/orders?status=DEBT").json()) == 0
        assert [row["id"] for row in client.get("/api/sales/orders?status=PAID").json()] == [order["id"]]
        assert client.post(f"/api/sales/orders/{order['id']}/pay", json={
            "payment_method": "CASH", "fund_account_id": ids["fund_account_id"]
        }).status_code == 409

        with sqlite3.connect(db_path) as connection:
            assert connection.execute(
                "SELECT COUNT(*) FROM fund_transactions WHERE source_type='SALE' AND is_void=0"
            ).fetchone()[0] == 1
        stock = client.get("/api/inventory/stock").json()
        mực = next(row for row in stock if row["item_id"] == ids["item_id"])
        assert mực["stock_quantity"] == 9.5


def test_web_edit_paid_into_debt_reverses_fund_without_restoring_sold_stock(
    tmp_path, monkeypatch
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    with TestClient(app) as client:
        ids = seed_sale_data(db_path)
        customer_id = client.post("/api/pos/customers", json={
            "name": "Khách A"
        }).json()["id"]
        created = client.post("/api/sales/orders", json={
            "customer_id": customer_id,
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        }).json()
        paid = client.post(f"/api/sales/orders/{created['id']}/pay", json={
            "fund_account_id": ids["fund_account_id"], "actual_received_amount": 150_000
        })
        assert paid.status_code == 200
        switched = client.put(f"/api/sales/orders/{created['id']}", json={
            "customer_id": customer_id,
            "settlement_target": "DEBT",
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        })
        assert switched.status_code == 200, switched.text
        assert switched.json()["status"] == "PAID"
        assert switched.json()["settlement_status"] == "DEBT"
        with sqlite3.connect(db_path) as connection:
            assert connection.execute(
                "SELECT current_balance FROM fund_accounts WHERE id = ?",
                (ids["fund_account_id"],)
            ).fetchone()[0] == 0
            assert connection.execute(
                "SELECT COUNT(*) FROM fund_transactions WHERE source_type='SALE' AND is_void=0"
            ).fetchone()[0] == 0
        stock = client.get("/api/inventory/stock").json()
        assert next(row for row in stock if row["item_id"] == ids["item_id"])["stock_quantity"] == 9.5


def test_edit_closed_debt_when_table_reused_does_not_reopen_or_steal_table(
    tmp_path, monkeypatch
):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    with TestClient(app) as client:
        ids = seed_sale_data(db_path)
        area = client.post("/api/pos/areas", json={"name": "Sân"}).json()
        table = client.post("/api/pos/tables", json={
            "area_id": area["id"], "name": "Bàn 1", "is_active": True,
        }).json()
        customer_id = client.post("/api/pos/customers", json={
            "name": "Khách ghi sổ"
        }).json()["id"]
        first = client.post("/api/sales/orders", json={
            "order_type": "DINE_IN", "table_id": table["id"],
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        }).json()
        debt = client.post(f"/api/sales/orders/{first['id']}/pay", json={
            "payment_method": "DEBT", "customer_id": customer_id,
        })
        assert debt.status_code == 200
        second = client.post("/api/sales/orders", json={
            "order_type": "DINE_IN", "table_id": table["id"],
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        })
        assert second.status_code == 201

        edited = client.put(f"/api/sales/orders/{first['id']}", json={
            "order_type": "DINE_IN", "table_id": table["id"],
            "customer_id": customer_id, "settlement_target": "DEBT",
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        })
        assert edited.status_code == 200, edited.text
        assert edited.json()["status"] == "PAID"
        assert edited.json()["settlement_status"] == "DEBT"
        occupied = client.get("/api/pos/tables").json()
        assert occupied[0]["open_order_id"] == second.json()["id"]
        refused = client.put(f"/api/sales/orders/{first['id']}", json={
            "order_type": "DINE_IN", "table_id": table["id"],
            "customer_id": customer_id, "settlement_target": "OPEN",
            "allow_reopen_paid": True, "expected_version": edited.json()["version"],
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        })
        assert refused.status_code == 409
        assert client.get(f"/api/sales/orders/{first['id']}").json()["settlement_status"] == "DEBT"


def test_legacy_debt_edit_keeps_open_sales_open(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    with TestClient(app) as client:
        ids = seed_sale_data(db_path)
        order = client.post("/api/sales/orders", json={
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        }).json()
        # An older installed POS/Web build uses payment_status=DEBT to save OPEN.
        edited = client.put(f"/api/sales/orders/{order['id']}", json={
            "payment_status": "DEBT",
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}],
        })
        assert edited.status_code == 200, edited.text
        assert edited.json()["status"] == "OPEN"
        assert client.get("/api/sales/orders?status=DEBT").json() == []


ORDERS = "/api/sales/orders"


@pytest.fixture
def sale(monkeypatch):
    class Clock(datetime):
        instant = datetime(2026, 10, 7, 17, 30, tzinfo=timezone.utc)

        @classmethod
        def now(cls, tz=None):
            return cls.instant.astimezone(tz) if tz else cls.instant.replace(tzinfo=None)

    monkeypatch.setattr(business_time, "datetime", Clock)
    with TestClient(app) as client:
        ids = seed_sale_data(get_db_path())
        line = {"menu_item_id": ids["menu_item_id"], "quantity": 1}
        yield client, line, {"fund_account_id": ids["fund_account_id"]}


def test_vietnam_order_date_filters_and_local_timestamps(sale):
    client, line, payment = sale
    for timestamp in (
        "2026-10-06T17:30:00.000Z", "2026-10-07T00:30:00+07:00",
        "2026-10-06T13:30:00-04:00", "2026-10-07T00:30",
    ):
        order = client.post(ORDERS, json={"items": [line], "order_time": timestamp}).json()
        assert order["order_time"] == "2026-10-07T00:30:00.000000"
    day = "2026-10-07"
    assert len(client.get(ORDERS, params={"from_date": day, "to_date": day}).json()) == 4
    assert client.get(ORDERS, params={"to_date": "2026-10-06"}).json() == []
    for name in ("from_date", "to_date"):
        assert client.get(ORDERS, params={name: "2026-02-30"}).status_code == 422

    local_now = "2026-10-08T00:30:00.000000"
    assert sales.normalize_datetime("  ") == local_now
    order = client.post(ORDERS, json={"items": [line]}).json()
    assert order["order_time"] == local_now
    url = f"{ORDERS}/{order['id']}"
    assert client.post(url + "/pay", json=payment).json()["paid_at"] == local_now
    assert client.post(url + "/void", params={"reason": "x" * 301}).status_code == 422
    voided = client.post(url + "/void", params={"reason": "  Hủy\r\n đơn\t "}).json()
    assert voided["voided_at"] == local_now
    assert voided["void_reason"] == "Hủy đơn"


def test_concurrent_order_creation_allocates_distinct_codes(sale):
    client, line, _ = sale
    start = Barrier(8)

    def create():
        start.wait(timeout=10)
        response = client.post(ORDERS, json={"items": [line]})
        assert response.status_code == 201, response.text
        return response.json()["order_code"]

    with ThreadPoolExecutor(max_workers=start.parties) as pool:
        futures = [pool.submit(create) for _ in range(start.parties)]
        codes = [future.result() for future in futures]
    assert sorted(codes) == [f"BH{i:06d}" for i in range(1, start.parties + 1)]


@pytest.mark.parametrize("debt", [False, True])
def test_stale_pos_cannot_reopen_closed_order(sale, debt):
    client, line, payment = sale
    order = client.post(ORDERS, json={"items": [line]}).json()
    url = f"{ORDERS}/{order['id']}"
    if debt:
        customer = client.post("/api/pos/customers", json={"name": "Khách ghi nợ"}).json()
        payment = {"payment_method": "DEBT", "customer_id": customer["id"]}
    closed = client.post(url + "/pay", json=payment).json()
    assert closed["status"] == "PAID"
    edit = {"items": [line], "settlement_target": "OPEN"}
    for flags in (
        {}, {"allow_reopen_paid": True}, {"expected_version": closed["version"]},
        {"allow_reopen_paid": True, "expected_version": order["version"]},
    ):
        refused = client.put(url, json={**edit, **flags})
        assert refused.status_code == 409
        assert "không thể tự mở lại" in refused.json()["detail"]
    assert client.get(url).json()["version"] == closed["version"]
    reopened = client.put(url, json={
        **edit, "expected_version": closed["version"], "allow_reopen_paid": True,
    })
    assert reopened.status_code == 200
    assert reopened.json()["status"] == "OPEN"


def test_paid_edit_retains_snapshots_voucher_and_original_dates(sale, monkeypatch):
    client, line, payment = sale
    monkeypatch.setattr("backend.app.menu.latest_item_cost", lambda *_: {"price": 80_000})
    order = client.post(ORDERS, json={
        "items": [line], "order_time": "2026-10-06T21:30:00",
    }).json()
    url = f"{ORDERS}/{order['id']}"
    paid = client.post(url + "/pay", json=payment).json()
    assert paid["items"][0]["unit_cost_snapshot"] == 40_000
    with sqlite3.connect(get_db_path()) as db:
        voucher = db.execute("SELECT * FROM fund_transactions").fetchall()
        assert len(voucher) == 1
        db.execute("UPDATE menu_items SET name = 'Mực mới', base_price = 200000")
        db.execute("UPDATE units SET name = 'đĩa' WHERE name = 'kg'")
    monkeypatch.setattr("backend.app.menu.latest_item_cost", lambda *_: {"price": 100_000})
    business_time.datetime.instant = datetime(2026, 10, 20, tzinfo=timezone.utc)

    # Installed clients omit line IDs and submit the full order on every edit.
    edited = client.put(url, json={"items": [{**line, "note": "Ít cay"}]}).json()
    item = edited["items"][0]
    assert item["note"] == "Ít cay"
    assert (item["item_name_snapshot"], item["unit_name_snapshot"]) == ("Mực hấp", "kg")
    assert (item["unit_price"], item["cost_total_snapshot"]) == (150_000, 40_000)
    assert edited["paid_at"] == paid["paid_at"]
    assert edited["payment_reference_code"] == paid["payment_reference_code"]
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute("SELECT * FROM fund_transactions").fetchall() == voucher
        # Leave a gap in the day's receipt sequence before replacing this voucher.
        db.execute("UPDATE fund_transactions SET reference_code = 'PT-20261008-009'")

    # A new line with the same dish must not take the explicitly identified old line.
    changed = client.put(url, json={
        "items": [line, {**line, "id": item["id"], "quantity": 1.5}],
    }).json()
    new, old = changed["items"]
    assert (new["unit_price"], new["cost_total_snapshot"]) == (200_000, 50_000)
    assert (old["unit_price"], old["line_total"], old["cost_total_snapshot"]) == (
        150_000, 225_000, 60_000,
    )
    assert changed["actual_received_amount"] == changed["total_amount"] == 425_000
    assert changed["paid_at"] == paid["paid_at"]
    assert changed["payment_reference_code"] == "PT-20261008-010"
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute(
            "SELECT amount, is_void, transaction_time FROM fund_transactions ORDER BY id"
        ).fetchall() == [(150_000, 1, paid["paid_at"]), (425_000, 0, paid["paid_at"])]
        assert db.execute(
            "SELECT DISTINCT movement_time FROM inventory_movements WHERE source_type = 'SALE'"
        ).fetchall() == [(order["order_time"],)]
        assert db.execute(
            "SELECT DISTINCT movement_time FROM inventory_movements WHERE source_type = 'SALE_VOID'"
        ).fetchall() == [(order["order_time"],)]

    # A later legacy save consumes duplicate variants in their stored order.
    again = client.put(url, json={"items": [line, {**line, "quantity": 1.5}]}).json()
    assert [item["unit_price"] for item in again["items"]] == [200_000, 150_000]
    assert again["payment_reference_code"] == changed["payment_reference_code"]


@pytest.mark.parametrize("amount", [120_000, 160_000])
def test_custom_receipt_requires_explicit_amount_when_total_changes(sale, amount):
    client, line, payment = sale
    order = client.post(ORDERS, json={"items": [line]}).json()
    url = f"{ORDERS}/{order['id']}"
    paid = client.post(url + "/pay", json={**payment, "actual_received_amount": amount}).json()
    edit = {"items": [{**line, "quantity": 2}]}
    refused = client.put(url, json=edit)
    assert refused.status_code == 422
    assert "actual_received_amount" in refused.json()["detail"]
    assert client.get(url).json()["items"] == paid["items"]
    confirmed = client.put(url, json={**edit, "actual_received_amount": amount}).json()
    assert confirmed["actual_received_amount"] == amount
    assert confirmed["total_amount"] == 300_000
    assert confirmed["payment_reference_code"] == paid["payment_reference_code"]
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute("SELECT amount, is_void FROM fund_transactions").fetchall() == [(amount, 0)]
        assert db.execute("SELECT COUNT(*) FROM sales_order_revisions").fetchone()[0] == 1


def test_paid_edit_on_inactive_table_can_move_payment_to_another_fund(sale):
    client, line, payment = sale
    area = client.post("/api/pos/areas", json={"name": "Sân"}).json()
    table = client.post("/api/pos/tables", json={"area_id": area["id"], "name": "Bàn 1"}).json()
    payload = {"table_id": table["id"], "items": [line]}
    order = client.post(ORDERS, json=payload).json()
    url = f"{ORDERS}/{order['id']}"
    paid = client.post(url + "/pay", json=payment).json()
    with sqlite3.connect(get_db_path()) as db:
        db.execute("UPDATE restaurant_tables SET is_active = 0")
        db.execute("UPDATE restaurant_areas SET is_active = 0")
        other = db.execute(
            "INSERT INTO fund_accounts (name, type) VALUES ('Ngân hàng', 'BANK')"
        ).lastrowid
    business_time.datetime.instant = datetime(2026, 11, 1, tzinfo=timezone.utc)
    assert client.post(ORDERS, json=payload).status_code == 404
    response = client.put(url, json={**payload, "fund_account_id": other})
    assert response.status_code == 200, response.text
    assert response.json()["table_id"] == table["id"]
    assert response.json()["paid_at"] == paid["paid_at"]
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute(
            "SELECT fund_account_id, transaction_time, is_void FROM fund_transactions ORDER BY id"
        ).fetchall() == [
            (payment["fund_account_id"], paid["paid_at"], 1), (other, paid["paid_at"], 0),
        ]
        assert db.execute("SELECT current_balance FROM fund_accounts ORDER BY id").fetchall() == [
            (0,), (150_000,),
        ]


def test_nonfinite_quantities_and_out_of_range_money_return_422(sale):
    client, line, payment = sale
    for quantity in ("NaN", "Infinity", "-Infinity", '"NaN"', '"Infinity"', "1e400"):
        response = client.post(
            ORDERS, headers={"Content-Type": "application/json"},
            content='{"items":[{"menu_item_id":1,"quantity":' + quantity + '}]}',
        )
        assert response.status_code == 422, response.text
    too_large = 2**63
    for invalid in (
        {"surcharges": [{"name": "Phụ thu", "amount": too_large}]},
        {"actual_received_amount": too_large},
    ):
        assert client.post(ORDERS, json={"items": [line], **invalid}).status_code == 422
    order = client.post(ORDERS, json={"items": [line]}).json()
    for field in ("expected_total_amount", "actual_received_amount"):
        response = client.post(f"{ORDERS}/{order['id']}/pay", json={**payment, field: too_large})
        assert response.status_code == 422


def close_days(*days):
    with sqlite3.connect(get_db_path()) as db:
        db.executemany(
            """INSERT INTO daily_reconciliations (business_day, recorded_at, snapshot, counts, note)
               VALUES (?, CURRENT_TIMESTAMP, '{}', '{}', '')""",
            [(day,) for day in days],
        )


def assert_closed(response, day):
    assert response.status_code == 409, response.text
    detail = response.json()["detail"]
    assert (detail["code"], detail["day"]) == ("DAY_CLOSED", day)


def test_closed_order_days_require_audited_overrides_and_rollback_on_failure(sale):
    client, line, payment = sale
    day, next_day = "2026-10-06", "2026-10-07"
    close_days(day, next_day)
    payload = {"items": [line], "order_time": "2026-10-05T17:30:00Z"}
    override = {"allow_closed_day": True, "closed_day_reason": "  Sửa đơn  "}
    assert_closed(client.post(ORDERS, json=payload), day)
    assert client.post(ORDERS, json={**payload, "allow_closed_day": True}).status_code == 422
    created = client.post(ORDERS, json={**payload, **override})
    assert created.status_code == 201
    key = str(created.json()["id"])
    url = f"{ORDERS}/{key}"
    assert_closed(client.put(url, json={**payload, "order_time": "2026-10-09"}), day)
    assert_closed(client.post(url + "/pay", json=payment), day)
    assert client.post(url + "/pay", json={**payment, **override}).status_code == 200
    edit = {**payload, "order_time": next_day, **override}
    failed = client.put(url, json={**edit, "items": [{**line, "menu_item_id": 99999}]})
    assert failed.status_code == 404
    assert client.put(url, json=edit).status_code == 200
    assert_closed(client.post(url + "/void"), next_day)
    assert_closed(client.delete(url), next_day)
    assert client.delete(url, params=override).status_code == 200

    with sqlite3.connect(get_db_path()) as db:
        audit = db.execute(
            "SELECT entity_type, business_day, entity_id, reason FROM closed_day_overrides ORDER BY id"
        ).fetchall()
        assert audit == [
            ("SALE_ORDER_CREATE", day, key, "Sửa đơn"),
            ("SALE_ORDER_PAY", day, key, "Sửa đơn"),
            ("SALE_ORDER_UPDATE", day, key, "Sửa đơn"),
            ("SALE_ORDER_UPDATE", next_day, key, "Sửa đơn"),
            ("SALE_ORDER_VOID", next_day, key, "Sửa đơn"),
        ]


def test_closed_destination_and_payment_days_are_checked_independently(sale):
    client, line, payment = sale
    payload = {"items": [line], "order_time": "2026-10-06"}
    order = client.post(ORDERS, json=payload).json()
    url = f"{ORDERS}/{order['id']}"
    paid_day = "2026-10-08"
    close_days("2026-10-07", paid_day)
    move = {**payload, "order_time": "2026-10-07"}
    assert_closed(client.put(url, json=move), "2026-10-07")
    assert_closed(client.put(url, json={**payload, **payment, "settlement_target": "PAID"}), paid_day)
    assert_closed(client.post(url + "/pay", json=payment), paid_day)
    override = {"allow_closed_day": True, "closed_day_reason": "Thu tiền"}
    assert client.post(url + "/pay", json={**payment, **override}).status_code == 200
    business_time.datetime.instant = datetime(2026, 10, 20, tzinfo=timezone.utc)
    assert_closed(client.put(url, json=payload), paid_day)
    assert_closed(client.post(url + "/void"), paid_day)
    assert client.put(url, json={**payload, **override}).status_code == 200
    assert client.post(url + "/void", params=override).status_code == 200
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute(
            "SELECT business_day, entity_type FROM closed_day_overrides ORDER BY id"
        ).fetchall() == [
            (paid_day, "SALE_ORDER_PAY"), (paid_day, "SALE_ORDER_UPDATE"),
            (paid_day, "SALE_ORDER_VOID"),
        ]


def test_legacy_paid_order_without_payment_fields_uses_original_order_time(sale):
    client, line, payment = sale
    order = client.post(ORDERS, json={"items": [line]}).json()
    url = f"{ORDERS}/{order['id']}"
    paid = client.post(url + "/pay", json=payment).json()
    with sqlite3.connect(get_db_path()) as db:
        db.execute("UPDATE sales_orders SET paid_at = NULL, actual_received_amount = NULL")
    business_time.datetime.instant = datetime(2026, 10, 20, tzinfo=timezone.utc)
    edited = client.put(url, json={
        "items": [{**line, "quantity": 2}], "order_time": "2026-10-09T09:00",
    }).json()
    assert edited["actual_received_amount"] == 300_000
    assert edited["paid_at"] == paid["order_time"]
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute(
            "SELECT amount, transaction_time FROM fund_transactions WHERE is_void = 0"
        ).fetchall() == [(300_000, paid["order_time"])]


def test_zero_value_payment_cannot_be_reused_for_positive_total(sale):
    client, line, payment = sale
    with sqlite3.connect(get_db_path()) as db:
        db.execute("UPDATE menu_items SET base_price = 0")
    order = client.post(ORDERS, json={"items": [line]}).json()
    url = f"{ORDERS}/{order['id']}"
    assert client.post(url + "/pay", json=payment).status_code == 200
    edit = {"items": [line], "surcharges": [{"name": "Phụ thu", "amount": 10_000}]}
    assert client.put(url, json={**edit, "actual_received_amount": 0}).status_code == 422
    assert client.put(url, json=edit).json()["actual_received_amount"] == 10_000
    receipt, = client.get(f"/api/reports/payments/SALE/{order['id']}").json()
    assert receipt["source_component"] == "SALE_PAYMENT"


def test_duplicate_order_code_is_not_reported_as_an_occupied_table(sale, monkeypatch):
    client, line, _ = sale
    area = client.post("/api/pos/areas", json={"name": "Sân"}).json()
    table = client.post("/api/pos/tables", json={"area_id": area["id"], "name": "Bàn 1"}).json()
    first = client.post(ORDERS, json={"items": [line]}).json()
    monkeypatch.setattr(sales, "next_order_code", lambda db: first["order_code"])
    with pytest.raises(sqlite3.IntegrityError, match="sales_orders.order_code"):
        sales.create_order(sales.SaleOrderInput(table_id=table["id"], items=[line]))


def test_stock_and_stocktake_use_vietnam_time_across_local_midnight(sale):
    client, line, _ = sale
    # The fixture's server clock reads Oct 7, 17:30 UTC or Oct 8, 00:30 in Vietnam.
    created = client.post(ORDERS, json={"items": [line]}).json()
    assert created["order_time"] == "2026-10-08T00:30:00.000000"
    stock = "/api/inventory/stock"
    before = client.get(stock, params={"as_of": "2026-10-07T17:29:59Z"}).json()[0]
    now = client.get(stock).json()[0]
    assert before["stock_quantity"] == 10
    assert now["stock_quantity"] == 9.5
    assert now["stock_revision"] > before["stock_revision"]
    assert client.get(stock, params={"as_of": "2026-10-07T17:30:00Z"}).json()[0] == now

    counted = client.post("/api/inventory/adjustments/batch", json={
        "client_sync_id": "midnight-sale",
        "items": [{
            "item_id": now["item_id"], "expected_revision": now["stock_revision"],
            "expected_quantity": 9.5, "actual_quantity": 9.5,
        }],
    })
    assert counted.status_code == 201, counted.text
    assert counted.json()["adjustment_time"] == created["order_time"]
    business_time.datetime.instant = datetime(2026, 10, 7, 17, 31, tzinfo=timezone.utc)
    assert client.post(f"{ORDERS}/{created['id']}/void").status_code == 200
    assert client.get(stock).json()[0]["stock_quantity"] == 10


def test_historical_edit_only_changes_consumption_on_affected_order_days(sale):
    client, line, payment = sale
    original, moved, today = "2026-10-06", "2026-10-07", "2026-10-08"
    order = client.post(ORDERS, json={"items": [line], "order_time": original + "T15:00"}).json()
    url = f"{ORDERS}/{order['id']}"
    assert client.post(url + "/pay", json=payment).status_code == 200

    def snapshot(day):
        stock = client.get("/api/inventory/stock", params={"as_of": day}).json()[0]
        consumption = client.get(
            "/api/inventory/consumption", params={"from": day, "to": day},
        ).json()["items"][0]
        return (
            stock["stock_quantity"], consumption["consumed_quantity"],
            consumption["sale_line_count"], stock["stock_revision"],
        )

    before = snapshot(original)
    assert before[:2] == (9.5, 0.5)
    assert client.put(url, json={"items": [line], "note": "Chỉ sửa ghi chú"}).status_code == 200
    assert snapshot(original) == before
    assert snapshot(today)[:2] == (9.5, 0)

    edit = {"items": [{**line, "quantity": 2}]}
    assert client.put(url, json=edit).status_code == 200
    assert snapshot(original)[:3] == (9, 1, 1)
    assert snapshot(today)[:2] == (9, 0)
    assert client.put(url, json={**edit, "order_time": moved + "T09:00"}).status_code == 200
    assert snapshot(original)[:3] == (10, 0, 0)
    assert snapshot(moved)[:3] == (9, 1, 1)
    assert snapshot(today)[:2] == (9, 0)
    assert client.post(url + "/void").status_code == 200
    assert snapshot(today)[:2] == (10, -1)


def test_retries_never_reprice_paid_lines_or_replace_the_voucher(sale):
    client, line, payment = sale
    order = client.post(ORDERS, json={"items": [line]}).json()
    url = f"{ORDERS}/{order['id']}"
    paid = client.post(url + "/pay", json=payment).json()
    with sqlite3.connect(get_db_path()) as db:
        db.execute("UPDATE menu_items SET base_price = 200000")

    identified = {**line, "id": order["items"][0]["id"], "note": "Ít cay"}
    for _ in range(2):
        saved = client.put(url, json={"items": [identified]})
        assert saved.status_code == 200
        assert saved.json()["items"][0]["id"] == identified["id"]
        assert saved.json()["total_amount"] == saved.json()["actual_received_amount"] == 150_000
        assert saved.json()["payment_reference_code"] == paid["payment_reference_code"]
    assert client.put(url, json={"items": [identified, identified]}).status_code == 409

    # A quantity change replaces the line. A retry without a version still has its old ID.
    edit = {"items": [{**identified, "quantity": 2}]}
    updated = client.put(url, json=edit).json()
    assert updated["total_amount"] == 300_000
    assert client.put(url, json=edit).status_code == 409
    current = client.get(url).json()
    for key in ("items", "version", "total_amount", "actual_received_amount", "payment_reference_code"):
        assert current[key] == updated[key]
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute(
            "SELECT amount, is_void FROM fund_transactions ORDER BY id"
        ).fetchall() == [(150_000, 1), (300_000, 0)]
        assert db.execute("SELECT current_balance FROM fund_accounts").fetchone()[0] == 300_000


def test_half_dong_sale_rounds_up(sale):
    client, line, _ = sale
    with sqlite3.connect(get_db_path()) as db:
        db.execute("UPDATE menu_items SET base_price = 10001")
    order = client.post(ORDERS, json={"items": [{**line, "quantity": 0.5}]}).json()
    assert order["items"][0]["line_total"] == order["total_amount"] == 5001


def test_voided_sales_do_not_count_even_when_reversed_on_a_later_day(sale):
    client, line, _ = sale
    order = client.post(ORDERS, json={"items": [line], "order_time": "2026-10-06T10:00"}).json()
    params = {"from": "2026-10-06", "to": "2026-10-08", "search": "MUC"}

    def summary():
        return client.get("/api/inventory/consumption", params=params).json()["items"][0]

    assert summary()["sale_line_count"] == 1
    assert client.post(f"{ORDERS}/{order['id']}/void").status_code == 200
    assert summary()["consumed_quantity"] == 0
    assert summary()["sale_line_count"] == 0
    assert summary()["last_sale_time"] is None
    with sqlite3.connect(get_db_path()) as db:
        # Imported movements can exist independently of a sales order.
        db.execute("UPDATE inventory_movements SET source_id = 'import' WHERE source_type LIKE 'SALE%'")
    assert summary()["sale_line_count"] == 0
    assert summary()["last_sale_time"] is None
    params["search"] = "%"
    assert client.get("/api/inventory/consumption", params=params).json()["items"] == []


def test_surcharge_presets_normalize_names_and_reject_duplicates(sale):
    client, _, _ = sale
    url = "/api/sales/surcharges"
    created = client.post(url, json={"name": "  Đa\u0301  ", "amount": 1000})
    assert created.status_code == 201 and created.json()["name"] == "Đá"
    assert client.post(url, json={"name": "Đá", "amount": 2000}).status_code == 409
    assert client.post(url, json={"name": "Quá lớn", "amount": 2**63}).status_code == 422


def test_reopen_legacy_closed_day_to_pay_stuck_table_then_close_again(sale):
    client, line, payment = sale
    day = "2026-10-07"
    area = client.post("/api/pos/areas", json={"name": "Sân"}).json()
    table = client.post("/api/pos/tables", json={"area_id": area["id"], "name": "Bàn 7"}).json()
    order = client.post(ORDERS, json={
        "order_type": "DINE_IN", "table_id": table["id"],
        "order_time": day + "T22:50", "items": [line],
    }).json()
    url = f"{ORDERS}/{order['id']}"
    close_days(day)
    assert_closed(client.post(url + "/pay", json=payment), day)
    closing = "/api/reports/closing"
    locked = client.get(closing, params={"day": day}).json()
    assert locked["is_closed"] and locked["open_orders"][0]["table_name"] == "Bàn 7"
    saved = locked["history"][0]["id"]
    assert client.post(closing + "/reopen", json={
        "day": day, "reconciliation_id": saved, "reason": "Thanh toán bàn 7",
    }).status_code == 201
    assert client.post(url + "/pay", json=payment).json()["paid_at"].startswith("2026-10-08")
    opened = client.get(closing, params={"day": day}).json()
    assert not opened["is_closed"] and not opened["open_orders"]
    counts = {a["id"]: a["closing"] for a in opened["accounts"]}
    assert client.post(closing, json=dict(day=day, token=opened["token"], counts=counts)).status_code == 201
    assert_closed(client.post(url + "/void"), day)
    latest = client.get(closing, params={"day": day}).json()
    assert latest["is_closed"] and len(latest["history"]) == 2
    assert latest["history"][1]["snapshot"] == {}


@pytest.mark.parametrize("via_edit", [False, True], ids=["pay", "update"])
@pytest.mark.parametrize("debt", [False, True], ids=["direct", "debt"])
def test_sale_receipt_tracks_debt_through_edits_and_reopening(sale, via_edit, debt):
    client, line, payment = sale
    customer = client.post("/api/pos/customers", json={"name": "Khách quen"}).json()
    body = {"items": [line], "customer_id": customer["id"]}
    order = client.post(ORDERS, json=body).json()
    url = f"{ORDERS}/{order['id']}"
    linked = f"/api/reports/payments/SALE/{order['id']}"
    if debt:
        result = client.post(url + "/pay", json={"payment_method": "DEBT"})
        assert result.json()["settlement_status"] == "DEBT"
        assert client.get(linked).json() == []

    if via_edit:
        paid = client.put(url, json={**body, **payment, "settlement_target": "PAID"})
    else:
        paid = client.post(url + "/pay", json=payment)
    assert paid.status_code == 200, paid.text
    component = "DEBT_COLLECTION" if debt else "SALE_PAYMENT"
    original, = client.get(linked).json()
    assert original["source_component"] == component
    assert original["code"] == paid.json()["payment_reference_code"]

    assert client.put(url, json={**body, "note": "Đã thu"}).status_code == 200
    assert client.get(linked).json() == [original]
    changed = client.put(url, json={**body, "actual_received_amount": 145_000}).json()
    replacement, = client.get(linked).json()
    assert replacement["id"] != original["id"]
    assert (replacement["source_component"], replacement["income"]) == (component, 145_000)

    reopened = client.put(url, json={
        **body, "settlement_target": "OPEN", "allow_reopen_paid": True,
        "expected_version": changed["version"],
    })
    assert reopened.json()["status"] == "OPEN"
    assert client.get(linked).json() == []
    assert client.post(url + "/pay", json=payment).status_code == 200
    direct, = client.get(linked).json()
    assert direct["source_component"] == "SALE_PAYMENT"
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute(
            "SELECT source_component, is_void FROM fund_transactions ORDER BY id"
        ).fetchall() == [(component, 1), (component, 1), ("SALE_PAYMENT", 0)]
        assert db.execute("SELECT current_balance FROM fund_accounts").fetchone()[0] == 150_000


def test_edit_legacy_sale_receipt_preserves_null_component(sale):
    client, line, payment = sale
    order = client.post(ORDERS, json={"items": [line], "order_time": "2026-10-07T23:20"}).json()
    url = f"{ORDERS}/{order['id']}"
    assert client.post(url + "/pay", json=payment).status_code == 200
    with sqlite3.connect(get_db_path()) as db:
        db.execute("UPDATE fund_transactions SET source_component=NULL WHERE source_type='SALE'")
    assert client.put(url, json={"items": [{**line, "quantity": 2}]}).status_code == 200
    receipt, = client.get(f"/api/reports/payments/SALE/{order['id']}").json()
    assert receipt["source_component"] is None
    assert (receipt["kind"], receipt["income"]) == ("Thu nợ bán hàng", 300_000)


@pytest.mark.parametrize("debt,overnight", [(False, True), (True, False), (True, True)])
def test_closing_counts_only_recorded_sale_debts_across_midnight(sale, debt, overnight):
    client, line, payment = sale
    # Vietnam time: open at 23:20, then collect at 23:55 or 00:15.
    business_time.datetime.instant = datetime(2026, 10, 23, 16, 20, tzinfo=timezone.utc)
    order = client.post(ORDERS, json={"items": [{**line, "quantity": 2}]}).json()
    url = f"{ORDERS}/{order['id']}/pay"
    if debt:
        customer = client.post("/api/pos/customers", json={"name": "Khách ghi nợ"}).json()
        assert client.post(url, json={"payment_method": "DEBT", "customer_id": customer["id"]}).status_code == 200
    hour, minute = (17, 15) if overnight else (16, 55)
    business_time.datetime.instant = datetime(2026, 10, 23, hour, minute, tzinfo=timezone.utc)
    assert client.post(url, json=payment).status_code == 200
    day = "2026-10-24" if overnight else "2026-10-23"
    receipt, = client.get(f"/api/reports/payments/SALE/{order['id']}").json()
    assert receipt["day"] == day
    assert receipt["kind"] == ("Thu nợ bán hàng" if debt else "Bán hàng")
    closing = "/api/reports/closing"
    totals = client.get(closing, params={"day": day}).json()["totals"]
    assert totals["old_debt"] == (300_000 if debt else 0)
    assert totals["income"] == totals["cash_sales"] == totals["closing"] == 300_000
    assert totals["revenue"] == (0 if overnight else 300_000)
    if overnight:
        previous = client.get(closing, params={"day": "2026-10-23"}).json()["totals"]
        assert previous["revenue"] == 300_000 and previous["income"] == 0


def create_debt(client, line):
    customer = client.post("/api/pos/customers", json={"name": "Khách trả dần"}).json()
    body = {"items": [{**line, "quantity": 2}], "customer_id": customer["id"]}
    order = client.post(ORDERS, json=body).json()
    url = f"{ORDERS}/{order['id']}"
    debt = client.post(url + "/pay", json={"payment_method": "DEBT"}).json()
    assert debt["debt_remaining"] == 300_000 and debt["payments"] == []
    return url, body, debt


@pytest.mark.parametrize("action", ["void", "reopen", "reopen_partial"])
def test_collect_by_installment_and_reverse_every_receipt(sale, action):
    client, line, payment = sale
    url, body, debt = create_debt(client, line)
    with sqlite3.connect(get_db_path()) as db:
        db.execute("INSERT INTO fund_accounts(name,type,current_balance) VALUES ('Bank','BANK',7000)")
    first = {**payment, "actual_received_amount": 100_000, "expected_version": debt["version"]}
    partial = client.post(url + "/pay", json=first).json()
    assert partial["settlement_status"] == "DEBT" and partial["paid_at"] is None
    assert (partial["actual_received_amount"], partial["debt_remaining"]) == (100_000, 200_000)
    assert partial["received_difference"] is None
    assert client.post(url + "/pay", json=first).status_code == 409
    assert client.post(url + "/pay", json={**payment, "actual_received_amount": 250_000}).status_code == 422
    assert client.get(ORDERS, params={"status": "DEBT"}).json() == [partial]
    totals = client.get("/api/reports/closing", params={"day": partial["business_day"]}).json()["totals"]
    assert (totals["debt"], totals["collected"], totals["old_debt"], totals["difference"]) == (
        200_000, 100_000, 100_000, 0,
    )
    edited = client.put(url, json={**body, "note": "Khách hẹn trả sau"}).json()
    assert edited["payments"] == partial["payments"] and edited["debt_remaining"] == 200_000
    second = {"fund_account_id": 2, "expected_version": edited["version"]}
    if action == "reopen_partial":
        second["actual_received_amount"] = 50_000
    elif action == "void":
        second["actual_received_amount"] = 200_000
    result = client.post(url + "/pay", json=second).json()
    if action != "reopen_partial":
        assert result["settlement_status"] == "PAID" and result["paid_at"]
        assert result["debt_remaining"] == 0 and result["actual_received_amount"] == 300_000
        assert client.get(ORDERS, params={"status": "DEBT"}).json() == []
        assert client.put(url, json={**body, "actual_received_amount": 250_000}).status_code == 422
    else:
        assert result["debt_remaining"] == 150_000 and result["paid_at"] is None
    amounts = [100_000, second.get("actual_received_amount", 200_000)]
    for fund_id in (1, 2):
        match, = client.get(ORDERS, params={"fund_account_id": fund_id}).json()
        assert match["id"] == result["id"]
    day = result["business_day"]
    report = client.get("/api/reports/rows", params={"view": "orders", "start": day, "end": day}).json()
    row, = report["items"]
    assert row["method"] == ("Ghi nợ" if result["debt_remaining"] else "Nhiều quỹ")
    assert [p["amount"] for p in result["payments"]] == amounts
    assert all(p["source_component"] == "DEBT_COLLECTION" for p in result["payments"])
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute("SELECT current_balance FROM fund_accounts ORDER BY id").fetchall() == [
            (100_000,), (7_000 + amounts[1],)
        ]
    if action == "void":
        changed = client.post(url + "/void")
    else:
        changed = client.put(url, json={**body, "allow_reopen_paid": True,
                             "settlement_target": "OPEN", "expected_version": result["version"]})
    assert changed.status_code == 200 and changed.json()["payments"] == []
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute("SELECT is_void FROM fund_transactions").fetchall() == [(1,), (1,)]
        assert db.execute("SELECT current_balance FROM fund_accounts ORDER BY id").fetchall() == [(0,), (7000,)]


@pytest.mark.parametrize("versioned", [True, False])
def test_concurrent_collections_cannot_repeat_or_overpay(sale, versioned):
    client, line, payment = sale
    url, _, debt = create_debt(client, line)
    payment["actual_received_amount"] = 100_000 if versioned else 200_000
    if versioned:
        payment["expected_version"] = debt["version"]
    start = Barrier(2)

    def collect():
        start.wait(timeout=10)
        return client.post(url + "/pay", json=payment).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(collect) for _ in range(2)]
        assert sorted(f.result() for f in futures) == [200, 409 if versioned else 422]
    receipt, = client.get(url).json()["payments"]
    assert receipt["amount"] == payment["actual_received_amount"]


def test_reversals_check_intermediate_closed_days(sale):
    client, line, payment = sale
    url, body, _ = create_debt(client, line)
    for day in (9, 10, 11):
        business_time.datetime.instant = datetime(2026, 10, day, 5, tzinfo=timezone.utc)
        order = client.post(url + "/pay", json={**payment, "actual_received_amount": 100_000}).json()
    close_days("2026-10-10")
    assert_closed(client.post(url + "/void"), "2026-10-10")
    assert_closed(client.put(url, json={**body, "allow_reopen_paid": True,
                  "settlement_target": "OPEN", "expected_version": order["version"]}), "2026-10-10")
    assert client.get(url).json()["payments"] == order["payments"]


def test_shortfall_limit_only_applies_to_direct_payments(sale, cashier_client):
    client, line, payment = sale
    endpoint = "/api/settings/payments"
    key = "max_received_shortfall"
    assert client.get(endpoint).json() == {key: None}
    remote = cashier_client(app, client=("192.168.1.55", 50000))
    assert remote.put(endpoint, json={key: 0}).status_code == 403
    for invalid in (-1, 1.5, True):
        assert client.put(endpoint, json={key: invalid}).status_code == 422

    def create():
        order = client.post(ORDERS, json={"items": [line]}).json()
        return f"{ORDERS}/{order['id']}"

    under = client.post(create() + "/pay", json={**payment, "actual_received_amount": 1_000}).json()
    assert under["received_difference"] == -149_000 and under["debt_remaining"] == 0
    assert client.put(endpoint, json={key: 5000}).json() == {key: 5000}
    url = create()
    short = {**payment, "actual_received_amount": 144_999}
    denied = client.post(url + "/pay", json=short)
    assert denied.status_code == 422 and "ghi nợ" in denied.json()["detail"].lower()
    assert client.put(url, json={**short, "items": [line], "settlement_target": "PAID"}).status_code == 422
    assert client.get(url).json()["payments"] == []
    assert client.post(url + "/pay", json={**payment, "actual_received_amount": 145_000}).json()["received_difference"] == -5000
    assert client.put(endpoint, json={key: 0}).status_code == 200
    assert client.post(create() + "/pay", json={**payment, "actual_received_amount": 149_999}).status_code == 422
    over = client.post(create() + "/pay", json={**payment, "actual_received_amount": 155_000}).json()
    assert over["received_difference"] == 5000
    debt_url, body, _ = create_debt(client, line)
    partial = client.post(debt_url + "/pay", json={**payment, "actual_received_amount": 100_000}).json()
    assert partial["debt_remaining"] == 200_000
    paid = client.put(debt_url, json={**body, **payment, "settlement_target": "PAID"}).json()
    assert [p["amount"] for p in paid["payments"]] == [100_000, 200_000]
    assert client.put(endpoint, json={key: None}).json() == {key: None}


def test_order_revisions_store_before_after_and_report_business_day(sale, monkeypatch):
    import json

    client, line, _ = sale
    monkeypatch.setattr("backend.app.pos.print_text", lambda *_: (True, None))
    client.put("/api/pos/settings", json={"kitchen_printer_name": "Bếp", "cashier_printer_name": "Kiểm"})
    client.put("/api/settings/business-day", json={"business_day_cutoff": "04:00"})
    extra = {"name": "Sốt", "amount": 5000}
    original = {**line, "quantity": 5, "note": "Ít cay", "surcharges": [extra]}
    order = client.post(ORDERS, json={"items": [{**line, "quantity": 6}]}).json()
    url = f"{ORDERS}/{order['id']}"
    assert client.put(url, json={"items": [original]}).status_code == 200
    assert client.post("/api/pos/orders/1/send-kitchen").json()["print_status"] == "PRINTED"
    assert client.put(url, json={"items": [line]}).status_code == 200
    assert client.post(url + "/void", params={"reason": "Khách về"}).status_code == 200
    with sqlite3.connect(get_db_path()) as db:
        snapshots = [json.loads(row[0]) for row in db.execute(
            "SELECT snapshot_json FROM sales_order_revisions ORDER BY id"
        )]
        assert [s["after_kitchen"] for s in snapshots] == [False, True, True]
        assert snapshots[1]["items_before"] == [{
            "menu_item_id": line["menu_item_id"], "menu_item_option_id": None,
            "name": "Mực hấp", "option": None, "quantity": 5,
            "note": "Ít cay", "unit_price": 150_000, "surcharges": [extra],
        }]
        assert snapshots[1]["items_after"] == snapshots[2]["items_before"]
        assert snapshots[2]["items_after"] == []
        db.execute("""INSERT INTO sales_order_revisions(sales_order_id,action,snapshot_json,created_at)
                      VALUES (1,'UPDATE','{}','2026-10-05 23:00:00')""")
    client.put("/api/settings/business-day", json={"business_day_cutoff": "00:00"})
    history = client.get("/api/reports/orders/1/revisions").json()
    assert len(history) == 4 and history[-1]["changes"] == []
    assert history[1]["created_at"].startswith("2026-10-08T00:30")
    report = "/api/reports/kitchen-reductions"
    changes = client.get(report, params={"start": "2026-10-07", "end": "2026-10-07"}).json()
    assert [(e["action"], e["changes"][0]["before"], e["changes"][0]["after"]) for e in changes] == [
        ("DELETE", 1, 0), ("UPDATE", 5, 1),
    ]
    assert client.get(report, params={"start": "2026-10-08", "end": "2026-10-08"}).json() == []
    assert client.get(report, params={"start": "2026-10-09", "end": "2026-10-08"}).status_code == 422


@pytest.mark.parametrize("method", ["POST", "DELETE"])
@pytest.mark.parametrize("partial", [False, True], ids=["pos-paid", "debt-collected"])
def test_manager_cannot_void_an_order_changed_after_confirmation_opened(sale, method, partial):
    client, line, payment = sale
    if partial:
        url, _, seen = create_debt(client, line)
        payment = {**payment, "actual_received_amount": 100_000}
    else:
        seen = client.post(ORDERS, json={"items": [{**line, "quantity": 2}]}).json()
        url = f"{ORDERS}/{seen['id']}"
        assert seen["version"] == 0

    # The cashier takes payment while the manager is reading the confirmation.
    paid = client.post(url + "/pay", json={**payment, "expected_version": seen["version"]},
                       headers={"X-OC11-Channel": "POS"}).json()
    amount = 100_000 if partial else 300_000
    assert (paid["actual_received_amount"], paid["debt_remaining"]) == (amount, 300_000 - amount)

    def void(version):
        return client.request(method, url + ("/void" if method == "POST" else ""),
                              params={"expected_version": version}, headers={"X-OC11-Channel": "MANAGER"})

    def ledger():
        with sqlite3.connect(get_db_path()) as db:
            return db.execute("""
                SELECT (SELECT current_balance FROM fund_accounts WHERE id=1),
                       (SELECT SUM(quantity_delta) FROM inventory_movements),
                       (SELECT COUNT(*) FROM fund_transactions WHERE is_void=0),
                       (SELECT COUNT(*) FROM sales_order_revisions),
                       (SELECT COUNT(*) FROM audit_log WHERE action='ORDER_VOID')
            """).fetchone()

    before = client.get(url).json()
    rejected = void(seen["version"])
    assert rejected.status_code == 409 and "Đơn đã thay đổi" in rejected.json()["detail"]
    assert client.get(url).json() == before
    assert ledger() == (amount, 9, 1, 0, 0)

    # Only a new confirmation for the current order may reverse the payment.
    assert void(paid["version"]).json()["status"] == "VOID"
    assert void(paid["version"]).status_code == 409
    assert ledger() == (0, 10, 0, 1, 1)


def test_only_one_of_concurrent_payment_and_manager_void_can_commit(sale):
    client, line, payment = sale
    order = client.post(ORDERS, json={"items": [line]}).json()
    url = f"{ORDERS}/{order['id']}"
    version = {"expected_version": order["version"]}
    start = Barrier(2)

    def submit(action, **kwargs):
        start.wait(timeout=10)
        return client.post(url + action, **kwargs)

    with ThreadPoolExecutor(max_workers=2) as pool:
        pay = pool.submit(submit, "/pay", json={**payment, **version})
        void = pool.submit(submit, "/void", params=version)
        statuses = (pay.result().status_code, void.result().status_code)
    assert sorted(statuses) == [200, 409]

    paid = statuses[0] == 200
    final = client.get(url).json()
    assert final["status"] == ("PAID" if paid else "VOID")
    assert final["version"] == order["version"] + 1
    with sqlite3.connect(get_db_path()) as db:
        assert db.execute("SELECT current_balance FROM fund_accounts").fetchone()[0] == (150_000 if paid else 0)
        assert db.execute("SELECT SUM(quantity_delta) FROM inventory_movements").fetchone()[0] == (9.5 if paid else 10)
        assert db.execute("SELECT action FROM audit_log").fetchall() == [("SALE_PAYMENT" if paid else "ORDER_VOID",)]
