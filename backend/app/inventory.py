import sqlite3
import unicodedata
from datetime import date, datetime, time, timedelta
from decimal import Decimal
from math import ceil
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, status
from pydantic import BaseModel, Field

from .audit import record
from .backup import request_backup
from .cloud_sync import enqueue_stock_adjustment, notify_cloud_sync
from .business_time import vietnam_now, vietnam_time
from .database import connect
from .numeric_inputs import NonNegativeQuantity

router = APIRouter(prefix="/api/inventory", tags=["inventory"])

PURCHASE_SOURCE_TYPES = {"PURCHASE_RECEIPT", "PURCHASE_RECEIPT_VOID"}
SALE_SOURCE_TYPES = {"SALE", "SALE_VOID"}
ADJUSTMENT_SOURCE_TYPES = {"STOCK_ADJUSTMENT"}

MOVEMENT_FILTERS = {"ALL", "PURCHASE", "SALE", "ADJUSTMENT", "OTHER"}


class InventoryStockItem(BaseModel):
    item_id: int
    item_name: str
    item_group_id: int
    item_group_name: str
    smallest_unit_id: int
    smallest_unit_name: str
    default_unit_name: str
    default_unit_conversion_factor: float
    stock_quantity: float
    stock_revision: int
    is_active: bool
    is_stock_tracked: bool
    last_purchase_time: str | None
    last_purchase_receipt_code: str | None
    last_purchase_unit_id: int | None
    last_purchase_unit_name: str | None
    last_purchase_unit_price: int | None
    last_purchase_conversion_factor: float | None
    last_purchase_price_per_smallest_unit: float | None
    last_reconciled_at: str | None
    last_reconciled_quantity: float | None


class InventoryMovementOutput(BaseModel):
    id: int
    movement_time: str
    source_type: str
    movement_kind: str
    movement_label: str
    source_id: str | None
    source_line_id: str | None
    reference_code: str | None
    quantity_delta: float
    running_quantity: float
    note: str | None


class InventoryHistorySummary(BaseModel):
    opening_quantity: float
    purchase_delta: float
    sales_delta: float
    adjustment_delta: float
    other_delta: float
    closing_quantity: float


class InventoryItemHistory(BaseModel):
    item_id: int
    item_name: str
    item_group_name: str
    smallest_unit_id: int
    smallest_unit_name: str
    from_time: str
    to_time: str
    movement_filter: str
    summary: InventoryHistorySummary
    items: list[InventoryMovementOutput]


class StockAdjustmentInput(BaseModel):
    item_id: int
    actual_quantity: NonNegativeQuantity
    adjustment_time: str | None = None
    reason: str | None = Field(default=None, max_length=200)
    note: str | None = Field(default=None, max_length=500)


class StockAdjustmentOutput(BaseModel):
    id: int
    adjustment_code: str
    adjustment_time: str
    item_id: int
    item_name: str
    smallest_unit_name: str
    system_quantity: float
    actual_quantity: float
    quantity_delta: float
    reason: str | None
    note: str | None
    created_at: str


def clean_text(value: str | None) -> str | None:
    if value is None:
        return None
    value = value.strip()
    return value or None


def normalize_stock_search(value: str) -> str:
    # SQLite's NOCASE/LIKE only folds ASCII; normalize Vietnamese in Python.
    decomposed = unicodedata.normalize("NFD", value.casefold().replace("đ", "d"))
    without_marks = "".join(
        char for char in decomposed if unicodedata.category(char) != "Mn"
    )
    return " ".join(without_marks.split())


def normalize_datetime(
    value: str,
    *,
    end_of_day: bool = False,
) -> str:
    cleaned = value.strip()
    try:
        if len(cleaned) == 10:
            parsed_date = date.fromisoformat(cleaned)
            parsed = datetime.combine(
                parsed_date,
                time.max if end_of_day else time.min,
            )
        else:
            parsed = vietnam_time(cleaned)
    except (ValueError, OverflowError) as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Thời gian không hợp lệ.",
        ) from exc

    return parsed.isoformat(timespec="microseconds")


