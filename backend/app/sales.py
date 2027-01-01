import hashlib
import json
import sqlite3
from collections import defaultdict, deque
from datetime import date
from decimal import ROUND_HALF_UP, Decimal
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, status
from fastapi.responses import Response
from pydantic import BaseModel, Field

from . import receipt_image
from .api_access import is_cashier
from .audit import record
from .backup import request_backup
from .cloud_sync import enqueue_catalog_row, enqueue_sale_order, notify_cloud_sync
from .settings import load_settings
from .business_time import business_day, edited_day, vietnam_now, vietnam_time
from .consumption import MissingRecipe, record_sale_consumption
from .daily_close import ensure_business_day_open
from .database import connect
from .numeric_inputs import PositiveQuantity
from .einvoice_policy import InvoiceBuyer, create_draft, ensure_einvoice_enabled, log_event
from .fund_transactions import next_reference_code
from .menu import (
    calculate_menu_ingredients,
    calculate_menu_option,
)

router = APIRouter(prefix="/api/sales", tags=["sales"])


class SaleSurchargeInput(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    amount: int = Field(gt=0, le=2**63 - 1)


class SaleOrderItemInput(BaseModel):
    id: int | None = None
    menu_item_id: int
    menu_item_option_id: int | None = None
    quantity: PositiveQuantity
    note: str | None = Field(default=None, max_length=300)
    surcharges: list[SaleSurchargeInput] = Field(default_factory=list)


class SaleOrderInput(BaseModel):
    allow_reopen_paid: bool = False
    expected_version: int | None = Field(default=None, ge=0)
    allow_closed_day: bool = False
    closed_day_reason: str | None = None
    order_time: str | None = None
    order_type: Literal["DINE_IN", "TAKEAWAY"] | None = None
    table_id: int | None = None
    guest_count: int | None = Field(default=None, ge=0)
    customer_id: int | None = None
    note: str | None = Field(default=None, max_length=500)
    items: list[SaleOrderItemInput] = Field(min_length=1)
    surcharges: list[SaleSurchargeInput] = Field(default_factory=list)
    discount_amount: int | None = Field(default=None, ge=0, le=2**63 - 1)
    discount_reason: str | None = Field(default=None, max_length=200)
    payment_status: Literal["PAID", "DEBT"] | None = None
    # Canonical tri-state choice. The legacy payment_status=DEBT still means OPEN
    # for old installed clients; do not silently close their active tables.
    settlement_target: Literal["OPEN", "DEBT", "PAID"] | None = None
    fund_account_id: int | None = None
    actual_received_amount: int | None = Field(default=None, ge=0, le=2**63 - 1)


class SaleCheckoutInput(BaseModel, extra="forbid"):
    """One submission of a new sale from Web management."""
    client_sync_id: UUID
    settlement: Literal["OPEN", "DEBT", "CASH", "BANK"]
    expected_total_amount: int = Field(ge=0, le=2**63 - 1)
    order_time: str = Field(min_length=1)
    customer_id: int | None = None
    items: list[SaleOrderItemInput] = Field(min_length=1)
    surcharges: list[SaleSurchargeInput] = Field(default_factory=list)
    discount_amount: int | None = Field(default=None, ge=0, le=2**63 - 1)
    discount_reason: str | None = Field(default=None, max_length=200)
    fund_account_id: int | None = None
    actual_received_amount: int | None = Field(default=None, ge=0, le=2**63 - 1)


class SaleDiscountInput(BaseModel):
    expected_version: int | None = Field(default=None, ge=0)
    discount_amount: int = Field(ge=0, le=2**63 - 1)
    discount_reason: str | None = Field(default=None, max_length=200)


class SalePaymentInput(BaseModel):
    expected_version: int | None = Field(default=None, ge=0)
    allow_closed_day: bool = False
    closed_day_reason: str | None = None
    fund_account_id: int | None = None
    actual_received_amount: int | None = Field(default=None, ge=0, le=2**63 - 1)
    payment_method: Literal["CASH", "BANK", "DEBT"] | None = None
    expected_total_amount: int | None = Field(default=None, ge=0, le=2**63 - 1)
    customer_id: int | None = None
    request_einvoice: bool = False
    invoice_buyer: InvoiceBuyer | None = None
    invoice_request_id: str | None = Field(default=None, min_length=12, max_length=80)


class SaleSurchargeOutput(BaseModel):
    id: int
    name: str
    amount: int


class SaleOrderItemOutput(BaseModel):
    id: int
    menu_item_id: int | None
    menu_item_option_id: int | None
    item_name_snapshot: str
    option_name_snapshot: str | None
    unit_name_snapshot: str
    quantity: float
    unit_price: int
    line_total: int
    surcharge_total: int
    total_with_surcharges: int
    unit_cost_snapshot: float | None
    cost_total_snapshot: float | None
    note: str | None
    print_to_kitchen: bool
    surcharges: list[SaleSurchargeOutput] = Field(default_factory=list)


class SaleReceipt(BaseModel):
    id: int
    transaction_time: str
    business_day: str
    fund_account_id: int
    fund_account_name: str | None
    amount: int
    reference_code: str | None
    source_component: str | None


class SaleOrderOutput(BaseModel):
    version: int
    receipt_image_saved: bool | None = None
    id: int
    order_code: str
    order_time: str
    business_day: str
    status: str
    order_type: str
    table_id: int | None
    table_name: str | None
    area_id: int | None
    area_name: str | None
    guest_count: int
    kitchen_sent_at: str | None
    customer_id: int | None
    customer_name: str | None
    fund_account_id: int | None
    fund_account_name: str | None
    fund_account_type: Literal["CASH", "BANK"] | None
    settlement_status: Literal["DEBT", "PAID"]
    einvoice_requested: bool
    subtotal_amount: int = 0
    discount_amount: int = 0
    discount_reason: str | None = None
    total_amount: int
    surcharge_total: int
    actual_received_amount: int | None
    debt_remaining: int
    received_difference: int | None
    payments: list[SaleReceipt]
    payment_reference_code: str | None
    paid_at: str | None
    note: str | None
    void_reason: str | None
    voided_at: str | None
    created_at: str
    updated_at: str | None
    stock_deducted: bool
    has_einvoice: bool
    einvoice_sent: bool
    einvoice_issued_at: str | None
    can_edit: bool
    can_delete: bool
    items: list[SaleOrderItemOutput] = Field(default_factory=list)
    surcharges: list[SaleSurchargeOutput] = Field(default_factory=list)


def clean_text(value: str | None) -> str | None:
    if value is None:
        return None
    value = value.strip()
    return value or None


def normalize_datetime(value: str | None) -> str:
    if value is None or not value.strip():
        return vietnam_now()
    try:
        return vietnam_time(value.strip()).isoformat(timespec="microseconds")
    except (ValueError, OverflowError) as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Thời gian bán không hợp lệ.",
        ) from exc


def next_order_code(connection: sqlite3.Connection) -> str:
    row = connection.execute(
        "SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM sales_orders"
    ).fetchone()
    return f"BH{int(row['next_id']):06d}"


def next_receipt_reference(connection: sqlite3.Connection, transaction_time: str) -> str:
    return next_reference_code(connection, "IN", transaction_time)


def active_receipts(connection: sqlite3.Connection, order_ids: list[int]) -> dict[int, list[SaleReceipt]]:
    receipts = defaultdict(list)
    for row in connection.execute(
        """SELECT t.source_id, t.id, t.transaction_time, t.business_day, t.amount,
                  t.fund_account_id, f.name AS fund_account_name, t.reference_code, t.source_component
           FROM fund_transactions t LEFT JOIN fund_accounts f ON t.fund_account_id=f.id
           WHERE t.source_type='SALE' AND t.direction='IN' AND t.is_void=0
             AND t.source_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
           ORDER BY t.source_id, t.id""",
        (json.dumps(order_ids),),
    ):
        receipts[int(row["source_id"])].append(SaleReceipt(**dict(row)))
    return receipts


def stored_payment_days(order: sqlite3.Row, receipts: list[SaleReceipt]) -> list[str]:
    if receipts:
        return [receipt.business_day for receipt in receipts]
    if order["status"] != "PAID" or order["settlement_status"] != "PAID":
        return []
    # Zero-value settlements do not create a cash receipt.
    return [business_day(order["paid_at"]).isoformat() if order["paid_at"] else order["business_day"]]


def ensure_sale_days_open(
    connection: sqlite3.Connection,
    order_id: int,
    action: str,
    *days: str | None,
    allow_closed_day: bool,
    closed_day_reason: str | None,
) -> None:
    # A sale and its payment can affect the same day. Audit each day once.
    for day in dict.fromkeys(d for d in days if d):
        ensure_business_day_open(
            connection, day,
            allow_closed_day=allow_closed_day,
            override_reason=closed_day_reason,
            entity_type=f"SALE_ORDER_{action}",
            entity_id=str(order_id),
        )


def check_order_version(order: sqlite3.Row, expected: int | None) -> None:
    if expected is not None and order["version"] != expected:
        raise HTTPException(409, "Đơn đã thay đổi. Vui lòng mở lại đơn để kiểm tra.")


