import hashlib
import json
import sqlite3
import uuid
from datetime import date, datetime
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, status
from pydantic import BaseModel, Field, field_validator

from .audit import record
from .backup import request_backup
from .cloud_sync import enqueue_catalog_row, enqueue_fund_tx, enqueue_outbox, notify_cloud_sync
from .business_time import business_day, edited_day, vietnam_time
from .daily_close import ensure_business_day_open
from .database import connect

router = APIRouter(prefix="/api/fund-transactions", tags=["fund-transactions"])


TRANSACTION_TYPES = {
    "NORMAL",
    "TRANSFER",
    "BALANCE_ADJUSTMENT",
    "OPENING_BALANCE",
}


class LinkedReceipt(BaseModel):
    id: int
    receipt_code: str
    total_amount: int


class BatchPaymentPart(BaseModel):
    id: int
    reference_code: str
    fund_account_id: int
    fund_account_name: str
    source_component: str | None
    amount: int


class PurchaseBatchDetail(BaseModel):
    reference_code: str
    fund_account_id: int
    fund_account_name: str
    supplier_name: str
    amount: int
    receipts: list[LinkedReceipt]
    payments: list[BatchPaymentPart] = Field(default_factory=list)


class FundTransactionOutput(BaseModel):
    batch_receipts: list[LinkedReceipt] = Field(default_factory=list)
    id: int
    fund_account_id: int
    fund_account_name: str
    account_type: str
    transaction_time: str
    transaction_type: str
    category_id: int | None
    category_name: str | None
    direction: str
    amount: int
    reference_code: str | None
    source_type: str | None
    source_id: str | None
    source_component: str | None = None
    source_reference_code: str | None
    description: str | None
    note: str | None
    running_balance: int
    can_edit: bool


class FundTransactionListOutput(BaseModel):
    opening_balance: int
    total_in: int
    total_out: int
    closing_balance: int
    items: list[FundTransactionOutput]


class DebtReceipt(BaseModel):
    id: int = Field(gt=0, le=2**63 - 1)
    total_amount: int = Field(gt=0, le=2**63 - 1)
    shipping_fee: int = Field(ge=0, le=2**63 - 1)


class PurchaseBatch(BaseModel):
    supplier_id: int = Field(gt=0)
    receipts: list[DebtReceipt] = Field(min_length=2)


class VoucherInput(BaseModel):
    transaction_time: str
    allow_closed_day: bool = False
    closed_day_reason: str | None = None

    @field_validator("transaction_time")
    @classmethod
    def local_transaction_time(cls, value: str) -> str:
        try:
            stamp = vietnam_time(value)
        except (ValueError, OverflowError) as exc:
            raise ValueError("Ngày chứng từ không hợp lệ.") from exc
        # Preserve minute precision for existing local forms.
        if value == stamp.isoformat(timespec="minutes"):
            return value
        return stamp.isoformat()


class FundTransactionCreateInput(VoucherInput):
    client_sync_id: uuid.UUID | None = None
    purchase_batch: PurchaseBatch | None = None
    account_type: str
    fund_account_id: int
    direction: str
    transaction_type: str
    category_id: int | None = None
    amount: int | None = Field(default=None, ge=1, le=2**63 - 1)
    actual_balance: int | None = Field(default=None, ge=0, le=2**63 - 1)
    expected_balance: int | None = Field(default=None, strict=True, ge=0, le=2**63 - 1)
    related_fund_account_id: int | None = None
    description: str | None = Field(default=None, max_length=500)
    note: str | None = Field(default=None, max_length=1000)
    source_type: Literal["PURCHASE_RECEIPT", "PURCHASE_RECEIPT_BATCH"] | None = None
    expected_supplier_id: int | None = None
    source_id: str | None = Field(default=None, max_length=80)
    shipping_fund_account_id: int | None = Field(default=None, gt=0)
    expected_shipping_fee: int | None = Field(default=None, ge=0, le=2**63 - 1)
    # Set for a salary advance: payroll subtracts this voucher from that employee.
    employee_id: str | None = Field(default=None, max_length=24)


class FundTransactionCreateOutput(BaseModel):
    created_ids: list[int]
    reference_codes: list[str]
    replayed: bool = False


class FundTransactionUpdateInput(VoucherInput):
    fund_account_id: int
    category_id: int
    amount: int = Field(gt=0, le=2**63 - 1)
    description: str | None = Field(default=None, max_length=500)
    note: str | None = Field(default=None, max_length=1000)


def normalize_account_type(value: str) -> str:
    normalized = value.strip().upper()
    if normalized not in {"CASH", "BANK"}:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Loại sổ tiền không hợp lệ.",
        )
    return normalized


def normalize_direction(value: str) -> str:
    normalized = value.strip().upper()
    if normalized not in {"IN", "OUT"}:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Loại phiếu không hợp lệ.",
        )
    return normalized


def normalize_transaction_type(value: str) -> str:
    normalized = value.strip().upper()
    if normalized not in TRANSACTION_TYPES:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Loại giao dịch không hợp lệ.",
        )
    return normalized


def clean_text(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    return cleaned or None


def get_account(connection: sqlite3.Connection, account_id: int) -> sqlite3.Row:
    row = connection.execute(
        """
        SELECT id, name, type, current_balance, is_active
        FROM fund_accounts
        WHERE id = ?
        """,
        (account_id,),
    ).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy quỹ/tài khoản.",
        )
    return row


def get_category(
    connection: sqlite3.Connection,
    category_id: int,
    direction: str,
) -> sqlite3.Row:
    row = connection.execute(
        """
        SELECT id, name, direction, is_active
        FROM fund_transaction_categories
        WHERE id = ?
        """,
        (category_id,),
    ).fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy loại thu/chi.",
        )
    if not bool(row["is_active"]):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Loại thu/chi đang ngừng sử dụng.",
        )
    if row["direction"] != direction:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Loại thu/chi không đúng với phiếu đang tạo.",
        )
    return row


