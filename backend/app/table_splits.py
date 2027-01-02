"""Split selected lines from an open dine-in order to a new empty table
without printing kitchen or reduction slips."""

import json
import math
import sqlite3
from collections import defaultdict
from decimal import Decimal, ROUND_HALF_UP
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from .audit import record
from .backup import request_backup
from .business_time import business_day, vietnam_now
from .cloud_sync import enqueue_sale_order, notify_cloud_sync
from .database import connect
from .pos import (
    kitchen_lock_for,
    kitchen_payload,
    pending_kitchen_ticket,
    pending_reduction,
    printed_kitchen_snapshots,
)
from .pos_printing import item_identity, legacy_identity
from .sales import (
    SaleOrderOutput,
    check_order_version,
    ensure_not_invoiced,
    ensure_sale_days_open,
    ensure_table_for_order,
    next_order_code,
    order_to_output,
    record_order_revision,
    record_order_stock,
    reverse_stock_effects,
    revision_items,
    select_item_surcharges,
    select_order,
    select_order_items,
    select_order_surcharges,
)

router = APIRouter(prefix="/api/sales", tags=["sales"])

_QTY_EPS = 1e-6


class SplitItemInput(BaseModel):
    sales_order_item_id: int = Field(gt=0)
    quantity: float = Field(gt=0)


class SplitInput(BaseModel):
    request_id: UUID
    expected_version: int = Field(ge=0)
    from_table_id: int = Field(gt=0)
    to_table_id: int = Field(gt=0)
    guest_count: int = Field(default=0, ge=0, le=100)
    items: list[SplitItemInput] = Field(min_length=1)


class TableSplit(BaseModel):
    id: int
    source_order_id: int
    source_order_code: str
    source_order_version: int
    new_order_id: int
    new_order_code: str
    from_table_id: int
    from_table_name: str
    from_area_name: str
    to_table_id: int
    to_table_name: str
    to_area_id: int
    to_area_name: str
    split_items_json: str
    split_amount: int
    split_at: str


class SplitResult(BaseModel):
    split: TableSplit
    source_order: SaleOrderOutput
    new_order: SaleOrderOutput


def _line_total(quantity: float, unit_price: int) -> int:
    return int(
        (Decimal(str(quantity)) * unit_price).to_integral_value(
            rounding=ROUND_HALF_UP
        )
    )


def _canonical_request_items(items: list[SplitItemInput]) -> list[tuple[int, float]]:
    return sorted(
        (item.sales_order_item_id, round(float(item.quantity), 6))
        for item in items
    )


def _insert_line_spec(connection: sqlite3.Connection, order_id: int, spec: dict) -> int:
    qty = spec["quantity"]
    unit_price = int(spec["unit_price"])
    line_total = _line_total(qty, unit_price)
    unit_cost = spec["unit_cost_snapshot"]
    cost_total = float(unit_cost) * qty if unit_cost is not None else None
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
            spec["menu_item_id"],
            spec["menu_item_option_id"],
            spec["item_name_snapshot"],
            spec["option_name_snapshot"],
            spec["unit_name_snapshot"],
            qty,
            unit_price,
            line_total,
            unit_cost,
            cost_total,
            int(bool(spec["stock_skipped"])),
            int(bool(spec["print_to_kitchen"])),
            spec["note"],
        ),
    )
    new_line_id = int(cursor.lastrowid)
    surcharge_total = 0
    for extra in spec["surcharges"]:
        amount = int(extra["amount"])
        connection.execute(
            """
            INSERT INTO sales_order_item_surcharges (
                sales_order_item_id, name, amount
            )
            VALUES (?, ?, ?)
            """,
            (new_line_id, extra["name"], amount),
        )
        surcharge_total += amount
    return line_total + surcharge_total


def _split_row_to_output(row: sqlite3.Row) -> TableSplit:
    return TableSplit(**{field: row[field] for field in TableSplit.model_fields})


@router.get("/table-splits", response_model=list[TableSplit])
def history(limit: int = Query(50, ge=1, le=100)) -> list[TableSplit]:
    with connect() as db:
        rows = db.execute(
            "SELECT * FROM sales_order_table_splits ORDER BY id DESC LIMIT ?", (limit,)
        ).fetchall()
        return [_split_row_to_output(row) for row in rows]