def ensure_table_for_order(
    connection: sqlite3.Connection,
    *,
    order_type: str,
    table_id: int | None,
    excluding_order_id: int | None = None,
    require_available: bool = True,
) -> int | None:
    if order_type == "TAKEAWAY":
        return None
    if table_id is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Đơn tại bàn cần chọn bàn.",
        )

    table = connection.execute(
        """
        SELECT rt.id
        FROM restaurant_tables AS rt
        JOIN restaurant_areas AS ra ON ra.id = rt.area_id
        WHERE rt.id = ?
          AND (? = 0 OR (rt.is_active = 1 AND ra.is_active = 1))
        """,
        (table_id, require_available),
    ).fetchone()
    if table is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy bàn đang hoạt động.",
        )

    if not require_available:
        # Editing a completed order must not be blocked by a newer live order
        # at its former table.
        return table_id

    params: list[object] = [table_id]
    exclude_sql = ""
    if excluding_order_id is not None:
        exclude_sql = " AND id <> ?"
        params.append(excluding_order_id)
    occupied = connection.execute(
        f"""
        SELECT order_code
        FROM sales_orders
        WHERE table_id = ?
          AND status = 'OPEN'
          {exclude_sql}
        LIMIT 1
        """,
        tuple(params),
    ).fetchone()
    if occupied is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Bàn đang có đơn {occupied['order_code']}.",
        )
    return table_id


def ensure_customer(
    connection: sqlite3.Connection,
    customer_id: int | None,
) -> None:
    if customer_id is None:
        return
    row = connection.execute(
        "SELECT id, is_active FROM customers WHERE id = ?",
        (customer_id,),
    ).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy khách hàng.",
        )
    if not bool(row["is_active"]):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Khách hàng đang ngừng sử dụng.",
        )


def build_line_snapshot(
    connection: sqlite3.Connection,
    line: SaleOrderItemInput,
) -> dict[str, object]:
    item = connection.execute(
        """
        SELECT
            mi.id,
            mi.name,
            mi.base_price,
            mi.is_active,
            mi.print_to_kitchen,
            u.name AS sale_unit_name
        FROM menu_items AS mi
        JOIN units AS u ON u.id = mi.sale_unit_id
        WHERE mi.id = ?
        """,
        (line.menu_item_id,),
    ).fetchone()
    if item is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy món bán.",
        )
    if not bool(item["is_active"]):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Món {item['name']} đang ngừng bán.",
        )

    active_option = connection.execute(
        """
        SELECT id
        FROM menu_item_options
        WHERE menu_item_id = ? AND is_active = 1
        LIMIT 1
        """,
        (line.menu_item_id,),
    ).fetchone()

    option_name: str | None = None
    unit_price = int(item["base_price"])
    unit_cost: float | None = None

    if line.menu_item_option_id is not None:
        option = connection.execute(
            """
            SELECT
                mio.id,
                mio.menu_item_id,
                mio.extra_price,
                mio.is_active,
                so.name AS service_option_name
            FROM menu_item_options AS mio
            JOIN service_options AS so ON so.id = mio.service_option_id
            WHERE mio.id = ?
            """,
            (line.menu_item_option_id,),
        ).fetchone()
        if option is None or int(option["menu_item_id"]) != line.menu_item_id:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Kiểu chế biến không thuộc món {item['name']}.",
            )
        if not bool(option["is_active"]):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Kiểu chế biến của món {item['name']} đang ngừng sử dụng.",
            )
        option_name = option["service_option_name"]
        unit_price += int(option["extra_price"])
        _, current_cost, complete = calculate_menu_option(
            connection,
            line.menu_item_option_id,
        )
        if complete and current_cost is not None:
            unit_cost = float(current_cost)
    else:
        if active_option is not None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Chọn kiểu chế biến cho món {item['name']}.",
            )
        ingredients, current_cost, complete = calculate_menu_ingredients(
            connection,
            line.menu_item_id,
        )
        if ingredients and complete:
            unit_cost = float(current_cost)

    return {
        "menu_item_id": line.menu_item_id,
        "menu_item_option_id": line.menu_item_option_id,
        "item_name_snapshot": item["name"],
        "option_name_snapshot": option_name,
        "unit_name_snapshot": item["sale_unit_name"],
        "print_to_kitchen": bool(item["print_to_kitchen"]),
        "unit_price": unit_price,
        "unit_cost_snapshot": unit_cost,
    }


def normalize_surcharge(surcharge: SaleSurchargeInput) -> tuple[str, int]:
    name = clean_text(surcharge.name)
    if name is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Tên phụ thu không được để trống.",
        )
    return name, int(surcharge.amount)


def insert_item_surcharges(
    connection: sqlite3.Connection,
    sales_order_item_id: int,
    surcharges: list[SaleSurchargeInput],
) -> int:
    total = 0
    for surcharge in surcharges:
        name, amount = normalize_surcharge(surcharge)
        connection.execute(
            """
            INSERT INTO sales_order_item_surcharges (
                sales_order_item_id,
                name,
                amount
            )
            VALUES (?, ?, ?)
            """,
            (sales_order_item_id, name, amount),
        )
        total += amount
    return total


def insert_order_surcharges(
    connection: sqlite3.Connection,
    order_id: int,
    surcharges: list[SaleSurchargeInput],
) -> int:
    total = 0
    for surcharge in surcharges:
        name, amount = normalize_surcharge(surcharge)
        connection.execute(
            """
            INSERT INTO sales_order_surcharges (
                sales_order_id,
                name,
                amount
            )
            VALUES (?, ?, ?)
            """,
            (order_id, name, amount),
        )
        total += amount
    return total