def salary_advance_category_id(connection: sqlite3.Connection) -> int:
    row = connection.execute(
        "SELECT id FROM fund_transaction_categories "
        "WHERE name = 'Ứng lương' COLLATE NOCASE AND direction = 'OUT'"
    ).fetchone()
    if row is not None:
        return int(row["id"])
    category_id = int(connection.execute(
        "INSERT INTO fund_transaction_categories (name, direction, is_active, sort_order) "
        "VALUES ('Ứng lương', 'OUT', 1, 0)"
    ).lastrowid)
    enqueue_catalog_row(connection, "fund_transaction_categories", category_id)
    return category_id


def next_reference_code(
    connection: sqlite3.Connection,
    direction: str,
    transaction_time: str,
) -> str:
    try:
        dt = datetime.fromisoformat(transaction_time)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Ngày chứng từ không hợp lệ.",
        )

    prefix = "PT" if direction == "IN" else "PC"
    day_key = dt.strftime("%Y%m%d")
    stem = f"{prefix}-{day_key}-"
    last = connection.execute(
        """
        SELECT COALESCE(MAX(CAST(suffix AS INTEGER)), 0)
        FROM (
            SELECT substr(reference_code, ?) AS suffix
            FROM fund_transactions WHERE reference_code LIKE ?
        )
        WHERE suffix NOT GLOB '*[^0-9]*'
        """,
        (len(stem) + 1, stem + "%"),
    ).fetchone()[0]
    return f"{stem}{last + 1:03d}"


def insert_transaction(
    connection: sqlite3.Connection,
    *,
    fund_account_id: int,
    transaction_time: str,
    transaction_day: str,
    transaction_type: str,
    category_id: int | None,
    direction: str,
    amount: int,
    reference_code: str,
    group_id: str | None,
    description: str | None,
    note: str | None,
    source_type: str | None = None,
    source_id: str | None = None,
    source_component: str | None = None,
    employee_id: str | None = None,
) -> int:
    cursor = connection.execute(
        """
        INSERT INTO fund_transactions (
            fund_account_id,
            transaction_time,
            business_day,
            transaction_type,
            category_id,
            direction,
            amount,
            reference_code,
            group_id,
            source_type,
            source_id,
            source_component,
            description,
            note,
            employee_id,
            created_at,
            is_void
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, 0)
        """,
        (
            fund_account_id,
            transaction_time,
            transaction_day,
            transaction_type,
            category_id,
            direction,
            amount,
            reference_code,
            group_id,
            source_type,
            source_id,
            source_component,
            description,
            note,
            employee_id,
        ),
    )

    if direction == "OUT":
        debit = connection.execute(
            """UPDATE fund_accounts SET current_balance = current_balance - ?
               WHERE id = ? AND current_balance >= ?""",
            (amount, fund_account_id, amount),
        )
        if debit.rowcount != 1:
            raise HTTPException(409, "Số dư quỹ/tài khoản không đủ.")
    else:
        connection.execute(
            "UPDATE fund_accounts SET current_balance = current_balance + ? WHERE id = ?",
            (amount, fund_account_id),
        )

    return int(cursor.lastrowid)


def validate_purchase_batch(
    connection: sqlite3.Connection, batch: PurchaseBatch, amount: int
) -> tuple[list[int], int, int]:
    expected = {item.id: item for item in batch.receipts}
    if len(expected) != len(batch.receipts):
        raise HTTPException(422, "Không được chọn trùng phiếu nhập.")
    receipts = connection.execute(
        """
        SELECT id, supplier_id, goods_total, goods_rounding_amount, shipping_fee, total_amount, payment_status, is_void
        FROM purchase_receipts WHERE id IN (SELECT value FROM json_each(?))
        """,
        (json.dumps(list(expected)),),
    ).fetchall()
    if len(receipts) != len(expected):
        raise HTTPException(404, "Không tìm thấy đầy đủ các phiếu nhập đã chọn.")
    for row in receipts:
        item = expected[row["id"]]
        payable_goods = int(row["goods_total"]) + int(row["goods_rounding_amount"] or 0)
        payable_total = payable_goods + int(row["shipping_fee"])
        if row["supplier_id"] != batch.supplier_id:
            raise HTTPException(422, "Các phiếu nhập phải thuộc cùng nhà cung cấp đã chọn.")
        if row["is_void"] or row["payment_status"] != "DEBT":
            raise HTTPException(409, "Có phiếu nhập đã hủy hoặc đã thanh toán. Vui lòng chọn lại.")
        if (
            min(row["goods_total"], payable_goods, row["shipping_fee"]) < 0
            or payable_total != item.total_amount
            or row["shipping_fee"] != item.shipping_fee
            or row["goods_total"] + row["shipping_fee"] != row["total_amount"]
        ):
            raise HTTPException(409, "Tiền hàng hoặc phí vận chuyển đã thay đổi. Vui lòng chọn lại.")
    goods_total = sum(int(row["goods_total"]) + int(row["goods_rounding_amount"] or 0) for row in receipts)
    shipping_total = sum(int(row["shipping_fee"]) for row in receipts)
    if goods_total + shipping_total != amount:
        raise HTTPException(422, "Số tiền trả nợ phải bằng tổng tiền các phiếu nhập.")
    return list(expected), goods_total, shipping_total


def split_debt_parts(
    payload: FundTransactionCreateInput, goods: int, shipping: int
) -> list[tuple[str | None, int, int]]:
    if payload.expected_shipping_fee is not None and payload.expected_shipping_fee != shipping:
        raise HTTPException(409, "Tiền hàng hoặc phí vận chuyển đã thay đổi. Vui lòng chọn lại.")
    if not shipping and payload.shipping_fund_account_id is not None:
        raise HTTPException(422, "Phiếu nhập không có phí vận chuyển.")

    # Older clients supply one fund. Still keep the two ledger entries separate.
    parts: list[tuple[str | None, int, int]] = []
    if goods:
        parts.append(("GOODS", payload.fund_account_id, goods))
    if shipping:
        parts.append(("SHIPPING", payload.shipping_fund_account_id or payload.fund_account_id, shipping))
    return parts