@router.post("/orders/{order_id}/split-table", response_model=SplitResult)
def split_table(order_id: int, payload: SplitInput) -> SplitResult:
    if payload.from_table_id == payload.to_table_id:
        raise HTTPException(422, "Hãy chọn bàn trống khác bàn hiện tại.")

    seen_ids: set[int] = set()
    requested: dict[int, float] = {}
    for item in payload.items:
        if not math.isfinite(item.quantity) or item.quantity <= 0:
            raise HTTPException(422, "Số lượng tách phải lớn hơn 0.")
        if item.sales_order_item_id in seen_ids:
            raise HTTPException(422, "Danh sách món tách bị trùng dòng.")
        seen_ids.add(item.sales_order_item_id)
        requested[item.sales_order_item_id] = round(float(item.quantity), 6)

    req_canonical = _canonical_request_items(payload.items)

    # Acquire in the same order as send-kitchen and move-table so a partial print
    # can never race with splitting lines across two checks.
    with kitchen_lock_for(order_id), connect() as db:
        db.execute("BEGIN IMMEDIATE")
        order = select_order(db, order_id)
        if order is None:
            raise HTTPException(404, "Không tìm thấy đơn bán.")

        previous = db.execute(
            "SELECT * FROM sales_order_table_splits WHERE request_id = ?",
            (str(payload.request_id),),
        ).fetchone()
        if previous is not None:
            try:
                prev_items = json.loads(previous["split_items_json"])
                prev_canonical = sorted(
                    (int(entry["sales_order_item_id"]), round(float(entry["quantity"]), 6))
                    for entry in prev_items
                )
            except (ValueError, KeyError, TypeError):
                prev_canonical = None
            if (
                previous["source_order_id"] != order_id
                or previous["from_table_id"] != payload.from_table_id
                or previous["to_table_id"] != payload.to_table_id
                or previous["source_order_version"] != payload.expected_version + 1
                or prev_canonical != req_canonical
            ):
                raise HTTPException(409, "Mã yêu cầu đã được sử dụng cho lần tách khác.")
            src_row = select_order(db, int(previous["source_order_id"]))
            new_row = select_order(db, int(previous["new_order_id"]))
            assert src_row is not None and new_row is not None
            return SplitResult(
                split=_split_row_to_output(previous),
                source_order=order_to_output(db, src_row),
                new_order=order_to_output(db, new_row),
            )

        if order["status"] != "OPEN" or order["order_type"] != "DINE_IN":
            raise HTTPException(409, "Chỉ tách được đơn tại bàn đang phục vụ.")
        if order["table_id"] != payload.from_table_id:
            raise HTTPException(409, "Đơn không còn ở bàn đã chọn. Hãy kiểm tra sơ đồ.")
        check_order_version(order, payload.expected_version)
        ensure_not_invoiced(order)
        if pending_kitchen_ticket(db, order_id) or pending_reduction(db, order_id):
            raise HTTPException(409, "Hãy in lại phần phiếu còn thiếu trước khi tách bàn.")

        ensure_table_for_order(db, order_type="DINE_IN", table_id=payload.to_table_id)
        now = vietnam_now()
        new_day = business_day(now).isoformat()
        ensure_sale_days_open(
            db, order_id, "UPDATE", order["business_day"], new_day,
            allow_closed_day=False, closed_day_reason=None,
        )

        source_lines = select_order_items(db, order_id)
        source_by_id = {int(line["id"]): line for line in source_lines}
        for line_id in requested:
            if line_id not in source_by_id:
                raise HTTPException(409, "Món trong đơn đã thay đổi. Hãy mở lại đơn trước khi tách.")

        surcharges_by_line = {
            int(line["id"]): [
                {"name": row["name"], "amount": int(row["amount"])}
                for row in select_item_surcharges(db, int(line["id"]))
            ]
            for line in source_lines
        }

        remaining_specs: list[dict] = []
        moved_specs: list[dict] = []
        split_items_summary: list[dict] = []

        for line in source_lines:
            line_id = int(line["id"])
            orig_qty = float(line["quantity"])
            split_qty = requested.get(line_id, 0.0)
            if split_qty > orig_qty + _QTY_EPS:
                raise HTTPException(422, f"Số lượng tách vượt quá số lượng hiện có của món {line['item_name_snapshot']}.")

            base = {
                "menu_item_id": line["menu_item_id"],
                "menu_item_option_id": line["menu_item_option_id"],
                "item_name_snapshot": line["item_name_snapshot"],
                "option_name_snapshot": line["option_name_snapshot"],
                "unit_name_snapshot": line["unit_name_snapshot"],
                "unit_price": int(line["unit_price"]),
                "unit_cost_snapshot": line["unit_cost_snapshot"],
                "stock_skipped": bool(line["stock_skipped"]),
                "print_to_kitchen": bool(line["print_to_kitchen"]),
                "note": line["note"],
            }
            extras = surcharges_by_line[line_id]

            if split_qty <= 0:
                remaining_specs.append({**base, "quantity": orig_qty, "surcharges": extras})
                continue

            if abs(orig_qty - split_qty) <= _QTY_EPS:
                actual_split = orig_qty
                rem_qty = 0.0
            else:
                actual_split = split_qty
                rem_qty = round(orig_qty - split_qty, 6)

            if rem_qty > _QTY_EPS:
                # Partial split: keep line surcharges on the source order.
                remaining_specs.append({**base, "quantity": rem_qty, "surcharges": extras})
                moved_specs.append({**base, "quantity": actual_split, "surcharges": []})
            else:
                # Full line move: move line surcharges with the line.
                moved_specs.append({**base, "quantity": actual_split, "surcharges": extras})

            split_items_summary.append({
                "sales_order_item_id": line_id,
                "name": line["item_name_snapshot"],
                "option": line["option_name_snapshot"],
                "quantity": actual_split,
                "unit_price": int(line["unit_price"]),
                "line_total": _line_total(actual_split, int(line["unit_price"])),
            })

        if not remaining_specs:
            raise HTTPException(
                422, "Bàn gốc phải còn ít nhất 1 món. Hãy dùng Chuyển bàn để chuyển toàn bộ đơn."
            )

        order_extras = select_order_surcharges(db, order_id)
        order_surcharge_total = sum(int(extra["amount"]) for extra in order_extras)
        source_gross = (
            sum(
                _line_total(spec["quantity"], spec["unit_price"])
                + sum(int(e["amount"]) for e in spec["surcharges"])
                for spec in remaining_specs
            )
            + order_surcharge_total
        )
        source_discount = int(order["discount_amount"] or 0)
        if source_discount > source_gross:
            raise HTTPException(
                422,
                "Giảm giá trên đơn gốc vượt quá tổng tiền món còn lại. Hãy điều chỉnh giảm giá trước khi tách.",
            )
        source_total = source_gross - source_discount
        new_total = sum(
            _line_total(spec["quantity"], spec["unit_price"])
            + sum(int(e["amount"]) for e in spec["surcharges"])
            for spec in moved_specs
        )

        # Match kitchen ticket quantities identically to pos_printing._match_items.
        # Only already-sent servings are transferred silently so unsent dishes
        # stay unsent (Option A) and zero paper slips are ever printed.
        prior = printed_kitchen_snapshots(db, order_id)
        sent_by_key: dict[str, float] = defaultdict(float)
        for snapshot in prior:
            for item in snapshot.get("items", []):
                sent_by_key[item_identity(item)] += float(item["quantity"])

        transferred_kitchen_items: list[dict] = []
        for spec in moved_specs:
            probe = {
                "menu_item_id": spec["menu_item_id"],
                "menu_item_option_id": spec["menu_item_option_id"],
                "name": spec["item_name_snapshot"],
                "option": spec["option_name_snapshot"],
            }
            need = float(spec["quantity"])
            allocated = 0.0
            for key in (item_identity(probe), legacy_identity(probe)):
                available = max(0.0, sent_by_key[key])
                used = min(need, available)
                sent_by_key[key] -= used
                need -= used
                allocated += used
            allocated = round(allocated, 6)
            if allocated > _QTY_EPS:
                transferred_kitchen_items.append({
                    "menu_item_id": spec["menu_item_id"],
                    "menu_item_option_id": spec["menu_item_option_id"],
                    "name": spec["item_name_snapshot"],
                    "option": spec["option_name_snapshot"],
                    "print_to_kitchen": bool(spec["print_to_kitchen"]),
                    "unit": spec["unit_name_snapshot"],
                    "quantity": allocated,
                    "note": spec["note"],
                    "surcharges": [extra["name"] for extra in spec["surcharges"]],
                })

        items_before = revision_items(db, order_id)

        # 1. Update source order in place.
        if order["stock_deducted"]:
            reverse_stock_effects(db, order, note_prefix="Tách bàn")
        db.execute("DELETE FROM sales_order_items WHERE sales_order_id = ?", (order_id,))
        for spec in remaining_specs:
            _insert_line_spec(db, order_id, spec)
        record_order_stock(db, order_id, movement_time=order["order_time"])
        db.execute(
            """UPDATE sales_orders
               SET total_amount = ?, version = version + 1, updated_at = ?
               WHERE id = ?""",
            (source_total, now, order_id),
        )

        # 2. Create new open order on the empty target table.
        new_order_code = next_order_code(db)
        has_transferred_kitchen_print = any(
            item["print_to_kitchen"] for item in transferred_kitchen_items
        )
        new_kitchen_sent_at = (
            order["kitchen_sent_at"]
            if (order["kitchen_sent_at"] and has_transferred_kitchen_print)
            else None
        )
        try:
            cursor = db.execute(
                """
                INSERT INTO sales_orders (
                    order_code,
                    order_time,
                    business_day,
                    status,
                    order_type,
                    table_id,
                    guest_count,
                    kitchen_sent_at,
                    customer_id,
                    total_amount,
                    discount_amount,
                    discount_reason,
                    note,
                    created_at,
                    updated_at
                )
                VALUES (?, ?, ?, 'OPEN', 'DINE_IN', ?, ?, ?, NULL, ?, 0, NULL, NULL, CURRENT_TIMESTAMP, ?)
                """,
                (
                    new_order_code,
                    now,
                    new_day,
                    payload.to_table_id,
                    payload.guest_count,
                    new_kitchen_sent_at,
                    new_total,
                    now,
                ),
            )
        except sqlite3.IntegrityError as exc:
            if "ux_sales_orders_open_table" in str(exc) or "sales_orders.table_id" in str(exc):
                raise HTTPException(409, "Bàn đích vừa được mở bởi một đơn khác.") from exc
            raise
        new_order_id = int(cursor.lastrowid)
        for spec in moved_specs:
            _insert_line_spec(db, new_order_id, spec)
        record_order_stock(db, new_order_id, movement_time=now)

        updated_source = select_order(db, order_id)
        new_order_row = select_order(db, new_order_id)
        assert updated_source is not None and new_order_row is not None

        # 3. Transfer silent kitchen ledger rows so neither order reprints or reduces.
        if transferred_kitchen_items:
            source_reduce_snapshot = kitchen_payload(
                updated_source,
                [{**item, "quantity": -item["quantity"]} for item in transferred_kitchen_items],
            )
            db.execute(
                """
                INSERT INTO kitchen_tickets (
                    sales_order_id, sent_at, printer_name,
                    print_status, error_message, payload_json,
                    kitchen_print_ok, check_print_ok, ticket_type
                ) VALUES (?, ?, NULL, 'PRINTED', NULL, ?, 1, 1, 'REDUCE')
                """,
                (order_id, now, json.dumps(source_reduce_snapshot, ensure_ascii=False)),
            )
            new_send_snapshot = kitchen_payload(new_order_row, transferred_kitchen_items)
            db.execute(
                """
                INSERT INTO kitchen_tickets (
                    sales_order_id, sent_at, printer_name,
                    print_status, error_message, payload_json,
                    kitchen_print_ok, check_print_ok, ticket_type
                ) VALUES (?, ?, NULL, 'PRINTED', NULL, ?, 1, 1, 'SEND')
                """,
                (new_order_id, now, json.dumps(new_send_snapshot, ensure_ascii=False)),
            )

        # 4. Audit trail, revision history, and split log.
        record_order_revision(
            db,
            order,
            action="UPDATE",
            new_total_amount=source_total,
            items_before=items_before,
            items_after=revision_items(db, order_id),
            changed_at=now,
            reason=f"Tách bàn sang {new_order_row['table_name']} ({new_order_code})",
        )
        split_cursor = db.execute(
            """
            INSERT INTO sales_order_table_splits (
                request_id, source_order_id, source_order_code, source_order_version,
                new_order_id, new_order_code,
                from_table_id, from_table_name, from_area_name,
                to_table_id, to_table_name, to_area_id, to_area_name,
                split_items_json, split_amount, split_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                str(payload.request_id),
                order_id,
                order["order_code"],
                updated_source["version"],
                new_order_id,
                new_order_code,
                order["table_id"],
                order["table_name"],
                order["area_name"],
                new_order_row["table_id"],
                new_order_row["table_name"],
                new_order_row["area_id"],
                new_order_row["area_name"],
                json.dumps(split_items_summary, ensure_ascii=False),
                new_total,
                now,
            ),
        )
        split_row = db.execute(
            "SELECT * FROM sales_order_table_splits WHERE id = ?",
            (split_cursor.lastrowid,),
        ).fetchone()
        assert split_row is not None

        record(
            db, "ORDER_SPLIT", "ORDER", order_id,
            code=order["order_code"], new_code=new_order_code,
            from_table=order["table_name"], to_table=new_order_row["table_name"],
            amount=new_total,
        )

        # 5. Enqueue both orders in the same transaction before commit.
        enqueue_sale_order(db, order_id)
        enqueue_sale_order(db, new_order_id)

        result = SplitResult(
            split=_split_row_to_output(split_row),
            source_order=order_to_output(db, updated_source),
            new_order=order_to_output(db, new_order_row),
        )

    notify_cloud_sync()
    request_backup(reason="sale-order-split")
    return result