def insert_order_items(
    connection: sqlite3.Connection,
    order_id: int,
    items: list[SaleOrderItemInput],
    previous_items: list[sqlite3.Row] | None = None,
) -> int:
    # Reserve explicit IDs first so a preceding legacy line cannot consume them.
    requested_ids = {line.id for line in items if line.id is not None}
    previous = defaultdict(deque)
    for old in previous_items or ():
        line_id = old["id"] if old["id"] in requested_ids else None
        key = (line_id, old["menu_item_id"], old["menu_item_option_id"])
        previous[key].append(old)

    total = 0
    for line in items:
        # A changed dish or preparation always gets a fresh snapshot.
        matches = previous.get((line.id, line.menu_item_id, line.menu_item_option_id))
        previous_line = matches.popleft() if matches else None
        snapshot = previous_line or build_line_snapshot(connection, line)
        # Editing a different dish must not apply a newly added recipe to a
        # previously skipped line. Increased quantities require a fresh check.
        keep_skipped = bool(
            previous_line and previous_line["stock_skipped"] and line.quantity <= previous_line["quantity"]
        )

        line_total = int(
            (Decimal(str(line.quantity)) * snapshot["unit_price"]).to_integral_value(
                rounding=ROUND_HALF_UP
            )
        )
        unit_cost = snapshot["unit_cost_snapshot"]
        cost_total = unit_cost * line.quantity if unit_cost is not None else None
        cursor = connection.execute(
            """
            INSERT INTO sales_order_items (
                sales_order_id,
                menu_item_id,
                menu_item_option_id,
                item_name_snapshot,
                option_name_snapshot,
                unit_name_snapshot,
                quantity,
                unit_price,
                line_total,
                unit_cost_snapshot,
                cost_total_snapshot,
                stock_skipped,
                print_to_kitchen,
                note
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                order_id,
                snapshot["menu_item_id"],
                snapshot["menu_item_option_id"],
                snapshot["item_name_snapshot"],
                snapshot["option_name_snapshot"],
                snapshot["unit_name_snapshot"],
                line.quantity,
                snapshot["unit_price"],
                line_total,
                unit_cost,
                cost_total,
                keep_skipped,
                int(snapshot["print_to_kitchen"]),
                clean_text(line.note),
            ),
        )
        line_id = int(cursor.lastrowid)
        surcharge_total = insert_item_surcharges(
            connection,
            line_id,
            line.surcharges,
        )
        total += line_total + surcharge_total
    return total


ORDER_JOINS = """
FROM sales_orders AS so
LEFT JOIN customers AS c ON c.id = so.customer_id
LEFT JOIN fund_accounts AS fa ON fa.id = so.fund_account_id
LEFT JOIN restaurant_tables AS rt ON rt.id = so.table_id
LEFT JOIN restaurant_areas AS ra ON ra.id = rt.area_id
"""

ORDER_HEADERS = """
SELECT
    so.id,
    so.version,
    so.order_code,
    so.order_time,
    so.business_day,
    so.status,
    so.order_type,
    so.table_id,
    rt.name AS table_name,
    ra.id AS area_id,
    ra.name AS area_name,
    so.guest_count,
    so.kitchen_sent_at,
    so.customer_id,
    c.name AS customer_name,
    so.fund_account_id,
    so.settlement_status,
    fa.name AS fund_account_name,
    fa.type AS fund_account_type,
    so.total_amount,
    so.discount_amount,
    so.discount_reason,
    so.actual_received_amount,
    so.received_difference,
    so.payment_reference_code,
    so.paid_at,
    so.note,
    so.void_reason,
    so.voided_at,
    so.created_at,
    so.updated_at,
    so.stock_processed_at,
    CASE WHEN so.stock_processed_at IS NOT NULL THEN EXISTS (
        SELECT 1 FROM sales_order_items AS line
        WHERE line.sales_order_id = so.id AND line.stock_skipped = 0
    ) ELSE EXISTS (
        SELECT 1
        FROM inventory_movements AS im
        WHERE im.source_type = 'SALE'
          AND im.source_id = CAST(so.id AS TEXT)
    ) END AS stock_deducted,
    EXISTS (
        SELECT 1
        FROM electronic_invoices AS ei
        WHERE ei.sales_order_id = so.id
          AND ei.issued_at IS NOT NULL
          AND COALESCE(ei.environment, '') != 'DEMO'
    ) AS has_einvoice,
    EXISTS (
        SELECT 1
        FROM electronic_invoices AS ei
        WHERE ei.sales_order_id = so.id
          AND ei.status = 'DRAFT'
          AND COALESCE(ei.lookup_code, '') != ''
          AND COALESCE(ei.environment, '') != 'DEMO'
    ) AS einvoice_sent,
    EXISTS (
        SELECT 1 FROM electronic_invoices AS ei
        WHERE ei.sales_order_id = so.id AND ei.status = 'DRAFT'
    ) AS einvoice_requested,
    (
        SELECT MAX(ei.issued_at)
        FROM electronic_invoices AS ei
        WHERE ei.sales_order_id = so.id
          AND ei.issued_at IS NOT NULL
          AND COALESCE(ei.environment, '') != 'DEMO'
    ) AS einvoice_issued_at
""" + ORDER_JOINS


def select_order(
    connection: sqlite3.Connection,
    order_id: int,
) -> sqlite3.Row | None:
    return connection.execute(
        ORDER_HEADERS + " WHERE so.id = ?",
        (order_id,),
    ).fetchone()


def select_order_items(
    connection: sqlite3.Connection,
    order_id: int,
) -> list[sqlite3.Row]:
    return connection.execute(
        """
        SELECT
            id,
            menu_item_id,
            menu_item_option_id,
            item_name_snapshot,
            option_name_snapshot,
            unit_name_snapshot,
            print_to_kitchen,
            quantity,
            unit_price,
            line_total,
            unit_cost_snapshot,
            cost_total_snapshot,
            stock_skipped,
            note
        FROM sales_order_items
        WHERE sales_order_id = ?
        ORDER BY id ASC
        """,
        (order_id,),
    ).fetchall()


def select_item_surcharges(
    connection: sqlite3.Connection,
    sales_order_item_id: int,
) -> list[sqlite3.Row]:
    return connection.execute(
        """
        SELECT id, name, amount
        FROM sales_order_item_surcharges
        WHERE sales_order_item_id = ?
        ORDER BY id ASC
        """,
        (sales_order_item_id,),
    ).fetchall()


def select_order_surcharges(
    connection: sqlite3.Connection,
    order_id: int,
) -> list[sqlite3.Row]:
    return connection.execute(
        """
        SELECT id, name, amount
        FROM sales_order_surcharges
        WHERE sales_order_id = ?
        ORDER BY id ASC
        """,
        (order_id,),
    ).fetchall()


def surcharge_rows_to_output(
    rows: list[sqlite3.Row],
) -> list[SaleSurchargeOutput]:
    return [
        SaleSurchargeOutput(
            id=int(row["id"]),
            name=row["name"],
            amount=int(row["amount"]),
        )
        for row in rows
    ]


def order_to_output(
    connection: sqlite3.Connection,
    row: sqlite3.Row,
) -> SaleOrderOutput:
    lines = select_order_items(connection, row["id"])
    extras = {line["id"]: select_item_surcharges(connection, line["id"]) for line in lines}
    payments = active_receipts(connection, [row["id"]])
    return assemble_order(row, lines, extras, select_order_surcharges(connection, row["id"]), payments[row["id"]])


def assemble_order(row, lines, extras_by_line, order_extras, payments) -> SaleOrderOutput:
    items: list[SaleOrderItemOutput] = []
    item_surcharge_total = 0

    for item in lines:
        surcharges = surcharge_rows_to_output(
            extras_by_line.get(item["id"], [])
        )
        surcharge_total = sum(surcharge.amount for surcharge in surcharges)
        item_surcharge_total += surcharge_total
        items.append(
            SaleOrderItemOutput(
                id=int(item["id"]),
                menu_item_id=(
                    int(item["menu_item_id"])
                    if item["menu_item_id"] is not None
                    else None
                ),
                menu_item_option_id=(
                    int(item["menu_item_option_id"])
                    if item["menu_item_option_id"] is not None
                    else None
                ),
                item_name_snapshot=item["item_name_snapshot"],
                option_name_snapshot=item["option_name_snapshot"],
                unit_name_snapshot=item["unit_name_snapshot"],
                quantity=float(item["quantity"]),
                unit_price=int(item["unit_price"]),
                line_total=int(item["line_total"]),
                surcharge_total=surcharge_total,
                total_with_surcharges=int(item["line_total"]) + surcharge_total,
                unit_cost_snapshot=(
                    float(item["unit_cost_snapshot"])
                    if not is_cashier.get() and item["unit_cost_snapshot"] is not None
                    else None
                ),
                cost_total_snapshot=(
                    float(item["cost_total_snapshot"])
                    if not is_cashier.get() and item["cost_total_snapshot"] is not None
                    else None
                ),
                note=item["note"],
                print_to_kitchen=bool(item["print_to_kitchen"]),
                surcharges=surcharges,
            )
        )

    order_surcharges = surcharge_rows_to_output(order_extras)
    order_surcharge_total = sum(
        surcharge.amount for surcharge in order_surcharges
    )
    discount_amount = int(row["discount_amount"] or 0)
    total_amount = int(row["total_amount"])

    return SaleOrderOutput(
        version=row["version"],
        id=int(row["id"]),
        order_code=row["order_code"],
        order_time=row["order_time"],
        business_day=row["business_day"],
        status=row["status"],
        order_type=row["order_type"],
        table_id=(int(row["table_id"]) if row["table_id"] is not None else None),
        table_name=row["table_name"],
        area_id=(int(row["area_id"]) if row["area_id"] is not None else None),
        area_name=row["area_name"],
        guest_count=int(row["guest_count"] or 0),
        kitchen_sent_at=row["kitchen_sent_at"],
        customer_id=(
            int(row["customer_id"]) if row["customer_id"] is not None else None
        ),
        customer_name=row["customer_name"],
        fund_account_id=(
            int(row["fund_account_id"])
            if row["fund_account_id"] is not None
            else None
        ),
        fund_account_name=row["fund_account_name"],
        fund_account_type=row["fund_account_type"],
        settlement_status=row["settlement_status"],
        einvoice_requested=bool(row["einvoice_requested"]),
        subtotal_amount=total_amount + discount_amount,
        discount_amount=discount_amount,
        discount_reason=row["discount_reason"],
        total_amount=total_amount,
        surcharge_total=item_surcharge_total + order_surcharge_total,
        actual_received_amount=(
            int(row["actual_received_amount"])
            if row["actual_received_amount"] is not None
            else None
        ),
        debt_remaining=(
            row["total_amount"] - (row["actual_received_amount"] or 0)
            if row["status"] == "PAID" and row["settlement_status"] == "DEBT" else 0
        ),
        payments=payments,
        received_difference=row["received_difference"],
        payment_reference_code=row["payment_reference_code"],
        paid_at=row["paid_at"],
        note=row["note"],
        void_reason=row["void_reason"],
        voided_at=row["voided_at"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        stock_deducted=bool(row["stock_deducted"]),
        has_einvoice=bool(row["has_einvoice"]),
        einvoice_sent=bool(row["einvoice_sent"]),
        einvoice_issued_at=row["einvoice_issued_at"],
        can_edit=(
            not bool(row["has_einvoice"])
            and not bool(row["einvoice_sent"])
            and row["status"] != "VOID"
        ),
        can_delete=(
            not bool(row["has_einvoice"])
            and not bool(row["einvoice_sent"])
            and row["status"] != "VOID"
        ),
        items=items,
        surcharges=order_surcharges,
    )
def get_sale_category_id(connection: sqlite3.Connection) -> int:
    row = connection.execute(
        """
        SELECT id
        FROM fund_transaction_categories
        WHERE name = 'Bán hàng' COLLATE NOCASE
          AND direction = 'IN'
        LIMIT 1
        """
    ).fetchone()
    if row is not None:
        return int(row["id"])
    cursor = connection.execute(
        """
        INSERT INTO fund_transaction_categories (
            name, direction, is_active, sort_order
        )
        VALUES ('Bán hàng', 'IN', 1, 0)
        """
    )
    category_id = int(cursor.lastrowid)
    enqueue_catalog_row(connection, "fund_transaction_categories", category_id)
    return category_id


def ensure_not_invoiced(row: sqlite3.Row) -> None:
    if bool(row["has_einvoice"]):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Đơn đã phát hành hóa đơn điện tử nên không thể sửa hoặc xóa.",
        )
    if bool(row["einvoice_sent"]):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Hóa đơn của đơn này đã gửi sang Mắt Bão và đang chờ kết quả nên không thể sửa hoặc xóa. "
                   "Hãy tra trạng thái trong mục Hóa đơn điện tử.",
        )


def revision_items(connection: sqlite3.Connection, order_id: int) -> list[dict]:
    extras = defaultdict(list)
    for extra in connection.execute(
        """SELECT e.sales_order_item_id, e.name, e.amount
           FROM sales_order_item_surcharges e
           JOIN sales_order_items l ON l.id=e.sales_order_item_id
           WHERE l.sales_order_id=? ORDER BY e.id""", (order_id,),
    ):
        extras[extra["sales_order_item_id"]].append({"name": extra["name"], "amount": extra["amount"]})
    return [
        {
            "menu_item_id": line["menu_item_id"],
            "menu_item_option_id": line["menu_item_option_id"],
            "name": line["item_name_snapshot"],
            "option": line["option_name_snapshot"],
            "quantity": line["quantity"],
            "unit_price": line["unit_price"],
            "note": line["note"],
            "surcharges": extras[line["id"]],
        }
        for line in select_order_items(connection, order_id)
    ]


def record_order_revision(
    connection: sqlite3.Connection,
    row: sqlite3.Row,
    *,
    action: str,
    new_total_amount: int | None,
    items_before: list[dict],
    items_after: list[dict],
    changed_at: str,
    reason: str | None = None,
) -> None:
    snapshot = {
        "order_code": row["order_code"],
        "items_before": items_before,
        "items_after": items_after,
        "after_kitchen": bool(row["kitchen_sent_at"]),
        "business_day": business_day(changed_at).isoformat(),
        "status": row["status"],
        "total_amount": int(row["total_amount"]),
        "actual_received_amount": (
            int(row["actual_received_amount"])
            if row["actual_received_amount"] is not None
            else None
        ),
        "fund_account_id": (
            int(row["fund_account_id"])
            if row["fund_account_id"] is not None
            else None
        ),
        "payment_reference_code": row["payment_reference_code"],
        "paid_at": row["paid_at"],
    }
    connection.execute(
        """
        INSERT INTO sales_order_revisions (
            sales_order_id,
            action,
            previous_total_amount,
            new_total_amount,
            reason,
            snapshot_json,
            created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (
            int(row["id"]),
            action,
            int(row["total_amount"]),
            new_total_amount,
            clean_text(reason),
            json.dumps(snapshot, ensure_ascii=False),
            changed_at,
        ),
    )


def reverse_payment_effects(connection: sqlite3.Connection, receipts: list[SaleReceipt]) -> None:
    for receipt in receipts:
        connection.execute("UPDATE fund_transactions SET is_void = 1 WHERE id = ?", (receipt.id,))
        connection.execute(
            "UPDATE fund_accounts SET current_balance = current_balance - ? WHERE id = ?",
            (receipt.amount, receipt.fund_account_id),
        )


def reverse_stock_effects(
    connection: sqlite3.Connection,
    order: sqlite3.Row,
    *,
    note_prefix: str,
    voided_at: str | None = None,
) -> None:
    sale_movements = connection.execute(
        """
        SELECT
            im.item_id,
            im.movement_time,
            im.quantity_delta,
            im.source_line_id
        FROM inventory_movements AS im
        WHERE im.source_type = 'SALE'
          AND im.source_id = ?
          AND NOT EXISTS (
              SELECT 1
              FROM inventory_movements AS reversed
              WHERE reversed.source_type = 'SALE_VOID'
                AND reversed.source_id = im.source_id
                AND reversed.item_id = im.item_id
                AND COALESCE(reversed.source_line_id, '') =
                    COALESCE(im.source_line_id, '')
          )
        ORDER BY im.id ASC
        """,
        (str(int(order["id"])),),
    ).fetchall()

    for movement in sale_movements:
        connection.execute(
            """
            INSERT INTO inventory_movements (
                item_id,
                movement_time,
                quantity_delta,
                source_type,
                source_id,
                source_line_id,
                note,
                created_at
            )
            VALUES (?, ?, ?, 'SALE_VOID', ?, ?, ?, CURRENT_TIMESTAMP)
            """,
            (
                int(movement["item_id"]),
                # Corrections offset the actual original posting, even for legacy orders.
                voided_at or movement["movement_time"],
                -float(movement["quantity_delta"]),
                str(int(order["id"])),
                movement["source_line_id"],
                f"{note_prefix} {order['order_code']}",
            ),
        )


def record_order_stock(
    connection: sqlite3.Connection,
    order_id: int,
    *,
    movement_time: str,
) -> None:
    lines = select_order_items(connection, order_id)
    if not lines:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Đơn bán chưa có món.",
        )

    allow_missing = load_settings()["allow_sale_without_recipe"] is True
    for line in lines:
        if line["stock_skipped"]:
            continue
        try:
            record_sale_consumption(
                connection,
                source_id=str(order_id),
                source_line_id=str(line["id"]),
                movement_time=movement_time,
                sold_quantity=float(line["quantity"]),
                menu_item_option_id=line["menu_item_option_id"],
                menu_item_id=line["menu_item_id"],
            )
        except MissingRecipe:
            if not allow_missing:
                raise
            connection.execute(
                """UPDATE sales_order_items SET stock_skipped = 1,
                   unit_cost_snapshot = NULL, cost_total_snapshot = NULL WHERE id = ?""",
                (line["id"],),
            )

    connection.execute(
        "UPDATE sales_orders SET stock_processed_at = ? WHERE id = ?",
        (vietnam_now(), order_id),
    )