def movement_kind(source_type: str) -> str:
    if source_type in PURCHASE_SOURCE_TYPES:
        return "PURCHASE"
    if source_type in SALE_SOURCE_TYPES:
        return "SALE"
    if source_type in ADJUSTMENT_SOURCE_TYPES:
        return "ADJUSTMENT"
    return "OTHER"


def movement_label(source_type: str) -> str:
    labels = {
        "PURCHASE_RECEIPT": "Nhập hàng",
        "PURCHASE_RECEIPT_VOID": "Hủy phiếu nhập",
        "SALE": "Bán hàng",
        "SALE_VOID": "Hủy bán hàng",
        "STOCK_ADJUSTMENT": "Đối chiếu tồn",
    }
    return labels.get(source_type, "Biến động khác")


def current_quantity(
    connection: sqlite3.Connection,
    item_id: int,
    *,
    as_of: str | None = None,
) -> float:
    if as_of is None:
        row = connection.execute(
            """
            SELECT COALESCE(SUM(quantity_delta), 0) AS quantity
            FROM inventory_movements
            WHERE item_id = ?
            """,
            (item_id,),
        ).fetchone()
    else:
        row = connection.execute(
            """
            SELECT COALESCE(SUM(quantity_delta), 0) AS quantity
            FROM inventory_movements
            WHERE item_id = ?
              AND movement_time <= ?
            """,
            (item_id, as_of),
        ).fetchone()
    return float(row["quantity"])


def current_revision(
    connection: sqlite3.Connection,
    item_id: int,
    *,
    as_of: str | None = None,
) -> int:
    if as_of is None:
        row = connection.execute(
            "SELECT COALESCE(MAX(id), 0) AS revision "
            "FROM inventory_movements WHERE item_id = ?",
            (item_id,),
        ).fetchone()
    else:
        row = connection.execute(
            "SELECT COALESCE(MAX(id), 0) AS revision "
            "FROM inventory_movements WHERE item_id = ? AND movement_time <= ?",
            (item_id, as_of),
        ).fetchone()
    return int(row["revision"])


def next_adjustment_code(
    connection: sqlite3.Connection,
    adjustment_time: str,
) -> str:
    day_key = datetime.fromisoformat(adjustment_time).strftime("%Y%m%d")
    prefix = f"DC-{day_key}-"
    row = connection.execute(
        """
        SELECT COALESCE(MAX(CAST(substr(adjustment_code, ?) AS INTEGER)), 0) + 1 AS next_number
        FROM stock_adjustments
        WHERE adjustment_code LIKE ?
        """,
        (len(prefix) + 1, prefix + "%"),
    ).fetchone()
    return f"{prefix}{row['next_number']:03d}"


