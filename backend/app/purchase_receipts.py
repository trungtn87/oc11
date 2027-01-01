import hashlib
import json
import math
import sqlite3
from decimal import ROUND_HALF_UP, Decimal
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, status
from pydantic import BaseModel, BeforeValidator, Field

from .audit import record
from .backup import request_backup
from .cloud_sync import enqueue_catalog_row, enqueue_purchase_receipt, notify_cloud_sync
from .business_time import business_day, edited_day, vietnam_now, vietnam_time
from .cost_recipes import refresh_cost_alerts_for_items
from .daily_close import ensure_business_day_open
from .database import connect
from .fund_transactions import next_reference_code
from .menu import refresh_menu_cost_alerts_for_items
from .numeric_inputs import PositiveQuantity, serializable_number

MAX_MONEY = 2**63 - 1

router = APIRouter(prefix="/api/purchase-receipts", tags=["purchase-receipts"])


Money = Annotated[int, Field(ge=0, le=MAX_MONEY), BeforeValidator(serializable_number)]


class PurchaseReceiptItemInput(BaseModel):
    item_id: int
    unit_id: int
    quantity: PositiveQuantity
    unit_price: Money
    note: str | None = Field(default=None, max_length=300)


class PurchasePaymentInput(BaseModel):
    account_type: str
    fund_account_id: int


class PurchaseReceiptInput(BaseModel):
    allow_closed_day: bool = False
    closed_day_reason: str | None = None
    client_sync_id: str | None = Field(default=None, max_length=80)
    supplier_id: int
    receipt_time: str
    description: str | None = Field(default=None, max_length=500)
    shipping_fee: Money = 0
    actual_paid_amount: Money | None = None
    goods_paid_amount: Money | None = None
    goods_payable_amount: Money | None = None
    payment_status: str
    payment: PurchasePaymentInput | None = None
    shipping_payment: PurchasePaymentInput | None = None
    replaces_receipt_id: int | None = None
    items: list[PurchaseReceiptItemInput] = Field(min_length=1)


class PurchaseReceiptUpdateInput(PurchaseReceiptInput):
    # Keep this out of the create payload and its Android sync fingerprint.
    expected_version: int | None = Field(default=None, ge=0, strict=True)


class PurchaseReceiptItemOutput(BaseModel):
    id: int
    item_id: int
    item_name: str
    unit_id: int
    unit_name: str
    quantity: float
    conversion_factor: float
    quantity_in_smallest_unit: float
    smallest_unit_name: str
    unit_price: int
    line_total: int
    note: str | None


class PurchaseReceiptOutput(BaseModel):
    id: int
    version: int
    receipt_code: str
    supplier_id: int
    supplier_name: str
    receipt_time: str
    description: str | None
    goods_total: int
    goods_rounding_amount: int = 0
    payable_goods_amount: int
    shipping_fee: int
    total_amount: int
    payable_amount: int
    actual_paid_amount: int | None
    goods_paid_amount: int | None
    payment_status: str
    payment_reference_code: str | None
    batch_payment_id: int | None
    payment_fund_account_id: int | None
    payment_account_type: str | None
    shipping_payment_reference_code: str | None
    shipping_payment_fund_account_id: int | None
    shipping_payment_account_type: str | None
    replaces_receipt_id: int | None
    replaces_receipt_code: str | None
    replacement_receipt_id: int | None
    replacement_receipt_code: str | None
    is_void: bool
    voided_at: str | None
    created_at: str
    updated_at: str | None
    items: list[PurchaseReceiptItemOutput] = []


def clean_text(value: str | None) -> str | None:
    if value is None:
        return None
    value = value.strip()
    return value or None


def normalize_payment_status(value: str) -> str:
    normalized = value.strip().upper()
    if normalized not in {"PAID", "DEBT"}:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Trạng thái thanh toán không hợp lệ.",
        )
    return normalized


def local_receipt_time(value: str) -> str:
    try:
        stamp = vietnam_time(value)
        if value == stamp.isoformat(timespec="minutes"):
            return value
        return stamp.isoformat()
    except (ValueError, OverflowError):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Ngày nhập không hợp lệ.",
        )


def ensure_receipt_days_open(
    connection: sqlite3.Connection,
    receipt_id: int,
    action: str,
    *days: str,
    allow_closed_day: bool,
    closed_day_reason: str | None,
) -> None:
    for day in dict.fromkeys(days):
        ensure_business_day_open(
            connection, day,
            allow_closed_day=allow_closed_day,
            override_reason=closed_day_reason,
            entity_type=f"PURCHASE_RECEIPT_{action}",
            entity_id=str(receipt_id),
        )


def resolve_goods_rounding_amount(
    payment_status: str,
    goods_total: int,
    goods_payable_amount: int | None,
    shipping_fee: int = 0,
    *,
    previous_goods_total: int | None = None,
    previous_rounding: int = 0,
) -> int:
    if payment_status != "DEBT":
        if goods_payable_amount is not None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Phiếu đã thanh toán dùng tiền thực trả cho hàng.",
            )
        return 0
    if goods_payable_amount is None:
        rounding = (
            previous_rounding
            if previous_goods_total is not None and goods_total == previous_goods_total
            else 0
        )
    else:
        if goods_total > 0 and goods_payable_amount <= 0:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Tiền thực trả cho hàng phải lớn hơn 0.",
            )
        rounding = int(goods_payable_amount) - goods_total
    if goods_total + rounding + shipping_fee > MAX_MONEY:
        raise HTTPException(422, "Tổng tiền phải trả vượt giới hạn.")
    return rounding