def purchase_debt_parts(
    connection: sqlite3.Connection,
    payload: FundTransactionCreateInput,
    source_id: str | None,
) -> tuple[str, list[tuple[str | None, int, int]]]:
    if not source_id:
        raise HTTPException(422, "Thiếu phiếu nhập cần thanh toán.")
    receipt = connection.execute(
        """
        SELECT id, supplier_id, goods_total, goods_rounding_amount, shipping_fee, total_amount, payment_status, is_void
        FROM purchase_receipts WHERE id = ?
        """,
        (source_id,),
    ).fetchone()
    if receipt is None:
        raise HTTPException(404, "Không tìm thấy phiếu nhập cần thanh toán.")
    if receipt["is_void"]:
        raise HTTPException(409, "Phiếu nhập đã hủy.")
    if receipt["payment_status"] != "DEBT":
        raise HTTPException(409, "Phiếu nhập này đã được thanh toán.")
    if (
        payload.expected_supplier_id is not None
        and payload.expected_supplier_id != receipt["supplier_id"]
    ):
        raise HTTPException(409, "Nhà cung cấp đã thay đổi. Vui lòng mở lại phiếu nhập.")
    goods = int(receipt["goods_total"]) + int(receipt["goods_rounding_amount"] or 0)
    shipping = int(receipt["shipping_fee"])
    payable_total = goods + shipping
    if payload.amount != payable_total:
        raise HTTPException(422, "Số tiền trả nợ phải bằng tổng tiền phiếu nhập.")
    if min(goods, shipping) < 0 or receipt["goods_total"] + shipping != receipt["total_amount"]:
        raise HTTPException(409, "Tiền hàng hoặc phí vận chuyển đã thay đổi. Vui lòng mở lại phiếu nhập.")
    return str(receipt["id"]), split_debt_parts(payload, goods, shipping)