# Shared as-of quantity, last valid purchase and unit selection for stock views.
STOCK_SNAPSHOT = """
    SELECT i.id, i.name, i.is_active, i.is_stock_tracked, i.item_group_id, i.smallest_unit_id,
        i.min_stock_quantity, i.target_stock_quantity,
        su.name AS smallest_unit_name, p.purchase_receipt_id, p.unit_id, pu.name AS purchase_unit_name,
        CASE WHEN dc.quantity_in_smallest_unit > 0 THEN du.name ELSE su.name END AS default_unit_name,
        CASE WHEN dc.quantity_in_smallest_unit > 0 THEN dc.quantity_in_smallest_unit ELSE 1 END AS default_factor,
        COALESCE((SELECT SUM(quantity_delta) FROM inventory_movements m
                  WHERE m.item_id = i.id AND m.movement_time <= :as_of), 0) AS qty,
        p.unit_price, p.conversion_factor,
        CASE WHEN p.conversion_factor > 0 THEN pu.name
             WHEN dc.quantity_in_smallest_unit > 0 THEN du.name ELSE su.name END AS unit,
        CASE WHEN p.conversion_factor > 0 THEN p.conversion_factor
             WHEN dc.quantity_in_smallest_unit > 0 THEN dc.quantity_in_smallest_unit ELSE 1 END AS factor
    FROM items i
    JOIN units du ON du.id = i.default_unit_id
    JOIN units su ON su.id = i.smallest_unit_id
    LEFT JOIN item_unit_conversions dc ON dc.item_id = i.id AND dc.unit_id = i.default_unit_id
    LEFT JOIN purchase_receipt_items p ON p.id = (
        SELECT line.id FROM purchase_receipt_items line
        JOIN purchase_receipts r ON r.id = line.purchase_receipt_id
        WHERE line.item_id = i.id AND r.is_void = 0 AND r.receipt_time <= :as_of
        ORDER BY r.receipt_time DESC, line.id DESC LIMIT 1)
    LEFT JOIN units pu ON pu.id = p.unit_id
"""


# Use the same threshold in both views, ignoring floating-point noise in summed movements.
REORDER_DUE = """
    is_active = 1 AND is_stock_tracked = 1 AND min_stock_quantity IS NOT NULL
    AND ROUND(qty - min_stock_quantity, 12) <= 0
"""


class ReorderItem(BaseModel):
    item_id: int
    item_name: str
    smallest_unit_name: str
    stock_quantity: float
    min_stock_quantity: float
    target_stock_quantity: float | None
    needed_quantity: float
    average_daily_usage: float | None
    last_purchase_unit_name: str | None
    last_purchase_unit_price: int | None
    last_purchase_conversion_factor: float | None
    supplier_id: int | None
    supplier_name: str | None
    suggested_quantity: int | None


@router.get("/reorder")
def reorder() -> list[ReorderItem]:
    now = vietnam_now()
    first_day = date.fromisoformat(now[:10]) - timedelta(days=13)
    # A movement on or before day one establishes coverage. No sales or an
    # unmatched net reversal cannot establish a consumption rate.
    with connect() as db:
        rows = db.execute(f"""
            WITH stock AS MATERIALIZED (
                {STOCK_SNAPSHOT}
                WHERE i.is_active=1 AND i.is_stock_tracked=1 AND i.min_stock_quantity IS NOT NULL
            ), due AS (SELECT * FROM stock WHERE {REORDER_DUE})
            SELECT d.id AS item_id, d.name AS item_name, d.smallest_unit_name,
                   d.qty AS stock_quantity, d.min_stock_quantity, d.target_stock_quantity,
                   ROUND(COALESCE(d.target_stock_quantity, d.min_stock_quantity) - d.qty, 12) AS needed_quantity,
                   d.purchase_unit_name AS last_purchase_unit_name, d.unit_price AS last_purchase_unit_price,
                   d.conversion_factor AS last_purchase_conversion_factor, s.id AS supplier_id, s.name AS supplier_name,
                   CASE WHEN EXISTS (
                       SELECT 1 FROM inventory_movements WHERE item_id=d.id AND movement_time < :second_day
                   ) THEN (
                       SELECT CASE WHEN SUM(quantity_delta) <= 0 AND COUNT(*) FILTER (WHERE source_type='SALE') > 0
                                   THEN -SUM(quantity_delta) / 14.0 END
                       FROM inventory_movements
                       WHERE item_id=d.id AND source_type IN ('SALE','SALE_VOID')
                         AND movement_time BETWEEN :start AND :as_of
                   ) END AS average_daily_usage
            FROM due d
            LEFT JOIN purchase_receipts r ON r.id=d.purchase_receipt_id
            LEFT JOIN suppliers s ON s.id=r.supplier_id
            ORDER BY s.id IS NULL, s.name COLLATE NOCASE, s.id, d.name COLLATE NOCASE, d.id
        """, {"as_of": now, "start": first_day.isoformat(), "second_day": (first_day + timedelta(days=1)).isoformat()})
        result = []
        for row in rows:
            # Only the actual receipt can tell us the purchase unit and pack size.
            factor = row["last_purchase_conversion_factor"]
            packs = None
            if factor and factor > 0 and row["last_purchase_unit_name"]:
                # Avoid an extra pack on exact decimal multiples (e.g. 2.1 / 0.3).
                packs = ceil(Decimal(str(row["needed_quantity"])) / Decimal(str(factor)))
            result.append(ReorderItem(**dict(row), suggested_quantity=packs))
        return result