def stock_processed(order: sqlite3.Row) -> bool:
    # Legacy orders only have SALE movements. New orders may skip every line.
    return order["stock_processed_at"] is not None or bool(order["stock_deducted"])


def update_order_items(
    connection: sqlite3.Connection,
    existing: sqlite3.Row,
    items: list[SaleOrderItemInput],
    order_time: str,
) -> int:
    order_id = existing["id"]
    previous_items = select_order_items(connection, order_id)
    available_ids = {old["id"] for old in previous_items}
    for line in items:
        if line.id is None:
            continue
        # A retry after replacing lines must never fall through to current menu prices.
        if line.id not in available_ids:
            raise HTTPException(409, "Món trong đơn đã thay đổi. Hãy tải lại đơn trước khi sửa.")
        available_ids.remove(line.id)

    keep_stock = (
        stock_processed(existing)
        and order_time == existing["order_time"]
        and len(previous_items) == len(items)
        and all(
            line.id in (None, old["id"])
            and line.menu_item_id == old["menu_item_id"]
            and line.menu_item_option_id == old["menu_item_option_id"]
            and line.quantity == old["quantity"]
            for line, old in zip(items, previous_items)
        )
    )
    if keep_stock:
        # Notes, surcharges and payments do not change the recipe already consumed.
        total = 0
        for line, old in zip(items, previous_items):
            connection.execute(
                "UPDATE sales_order_items SET note = ? WHERE id = ?",
                (clean_text(line.note), old["id"]),
            )
            connection.execute(
                "DELETE FROM sales_order_item_surcharges WHERE sales_order_item_id = ?",
                (old["id"],),
            )
            total += old["line_total"] + insert_item_surcharges(
                connection, old["id"], line.surcharges,
            )
        return total

    if existing["stock_deducted"]:
        reverse_stock_effects(connection, existing, note_prefix="Sửa bán hàng")
    connection.execute("DELETE FROM sales_order_items WHERE sales_order_id = ?", (order_id,))
    total = insert_order_items(connection, order_id, items, previous_items)
    record_order_stock(connection, order_id, movement_time=order_time)
    return total


def resolve_received_amount(
    total: int,
    amount: int | None,
    previous_payment: sqlite3.Row | None = None,
) -> int:
    if amount is None and previous_payment is not None:
        old_total = previous_payment["total_amount"]
        old_received = previous_payment["actual_received_amount"]
        if total == old_total:
            amount = old_received
        elif old_received not in (None, old_total):
            raise HTTPException(
                422, "Tổng tiền đã thay đổi. Hãy nhập lại số tiền thực thu (actual_received_amount)."
            )
    if amount is None:
        return total
    if total > 0 and amount <= 0:
        raise HTTPException(422, "Tiền thực thu phải lớn hơn 0.")
    return amount


def collection_amount(total: int, received: int, requested: int | None) -> int:
    remaining = total - received
    if remaining < 0 or (requested is not None and requested > remaining):
        raise HTTPException(422, "Số tiền thu vượt quá số còn nợ.")
    return resolve_received_amount(remaining, requested)


def payment_difference(total: int, received: int) -> int | None:
    difference = received - total
    if difference < 0:
        limit = load_settings()["max_received_shortfall"]
        if limit is not None and -difference > limit:
            raise HTTPException(422, "Tiền thu thiếu vượt mức cho phép. Hãy chọn Ghi nợ để theo dõi công nợ.")
    return difference or None