def resolve_actual_paid_amount(
    payment_status: str,
    total_amount: int,
    requested_amount: int | None,
    *,
    goods_paid_amount: int | None = None,
    shipping_fee: int = 0,
) -> int | None:
    if total_amount > MAX_MONEY:
        raise HTTPException(422, "Tổng tiền phiếu nhập vượt giới hạn.")
    # Legacy clients send actual_paid_amount = total amount including shipping.
    # New clients can send goods_paid_amount = amount withdrawn for goods;
    # shipping_fee is then added exactly once to the total payment.
    if requested_amount is not None and goods_paid_amount is not None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Chỉ nhập một trong tiền thực trả tổng hoặc tiền thực trả hàng.",
        )

    if payment_status != "PAID":
        if requested_amount is not None or goods_paid_amount is not None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Phiếu chưa thanh toán không có tiền thực trả.",
            )
        return None

    actual_paid = (
        int(goods_paid_amount) + shipping_fee
        if goods_paid_amount is not None
        else (total_amount if requested_amount is None else int(requested_amount))
    )
    if actual_paid > MAX_MONEY:
        raise HTTPException(422, "Tiền thực trả vượt giới hạn.")
    if actual_paid < shipping_fee:
        raise HTTPException(422, "Tiền thực trả không thể nhỏ hơn phí vận chuyển.")
    if total_amount > 0 and actual_paid <= 0:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Tiền thực trả phải lớn hơn 0 với phiếu đã thanh toán.",
        )
    return actual_paid


def same_fund(voucher: sqlite3.Row, account: PurchasePaymentInput) -> bool:
    return (
        voucher["fund_account_id"] == account.fund_account_id
        and voucher["account_type"] == account.account_type.strip().upper()
    )


def payment_parts(
    payload: PurchaseReceiptInput,
    goods_total: int,
    actual_paid_amount: int | None,
    previous: dict[str, sqlite3.Row],
) -> dict[str, tuple[PurchasePaymentInput, int]]:
    if not actual_paid_amount:
        return {}
    if payload.payment is None:
        raise HTTPException(422, "Phiếu đã thanh toán cần chọn quỹ/tài khoản tiền hàng.")
    shipping = payload.shipping_payment
    old_shipping = previous.get("SHIPPING")
    old_goods = previous.get("GOODS")
    # A one-fund debt payment has separate ledger rows even for legacy clients.
    # Conversely, the manager pre-fills both funds for a combined voucher.
    if (
        shipping is None
        and old_shipping is not None
        and old_shipping["amount"] == payload.shipping_fee
        and same_fund(old_shipping, payload.payment)
    ):
        shipping = payload.payment
    elif (
        shipping is not None
        and old_goods is not None
        and old_goods["source_component"] is None
        and old_goods["amount"] == actual_paid_amount
        and same_fund(old_goods, payload.payment)
        and same_fund(old_goods, shipping)
    ):
        shipping = None

    if not payload.shipping_fee or shipping is None:
        return {"GOODS": (payload.payment, actual_paid_amount)}

    goods_paid = actual_paid_amount - payload.shipping_fee
    if goods_total > 0 and goods_paid <= 0:
        raise HTTPException(422, "Tiền thực trả cho phần tiền hàng phải lớn hơn 0.")
    parts = {}
    if goods_paid:
        parts["GOODS"] = (payload.payment, goods_paid)
    parts["SHIPPING"] = (shipping, payload.shipping_fee)
    return parts


def next_receipt_code(connection: sqlite3.Connection) -> str:
    row = connection.execute(
        "SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM purchase_receipts"
    ).fetchone()
    return f"NK{int(row['next_id']):06d}"


def ensure_supplier(connection: sqlite3.Connection, supplier_id: int) -> sqlite3.Row:
    row = connection.execute(
        "SELECT id, name FROM suppliers WHERE id = ?",
        (supplier_id,),
    ).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy nhà cung cấp.",
        )
    return row


def get_item_and_conversion(
    connection: sqlite3.Connection,
    item_id: int,
    unit_id: int,
) -> sqlite3.Row:
    row = connection.execute(
        """
        SELECT
            i.id,
            i.name,
            i.is_active,
            i.smallest_unit_id,
            su.name AS smallest_unit_name,
            c.unit_id,
            u.name AS unit_name,
            c.quantity_in_smallest_unit,
            c.is_active AS conversion_active
        FROM items AS i
        JOIN units AS su ON su.id = i.smallest_unit_id
        JOIN item_unit_conversions AS c ON c.item_id = i.id
        JOIN units AS u ON u.id = c.unit_id
        WHERE i.id = ? AND c.unit_id = ?
        """,
        (item_id, unit_id),
    ).fetchone()

    if row is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Đơn vị nhập chưa có quy đổi cho hàng hóa.",
        )
    if not bool(row["is_active"]):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Hàng hóa {row['name']} đang ngừng sử dụng.",
        )
    if not bool(row["conversion_active"]):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Đơn vị {row['unit_name']} đang ngừng sử dụng cho {row['name']}.",
        )
    return row


def prepare_items(
    connection: sqlite3.Connection,
    lines: list[PurchaseReceiptItemInput],
) -> tuple[list[tuple[PurchaseReceiptItemInput, sqlite3.Row, int, float]], int]:
    prepared: list[tuple[PurchaseReceiptItemInput, sqlite3.Row, int, float]] = []
    goods_total = 0

    for line in lines:
        item = get_item_and_conversion(connection, line.item_id, line.unit_id)
        amount = Decimal(str(line.quantity)) * Decimal(line.unit_price)
        if amount > MAX_MONEY:
            raise HTTPException(422, "Thành tiền vượt giới hạn.")
        line_total = int(amount.quantize(Decimal("1"), rounding=ROUND_HALF_UP))
        quantity_in_smallest = (
            line.quantity * float(item["quantity_in_smallest_unit"])
        )
        if not math.isfinite(quantity_in_smallest):
            raise HTTPException(422, "Số lượng quy đổi vượt giới hạn.")
        goods_total += line_total
        prepared.append((line, item, line_total, quantity_in_smallest))

    return prepared, goods_total