@router.get("/stock", response_model=list[InventoryStockItem])
def list_inventory_stock(
    search: str | None = Query(default=None),
    group_id: int | None = Query(default=None),
    as_of: str | None = Query(default=None),
    tracking: Literal["ALL", "TRACKED", "UNTRACKED"] = Query(default="ALL"),
) -> list[InventoryStockItem]:
    with connect() as connection:
        return read_inventory_stock(connection, search, group_id, as_of, tracking)


def read_inventory_stock(connection, search, group_id, as_of, tracking):
    as_of_time = (
        normalize_datetime(as_of, end_of_day=True)
        if as_of
        else vietnam_now()
    )

    conditions: list[str] = []
    params = {"as_of": as_of_time}
    if tracking != "ALL":
        conditions.append("i.is_stock_tracked = :tracked")
        params["tracked"] = int(tracking == "TRACKED")
    if group_id is not None:
        conditions.append("i.item_group_id = :group_id")
        params["group_id"] = group_id
    where = f"WHERE {' AND '.join(conditions)}" if conditions else ""
    normalized_search = normalize_stock_search(search or "")

    rows = connection.execute(f"""
        WITH stock AS ({STOCK_SNAPSHOT} {where})
        SELECT i.id AS item_id, i.name AS item_name, i.item_group_id, g.name AS item_group_name,
               i.smallest_unit_id, i.smallest_unit_name, i.default_unit_name,
               i.default_factor AS default_unit_conversion_factor, i.qty AS stock_quantity,
               i.is_active, i.is_stock_tracked,
               (SELECT COALESCE(MAX(id), 0) FROM inventory_movements
                WHERE item_id = i.id AND movement_time <= :as_of) AS stock_revision,
               r.receipt_time AS last_purchase_time, r.receipt_code AS last_purchase_receipt_code,
               i.unit_id AS last_purchase_unit_id, i.purchase_unit_name AS last_purchase_unit_name,
               i.unit_price AS last_purchase_unit_price,
               CASE WHEN i.conversion_factor > 0 THEN i.conversion_factor END AS last_purchase_conversion_factor,
               CASE WHEN i.conversion_factor > 0 THEN 1.0 * i.unit_price / i.conversion_factor END
                 AS last_purchase_price_per_smallest_unit,
               sa.adjustment_time AS last_reconciled_at, line.actual_quantity AS last_reconciled_quantity
        FROM stock i JOIN item_groups g ON g.id = i.item_group_id
        LEFT JOIN purchase_receipts r ON r.id = i.purchase_receipt_id
        LEFT JOIN stock_adjustment_items line ON line.id = (
            SELECT sai.id FROM stock_adjustment_items sai
            JOIN stock_adjustments adj ON adj.id = sai.stock_adjustment_id
            WHERE sai.item_id = i.id AND adj.adjustment_time <= :as_of
            ORDER BY adj.adjustment_time DESC, sai.id DESC LIMIT 1)
        LEFT JOIN stock_adjustments sa ON sa.id = line.stock_adjustment_id
    """, params)
    result = [
        InventoryStockItem(**dict(row)) for row in rows
        if not normalized_search or normalized_search in normalize_stock_search(row["item_name"])
    ]
    result.sort(key=lambda x: (x.stock_quantity, x.item_name.casefold(), x.item_id))
    return result