def voucher_hash(payload: FundTransactionCreateInput) -> str:
    data = payload.model_dump(mode="json", exclude={"client_sync_id"})
    # Keep hashes of requests already recorded before the balance check was added.
    if payload.expected_balance is None:
        del data["expected_balance"]
    if payload.employee_id is None:
        del data["employee_id"]
    encoded = json.dumps(data, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


@router.post(
    "",
    response_model=FundTransactionCreateOutput,
    response_model_exclude_defaults=True,
    status_code=status.HTTP_201_CREATED,
)
def create_fund_transaction(
    payload: FundTransactionCreateInput,
) -> FundTransactionCreateOutput:
    account_type = normalize_account_type(payload.account_type)
    direction = normalize_direction(payload.direction)
    transaction_type = normalize_transaction_type(payload.transaction_type)
    description = clean_text(payload.description)
    note = clean_text(payload.note)

    created_ids: list[int] = []
    reference_codes: list[str] = []

    source_type = payload.source_type
    source_id = clean_text(payload.source_id)
    purchase = source_type == "PURCHASE_RECEIPT"
    batch = payload.purchase_batch
    if not purchase and payload.source_id is not None:
        raise HTTPException(422, "Chỉ liên kết mã nguồn khi trả nợ từng phiếu nhập.")
    if (source_type == "PURCHASE_RECEIPT_BATCH") != (batch is not None):
        raise HTTPException(422, "Thông tin phiếu nhập thanh toán gộp không hợp lệ.")
    if (purchase or batch) and (direction != "OUT" or transaction_type != "NORMAL"):
        raise HTTPException(422, "Trả nợ phiếu nhập phải dùng phiếu chi thông thường.")
    if not (purchase or batch) and (payload.shipping_fund_account_id is not None or payload.expected_shipping_fee is not None):
        raise HTTPException(422, "Chỉ tách phí vận chuyển khi trả nợ phiếu nhập.")

    sync_id = str(payload.client_sync_id) if payload.client_sync_id else None
    payload_hash = voucher_hash(payload) if sync_id else None
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        # Check under the write lock and before revalidating mutable state.
        # The first write may already have settled the debt or exhausted the fund.
        if sync_id:
            previous = connection.execute(
                "SELECT payload_hash, result_json FROM fund_transaction_requests WHERE client_sync_id = ?",
                (sync_id,),
            ).fetchone()
            if previous:
                saved = FundTransactionCreateOutput.model_validate_json(previous["result_json"])
                if previous["payload_hash"] != payload_hash:
                    codes = ", ".join(saved.reference_codes)
                    raise HTTPException(409, f"Đã ghi phiếu {codes} với nội dung khác. Hãy đối chiếu sổ tiền.")
                return saved.model_copy(update={"replayed": True})

        transaction_day = business_day(payload.transaction_time).isoformat()
        override_id = ensure_business_day_open(
            connection, transaction_day,
            allow_closed_day=payload.allow_closed_day,
            override_reason=payload.closed_day_reason,
            entity_type="FUND_TRANSACTION_CREATE",
        )
        account = get_account(connection, payload.fund_account_id)

        employee_name = None
        if payload.employee_id is not None:
            if direction != "OUT" or transaction_type != "NORMAL" or source_type:
                raise HTTPException(422, "Ứng lương phải là phiếu chi thông thường.")
            employee = connection.execute(
                "SELECT name FROM employees WHERE id = ?", (payload.employee_id,)
            ).fetchone()
            if employee is None:
                raise HTTPException(404, "Không tìm thấy nhân viên.")
            employee_name = employee["name"]

        if account["type"] != account_type:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Quỹ/tài khoản không đúng loại sổ tiền.",
            )

        if not bool(account["is_active"]):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Quỹ/tài khoản đang ngừng sử dụng.",
            )

        if transaction_type == "OPENING_BALANCE":
            if direction != "IN":
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Số dư đầu kỳ chỉ được tạo bằng phiếu thu.",
                )
            if payload.amount is None:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Nhập số dư đầu kỳ.",
                )

            existing = connection.execute(
                """
                SELECT 1
                FROM fund_transactions
                WHERE fund_account_id = ?
                  AND transaction_type = 'OPENING_BALANCE'
                  AND is_void = 0
                LIMIT 1
                """,
                (payload.fund_account_id,),
            ).fetchone()
            if existing is not None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Quỹ/tài khoản đã có số dư đầu kỳ.",
                )

            reference = next_reference_code(
                connection,
                direction,
                payload.transaction_time,
            )
            created_ids.append(
                insert_transaction(
                    connection,
                    fund_account_id=payload.fund_account_id,
                    transaction_time=payload.transaction_time,
                    transaction_day=transaction_day,
                    transaction_type=transaction_type,
                    category_id=None,
                    direction=direction,
                    amount=payload.amount,
                    reference_code=reference,
                    group_id=None,
                    description=description or "Số dư đầu kỳ",
                    note=note,
                )
            )
            reference_codes.append(reference)

        elif transaction_type == "BALANCE_ADJUSTMENT":
            if payload.actual_balance is None:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Nhập số tiền thực tế kiểm kê.",
                )

            # The manager approved a difference against the displayed balance.
            # Never recalculate it against a later receipt or payment.
            current = int(account["current_balance"])
            if payload.expected_balance is not None and payload.expected_balance != current:
                raise HTTPException(409, {
                    "code": "FUND_BALANCE_CHANGED",
                    "current_balance": current,
                    "message": "Số dư đã thay đổi. Chưa ghi phiếu cân đối. Hãy kiểm đếm và nhập lại số tiền thực tế.",
                })
            difference = payload.actual_balance - current
            if difference == 0:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Số dư thực tế đang khớp số dư hệ thống.",
                )

            expected_direction = "IN" if difference > 0 else "OUT"
            if direction != expected_direction:
                label = "phiếu thu" if expected_direction == "IN" else "phiếu chi"
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail=f"Chênh lệch kiểm kê phải tạo bằng {label}.",
                )

            amount = abs(difference)
            reference = next_reference_code(
                connection,
                direction,
                payload.transaction_time,
            )
            created_ids.append(
                insert_transaction(
                    connection,
                    fund_account_id=payload.fund_account_id,
                    transaction_time=payload.transaction_time,
                    transaction_day=transaction_day,
                    transaction_type=transaction_type,
                    category_id=None,
                    direction=direction,
                    amount=amount,
                    reference_code=reference,
                    group_id=None,
                    description=description or "Cân đối kiểm kê",
                    note=note,
                )
            )
            reference_codes.append(reference)

        elif transaction_type == "TRANSFER":
            if payload.related_fund_account_id is None:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Chọn quỹ/tài khoản đối ứng.",
                )
            if payload.related_fund_account_id == payload.fund_account_id:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Không thể chuyển tiền trong cùng một quỹ/tài khoản.",
                )
            if payload.amount is None:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Nhập số tiền chuyển.",
                )

            related = get_account(connection, payload.related_fund_account_id)
            if not bool(related["is_active"]):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Quỹ/tài khoản đối ứng đang ngừng sử dụng.",
                )

            if direction == "OUT":
                source_account_id = payload.fund_account_id
                target_account_id = payload.related_fund_account_id
            else:
                source_account_id = payload.related_fund_account_id
                target_account_id = payload.fund_account_id

            source = get_account(connection, source_account_id)
            if int(source["current_balance"]) < payload.amount:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Số dư nguồn không đủ để chuyển quỹ.",
                )

            group_id = f"TRF-{uuid.uuid4().hex[:12].upper()}"
            out_reference = next_reference_code(
                connection,
                "OUT",
                payload.transaction_time,
            )
            in_reference = next_reference_code(
                connection,
                "IN",
                payload.transaction_time,
            )

            transfer_description = description or "Chuyển quỹ"

            created_ids.append(
                insert_transaction(
                    connection,
                    fund_account_id=source_account_id,
                    transaction_time=payload.transaction_time,
                    transaction_day=transaction_day,
                    transaction_type=transaction_type,
                    category_id=None,
                    direction="OUT",
                    amount=payload.amount,
                    reference_code=out_reference,
                    group_id=group_id,
                    description=transfer_description,
                    note=note,
                )
            )
            reference_codes.append(out_reference)

            created_ids.append(
                insert_transaction(
                    connection,
                    fund_account_id=target_account_id,
                    transaction_time=payload.transaction_time,
                    transaction_day=transaction_day,
                    transaction_type=transaction_type,
                    category_id=None,
                    direction="IN",
                    amount=payload.amount,
                    reference_code=in_reference,
                    group_id=group_id,
                    description=transfer_description,
                    note=note,
                )
            )
            reference_codes.append(in_reference)

        else:
            if payload.amount is None:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Nhập số tiền.",
                )

            category_id = payload.category_id
            if payload.employee_id is not None:
                category_id = salary_advance_category_id(connection)
                description = description or f"Ứng lương · {employee_name}"
            else:
                if category_id is None:
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                        detail="Chọn loại thu/chi.",
                    )
                get_category(connection, category_id, direction)

            parts: list[tuple[str | None, int, int]] = [(None, payload.fund_account_id, payload.amount)]
            batch_group_id: str | None = None
            if batch:
                batch_ids, goods_total, shipping_total = validate_purchase_batch(connection, batch, payload.amount)
                parts = split_debt_parts(payload, goods_total, shipping_total)
                if len(parts) > 1:
                    batch_group_id = f"PBG-{uuid.uuid4().hex[:12].upper()}"
            elif purchase:
                source_id, parts = purchase_debt_parts(connection, payload, source_id)

            goods_reference = None
            for component, account_id, amount in parts:
                # Re-read after the goods debit, including when both use the same fund.
                fund = get_account(connection, account_id) if component == "SHIPPING" else account
                if not fund["is_active"]:
                    raise HTTPException(409, "Quỹ/tài khoản vận chuyển đang ngừng sử dụng.")
                if direction == "OUT" and int(fund["current_balance"]) < amount:
                    raise HTTPException(409, f"Số dư quỹ/tài khoản {fund['name']} không đủ.")

                reference = next_reference_code(connection, direction, payload.transaction_time)
                part_description = description
                if component:
                    label = "Tiền hàng" if component == "GOODS" else "Phí vận chuyển"
                    part_description = f"{label} · {description}" if description else label
                if component == "GOODS":
                    goods_reference = reference
                created_ids.append(
                    insert_transaction(
                        connection,
                        fund_account_id=account_id,
                        transaction_time=payload.transaction_time,
                        transaction_day=transaction_day,
                        transaction_type=transaction_type,
                        category_id=category_id,
                        employee_id=payload.employee_id,
                        direction=direction,
                        amount=amount,
                        reference_code=reference,
                        group_id=batch_group_id,
                        description=part_description,
                        note=note,
                        source_type=source_type,
                        source_id=source_id,
                        source_component=component,
                    )
                )
                reference_codes.append(reference)

            if batch:
                # Link each receipt to the primary (goods, or shipping-only) batch voucher.
                # Sibling shipping vouchers share group_id and are voided together.
                updated = connection.execute(
                    """
                    UPDATE purchase_receipts
                    SET version = version + 1, payment_status = 'PAID',
                        actual_paid_amount = total_amount + goods_rounding_amount,
                        batch_payment_id = ?, payment_reference_code = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id IN (SELECT value FROM json_each(?)) AND payment_status = 'DEBT' AND is_void = 0
                    """,
                    (created_ids[0], reference_codes[0], json.dumps(batch_ids)),
                )
                if updated.rowcount != len(batch_ids):
                    raise HTTPException(409, "Phiếu nhập đã thay đổi. Vui lòng chọn lại.")
            elif purchase:
                updated = connection.execute(
                    """
                    UPDATE purchase_receipts
                    SET version = version + 1, payment_status = 'PAID', actual_paid_amount = ?,
                        payment_reference_code = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND payment_status = 'DEBT' AND is_void = 0
                    """,
                    (payload.amount, goods_reference, source_id),
                )
                if updated.rowcount != 1:
                    raise HTTPException(409, "Phiếu nhập đã thay đổi. Vui lòng mở lại phiếu.")

        if override_id is not None:
            connection.execute(
                "UPDATE closed_day_overrides SET entity_id = ? WHERE id = ?",
                (str(created_ids[0]), override_id),
            )
        voucher_amount = abs(difference) if transaction_type == "BALANCE_ADJUSTMENT" else payload.amount
        record(connection, "VOUCHER_CREATE", "VOUCHER", created_ids[0],
               code=", ".join(reference_codes), ids=created_ids, kind=transaction_type,
               direction=direction, amount=voucher_amount)
        result = FundTransactionCreateOutput(created_ids=created_ids, reference_codes=reference_codes)
        if sync_id:
            connection.execute(
                "INSERT INTO fund_transaction_requests (client_sync_id, payload_hash, result_json) VALUES (?, ?, ?)",
                (sync_id, payload_hash, result.model_dump_json(exclude_defaults=True)),
            )
        for _tx_id in created_ids:
            enqueue_fund_tx(connection, int(_tx_id), "CREATE")
        connection.commit()

    notify_cloud_sync()
    request_backup(reason="fund-transaction-created")
    return result