def get_or_create_supplier_payment_category(connection: sqlite3.Connection) -> int:
    row = connection.execute(
        """
        SELECT id
        FROM fund_transaction_categories
        WHERE name = ? COLLATE NOCASE AND direction = 'OUT'
        """,
        ("Thanh toán nhà cung cấp",),
    ).fetchone()
    if row is not None:
        return int(row["id"])

    cursor = connection.execute(
        """
        INSERT INTO fund_transaction_categories (
            name, direction, is_active, sort_order
        )
        VALUES (?, 'OUT', 1, 0)
        """,
        ("Thanh toán nhà cung cấp",),
    )
    category_id = int(cursor.lastrowid)
    enqueue_catalog_row(connection, "fund_transaction_categories", category_id)
    return category_id


def next_payment_reference(
    connection: sqlite3.Connection,
    transaction_time: str,
) -> str:
    return next_reference_code(connection, "OUT", transaction_time)


def create_payment_transaction(
    connection: sqlite3.Connection,
    *,
    receipt_id: int,
    receipt_code: str,
    supplier_name: str,
    amount: int,
    transaction_time: str,
    transaction_day: str,
    account_type: str,
    fund_account_id: int,
    component: str | None,
    reference_code_override: str | None = None,
) -> str:
    if amount <= 0:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Số tiền thanh toán phải lớn hơn 0.",
        )

    normalized_type = account_type.strip().upper()
    if normalized_type not in {"CASH", "BANK"}:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Loại tiền không hợp lệ.",
        )

    normalized_component = component.strip().upper() if component else None
    if normalized_component not in {None, "GOODS", "SHIPPING"}:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Phần thanh toán không hợp lệ.",
        )

    account = connection.execute(
        """
        SELECT id, type, current_balance, is_active
        FROM fund_accounts
        WHERE id = ?
        """,
        (fund_account_id,),
    ).fetchone()
    if account is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy quỹ/tài khoản.",
        )
    if account["type"] != normalized_type:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Quỹ/tài khoản không đúng loại tiền.",
        )
    if not bool(account["is_active"]):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Quỹ/tài khoản đang ngừng sử dụng.",
        )
    if int(account["current_balance"]) < amount:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Số dư quỹ/tài khoản không đủ.",
        )

    category_id = get_or_create_supplier_payment_category(connection)
    reference_code = (
        reference_code_override
        or next_payment_reference(connection, transaction_time)
    )
    if normalized_component == "GOODS":
        description = f"Tiền hàng phiếu nhập {receipt_code} - {supplier_name}"
    elif normalized_component == "SHIPPING":
        description = f"Phí vận chuyển phiếu nhập {receipt_code} - {supplier_name}"
    else:
        description = f"Thanh toán phiếu nhập {receipt_code} - {supplier_name}"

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
        VALUES (?, ?, ?, 'NORMAL', ?, 'OUT', ?, 'PURCHASE_RECEIPT', ?, ?, ?, ?, CURRENT_TIMESTAMP, 0)
        """,
        (
            fund_account_id,
            transaction_time,
            transaction_day,
            category_id,
            amount,
            str(receipt_id),
            normalized_component,
            reference_code,
            description,
        ),
    )
    connection.execute(
        """
        UPDATE fund_accounts
        SET current_balance = current_balance - ?
        WHERE id = ?
        """,
        (amount, fund_account_id),
    )
    return reference_code


def active_payments(
    connection: sqlite3.Connection, receipt: sqlite3.Row
) -> dict[str, sqlite3.Row]:
    query = """
        SELECT ft.id, ft.fund_account_id, fa.type AS account_type, ft.amount,
               ft.source_component, ft.transaction_time, ft.business_day, ft.reference_code
        FROM fund_transactions ft JOIN fund_accounts fa ON fa.id = ft.fund_account_id
        WHERE ft.direction = 'OUT' AND ft.is_void = 0
    """
    source_id = str(receipt["id"])
    rows = connection.execute(
        query + " AND ft.source_type = 'PURCHASE_RECEIPT' AND ft.source_id = ?",
        (source_id,),
    ).fetchall()
    # A later edit can add linked shipping while the unchanged goods voucher
    # still belongs to the receipt only by its legacy reference.
    if receipt["payment_reference_code"] and all(row["source_component"] == "SHIPPING" for row in rows):
        rows.extend(connection.execute(
            query + """
                AND ft.reference_code = ?
                AND (ft.source_component IS NULL OR ft.source_component = 'GOODS')
                AND (ft.source_type = 'PURCHASE_RECEIPT' OR ft.source_type IS NULL)
                AND (NULLIF(ft.source_id, '') IS NULL OR ft.source_id = ?)
            """,
            (receipt["payment_reference_code"], source_id),
        ))

    # A combined voucher occupies the goods slot. Never guess between duplicates.
    payments = {row["source_component"] or "GOODS": row for row in rows}
    expected = receipt["actual_paid_amount"]
    if expected is None:
        expected = receipt["total_amount"]
    if len(payments) != len(rows) or sum(row["amount"] for row in rows) != expected:
        raise HTTPException(409, "Các phiếu chi không khớp phiếu nhập. Cần kiểm tra lại.")
    return payments


def reverse_payment(connection: sqlite3.Connection, payment: sqlite3.Row) -> None:
    connection.execute(
        "UPDATE fund_accounts SET current_balance = current_balance + ? WHERE id = ?",
        (payment["amount"], payment["fund_account_id"]),
    )
    connection.execute("UPDATE fund_transactions SET is_void = 1 WHERE id = ?", (payment["id"],))


def apply_payments(
    connection: sqlite3.Connection,
    receipt_id: int,
    receipt_code: str,
    supplier_name: str,
    receipt_time: str,
    receipt_day: str,
    payload: PurchaseReceiptInput,
    *,
    goods_total: int,
    actual_paid_amount: int | None,
    previous: dict[str, sqlite3.Row],
    previous_shipping_fee: int = 0,
) -> str | None:
    parts = payment_parts(payload, goods_total, actual_paid_amount, previous)
    combined = payload.shipping_fee > 0 and "SHIPPING" not in parts

    # Refund all changed components before debiting any replacement accounts.
    goods_reference = None
    changed_references = []
    for component, old in previous.items():
        if component in parts:
            account, amount = parts[component]
            if old["amount"] == amount and same_fund(old, account):
                if component == "GOODS":
                    goods_reference = old["reference_code"]
                del parts[component]
                continue
        changed_references.append(old["reference_code"])
        reverse_payment(connection, old)

    for component, (account, amount) in parts.items():
        old = previous.get(component)
        # Splitting a previously paid combined voucher carries its payment
        # date to shipping, but the new component needs its own reference.
        prior_payment = old
        if old is None and component == "SHIPPING" and previous_shipping_fee:
            prior_payment = previous.get("GOODS")
        elif old is None and combined:
            prior_payment = previous.get("SHIPPING")
        reference = create_payment_transaction(
            connection,
            receipt_id=receipt_id,
            receipt_code=receipt_code,
            supplier_name=supplier_name,
            amount=amount,
            transaction_time=prior_payment["transaction_time"] if prior_payment else receipt_time,
            transaction_day=prior_payment["business_day"] if prior_payment else receipt_day,
            account_type=account.account_type,
            fund_account_id=account.fund_account_id,
            component=None if combined else component,
            reference_code_override=old["reference_code"] if old else None,
        )
        changed_references.append(reference)
        if component == "GOODS":
            goods_reference = reference
    if changed_references:
        record(connection, "PURCHASE_PAYMENT", "PURCHASE", receipt_id, code=receipt_code,
               reference=", ".join(dict.fromkeys(filter(None, changed_references))), amount=actual_paid_amount)
    return goods_reference


def insert_receipt_lines(
    connection: sqlite3.Connection,
    *,
    receipt_id: int,
    receipt_code: str,
    receipt_time: str,
    prepared_items: list[
        tuple[PurchaseReceiptItemInput, sqlite3.Row, int, float]
    ],
) -> None:
    for line, item, line_total, quantity_in_smallest in prepared_items:
        item_cursor = connection.execute(
            """
            INSERT INTO purchase_receipt_items (
                purchase_receipt_id,
                item_id,
                unit_id,
                quantity,
                conversion_factor,
                quantity_in_smallest_unit,
                unit_price,
                line_total,
                note
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                receipt_id,
                line.item_id,
                line.unit_id,
                line.quantity,
                float(item["quantity_in_smallest_unit"]),
                quantity_in_smallest,
                line.unit_price,
                line_total,
                clean_text(line.note),
            ),
        )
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
            VALUES (?, ?, ?, 'PURCHASE_RECEIPT', ?, ?, ?, CURRENT_TIMESTAMP)
            """,
            (
                line.item_id,
                receipt_time,
                quantity_in_smallest,
                str(receipt_id),
                str(int(item_cursor.lastrowid)),
                f"Nhập hàng {receipt_code}",
            ),
        )


def payment_lookup(component: str) -> str:
    # Prefer a live component, then the old goods reference/combined payment.
    # Historical payments are still visible when inspecting void documents.
    source = "ft.source_type = 'PURCHASE_RECEIPT' AND ft.source_id = CAST(r.id AS TEXT)"
    matches = [f"{source} AND ft.source_component = '{component}'"]
    if component == "GOODS":
        matches.extend([
            f"{source} AND ft.source_component IS NULL",
            "ft.reference_code = NULLIF(r.payment_reference_code, '') "
            "AND (ft.source_component IS NULL OR ft.source_component = 'GOODS') "
            "AND (ft.source_type = 'PURCHASE_RECEIPT' OR ft.source_type IS NULL) "
            "AND (NULLIF(ft.source_id, '') IS NULL OR ft.source_id = CAST(r.id AS TEXT))",
        ])
    lookups = [
        f"(SELECT ft.id FROM fund_transactions ft JOIN fund_accounts fa ON fa.id = ft.fund_account_id "
        f"WHERE ft.direction = 'OUT' AND {match} {active} ORDER BY ft.id DESC LIMIT 1)"
        for active in ("AND ft.is_void = 0", "AND r.is_void = 1") for match in matches
    ]
    single = "COALESCE(" + ", ".join(lookups) + ")"
    batch = (
        "CASE WHEN COALESCE((SELECT bt.source_component FROM fund_transactions bt WHERE bt.id = r.batch_payment_id), '') "
        "!= 'SHIPPING' THEN r.batch_payment_id END"
        if component == "GOODS"
        else "CASE WHEN r.shipping_fee > 0 THEN COALESCE(("
             "SELECT st.id FROM fund_transactions bt "
             "JOIN fund_transactions st ON st.group_id = bt.group_id "
             "WHERE bt.id = r.batch_payment_id AND bt.group_id IS NOT NULL "
             "AND st.source_type = 'PURCHASE_RECEIPT_BATCH' AND st.source_component = 'SHIPPING' "
             "ORDER BY st.id DESC LIMIT 1"
             "), r.batch_payment_id) END"
    )
    return f"CASE WHEN r.batch_payment_id IS NOT NULL THEN {batch} ELSE {single} END"


RECEIPT_HEADERS = f"""
    SELECT r.*, s.name AS supplier_name, goods.fund_account_id AS payment_fund_account_id,
           ga.type AS payment_account_type, shipping.reference_code AS shipping_payment_reference_code,
           shipping.fund_account_id AS shipping_payment_fund_account_id, sa.type AS shipping_payment_account_type,
           original.receipt_code AS replaces_receipt_code, replacement.id AS replacement_receipt_id,
           replacement.receipt_code AS replacement_receipt_code
    FROM purchase_receipts r JOIN suppliers s ON s.id = r.supplier_id
    LEFT JOIN fund_transactions goods ON goods.id = {payment_lookup("GOODS")}
    LEFT JOIN fund_accounts ga ON ga.id = goods.fund_account_id
    LEFT JOIN fund_transactions shipping ON shipping.id = {payment_lookup("SHIPPING")}
    LEFT JOIN fund_accounts sa ON sa.id = shipping.fund_account_id
    LEFT JOIN purchase_receipts original ON original.id = r.replaces_receipt_id
    LEFT JOIN purchase_receipts replacement ON replacement.id = (
        SELECT id FROM purchase_receipts WHERE replaces_receipt_id = r.id AND is_void = 0
        ORDER BY id DESC LIMIT 1)