def apply_payment(
    connection: sqlite3.Connection,
    order_id: int,
    *,
    fund_account_id: int,
    actual_received_amount: int,
    paid_at: str,
    payment_day: str,
    component: str | None,
    previously_collected: int | None = None,
) -> None:
    order = select_order(connection, order_id)
    assert order is not None

    account = connection.execute(
        """
        SELECT id, name, type, is_active
        FROM fund_accounts
        WHERE id = ?
        """,
        (fund_account_id,),
    ).fetchone()
    if account is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy quỹ/tài khoản nhận tiền.",
        )
    if not bool(account["is_active"]):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Quỹ/tài khoản nhận tiền đang ngừng sử dụng.",
        )

    received = (previously_collected or 0) + actual_received_amount
    partial = previously_collected is not None and received < order["total_amount"]
    difference = None if partial else payment_difference(order["total_amount"], received)
    payment_reference: str | None = None
    if actual_received_amount > 0:
        category_id = get_sale_category_id(connection)
        payment_reference = next_receipt_reference(connection, paid_at)
        connection.execute(
            """
            INSERT INTO fund_transactions (
                fund_account_id,
                transaction_time,
                business_day,
                transaction_type,
                category_id,
                direction,
                amount,
                source_type,
                source_id,
                source_component,
                reference_code,
                description,
                created_at,
                is_void
            )
            VALUES (?, ?, ?, 'NORMAL', ?, 'IN', ?, 'SALE', ?, ?, ?, ?, CURRENT_TIMESTAMP, 0)
            """,
            (
                fund_account_id,
                paid_at,
                payment_day,
                category_id,
                actual_received_amount,
                str(order_id),
                component,
                payment_reference,
                f"Bán hàng {order['order_code']}",
            ),
        )
        connection.execute(
            """
            UPDATE fund_accounts
            SET current_balance = current_balance + ?
            WHERE id = ?
            """,
            (actual_received_amount, fund_account_id),
        )

    connection.execute(
        """
        UPDATE sales_orders
        SET version = version + 1, status = 'PAID',
            settlement_status = ?,
            fund_account_id = ?,
            actual_received_amount = ?,
            received_difference = ?,
            payment_reference_code = ?,
            paid_at = ?,
            void_reason = NULL,
            voided_at = NULL,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
        """,
        (
            "DEBT" if partial else "PAID",
            fund_account_id,
            received,
            difference,
            payment_reference,
            None if partial else paid_at,
            order_id,
        ),
    )


def order_totals(connection, conditions, params, fund_account_id):
    # Match the order list, including split receipts and legacy paid orders.
    received = """COALESCE(so.actual_received_amount, CASE WHEN so.status='PAID'
        AND so.settlement_status='PAID' THEN so.total_amount ELSE 0 END)"""
    if fund_account_id is not None:
        received = f"""COALESCE((
            SELECT SUM(CASE WHEN t.fund_account_id=? THEN t.amount ELSE 0 END)
            FROM fund_transactions t WHERE t.source_type='SALE'
              AND t.source_id=CAST(so.id AS TEXT) AND t.direction='IN' AND t.is_void=0
        ), {received})"""
        params = [fund_account_id, *params]
    where = " AND ".join(["so.status != 'VOID'", *conditions])
    row = connection.execute(f"""
        SELECT COUNT(*) AS count, COALESCE(SUM(so.total_amount),0) AS total,
               COALESCE(SUM({received}),0) AS received
        {ORDER_JOINS} WHERE {where}
    """, params).fetchone()
    return dict(row)


@router.get("/orders", response_model=list[SaleOrderOutput])
def list_orders(
    response: Response,
    order_status: str | None = Query(default=None, alias="status"),
    search: str | None = Query(default=None),
    from_date: str | None = Query(default=None),
    to_date: str | None = Query(default=None),
    fund_account_id: int | None = Query(default=None, ge=1),
    limit: int | None = Query(default=None, ge=1, le=500),
    before_id: int | None = Query(default=None, ge=1, le=2**63 - 1),
    include_totals: bool = False,
) -> list[SaleOrderOutput]:
    conditions: list[str] = []
    params: list[object] = []

    if is_cashier.get() and order_status != "OPEN":
        raise HTTPException(403, "Thu ngân chỉ được xem đơn đang phục vụ.")
    if order_status and order_status.strip():
        normalized = order_status.strip().upper()
        if normalized not in {"OPEN", "PAID", "DEBT", "VOID"}:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Trạng thái đơn bán không hợp lệ.",
            )
        if normalized == "DEBT":
            conditions.append("so.status = 'PAID' AND so.settlement_status = 'DEBT'")
        elif normalized == "PAID":
            conditions.append("so.status = 'PAID' AND so.settlement_status = 'PAID'")
        else:
            conditions.append("so.status = ?")
            params.append(normalized)

    if search and search.strip():
        conditions.append(
            "("
            "so.order_code LIKE ? COLLATE NOCASE "
            "OR c.name LIKE ? COLLATE NOCASE "
            "OR rt.name LIKE ? COLLATE NOCASE "
            "OR ra.name LIKE ? COLLATE NOCASE"
            ")"
        )
        value = f"%{search.strip()}%"
        params.extend([value, value, value, value])

    try:
        if from_date is not None:
            conditions.append("so.business_day >= ?")
            params.append(date.fromisoformat(from_date).isoformat())
        if to_date is not None:
            conditions.append("so.business_day <= ?")
            params.append(date.fromisoformat(to_date).isoformat())
    except ValueError as exc:
        raise HTTPException(422, "Ngày lọc đơn bán không hợp lệ.") from exc
    if fund_account_id is not None:
        conditions.append("""(so.fund_account_id = ? OR EXISTS (
            SELECT 1 FROM fund_transactions t
            WHERE t.source_type='SALE' AND t.source_id=CAST(so.id AS TEXT)
              AND t.direction='IN' AND t.is_void=0 AND t.fund_account_id=?
        ))""")
        params.extend([fund_account_id, fund_account_id])

    # Existing filtered consumers (notably POS status=OPEN) need the entire set.
    if not conditions:
        limit = min(limit or 200, 200)

    with connect() as connection:
        connection.execute("BEGIN")
        if include_totals and before_id is None:
            totals = order_totals(connection, conditions, params, fund_account_id)
            response.headers["X-Order-Totals"] = json.dumps(totals)
        if before_id is not None:
            cursor = connection.execute(
                "SELECT order_time FROM sales_orders WHERE id=?", (before_id,)
            ).fetchone()
            if cursor is None:
                raise HTTPException(422, "Không tìm thấy đơn làm mốc phân trang.")
            # IDs can be out of chronological order, especially after backdating.
            conditions.append("(so.order_time, so.id) < (?, ?)")
            params.extend([cursor["order_time"], before_id])
        where = f"WHERE {' AND '.join(conditions)}" if conditions else ""
        sql = ORDER_HEADERS + f" {where} ORDER BY so.order_time DESC, so.id DESC"
        if limit is not None:
            sql += " LIMIT ?"
            params.append(limit + 1)
        rows = connection.execute(sql, params).fetchall()
        if limit is not None and len(rows) > limit:
            rows.pop()
            response.headers["X-Has-More"] = "1"
        if not rows:
            return []
        # Bind the ID set once per query, including lists beyond SQLite's host-parameter limit.
        order_ids = [row["id"] for row in rows]
        payments = active_receipts(connection, order_ids)
        ids = (json.dumps(order_ids),)
        lines = defaultdict(list)
        extras = defaultdict(list)
        order_extras = defaultdict(list)
        for line in connection.execute("""
            SELECT * FROM sales_order_items WHERE sales_order_id IN (SELECT value FROM json_each(?))
            ORDER BY sales_order_id, id
        """, ids):
            lines[line["sales_order_id"]].append(line)
        for extra in connection.execute("""
            SELECT e.* FROM sales_order_item_surcharges e
            JOIN sales_order_items l ON l.id = e.sales_order_item_id
            WHERE l.sales_order_id IN (SELECT value FROM json_each(?))
            ORDER BY e.sales_order_item_id, e.id
        """, ids):
            extras[extra["sales_order_item_id"]].append(extra)
        for extra in connection.execute("""
            SELECT * FROM sales_order_surcharges WHERE sales_order_id IN (SELECT value FROM json_each(?))
            ORDER BY sales_order_id, id
        """, ids):
            order_extras[extra["sales_order_id"]].append(extra)
        return [
            assemble_order(row, lines[row["id"]], extras, order_extras[row["id"]], payments[row["id"]])
            for row in rows
        ]


@router.get("/orders/{order_id}", response_model=SaleOrderOutput)
def order_detail(order_id: int) -> SaleOrderOutput:
    order = get_order(order_id)
    if is_cashier.get() and order.status != "OPEN":
        raise HTTPException(403, "Thu ngân chỉ được xem đơn đang phục vụ.")
    return order


def get_order(order_id: int) -> SaleOrderOutput:
    with connect() as connection:
        connection.execute("BEGIN")
        row = select_order(connection, order_id)
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy đơn bán.",
            )
        return order_to_output(connection, row)


def check_receipt_access(paid_at: str | None):
    if is_cashier.get() and (not paid_at or business_day(paid_at) != business_day(vietnam_now())):
        raise HTTPException(403, "Thu ngân chỉ được in hóa đơn vừa thu trong ngày kinh doanh.")


@router.get("/orders/{order_id}/receipt.png", response_class=Response)
def download_receipt(order_id: int) -> Response:
    order = get_order(order_id)
    check_receipt_access(order.paid_at)
    if not receipt_image.paid(order):
        raise HTTPException(409, "Chỉ xuất ảnh cho đơn đã thu tiền và chưa hủy.")
    try:
        data = receipt_image.render(order)
    except Exception as exc:
        raise HTTPException(500, "Không tạo được ảnh hóa đơn. Hãy thử lại.") from exc
    return Response(data, media_type="image/png", headers={
        "Cache-Control": "private, no-store",
        "Content-Disposition": f'inline; filename="{receipt_image.filename(order)}"',
    })