def editable_voucher(connection: sqlite3.Connection, transaction_id: int) -> sqlite3.Row:
    """Manual NORMAL vouchers only. Linked financial documents remain immutable here."""
    row = connection.execute(
        """
        SELECT id, fund_account_id, transaction_time, business_day, transaction_type,
               reference_code, category_id, direction, amount, group_id, source_type,
               source_id, source_component, is_void
        FROM fund_transactions
        WHERE id = ?
        """,
        (transaction_id,),
    ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy phiếu thu/chi.")
    if row["is_void"]:
        raise HTTPException(status_code=409, detail="Phiếu này đã bị hủy.")
    if (
        row["transaction_type"] != "NORMAL"
        or row["group_id"]
        or row["source_type"]
        or row["source_id"]
        or row["source_component"]
    ):
        raise HTTPException(
            status_code=409,
            detail="Phiếu phát sinh từ nghiệp vụ khác hoặc giao dịch đặc biệt. Hãy sửa tại chứng từ nguồn.",
        )
    return row


def ensure_nonnegative_balance(account: sqlite3.Row, next_balance: int) -> None:
    if next_balance < 0:
        raise HTTPException(
            status_code=409,
            detail=f"Sửa/xóa phiếu sẽ khiến quỹ '{account['name']}' âm. Cần xử lý các phát sinh liên quan trước.",
        )


@router.put("/{transaction_id}")
def update_fund_voucher(
    transaction_id: int, payload: FundTransactionUpdateInput
) -> dict[str, bool]:
    with connect() as connection:
        # Lock before reading balances so edit and other writes cannot interleave.
        connection.execute("BEGIN IMMEDIATE")
        voucher = editable_voucher(connection, transaction_id)
        old_day = voucher["business_day"]
        new_day = edited_day(payload.transaction_time, voucher["transaction_time"], old_day)
        for day in dict.fromkeys((old_day, new_day)):
            ensure_business_day_open(
                connection, day,
                allow_closed_day=payload.allow_closed_day,
                override_reason=payload.closed_day_reason,
                entity_type="FUND_TRANSACTION_UPDATE",
                entity_id=str(transaction_id),
            )
        get_category(connection, payload.category_id, voucher["direction"])
        old_account = get_account(connection, voucher["fund_account_id"])
        new_account = get_account(connection, payload.fund_account_id)
        if (
            old_account["id"] != new_account["id"]
            and not bool(new_account["is_active"])
        ):
            raise HTTPException(status_code=409, detail="Quỹ/tài khoản mới đã ngừng sử dụng.")

        old_delta = voucher["amount"] if voucher["direction"] == "IN" else -voucher["amount"]
        new_delta = payload.amount if voucher["direction"] == "IN" else -payload.amount

        if old_account["id"] == new_account["id"]:
            updated_balance = int(old_account["current_balance"]) - old_delta + new_delta
            ensure_nonnegative_balance(old_account, updated_balance)
            connection.execute(
                "UPDATE fund_accounts SET current_balance = ? WHERE id = ?",
                (updated_balance, old_account["id"]),
            )
        else:
            old_balance = int(old_account["current_balance"]) - old_delta
            new_balance = int(new_account["current_balance"]) + new_delta
            ensure_nonnegative_balance(old_account, old_balance)
            ensure_nonnegative_balance(new_account, new_balance)
            connection.execute(
                "UPDATE fund_accounts SET current_balance = ? WHERE id = ?",
                (old_balance, old_account["id"]),
            )
            connection.execute(
                "UPDATE fund_accounts SET current_balance = ? WHERE id = ?",
                (new_balance, new_account["id"]),
            )

        connection.execute(
            """
            UPDATE fund_transactions
            SET fund_account_id = ?, transaction_time = ?, business_day = ?, category_id = ?,
                amount = ?, description = ?, note = ?
            WHERE id = ? AND is_void = 0
            """,
            (
                payload.fund_account_id,
                payload.transaction_time,
                new_day,
                payload.category_id,
                payload.amount,
                clean_text(payload.description),
                clean_text(payload.note),
                transaction_id,
            ),
        )
        record(connection, "VOUCHER_EDIT", "VOUCHER", transaction_id, code=voucher["reference_code"],
               previous=voucher["amount"], amount=payload.amount, direction=voucher["direction"])
        enqueue_fund_tx(connection, transaction_id, "UPDATE")
        connection.commit()

    notify_cloud_sync()
    request_backup(reason="fund-voucher-updated")
    return {"updated": True}


def active_purchase_batch(
    connection: sqlite3.Connection, transaction_id: int
) -> tuple[PurchaseBatchDetail, list[sqlite3.Row]]:
    voucher = connection.execute(
        """
        SELECT v.id, v.reference_code, v.fund_account_id, a.name AS fund_account_name,
               v.amount, v.is_void, v.source_type, v.source_component,
               v.transaction_type, v.direction, v.business_day, v.group_id
        FROM fund_transactions v
        JOIN fund_accounts a ON a.id = v.fund_account_id
        WHERE v.id = ?
        """,
        (transaction_id,),
    ).fetchone()
    if voucher is None:
        raise HTTPException(404, "Không tìm thấy phiếu chi.")
    if voucher["is_void"]:
        raise HTTPException(409, "Phiếu chi đã bị hủy. Vui lòng tải lại dữ liệu.")
    if (
        voucher["source_type"] != "PURCHASE_RECEIPT_BATCH"
        or voucher["direction"] != "OUT"
        or voucher["transaction_type"] != "NORMAL"
        or not voucher["reference_code"]
    ):
        raise HTTPException(409, "Chỉ có thể hủy phiếu chi gộp trả nợ nhà cung cấp.")

    if voucher["group_id"]:
        vouchers = connection.execute(
            """
            SELECT v.id, v.reference_code, v.fund_account_id, a.name AS fund_account_name,
                   v.amount, v.is_void, v.source_type, v.source_component,
                   v.transaction_type, v.direction, v.business_day, v.group_id
            FROM fund_transactions v
            JOIN fund_accounts a ON a.id = v.fund_account_id
            WHERE v.group_id = ? AND v.source_type = 'PURCHASE_RECEIPT_BATCH'
            ORDER BY CASE v.source_component WHEN 'GOODS' THEN 0 WHEN 'SHIPPING' THEN 1 ELSE 2 END, v.id
            """,
            (voucher["group_id"],),
        ).fetchall()
    else:
        vouchers = [voucher]

    if (
        not vouchers
        or (len(vouchers) > 1 and {row["source_component"] for row in vouchers} != {"GOODS", "SHIPPING"})
        or (len(vouchers) > 2)
        or any(
            row["is_void"]
            or row["direction"] != "OUT"
            or row["transaction_type"] != "NORMAL"
            or not row["reference_code"]
            for row in vouchers
        )
    ):
        raise HTTPException(409, "Các phiếu chi gộp không khớp. Cần kiểm tra trước khi hủy.")

    primary = vouchers[0]
    receipts = connection.execute(
        """
        SELECT r.id, r.receipt_code, r.supplier_id, s.name AS supplier_name,
               r.goods_total, r.goods_rounding_amount, r.shipping_fee,
               (r.total_amount + r.goods_rounding_amount) AS total_amount,
               r.actual_paid_amount, r.payment_reference_code, r.payment_status, r.is_void
        FROM purchase_receipts r LEFT JOIN suppliers s ON s.id = r.supplier_id
        WHERE r.batch_payment_id = ? ORDER BY r.id
        """,
        (primary["id"],),
    ).fetchall()
    total_amount = sum(row["total_amount"] for row in receipts)
    goods_total = sum(row["goods_total"] + row["goods_rounding_amount"] for row in receipts)
    shipping_total = sum(row["shipping_fee"] for row in receipts)
    legacy = primary["source_component"] is None and len(vouchers) == 1
    amounts_match = (
        primary["amount"] == total_amount
        if legacy
        else (
            sum(row["amount"] for row in vouchers) == total_amount
            and all(
                row["amount"] == (goods_total if row["source_component"] == "GOODS" else shipping_total)
                for row in vouchers
            )
            and (goods_total == 0 or any(row["source_component"] == "GOODS" for row in vouchers))
            and (shipping_total == 0 or any(row["source_component"] == "SHIPPING" for row in vouchers))
        )
    )
    if (
        len(receipts) < 2
        or len({row["supplier_id"] for row in receipts}) != 1
        or not amounts_match
        or any(
            row["is_void"] or row["payment_status"] != "PAID" or row["supplier_name"] is None
            or row["payment_reference_code"] != primary["reference_code"]
            or row["actual_paid_amount"] != row["total_amount"]
            for row in receipts
        )
    ):
        raise HTTPException(409, "Các phiếu nhập không khớp với phiếu chi gộp. Cần kiểm tra trước khi hủy.")
    payments = [
        BatchPaymentPart(
            id=row["id"],
            reference_code=row["reference_code"],
            fund_account_id=row["fund_account_id"],
            fund_account_name=row["fund_account_name"],
            source_component=row["source_component"],
            amount=row["amount"],
        )
        for row in vouchers
    ]
    return PurchaseBatchDetail(
        reference_code=primary["reference_code"],
        fund_account_id=primary["fund_account_id"],
        fund_account_name=primary["fund_account_name"],
        supplier_name=receipts[0]["supplier_name"],
        amount=total_amount,
        receipts=[LinkedReceipt(**dict(row)) for row in receipts],
        payments=payments,
    ), vouchers


@router.get("/{transaction_id}/purchase-batch")
def get_purchase_batch(transaction_id: int) -> PurchaseBatchDetail:
    with connect() as connection:
        connection.execute("BEGIN")
        detail, _ = active_purchase_batch(connection, transaction_id)
        return detail


@router.post("/{transaction_id}/void-purchase-batch")
def void_purchase_batch(transaction_id: int) -> PurchaseBatchDetail:
    with connect() as connection:
        # Recheck the live links under the write lock, including after a second click.
        connection.execute("BEGIN IMMEDIATE")
        batch, vouchers = active_purchase_batch(connection, transaction_id)
        primary_id = vouchers[0]["id"]
        for day in dict.fromkeys(row["business_day"] for row in vouchers):
            ensure_business_day_open(
                connection, day, entity_type="PURCHASE_BATCH_VOID", entity_id=str(primary_id),
            )
        for row in vouchers:
            voided = connection.execute(
                "UPDATE fund_transactions SET is_void = 1 WHERE id = ? AND is_void = 0",
                (row["id"],),
            )
            refunded = connection.execute(
                "UPDATE fund_accounts SET current_balance = current_balance + ? WHERE id = ?",
                (row["amount"], row["fund_account_id"]),
            )
            if voided.rowcount != 1 or refunded.rowcount != 1:
                raise HTTPException(409, "Không thể hủy toàn bộ phiếu chi gộp. Chưa hoàn tiền.")
        restored = connection.execute(
            """
            UPDATE purchase_receipts
            SET version = version + 1, payment_status = 'DEBT', actual_paid_amount = NULL, payment_reference_code = NULL,
                batch_payment_id = NULL, updated_at = CURRENT_TIMESTAMP
            WHERE batch_payment_id = ? AND payment_status = 'PAID' AND is_void = 0
            """,
            (primary_id,),
        )
        if restored.rowcount != len(batch.receipts):
            raise HTTPException(409, "Không thể hủy toàn bộ phiếu chi gộp. Chưa hoàn tiền.")
        connection.execute(
            "INSERT INTO purchase_batch_voids (transaction_id, snapshot) VALUES (?, ?)",
            (primary_id, batch.model_dump_json()),
        )
        codes = ", ".join(row["reference_code"] for row in vouchers)
        record(connection, "VOUCHER_VOID", "VOUCHER", primary_id, code=codes,
               amount=batch.amount, direction="OUT", count=len(batch.receipts))
        enqueue_outbox(
            connection,
            op_type="FUND_TX_SYNC",
            entity_type="PURCHASE_BATCH_VOID",
            entity_uid=f"batch-void-{primary_id}",
            payload={"action": "VOID_BATCH", "primary_id": primary_id, "codes": codes},
        )
        connection.commit()

    notify_cloud_sync()
    request_backup(reason="purchase-batch-voided")
    return batch


def void_voucher_in_tx(
    connection: sqlite3.Connection,
    voucher: sqlite3.Row,
    *,
    allow_closed_day: bool = False,
    closed_day_reason: str | None = None,
) -> None:
    """Void a validated manual NORMAL voucher inside an open write transaction."""
    transaction_id = int(voucher["id"])
    ensure_business_day_open(
        connection, voucher["business_day"],
        allow_closed_day=allow_closed_day,
        override_reason=closed_day_reason,
        entity_type="FUND_TRANSACTION_VOID",
        entity_id=str(transaction_id),
    )
    account = get_account(connection, voucher["fund_account_id"])
    delta = voucher["amount"] if voucher["direction"] == "IN" else -voucher["amount"]
    new_balance = int(account["current_balance"]) - delta
    ensure_nonnegative_balance(account, new_balance)
    connection.execute(
        "UPDATE fund_accounts SET current_balance = ? WHERE id = ?",
        (new_balance, account["id"]),
    )
    connection.execute(
        "UPDATE fund_transactions SET is_void = 1 WHERE id = ?",
        (transaction_id,),
    )
    record(connection, "VOUCHER_VOID", "VOUCHER", transaction_id, code=voucher["reference_code"],
           amount=voucher["amount"], direction=voucher["direction"])
    enqueue_fund_tx(connection, transaction_id, "VOID")


@router.delete("/{transaction_id}")
def void_fund_voucher(
    transaction_id: int,
    allow_closed_day: bool = False,
    closed_day_reason: str | None = None,
) -> dict[str, bool]:
    # Never physically remove a financial record: void it and reverse its effect.
    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        voucher = editable_voucher(connection, transaction_id)
        void_voucher_in_tx(
            connection, voucher,
            allow_closed_day=allow_closed_day,
            closed_day_reason=closed_day_reason,
        )
        connection.commit()

    notify_cloud_sync()
    request_backup(reason="fund-voucher-voided")
    return {"deleted": True}


@router.get("", response_model=FundTransactionListOutput)
def list_fund_transactions(
    account_type: str = Query(...),
    fund_account_id: int | None = Query(default=None),
    from_date: date | None = Query(default=None),
    to_date: date | None = Query(default=None),
) -> FundTransactionListOutput:
    normalized_type = normalize_account_type(account_type)

    if from_date and to_date and from_date > to_date:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Từ ngày không được lớn hơn đến ngày.",
        )

    with connect() as connection:
        if fund_account_id is not None:
            account = connection.execute(
                """
                SELECT id
                FROM fund_accounts
                WHERE id = ? AND type = ?
                """,
                (fund_account_id, normalized_type),
            ).fetchone()

            if account is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Không tìm thấy quỹ/tài khoản phù hợp.",
                )

        where_parts = [
            "t.is_void = 0",
            "a.type = ?",
        ]
        params: list[object] = [normalized_type]

        if fund_account_id is not None:
            where_parts.append("t.fund_account_id = ?")
            params.append(fund_account_id)

        opening_where = list(where_parts)
        opening_params = list(params)

        if from_date is not None:
            opening_where.append("t.business_day < date(?)")
            opening_params.append(from_date.isoformat())
        else:
            opening_where.append("0")

        opening_row = connection.execute(
            f"""
            SELECT COALESCE(SUM(
                CASE
                    WHEN t.direction = 'IN' THEN t.amount
                    ELSE -t.amount
                END
            ), 0) AS opening_balance
            FROM fund_transactions AS t
            JOIN fund_accounts AS a ON a.id = t.fund_account_id
            LEFT JOIN fund_transaction_categories AS c ON c.id = t.category_id
            WHERE {" AND ".join(opening_where)}
            """,
            opening_params,
        ).fetchone()
        opening_balance = int(opening_row["opening_balance"])

        range_where = list(where_parts)
        range_params = list(params)

        if from_date is not None:
            range_where.append("t.business_day >= date(?)")
            range_params.append(from_date.isoformat())

        if to_date is not None:
            range_where.append("t.business_day <= date(?)")
            range_params.append(to_date.isoformat())

        rows = connection.execute(
            f"""
            SELECT
                t.id,
                t.fund_account_id,
                a.name AS fund_account_name,
                a.type AS account_type,
                t.transaction_time,
                t.transaction_type,
                t.category_id,
                c.name AS category_name,
                t.direction,
                t.amount,
                t.reference_code,
                t.group_id,
                t.source_component,
                t.source_type,
                t.source_id,
                CASE WHEN t.source_type = 'PURCHASE_RECEIPT_BATCH' THEN (
                    SELECT json_group_array(json_object(
                        'id', r.id, 'receipt_code', r.receipt_code,
                        'total_amount', r.total_amount + r.goods_rounding_amount
                    )) FROM purchase_receipts r
                    WHERE r.batch_payment_id = t.id
                       OR (t.group_id IS NOT NULL AND r.batch_payment_id = (
                           SELECT g.id FROM fund_transactions g
                           WHERE g.group_id = t.group_id AND g.source_type = 'PURCHASE_RECEIPT_BATCH'
                             AND g.source_component = 'GOODS'
                           LIMIT 1
                       ))
                ) END AS batch_receipts,
                CASE
                    WHEN t.source_type = 'PURCHASE_RECEIPT' THEN pr.receipt_code
                    WHEN t.source_type = 'SALE' THEN so.order_code
                    ELSE NULL
                END AS source_reference_code,
                t.description,
                t.note
            FROM fund_transactions AS t
            JOIN fund_accounts AS a ON a.id = t.fund_account_id
            LEFT JOIN fund_transaction_categories AS c ON c.id = t.category_id
            LEFT JOIN purchase_receipts AS pr
              ON t.source_type = 'PURCHASE_RECEIPT'
             AND pr.id = CAST(t.source_id AS INTEGER)
             AND CAST(pr.id AS TEXT) = t.source_id
            LEFT JOIN sales_orders AS so
              ON t.source_type = 'SALE'
             AND so.id = CAST(t.source_id AS INTEGER)
             AND CAST(so.id AS TEXT) = t.source_id
            WHERE {" AND ".join(range_where)}
            ORDER BY t.transaction_time ASC, t.id ASC
            """,
            range_params,
        ).fetchall()

    running_balance = opening_balance
    total_in = 0
    total_out = 0
    items: list[FundTransactionOutput] = []

    for row in rows:
        amount = int(row["amount"])

        if row["direction"] == "IN":
            total_in += amount
            running_balance += amount
        else:
            total_out += amount
            running_balance -= amount

        batch_receipts = json.loads(row["batch_receipts"]) if row["batch_receipts"] else []
        items.append(
            FundTransactionOutput(
                batch_receipts=batch_receipts,
                id=row["id"],
                fund_account_id=row["fund_account_id"],
                fund_account_name=row["fund_account_name"],
                account_type=row["account_type"],
                transaction_time=row["transaction_time"],
                transaction_type=row["transaction_type"],
                category_id=row["category_id"],
                category_name=row["category_name"],
                direction=row["direction"],
                amount=amount,
                reference_code=row["reference_code"],
                source_type=row["source_type"],
                source_id=row["source_id"],
                source_component=row["source_component"],
                source_reference_code=(", ".join(r["receipt_code"] for r in batch_receipts)
                                       or row["source_reference_code"]),
                description=row["description"],
                note=row["note"],
                running_balance=running_balance,
                can_edit=(
                    row["transaction_type"] == "NORMAL"
                    and not row["group_id"]
                    and not row["source_type"]
                    and not row["source_id"]
                    and not row["source_component"]
                ),
            )
        )

    return FundTransactionListOutput(
        opening_balance=opening_balance,
        total_in=total_in,
        total_out=total_out,
        closing_balance=running_balance,
        items=items,
    )