@router.get(
    "/items/{item_id}/history",
    response_model=InventoryItemHistory,
)
def get_inventory_item_history(
    item_id: int,
    from_time: str = Query(alias="from"),
    to_time: str = Query(alias="to"),
    movement_filter: str = Query(default="ALL", alias="type"),
) -> InventoryItemHistory:
    start = normalize_datetime(from_time, end_of_day=False)
    end = normalize_datetime(to_time, end_of_day=True)

    if start > end:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Từ ngày phải nhỏ hơn hoặc bằng đến ngày.",
        )

    normalized_filter = movement_filter.strip().upper()
    if normalized_filter not in MOVEMENT_FILTERS:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Loại biến động kho không hợp lệ.",
        )

    with connect() as connection:
        connection.execute("BEGIN")
        item = connection.execute(
            """
            SELECT
                i.id,
                i.name,
                g.name AS item_group_name,
                i.smallest_unit_id,
                u.name AS smallest_unit_name
            FROM items AS i
            JOIN item_groups AS g ON g.id = i.item_group_id
            JOIN units AS u ON u.id = i.smallest_unit_id
            WHERE i.id = ?
            """,
            (item_id,),
        ).fetchone()
        if item is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy hàng hóa.",
            )

        opening = connection.execute(
            """
            SELECT COALESCE(SUM(quantity_delta), 0) AS quantity
            FROM inventory_movements
            WHERE item_id = ?
              AND movement_time < ?
            """,
            (item_id, start),
        ).fetchone()
        opening_quantity = float(opening["quantity"])

        rows = connection.execute(
            """
            SELECT
                m.id, m.movement_time, m.quantity_delta, m.source_type,
                m.source_id, m.source_line_id, m.note,
                COALESCE(r.receipt_code, a.adjustment_code, o.order_code, m.source_id)
                    AS reference_code
            FROM inventory_movements m
            LEFT JOIN purchase_receipts r
              ON m.source_type IN ('PURCHASE_RECEIPT', 'PURCHASE_RECEIPT_VOID') AND r.id = m.source_id
            LEFT JOIN stock_adjustments a
              ON m.source_type = 'STOCK_ADJUSTMENT' AND a.id = m.source_id
            LEFT JOIN sales_orders o
              ON m.source_type IN ('SALE', 'SALE_VOID') AND o.id = m.source_id
            WHERE m.item_id = ?
              AND m.movement_time >= ?
              AND m.movement_time <= ?
            ORDER BY m.movement_time ASC, m.id ASC
            """,
            (item_id, start, end),
        ).fetchall()

        purchase_delta = 0.0
        sales_delta = 0.0
        adjustment_delta = 0.0
        other_delta = 0.0
        running = opening_quantity
        visible_items: list[InventoryMovementOutput] = []

        for row in rows:
            delta = float(row["quantity_delta"])
            kind = movement_kind(row["source_type"])
            running += delta

            if kind == "PURCHASE":
                purchase_delta += delta
            elif kind == "SALE":
                sales_delta += delta
            elif kind == "ADJUSTMENT":
                adjustment_delta += delta
            else:
                other_delta += delta

            if normalized_filter != "ALL" and kind != normalized_filter:
                continue

            visible_items.append(
                InventoryMovementOutput(
                    id=row["id"],
                    movement_time=row["movement_time"],
                    source_type=row["source_type"],
                    movement_kind=kind,
                    movement_label=movement_label(row["source_type"]),
                    source_id=row["source_id"],
                    source_line_id=row["source_line_id"],
                    reference_code=row["reference_code"],
                    quantity_delta=delta,
                    running_quantity=running,
                    note=row["note"],
                )
            )

        closing_quantity = (
            opening_quantity
            + purchase_delta
            + sales_delta
            + adjustment_delta
            + other_delta
        )

        return InventoryItemHistory(
            item_id=item["id"],
            item_name=item["name"],
            item_group_name=item["item_group_name"],
            smallest_unit_id=item["smallest_unit_id"],
            smallest_unit_name=item["smallest_unit_name"],
            from_time=start,
            to_time=end,
            movement_filter=normalized_filter,
            summary=InventoryHistorySummary(
                opening_quantity=opening_quantity,
                purchase_delta=purchase_delta,
                sales_delta=sales_delta,
                adjustment_delta=adjustment_delta,
                other_delta=other_delta,
                closing_quantity=closing_quantity,
            ),
            items=visible_items,
        )