def _insert_order(connection: sqlite3.Connection, payload: SaleOrderInput) -> sqlite3.Row:
    if is_cashier.get() and (payload.allow_closed_day or payload.order_time is not None):
        raise HTTPException(403, "Thu ngân không được thay đổi thời gian bán hoặc bỏ qua chốt ngày.")
    order_time = normalize_datetime(payload.order_time)
    ensure_customer(connection, payload.customer_id)
    order_type = payload.order_type or (
        "DINE_IN" if payload.table_id is not None else "TAKEAWAY"
    )
    table_id = ensure_table_for_order(
        connection,
        order_type=order_type,
        table_id=payload.table_id,
    )
    guest_count = int(payload.guest_count or 0)
    order_day = business_day(order_time).isoformat()
    order_code = next_order_code(connection)
    try:
        cursor = connection.execute(
            """
            INSERT INTO sales_orders (
                order_code,
                order_time,
                business_day,
                status,
                order_type,
                table_id,
                guest_count,
                customer_id,
                total_amount,
                note,
                created_at,
                updated_at
            )
            VALUES (?, ?, ?, 'OPEN', ?, ?, ?, ?, 0, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            """,
            (
                order_code,
                order_time,
                order_day,
                order_type,
                table_id,
                guest_count,
                payload.customer_id,
                clean_text(payload.note),
            ),
        )
    except sqlite3.IntegrityError as exc:
        if table_id is not None and (
            "ux_sales_orders_open_table" in str(exc) or "sales_orders.table_id" in str(exc)
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Bàn vừa được mở bởi một đơn khác.",
            ) from exc
        raise
    order_id = int(cursor.lastrowid)
    ensure_sale_days_open(
        connection, order_id, "CREATE", order_day,
        allow_closed_day=payload.allow_closed_day,
        closed_day_reason=payload.closed_day_reason,
    )
    gross = insert_order_items(connection, order_id, payload.items)
    gross += insert_order_surcharges(
        connection,
        order_id,
        payload.surcharges,
    )
    discount = int(payload.discount_amount or 0)
    if discount > gross:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Giảm giá không được vượt quá tổng tiền món.",
        )
    discount_reason = clean_text(payload.discount_reason) if discount > 0 else None
    total = gross - discount
    connection.execute(
        "UPDATE sales_orders SET total_amount = ?, discount_amount = ?, discount_reason = ? WHERE id = ?",
        (total, discount, discount_reason, order_id),
    )
    record_order_stock(
        connection,
        order_id,
        movement_time=order_time,
    )
    row = select_order(connection, order_id)
    assert row is not None
    return row


@router.post(
    "/orders",
    response_model=SaleOrderOutput,
    status_code=status.HTTP_201_CREATED,
)
def create_order(payload: SaleOrderInput) -> SaleOrderOutput:
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        output = order_to_output(connection, _insert_order(connection, payload))
        enqueue_sale_order(connection, output.id)
        connection.commit()

    notify_cloud_sync()
    request_backup(reason="sale-order-created")
    return output


@router.post("/checkout", response_model=SaleOrderOutput, status_code=status.HTTP_201_CREATED)
def checkout_sale(payload: SaleCheckoutInput) -> SaleOrderOutput:
    sync_id = str(payload.client_sync_id)
    contents = payload.model_dump_json(exclude={"client_sync_id"})
    digest = hashlib.sha256(contents.encode()).hexdigest()
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        # Resolve retries before checking today's prices, funds or closed days.
        previous = connection.execute(
            "SELECT * FROM sales_checkout_requests WHERE client_sync_id = ?", (sync_id,)
        ).fetchone()
        if previous:
            order = select_order(connection, previous["order_id"])
            assert order is not None
            if previous["payload_hash"] != digest or previous["order_version"] != order["version"]:
                raise HTTPException(409, {
                    "code": "SALE_CHECKOUT_CONFLICT",
                    "message": f"Đã ghi đơn {order['order_code']}. Nội dung đã thay đổi. "
                               "Hãy đối chiếu trong Đơn bán hàng trước khi lập đơn khác.",
                })
            return order_to_output(connection, order)

        if payload.settlement in ("OPEN", "DEBT") and (
            payload.fund_account_id is not None or payload.actual_received_amount is not None
        ):
            raise HTTPException(422, "Đơn chờ thanh toán hoặc ghi nợ không được ghi tiền vào quỹ.")
        order = _insert_order(connection, SaleOrderInput(
            order_time=payload.order_time, customer_id=payload.customer_id,
            items=payload.items, surcharges=payload.surcharges,
            discount_amount=payload.discount_amount, discount_reason=payload.discount_reason,
        ))
        if order["total_amount"] != payload.expected_total_amount:
            raise HTTPException(409, "Tổng tiền đã thay đổi. Hãy tải lại thực đơn và kiểm tra giá.")
        if payload.settlement == "OPEN":
            output = order_to_output(connection, order)
            reason = "sale-order-created"
        else:
            payment = SalePaymentInput(
                payment_method=payload.settlement, fund_account_id=payload.fund_account_id,
                actual_received_amount=payload.actual_received_amount,
            )
            output = _settle_order(connection, order, payment, normalize_datetime(None))
            reason = "sale-order-debt" if payload.settlement == "DEBT" else "sale-order-paid"
        connection.execute(
            """INSERT INTO sales_checkout_requests (client_sync_id, payload_hash, order_id, order_version)
               VALUES (?, ?, ?, ?)""",
            (sync_id, digest, output.id, output.version),
        )
        enqueue_sale_order(connection, output.id)
        connection.commit()

    notify_cloud_sync()
    if receipt_image.paid(output):
        output.receipt_image_saved = receipt_image.sync_archive(output)
    request_backup(reason=reason)
    return output