"""


def select_receipt(connection: sqlite3.Connection, receipt_id: int) -> sqlite3.Row | None:
    return connection.execute(RECEIPT_HEADERS + " WHERE r.id = ?", (receipt_id,)).fetchone()


def check_receipt_version(receipt: sqlite3.Row, expected: int | None) -> None:
    if expected is not None and receipt["version"] != expected:
        raise HTTPException(409, {
            "code": "PURCHASE_RECEIPT_CHANGED",
            "message": f"Phiếu nhập {receipt['receipt_code']} đã thay đổi. Hãy kiểm tra lại trước khi tiếp tục.",
        })


def select_receipt_items(
    connection: sqlite3.Connection,
    receipt_id: int,
) -> list[sqlite3.Row]:
    return connection.execute(
        """
        SELECT
            pri.id,
            pri.item_id,
            i.name AS item_name,
            pri.unit_id,
            u.name AS unit_name,
            pri.quantity,
            pri.conversion_factor,
            pri.quantity_in_smallest_unit,
            su.name AS smallest_unit_name,
            pri.unit_price,
            pri.line_total,
            pri.note
        FROM purchase_receipt_items AS pri
        JOIN items AS i ON i.id = pri.item_id
        JOIN units AS u ON u.id = pri.unit_id
        JOIN units AS su ON su.id = i.smallest_unit_id
        WHERE pri.purchase_receipt_id = ?
        ORDER BY pri.id
        """,
        (receipt_id,),
    ).fetchall()


def select_active_replacement(
    connection: sqlite3.Connection,
    receipt_id: int,
) -> sqlite3.Row | None:
    return connection.execute(
        """
        SELECT id, receipt_code
        FROM purchase_receipts
        WHERE replaces_receipt_id = ?
          AND is_void = 0
        ORDER BY id DESC
        LIMIT 1
        """,
        (receipt_id,),
    ).fetchone()


def row_to_output(
    connection: sqlite3.Connection,
    row: sqlite3.Row,
    *,
    include_items: bool = True,
) -> PurchaseReceiptOutput:
    items: list[PurchaseReceiptItemOutput] = []
    if include_items:
        items = [
            PurchaseReceiptItemOutput(
                id=item["id"],
                item_id=item["item_id"],
                item_name=item["item_name"],
                unit_id=item["unit_id"],
                unit_name=item["unit_name"],
                quantity=item["quantity"],
                conversion_factor=item["conversion_factor"],
                quantity_in_smallest_unit=item["quantity_in_smallest_unit"],
                smallest_unit_name=item["smallest_unit_name"],
                unit_price=item["unit_price"],
                line_total=item["line_total"],
                note=item["note"],
            )
            for item in select_receipt_items(connection, row["id"])
        ]

    goods_total = int(row["goods_total"])
    goods_rounding = int(row["goods_rounding_amount"] or 0)
    payable_goods_amount = goods_total + goods_rounding
    payable_amount = int(row["total_amount"]) + goods_rounding
    return PurchaseReceiptOutput(
        id=row["id"],
        version=row["version"],
        receipt_code=row["receipt_code"],
        supplier_id=row["supplier_id"],
        supplier_name=row["supplier_name"],
        receipt_time=row["receipt_time"],
        description=row["description"],
        goods_total=goods_total,
        goods_rounding_amount=goods_rounding,
        payable_goods_amount=payable_goods_amount,
        shipping_fee=row["shipping_fee"],
        total_amount=row["total_amount"],
        payable_amount=payable_amount,
        actual_paid_amount=(
            row["actual_paid_amount"]
            if row["actual_paid_amount"] is not None
            else (
                row["total_amount"]
                if row["payment_status"] == "PAID"
                else None
            )
        ),
        goods_paid_amount=(
            (
                (row["actual_paid_amount"] if row["actual_paid_amount"] is not None
                 else row["total_amount"]) - row["shipping_fee"]
            )
            if row["payment_status"] == "PAID" else None
        ),
        payment_status=row["payment_status"],
        payment_reference_code=row["payment_reference_code"],
        batch_payment_id=row["batch_payment_id"],
        payment_fund_account_id=row["payment_fund_account_id"],
        payment_account_type=row["payment_account_type"],
        shipping_payment_reference_code=row["shipping_payment_reference_code"],
        shipping_payment_fund_account_id=row["shipping_payment_fund_account_id"],
        shipping_payment_account_type=row["shipping_payment_account_type"],
        replaces_receipt_id=row["replaces_receipt_id"],
        replaces_receipt_code=row["replaces_receipt_code"],
        replacement_receipt_id=row["replacement_receipt_id"],
        replacement_receipt_code=row["replacement_receipt_code"],
        is_void=bool(row["is_void"]),
        voided_at=row["voided_at"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        items=items,
    )


def validate_replacement(
    connection: sqlite3.Connection,
    replaces_receipt_id: int | None,
) -> None:
    if replaces_receipt_id is None:
        return

    old = select_receipt(connection, replaces_receipt_id)
    if old is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy phiếu nhập cần thay thế.",
        )
    if not bool(old["is_void"]):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Chỉ được nhập lại từ phiếu đã hủy.",
        )

    replacement = select_active_replacement(connection, replaces_receipt_id)
    if replacement is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Phiếu này đã được thay thế bởi {replacement['receipt_code']}.",
        )


@router.get("", response_model=list[PurchaseReceiptOutput])
def list_purchase_receipts(
    supplier_id: int | None = Query(default=None),
    payment_status: str | None = Query(default=None),
    search: str | None = Query(default=None),
) -> list[PurchaseReceiptOutput]:
    where, params = receipt_filters(supplier_id, payment_status, search)
    with connect() as connection:
        return receipt_rows(connection, where, params)


def receipt_filters(supplier_id, payment_status, search):
    conditions: list[str] = []
    params: list[object] = []

    if supplier_id is not None:
        conditions.append("r.supplier_id = ?")
        params.append(supplier_id)

    if payment_status:
        conditions.append("r.payment_status = ?")
        params.append(normalize_payment_status(payment_status))

    if search and search.strip():
        keyword = f"%{search.strip()}%"
        conditions.append(
            "(r.receipt_code LIKE ? OR s.name LIKE ? OR COALESCE(r.description, '') LIKE ?)"
        )
        params.extend([keyword, keyword, keyword])

    where = f"WHERE {' AND '.join(conditions)}" if conditions else ""

    return where, params


def receipt_rows(connection, where, params, *, limit=None, offset=0):
    query = RECEIPT_HEADERS + f" {where} ORDER BY r.receipt_time DESC, r.id DESC"
    if limit is not None:
        query += " LIMIT ? OFFSET ?"
        params = [*params, limit, offset]
    return [row_to_output(connection, row, include_items=False)
            for row in connection.execute(query, params)]


class ReceiptPage(BaseModel):
    items: list[PurchaseReceiptOutput]
    total_count: int
    page: int


@router.get("/page", response_model=ReceiptPage)
def purchase_receipt_page(page: int = Query(1, ge=1, le=2_147_483_647),
                          page_size: int = Query(30, ge=1, le=100),
                          supplier_id: int | None = None, payment_status: str | None = None,
                          search: str | None = None):
    where, params = receipt_filters(supplier_id, payment_status, search)
    with connect() as connection:
        connection.execute("BEGIN")
        count = connection.execute(
            "SELECT COUNT(*) FROM purchase_receipts r JOIN suppliers s ON s.id = r.supplier_id " + where, params
        ).fetchone()[0]
        page = min(page, max(1, (count + page_size - 1) // page_size))
        rows = receipt_rows(connection, where, params, limit=page_size, offset=(page - 1) * page_size)
        return ReceiptPage(items=rows, total_count=count, page=page)


@router.get("/{receipt_id}", response_model=PurchaseReceiptOutput)
def get_purchase_receipt(receipt_id: int) -> PurchaseReceiptOutput:
    with connect() as connection:
        # Read the version and its item lines from the same snapshot.
        connection.execute("BEGIN")
        row = select_receipt(connection, receipt_id)
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy phiếu nhập.",
            )
        return row_to_output(connection, row)


def purchase_hash(payload: PurchaseReceiptInput) -> str:
    # Preserve the original Android fingerprint across upgrades and override retries.
    data = payload.model_dump(
        mode="json", exclude={"client_sync_id", "allow_closed_day", "closed_day_reason"}
    )
    if payload.goods_payable_amount is None:
        data.pop("goods_payable_amount", None)
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


@router.post(
    "",
    response_model=PurchaseReceiptOutput,
    status_code=status.HTTP_201_CREATED,
)
def create_purchase_receipt(payload: PurchaseReceiptInput) -> PurchaseReceiptOutput:
    payment_status = normalize_payment_status(payload.payment_status)
    receipt_time = local_receipt_time(payload.receipt_time)

    if payment_status == "DEBT" and (
        payload.payment is not None or payload.shipping_payment is not None
    ):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Phiếu trả nợ chưa được chọn quỹ/tài khoản thanh toán.",
        )

    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        sync_id = (payload.client_sync_id or "").strip() or None
        if sync_id:
            existing_sync = connection.execute(
                """
                SELECT id, receipt_code, client_payload_hash
                FROM purchase_receipts
                WHERE client_sync_id = ?
                LIMIT 1
                """,
                (sync_id,),
            ).fetchone()
            if existing_sync is not None:
                if existing_sync["client_payload_hash"] != purchase_hash(payload):
                    raise HTTPException(409, detail={
                        "code": "SYNC_ID_REUSED",
                        "server_code": existing_sync["receipt_code"],
                        "message": "Mã đồng bộ đã dùng cho phiếu nhập khác. Cần đối chiếu.",
                    })
                existing_row = select_receipt(connection, int(existing_sync["id"]))
                assert existing_row is not None
                return row_to_output(connection, existing_row)

        validate_replacement(connection, payload.replaces_receipt_id)
        supplier = ensure_supplier(connection, payload.supplier_id)
        prepared_items, goods_total = prepare_items(connection, payload.items)
        total_amount = goods_total + payload.shipping_fee
        goods_rounding_amount = resolve_goods_rounding_amount(
            payment_status,
            goods_total,
            payload.goods_payable_amount,
            payload.shipping_fee,
        )
        actual_paid_amount = resolve_actual_paid_amount(
            payment_status,
            total_amount,
            payload.actual_paid_amount,
            goods_paid_amount=payload.goods_paid_amount,
            shipping_fee=payload.shipping_fee,
        )
        receipt_code = next_receipt_code(connection)

        receipt_day = business_day(receipt_time).isoformat()
        cursor = connection.execute(
            """
            INSERT INTO purchase_receipts (
                receipt_code,
                client_sync_id,
                client_payload_hash,
                supplier_id,
                receipt_time,
                business_day,
                description,
                goods_total,
                goods_rounding_amount,
                shipping_fee,
                total_amount,
                actual_paid_amount,
                payment_status,
                replaces_receipt_id,
                created_at,
                updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            """,
            (
                receipt_code,
                sync_id,
                purchase_hash(payload) if sync_id else None,
                payload.supplier_id,
                receipt_time,
                receipt_day,
                clean_text(payload.description),
                goods_total,
                goods_rounding_amount,
                payload.shipping_fee,
                total_amount,
                actual_paid_amount,
                payment_status,
                payload.replaces_receipt_id,
            ),
        )
        receipt_id = int(cursor.lastrowid)
        ensure_receipt_days_open(
            connection, receipt_id, "CREATE", receipt_day,
            allow_closed_day=payload.allow_closed_day,
            closed_day_reason=payload.closed_day_reason,
        )

        insert_receipt_lines(
            connection,
            receipt_id=receipt_id,
            receipt_code=receipt_code,
            receipt_time=receipt_time,
            prepared_items=prepared_items,
        )

        if actual_paid_amount:
            payment_reference = apply_payments(
                connection, receipt_id, receipt_code, supplier["name"], receipt_time, receipt_day,
                payload, goods_total=goods_total, actual_paid_amount=actual_paid_amount, previous={},
            )
            connection.execute(
                "UPDATE purchase_receipts SET payment_reference_code = ? WHERE id = ?",
                (payment_reference, receipt_id),
            )
        # The connection context commits only after the response is built.
        enqueue_purchase_receipt(connection, receipt_id, "CREATE")
        row = select_receipt(connection, receipt_id)
        assert row is not None
        output = row_to_output(connection, row)

    notify_cloud_sync()
    affected_item_ids = [line.item_id for line in payload.items]
    refresh_cost_alerts_for_items(affected_item_ids)
    refresh_menu_cost_alerts_for_items(affected_item_ids)
    request_backup(reason="purchase-receipt-created")
    return output


@router.put("/{receipt_id}", response_model=PurchaseReceiptOutput)
def update_purchase_receipt(
    receipt_id: int,
    payload: PurchaseReceiptUpdateInput,
) -> PurchaseReceiptOutput:
    payment_status = normalize_payment_status(payload.payment_status)
    receipt_time = local_receipt_time(payload.receipt_time)

    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        existing = select_receipt(connection, receipt_id)
        if existing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy phiếu nhập.",
            )
        check_receipt_version(existing, payload.expected_version)
        if bool(existing["is_void"]):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Phiếu đã hủy không thể sửa.",
            )

        if existing["batch_payment_id"] is not None:
            raise HTTPException(409, "Không thể sửa riêng phiếu nhập đã thanh toán gộp.")
        existing_status = str(existing["payment_status"])
        if payment_status != existing_status:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Không được đổi trạng thái thanh toán khi sửa phiếu. Dùng chức năng Trả nợ hoặc Hủy khi cần.",
            )

        supplier = ensure_supplier(connection, payload.supplier_id)

        payments = active_payments(connection, existing) if existing_status == "PAID" else {}
        receipt_day = edited_day(receipt_time, existing["receipt_time"], existing["business_day"])
        ensure_receipt_days_open(
            connection, receipt_id, "UPDATE", existing["business_day"], receipt_day,
            *(row["business_day"] for row in payments.values()),
            allow_closed_day=payload.allow_closed_day,
            closed_day_reason=payload.closed_day_reason,
        )

        if existing_status == "PAID":
            existing_items = select_receipt_items(connection, receipt_id)
            if len(existing_items) != len(payload.items):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Không thể sửa hàng hóa trên phiếu đã thanh toán. Hãy dùng Hủy để nhập lại.",
                )

            for old_item, new_item in zip(existing_items, payload.items):
                same_line = (
                    int(old_item["item_id"]) == new_item.item_id
                    and int(old_item["unit_id"]) == new_item.unit_id
                    and abs(float(old_item["quantity"]) - new_item.quantity) < 1e-9
                    and int(old_item["unit_price"]) == new_item.unit_price
                )
                if not same_line:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Không thể sửa hàng hóa, số lượng hoặc đơn giá trên phiếu đã thanh toán. Hãy dùng Hủy để nhập lại.",
                    )

                if clean_text(old_item["note"]) != clean_text(new_item.note):
                    connection.execute(
                        "UPDATE purchase_receipt_items SET note = ? WHERE id = ?",
                        (clean_text(new_item.note), old_item["id"]),
                    )

            goods_total = int(existing["goods_total"])
            resolve_goods_rounding_amount(
                existing_status,
                goods_total,
                payload.goods_payable_amount,
                payload.shipping_fee,
            )
            new_total_amount = goods_total + payload.shipping_fee
            requested_amount = payload.actual_paid_amount
            if requested_amount is None and payload.goods_paid_amount is None:
                # Keep any rounding of the goods payment when only metadata or shipping changes.
                if existing["actual_paid_amount"] is not None:
                    paid_goods = existing["actual_paid_amount"] - existing["shipping_fee"]
                    requested_amount = paid_goods + payload.shipping_fee
            new_actual_paid_amount = resolve_actual_paid_amount(
                existing_status,
                new_total_amount,
                requested_amount,
                goods_paid_amount=payload.goods_paid_amount,
                shipping_fee=payload.shipping_fee,
            )
            payment_reference = apply_payments(
                connection, receipt_id, existing["receipt_code"], supplier["name"], receipt_time, receipt_day,
                payload, goods_total=goods_total, actual_paid_amount=new_actual_paid_amount,
                previous=payments, previous_shipping_fee=existing["shipping_fee"],
            )

            connection.execute(
                """
                UPDATE purchase_receipts
                SET version = version + 1,
                    supplier_id = ?,
                    receipt_time = ?,
                    business_day = ?,
                    description = ?,
                    shipping_fee = ?,
                    total_amount = ?,
                    actual_paid_amount = ?,
                    payment_reference_code = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (
                    payload.supplier_id,
                    receipt_time,
                    receipt_day,
                    clean_text(payload.description),
                    payload.shipping_fee,
                    new_total_amount,
                    new_actual_paid_amount,
                    payment_reference,
                    receipt_id,
                ),
            )
            connection.execute(
                """
                UPDATE inventory_movements
                SET movement_time = ?
                WHERE source_type = 'PURCHASE_RECEIPT'
                  AND source_id = ?
                """,
                (receipt_time, str(receipt_id)),
            )
            backup_reason = "purchase-receipt-paid-metadata-updated"
            affected_item_ids: list[int] = []
        else:
            if payload.payment is not None or payload.shipping_payment is not None:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Phiếu trả nợ chưa được chọn quỹ/tài khoản thanh toán.",
                )

            prepared_items, goods_total = prepare_items(connection, payload.items)
            total_amount = goods_total + payload.shipping_fee
            goods_rounding_amount = resolve_goods_rounding_amount(
                existing_status,
                goods_total,
                payload.goods_payable_amount,
                payload.shipping_fee,
                previous_goods_total=int(existing["goods_total"]),
                previous_rounding=int(existing["goods_rounding_amount"] or 0),
            )
            actual_paid_amount = resolve_actual_paid_amount(
                existing_status,
                total_amount,
                payload.actual_paid_amount,
                goods_paid_amount=payload.goods_paid_amount,
                shipping_fee=payload.shipping_fee,
            )

            old_item_ids = [
                int(item["item_id"])
                for item in select_receipt_items(connection, receipt_id)
            ]

            connection.execute(
                """
                DELETE FROM inventory_movements
                WHERE source_type = 'PURCHASE_RECEIPT'
                  AND source_id = ?
                """,
                (str(receipt_id),),
            )
            connection.execute(
                "DELETE FROM purchase_receipt_items WHERE purchase_receipt_id = ?",
                (receipt_id,),
            )
            connection.execute(
                """
                UPDATE purchase_receipts
                SET version = version + 1,
                    supplier_id = ?,
                    receipt_time = ?,
                    business_day = ?,
                    description = ?,
                    goods_total = ?,
                    goods_rounding_amount = ?,
                    shipping_fee = ?,
                    total_amount = ?,
                    actual_paid_amount = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (
                    payload.supplier_id,
                    receipt_time,
                    receipt_day,
                    clean_text(payload.description),
                    goods_total,
                    goods_rounding_amount,
                    payload.shipping_fee,
                    total_amount,
                    actual_paid_amount,
                    receipt_id,
                ),
            )
            insert_receipt_lines(
                connection,
                receipt_id=receipt_id,
                receipt_code=existing["receipt_code"],
                receipt_time=receipt_time,
                prepared_items=prepared_items,
            )
            backup_reason = "purchase-receipt-updated"
            affected_item_ids = list(
                set(old_item_ids + [line.item_id for line in payload.items])
            )

        enqueue_purchase_receipt(connection, receipt_id, "UPDATE")
        row = select_receipt(connection, receipt_id)
        assert row is not None
        output = row_to_output(connection, row)

    notify_cloud_sync()
    if affected_item_ids:
        refresh_cost_alerts_for_items(affected_item_ids)
        refresh_menu_cost_alerts_for_items(affected_item_ids)
    request_backup(reason=backup_reason)
    return output


@router.post(
    "/{receipt_id}/void-for-reentry",
    response_model=PurchaseReceiptOutput,
)
def void_purchase_receipt_for_reentry(
    receipt_id: int,
    allow_closed_day: bool = False,
    closed_day_reason: str | None = None,
    expected_version: Annotated[int | None, Query(ge=0)] = None,
) -> PurchaseReceiptOutput:
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        receipt = select_receipt(connection, receipt_id)
        if receipt is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy phiếu nhập.",
            )
        check_receipt_version(receipt, expected_version)
        if bool(receipt["is_void"]):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Phiếu nhập đã được hủy trước đó.",
            )
        if receipt["batch_payment_id"] is not None:
            raise HTTPException(409, "Không thể hủy riêng phiếu nhập đã thanh toán gộp.")
        if receipt["payment_status"] != "PAID":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Chỉ phiếu đã thanh toán mới dùng Hủy để nhập lại.",
            )

        payments = active_payments(connection, receipt)
        void_time = vietnam_now()
        ensure_receipt_days_open(
            connection, receipt_id, "VOID", receipt["business_day"], business_day(void_time).isoformat(),
            *(row["business_day"] for row in payments.values()),
            allow_closed_day=allow_closed_day,
            closed_day_reason=closed_day_reason,
        )
        for payment in payments.values():
            reverse_payment(connection, payment)

        receipt_items = select_receipt_items(connection, receipt_id)
        affected_item_ids = [int(item["item_id"]) for item in receipt_items]
        for item in receipt_items:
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
                VALUES (?, ?, ?, 'PURCHASE_RECEIPT_VOID', ?, ?, ?, CURRENT_TIMESTAMP)
                """,
                (
                    item["item_id"],
                    void_time,
                    -float(item["quantity_in_smallest_unit"]),
                    str(receipt_id),
                    str(item["id"]),
                    f"Hủy để nhập lại {receipt['receipt_code']}",
                ),
            )

        connection.execute(
            """
            UPDATE purchase_receipts
            SET version = version + 1,
                is_void = 1,
                voided_at = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (void_time, receipt_id),
        )

        record(connection, "PURCHASE_VOID", "PURCHASE", receipt_id,
               code=receipt["receipt_code"], amount=receipt["total_amount"])
        enqueue_purchase_receipt(connection, receipt_id, "VOID")
        row = select_receipt(connection, receipt_id)
        assert row is not None
        output = row_to_output(connection, row)

    notify_cloud_sync()
    refresh_cost_alerts_for_items(affected_item_ids)
    refresh_menu_cost_alerts_for_items(affected_item_ids)
    request_backup(reason="purchase-receipt-voided")
    return output