@router.post(
    "/adjustments",
    response_model=StockAdjustmentOutput,
    status_code=status.HTTP_201_CREATED,
)
def create_stock_adjustment(
    payload: StockAdjustmentInput,
) -> StockAdjustmentOutput:
    reason = clean_text(payload.reason) or "Đối chiếu tồn"
    note = clean_text(payload.note)

    with connect() as connection:
        connection.execute("BEGIN IMMEDIATE")
        adjustment_time = (
            normalize_datetime(payload.adjustment_time)
            if payload.adjustment_time
            else vietnam_now()
        )
        item = connection.execute(
            """
            SELECT
                i.id,
                i.name,
                u.name AS smallest_unit_name
            FROM items AS i
            JOIN units AS u ON u.id = i.smallest_unit_id
            WHERE i.id = ?
            """,
            (payload.item_id,),
        ).fetchone()
        if item is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Không tìm thấy hàng hóa.",
            )

        system_quantity = current_quantity(
            connection,
            payload.item_id,
            as_of=adjustment_time,
        )
        actual_quantity = float(payload.actual_quantity)
        delta = actual_quantity - system_quantity
        adjustment_code = next_adjustment_code(connection, adjustment_time)

        cursor = connection.execute(
            """
            INSERT INTO stock_adjustments (
                adjustment_code,
                adjustment_time,
                reason,
                note,
                created_at
            )
            VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
            """,
            (
                adjustment_code,
                adjustment_time,
                reason,
                note,
            ),
        )
        adjustment_id = int(cursor.lastrowid)

        item_cursor = connection.execute(
            """
            INSERT INTO stock_adjustment_items (
                stock_adjustment_id,
                item_id,
                system_quantity,
                actual_quantity,
                quantity_delta,
                note
            )
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                adjustment_id,
                payload.item_id,
                system_quantity,
                actual_quantity,
                delta,
                note,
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
            VALUES (?, ?, ?, 'STOCK_ADJUSTMENT', ?, ?, ?, CURRENT_TIMESTAMP)
            """,
            (
                payload.item_id,
                adjustment_time,
                delta,
                str(adjustment_id),
                str(int(item_cursor.lastrowid)),
                reason if note is None else f"{reason} - {note}",
            ),
        )
        record(connection, "STOCK_ADJUST", "STOCK", adjustment_id, code=adjustment_code,
               item_id=payload.item_id, system=system_quantity, actual=actual_quantity, reason=reason)
        enqueue_stock_adjustment(connection, adjustment_id)
        connection.commit()

        created = connection.execute(
            """
            SELECT created_at
            FROM stock_adjustments
            WHERE id = ?
            """,
            (adjustment_id,),
        ).fetchone()

        output = StockAdjustmentOutput(
            id=adjustment_id,
            adjustment_code=adjustment_code,
            adjustment_time=adjustment_time,
            item_id=item["id"],
            item_name=item["name"],
            smallest_unit_name=item["smallest_unit_name"],
            system_quantity=system_quantity,
            actual_quantity=actual_quantity,
            quantity_delta=delta,
            reason=reason,
            note=note,
            created_at=created["created_at"],
        )

    notify_cloud_sync()
    request_backup(reason="stock-adjustment-created")
    return output