@router.put("/orders/{order_id}", response_model=SaleOrderOutput)
def update_order(order_id: int, payload: SaleOrderInput, background_tasks: BackgroundTasks) -> SaleOrderOutput:
    changed_at = normalize_datetime(None)

    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        existing = select_order(connection, order_id)
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy đơn bán.",
            )
        if existing["status"] == "VOID":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Đơn đã xóa nên không thể sửa.",
            )

        was_closed = existing["status"] == "PAID"
        was_debt = was_closed and existing["settlement_status"] == "DEBT"
        # Explicit new contract wins; preserve the deployed Web/POS legacy
        # payment_status='DEBT' meaning an OPEN, unpaid order.
        if payload.settlement_target is not None:
            target = payload.settlement_target
        elif payload.payment_status == "PAID":
            target = "PAID"
        elif payload.payment_status == "DEBT":
            target = "DEBT" if was_debt else "OPEN"
        else:
            target = "DEBT" if was_debt else ("PAID" if was_closed else "OPEN")

        if is_cashier.get() and (
            was_closed or target != "OPEN" or payload.order_time is not None
            or payload.allow_reopen_paid or payload.allow_closed_day
        ):
            raise HTTPException(403, "Thu ngân chỉ được sửa đơn đang phục vụ và thanh toán qua POS.")

        if was_closed and target == "OPEN" and (
            not payload.allow_reopen_paid
            or payload.expected_version is None
            or payload.expected_version != existing["version"]
        ):
            raise HTTPException(
                409, "Đơn đã thanh toán không thể tự mở lại. Hãy xác nhận thao tác mở lại đơn."
            )

        check_order_version(existing, payload.expected_version)
        # Older POS clients send the original table on every edit, without
        # a version. Never let such a save silently undo an explicit move.
        if (existing["status"] == "OPEN" and payload.table_id is not None
                and payload.table_id != existing["table_id"]
                and connection.execute(
                    "SELECT 1 FROM sales_order_table_moves WHERE order_id = ? LIMIT 1",
                    (order_id,),
                ).fetchone()):
            raise HTTPException(409, "Đơn đã chuyển bàn. Hãy mở lại từ sơ đồ.")
        ensure_not_invoiced(existing)
        ensure_customer(connection, payload.customer_id)

        if target == "DEBT" and payload.customer_id is None:
            raise HTTPException(
                status_code=422,
                detail="Ghi nợ phải chọn khách hàng để theo dõi công nợ.",
            )

        order_type = payload.order_type or existing["order_type"]
        candidate_table_id = (
            payload.table_id
            if payload.table_id is not None or payload.order_type is not None
            else (
                int(existing["table_id"])
                if existing["table_id"] is not None
                else None
            )
        )
        table_id = ensure_table_for_order(
            connection,
            order_type=order_type,
            table_id=candidate_table_id,
            excluding_order_id=order_id,
            require_available=(
                target == "OPEN" or not was_closed or candidate_table_id != existing["table_id"]
            ),
        )
        guest_count = (
            int(existing["guest_count"] or 0)
            if payload.guest_count is None
            else int(payload.guest_count)
        )

        order_time = (
            normalize_datetime(payload.order_time)
            if payload.order_time is not None
            else existing["order_time"]
        )
        was_paid = was_closed and existing["settlement_status"] == "PAID"
        original_paid_at = (existing["paid_at"] or existing["order_time"]) if was_paid else None
        paid_at = (original_paid_at or changed_at) if target == "PAID" else None
        order_day = edited_day(order_time, existing["order_time"], existing["business_day"])
        receipts = active_receipts(connection, [order_id])[order_id]
        old_days = stored_payment_days(existing, receipts)
        payment_day = None
        if paid_at:
            payment_day = old_days[-1] if was_paid and old_days else business_day(paid_at).isoformat()
        ensure_sale_days_open(
            connection, order_id, "UPDATE",
            existing["business_day"], order_day, *old_days, payment_day,
            allow_closed_day=payload.allow_closed_day,
            closed_day_reason=payload.closed_day_reason,
        )

        items_before = revision_items(connection, order_id)
        gross = update_order_items(connection, existing, payload.items, order_time)
        connection.execute(
            "DELETE FROM sales_order_surcharges WHERE sales_order_id = ?",
            (order_id,),
        )
        gross += insert_order_surcharges(
            connection,
            order_id,
            payload.surcharges,
        )
        discount = (
            int(payload.discount_amount)
            if payload.discount_amount is not None
            else int(existing["discount_amount"] or 0)
        )
        if discount > gross:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Giảm giá không được vượt quá tổng tiền món.",
            )
        if discount > 0:
            discount_reason = (
                clean_text(payload.discount_reason)
                if payload.discount_reason is not None
                else existing["discount_reason"]
            )
        else:
            discount_reason = None
        total = gross - discount

        old_fund_account_id = existing["fund_account_id"]
        old_actual_received = existing["actual_received_amount"]
        if was_paid and old_actual_received is None:
            old_actual_received = existing["total_amount"]
        fund_account_id = actual_received = None
        keep_payment = False
        difference = None
        collected = sum(r.amount for r in receipts) if was_debt else None
        if was_debt and receipts and target == "DEBT":
            if total <= collected:
                raise HTTPException(422, "Tổng tiền phải lớn hơn số đã thu. Hãy mở lại đơn để điều chỉnh.")
            keep_payment = True
            fund_account_id = old_fund_account_id
            actual_received = collected
        if target == "PAID":
            fund_account_id = (
                payload.fund_account_id
                if payload.fund_account_id is not None
                else old_fund_account_id
            )
            if fund_account_id is None:
                raise HTTPException(422, "Đơn thanh toán cần quỹ/tài khoản nhận tiền.")

            if was_debt:
                actual_received = collection_amount(total, collected, payload.actual_received_amount)
            else:
                actual_received = resolve_received_amount(
                    total, payload.actual_received_amount, existing if was_paid else None,
                )
            keep_payment = (
                was_paid
                and fund_account_id == old_fund_account_id
                and actual_received == old_actual_received
            )

        component = "DEBT_COLLECTION" if was_debt else "SALE_PAYMENT"
        if was_paid and target == "PAID":
            total_changed = total != existing["total_amount"]
            if len(receipts) > 1 and (not keep_payment or total_changed):
                raise HTTPException(422, "Đơn có nhiều lần thu. Hãy mở lại đơn trước khi điều chỉnh thanh toán.")
            if keep_payment:
                difference = (
                    payment_difference(total, actual_received) if total_changed else existing["received_difference"]
                )
        if (was_paid and not keep_payment) or (was_debt and target == "OPEN"):
            reverse_payment_effects(connection, receipts)
            if receipts:
                # A legacy NULL must keep the date-based reporting rule.
                component = receipts[-1].source_component

        record_order_revision(
            connection,
            existing,
            action="UPDATE",
            new_total_amount=total,
            items_before=items_before,
            items_after=revision_items(connection, order_id),
            changed_at=changed_at,
        )

        connection.execute(
            """
            UPDATE sales_orders
            SET version = version + 1, order_time = ?, business_day = ?,
                status = ?,
                settlement_status = ?,
                order_type = ?,
                table_id = ?,
                guest_count = ?,
                customer_id = ?,
                fund_account_id = ?,
                total_amount = ?,
                discount_amount = ?,
                discount_reason = ?,
                actual_received_amount = ?,
                received_difference = ?,
                payment_reference_code = ?,
                paid_at = ?,
                note = ?,
                void_reason = NULL,
                voided_at = NULL,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (
                order_time,
                order_day,
                "OPEN" if target == "OPEN" else "PAID",
                "PAID" if target == "PAID" else "DEBT",
                order_type,
                table_id,
                guest_count,
                payload.customer_id,
                fund_account_id,
                total,
                discount,
                discount_reason,
                actual_received,
                difference,
                existing["payment_reference_code"] if keep_payment else None,
                paid_at,
                clean_text(payload.note),
                order_id,
            ),
        )

        if target == "PAID" and not keep_payment:
            apply_payment(
                connection,
                order_id,
                fund_account_id=fund_account_id,
                actual_received_amount=actual_received,
                paid_at=paid_at,
                payment_day=payment_day,
                component=component,
                previously_collected=collected,
            )

        if existing["einvoice_requested"]:
            connection.execute(
                """UPDATE electronic_invoices SET needs_review=1, updated_at=?
                   WHERE sales_order_id=? AND status='DRAFT'""", (changed_at, order_id),
            )
            log_event(connection, "ORDER_EDITED", details={"order_id": order_id})
        action = "ORDER_EDIT"
        if was_closed and target == "OPEN":
            action = "ORDER_REOPEN"
        elif was_debt and target == "PAID":
            action = "DEBT_COLLECT"
        row = select_order(connection, order_id)
        assert row is not None
        output = order_to_output(connection, row)
        record(connection, action, "ORDER", order_id, code=existing["order_code"],
               previous=existing["total_amount"], amount=total, version=row["version"],
               reference=row["payment_reference_code"],
               collected=actual_received if action == "DEBT_COLLECT" else None)
        enqueue_sale_order(connection, order_id)
        connection.commit()

        # A check-only slip has no kitchen_sent_at. A previous print failure
        # must also be retried on a subsequent save with no item changes.
        if output.status == "OPEN" and connection.execute(
            "SELECT 1 FROM kitchen_tickets WHERE sales_order_id=? LIMIT 1", (order_id,),
        ).fetchone():
            from .pos import print_order_reductions

            background_tasks.add_task(print_order_reductions, order_id)

    notify_cloud_sync()
    if receipt_image.paid(output) or old_fund_account_id is not None:
        output.receipt_image_saved = receipt_image.sync_archive(output)
    request_backup(reason="sale-order-updated")
    return output


def _settle_order(
    connection: sqlite3.Connection,
    order: sqlite3.Row,
    payload: SalePaymentInput,
    paid_at: str,
    request_hash: str | None = None,
) -> SaleOrderOutput:
    order_id = order["id"]
    check_order_version(order, payload.expected_version)
    if (payload.expected_total_amount is not None and
            payload.expected_total_amount != int(order["total_amount"])):
        raise HTTPException(
            status_code=409,
            detail="Tổng tiền Order đã thay đổi. Tải lại đơn trước khi thanh toán.",
        )
    existing_debt = order["status"] == "PAID" and order["settlement_status"] == "DEBT"
    if order["status"] != "OPEN" and not existing_debt:
        raise HTTPException(
            status_code=409,
            detail="Đơn đã kết thúc thanh toán hoặc đã bị hủy.",
        )

    method = payload.payment_method
    if method is None and payload.fund_account_id is not None:
        # Backward compatible with the existing Web sales page.
        account = connection.execute(
            "SELECT type FROM fund_accounts WHERE id = ?",
            (payload.fund_account_id,),
        ).fetchone()
        method = account["type"] if account else None
    if method not in ("CASH", "BANK", "DEBT"):
        raise HTTPException(status_code=422, detail="Chọn hình thức thanh toán.")

    if existing_debt and method == "DEBT":
        raise HTTPException(status_code=409, detail="Đơn đã ghi nợ.")
    if existing_debt and (payload.request_einvoice or payload.customer_id is not None):
        raise HTTPException(
            status_code=409,
            detail="Thu nợ không được thay đổi thông tin hóa đơn.",
        )

    customer_id = payload.customer_id if payload.customer_id is not None else order["customer_id"]
    if customer_id is not None:
        ensure_customer(connection, customer_id)
    if method == "DEBT" and customer_id is None:
        raise HTTPException(status_code=422, detail="Ghi nợ cần chọn khách hàng.")

    if method != "DEBT":
        if payload.fund_account_id is None:
            raise HTTPException(status_code=422, detail="Chọn quỹ hoặc tài khoản nhận tiền.")
        fund = connection.execute(
            "SELECT type, is_active FROM fund_accounts WHERE id = ?",
            (payload.fund_account_id,),
        ).fetchone()
        if fund is None or not bool(fund["is_active"]) or fund["type"] != method:
            raise HTTPException(status_code=422, detail="Quỹ không đúng hình thức thanh toán.")
    elif payload.fund_account_id is not None or payload.actual_received_amount is not None:
        raise HTTPException(status_code=422, detail="Ghi nợ không được ghi tiền vào quỹ.")

    payment_day = business_day(paid_at).isoformat()
    ensure_sale_days_open(
        connection, order_id, "PAY", order["business_day"], payment_day,
        allow_closed_day=payload.allow_closed_day,
        closed_day_reason=payload.closed_day_reason,
    )
    if not existing_debt:
        if not stock_processed(order):
            record_order_stock(connection, order_id, movement_time=order["order_time"])
        if customer_id is not None:
            connection.execute(
                "UPDATE sales_orders SET customer_id = ? WHERE id = ?",
                (customer_id, order_id),
            )

    if method == "DEBT":
        connection.execute(
            """
            UPDATE sales_orders
            SET version = version + 1, status = 'PAID', settlement_status = 'DEBT',
                fund_account_id = NULL, actual_received_amount = NULL,
                payment_reference_code = NULL, paid_at = NULL,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (order_id,),
        )
    else:
        collected = None
        if existing_debt:
            receipts = active_receipts(connection, [order_id])[order_id]
            collected = sum(r.amount for r in receipts)
            amount = collection_amount(order["total_amount"], collected, payload.actual_received_amount)
        else:
            amount = resolve_received_amount(order["total_amount"], payload.actual_received_amount)
        apply_payment(
            connection,
            order_id,
            fund_account_id=payload.fund_account_id,
            actual_received_amount=amount,
            previously_collected=collected,
            paid_at=paid_at,
            payment_day=payment_day,
            component="DEBT_COLLECTION" if existing_debt else "SALE_PAYMENT",
        )
    if payload.request_einvoice:
        try:
            create_draft(connection, order_id, payload.invoice_buyer,
                         payload.invoice_request_id, request_hash)
        except sqlite3.DatabaseError as exc:
            raise HTTPException(503, "Không lưu được hồ sơ HĐĐT. Đơn chưa chốt.") from exc
    # Capture the header and receipts under the same lock, before the next collection.
    row = select_order(connection, order_id)
    assert row is not None
    output = order_to_output(connection, row)
    if method != "DEBT" and (existing_debt or amount > 0):
        record(connection, "DEBT_COLLECT" if existing_debt else "SALE_PAYMENT", "ORDER", order_id,
               code=order["order_code"], reference=row["payment_reference_code"], collected=amount)
    return output


@router.patch("/orders/{order_id}/discount", response_model=SaleOrderOutput)
def update_order_discount(order_id: int, payload: SaleDiscountInput) -> SaleOrderOutput:
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        order = select_order(connection, order_id)
        if order is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy đơn bán.")
        if order["status"] != "OPEN":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Chỉ giảm giá cho Order đang phục vụ, chưa thanh toán.",
            )
        check_order_version(order, payload.expected_version)
        ensure_sale_days_open(
            connection, order_id, "UPDATE", order["business_day"],
            allow_closed_day=False, closed_day_reason=None,
        )

        item_total = int(connection.execute(
            "SELECT COALESCE(SUM(line_total), 0) FROM sales_order_items WHERE sales_order_id = ?",
            (order_id,),
        ).fetchone()[0])
        item_surcharge_total = int(connection.execute(
            """SELECT COALESCE(SUM(s.amount), 0)
               FROM sales_order_item_surcharges s
               JOIN sales_order_items i ON i.id = s.sales_order_item_id
               WHERE i.sales_order_id = ?""",
            (order_id,),
        ).fetchone()[0])
        order_surcharge_total = int(connection.execute(
            "SELECT COALESCE(SUM(amount), 0) FROM sales_order_surcharges WHERE sales_order_id = ?",
            (order_id,),
        ).fetchone()[0])
        gross = item_total + item_surcharge_total + order_surcharge_total
        discount = int(payload.discount_amount)
        if discount > gross:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Giảm giá không được vượt quá tổng tiền món.",
            )
        reason = clean_text(payload.discount_reason) if discount > 0 else None
        new_total = gross - discount
        connection.execute(
            """UPDATE sales_orders
               SET discount_amount = ?, discount_reason = ?, total_amount = ?,
                   version = version + 1, updated_at = CURRENT_TIMESTAMP
               WHERE id = ?""",
            (discount, reason, new_total, order_id),
        )
        record(
            connection, "SALE_DISCOUNT", "ORDER", order_id,
            code=order["order_code"], discount_amount=discount,
            discount_reason=reason, total_amount=new_total,
        )
        enqueue_sale_order(connection, order_id)
        row = select_order(connection, order_id)
        assert row is not None
        output = order_to_output(connection, row)
        connection.commit()

    notify_cloud_sync()
    request_backup(reason="sale-order-discount")
    return output


@router.post("/orders/{order_id}/pay", response_model=SaleOrderOutput)
def pay_order(order_id: int, payload: SalePaymentInput) -> SaleOrderOutput:
    """Close a table with cash, bank, or debt; invoice request remains a draft."""
    paid_at = normalize_datetime(None)

    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        order = select_order(connection, order_id)
        if order is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy đơn bán.")
        request_hash = None
        if payload.request_einvoice:
            if payload.invoice_request_id:
                request_hash = hashlib.sha256(payload.model_dump_json().encode()).hexdigest()
                previous = connection.execute(
                    "SELECT sales_order_id, snapshot, request_hash FROM electronic_invoices WHERE request_id=?",
                    (payload.invoice_request_id,),
                ).fetchone()
                if previous:
                    if (previous["sales_order_id"] == order_id and order["status"] == "PAID"
                            and previous["request_hash"] == request_hash
                            and json.loads(previous["snapshot"])["version"] == order["version"]):
                        return order_to_output(connection, order)
                    raise HTTPException(409, "Yêu cầu đã xử lý. Kiểm tra lại đơn bán.")
        # A retry with the same invoice request above returns its committed result.
        if is_cashier.get() and (order["status"] != "OPEN" or payload.allow_closed_day):
            raise HTTPException(403, "Thu ngân chỉ được thanh toán đơn đang phục vụ.")
        if payload.request_einvoice:
            ensure_einvoice_enabled(connection)
        output = _settle_order(connection, order, payload, paid_at, request_hash)
        enqueue_sale_order(connection, output.id)
        connection.commit()

    notify_cloud_sync()
    if receipt_image.paid(output):
        output.receipt_image_saved = receipt_image.sync_archive(output)
    request_backup(reason="sale-order-debt" if payload.payment_method == "DEBT" else "sale-order-paid")
    return output


@router.post("/orders/{order_id}/void", response_model=SaleOrderOutput)
def void_order(
    order_id: int,
    reason: str | None = Query(default=None, max_length=300),
    expected_version: int | None = None,
    allow_closed_day: bool = False,
    closed_day_reason: str | None = None,
) -> SaleOrderOutput:
    voided_at = normalize_datetime(None)
    reason = (reason or "").translate(str.maketrans("", "", "\r\n\t"))
    reason_clean = clean_text(reason) or "Xóa đơn bán"

    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        order = select_order(connection, order_id)
        if order is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy đơn bán.",
            )
        if order["status"] == "VOID":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Đơn bán đã được xóa.",
            )

        check_order_version(order, expected_version)
        ensure_not_invoiced(order)
        receipts = active_receipts(connection, [order_id])[order_id]
        ensure_sale_days_open(
            connection, order_id, "VOID", order["business_day"], *stored_payment_days(order, receipts),
            allow_closed_day=allow_closed_day,
            closed_day_reason=closed_day_reason,
        )

        if order["einvoice_requested"]:
            log_event(connection, "CANCELLED", details={"order_id": order_id, "reason": reason})
            connection.execute(
                """UPDATE electronic_invoices SET status = 'CANCELLED', updated_at = ?
                   WHERE sales_order_id = ? AND status = 'DRAFT' AND issued_at IS NULL""",
                (voided_at, order_id),
            )

        if order["status"] == "PAID":
            reverse_payment_effects(connection, receipts)
        if bool(order["stock_deducted"]):
            reverse_stock_effects(
                connection,
                order,
                note_prefix="Xóa bán hàng",
                voided_at=voided_at,
            )

        record_order_revision(
            connection,
            order,
            action="DELETE",
            new_total_amount=None,
            items_before=revision_items(connection, order_id),
            items_after=[],
            changed_at=voided_at,
            reason=reason_clean,
        )

        connection.execute(
            """
            UPDATE sales_orders
            SET version = version + 1, status = 'VOID',
                void_reason = ?,
                voided_at = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (reason_clean, voided_at, order_id),
        )
        record(connection, "ORDER_VOID", "ORDER", order_id, code=order["order_code"],
               amount=order["total_amount"], reason=reason_clean)
        enqueue_sale_order(connection, order_id)
        connection.commit()

        row = select_order(connection, order_id)
        assert row is not None
        output = order_to_output(connection, row)

    notify_cloud_sync()
    if order["status"] == "PAID" and order["settlement_status"] == "PAID":
        output.receipt_image_saved = receipt_image.sync_archive(output)
    request_backup(reason="sale-order-voided")
    return output


@router.delete("/orders/{order_id}", response_model=SaleOrderOutput)
def delete_order(
    order_id: int,
    reason: str | None = Query(default=None, max_length=300),
    allow_closed_day: bool = False,
    closed_day_reason: str | None = None,
    expected_version: int | None = None,
) -> SaleOrderOutput:
    return void_order(
        order_id, reason,
        expected_version=expected_version,
        allow_closed_day=allow_closed_day,
        closed_day_reason=closed_day_reason,
    )

