"""Move an open check without rebuilding any sale, inventory or kitchen lines."""

from datetime import datetime
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from .audit import record
from .backup import request_backup
from .cloud_sync import enqueue_sale_order, notify_cloud_sync
from .database import connect
from .pos import kitchen_lock_for, pending_kitchen_ticket
from .sales import (
    SaleOrderOutput, check_order_version, ensure_not_invoiced,
    ensure_table_for_order, order_to_output, select_order,
)

router = APIRouter(prefix="/api/sales", tags=["sales"])


class MoveInput(BaseModel):
    request_id: UUID
    expected_version: int = Field(ge=0)
    from_table_id: int = Field(gt=0)
    to_table_id: int = Field(gt=0)
    undo_of: int | None = Field(default=None, gt=0)


class TableMove(BaseModel):
    id: int
    order_id: int
    order_code: str
    order_version: int
    from_table_id: int
    from_table_name: str
    from_area_name: str
    to_table_id: int
    to_table_name: str
    to_area_id: int
    to_area_name: str
    moved_at: str
    undo_of: int | None


class MoveResult(BaseModel):
    move: TableMove
    order: SaleOrderOutput


@router.get("/table-moves")
def history(limit: int = Query(50, ge=1, le=100)) -> list[TableMove]:
    with connect() as db:
        rows = db.execute(
            "SELECT * FROM sales_order_table_moves ORDER BY id DESC LIMIT ?", (limit,)
        )
        return [TableMove(**dict(row)) for row in rows]


@router.post("/orders/{order_id}/move-table")
def move_table(order_id: int, payload: MoveInput) -> MoveResult:
    if payload.from_table_id == payload.to_table_id:
        raise HTTPException(422, "Hãy chọn bàn khác bàn hiện tại.")

    # Acquire in the same order as send-kitchen. A partial print must stay
    # associated with its original table until both destinations acknowledge it.
    with kitchen_lock_for(order_id), connect() as db:
        db.execute("BEGIN IMMEDIATE")
        order = select_order(db, order_id)
        if order is None:
            raise HTTPException(404, "Không tìm thấy đơn bán.")
        previous = db.execute(
            "SELECT * FROM sales_order_table_moves WHERE request_id = ?",
            (str(payload.request_id),),
        ).fetchone()
        if previous:
            if (previous["order_id"] != order_id
                    or previous["from_table_id"] != payload.from_table_id
                    or previous["to_table_id"] != payload.to_table_id
                    or previous["order_version"] != payload.expected_version + 1
                    or previous["undo_of"] != payload.undo_of):
                raise HTTPException(409, "Mã yêu cầu đã được sử dụng cho lần chuyển khác.")
            return MoveResult(move=dict(previous), order=order_to_output(db, order))

        if order["status"] != "OPEN" or order["order_type"] != "DINE_IN":
            raise HTTPException(409, "Chỉ chuyển được đơn tại bàn đang phục vụ.")
        if order["table_id"] != payload.from_table_id:
            raise HTTPException(409, "Đơn không còn ở bàn đã chọn. Hãy kiểm tra sơ đồ.")
        check_order_version(order, payload.expected_version)
        ensure_not_invoiced(order)
        if payload.undo_of is not None:
            original = db.execute(
                """SELECT id FROM sales_order_table_moves
                   WHERE id = ? AND order_id = ? AND order_version = ?
                   AND from_table_id = ? AND to_table_id = ? AND undo_of IS NULL""",
                (payload.undo_of, order_id, order["version"],
                 payload.to_table_id, payload.from_table_id),
            ).fetchone()
            if not original:
                raise HTTPException(409, "Không thể hoàn tác lần chuyển này.")

        ensure_table_for_order(db, order_type="DINE_IN", table_id=payload.to_table_id)
        if pending_kitchen_ticket(db, order_id):
            raise HTTPException(409, "Hãy in lại phần phiếu còn thiếu trước khi chuyển bàn.")

        now = datetime.now().isoformat(timespec="microseconds")
        db.execute(
            """UPDATE sales_orders SET table_id = ?, version = version + 1,
               updated_at = ? WHERE id = ?""",
            (payload.to_table_id, now, order_id),
        )
        updated = select_order(db, order_id)
        cursor = db.execute(
            """INSERT INTO sales_order_table_moves (
                 request_id, order_id, order_code, order_version,
                 from_table_id, from_table_name, from_area_name,
                 to_table_id, to_table_name, to_area_id, to_area_name, moved_at, undo_of
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (str(payload.request_id), order_id, order["order_code"], updated["version"],
             order["table_id"], order["table_name"], order["area_name"],
             updated["table_id"], updated["table_name"], updated["area_id"],
             updated["area_name"], now, payload.undo_of),
        )
        move = db.execute(
            "SELECT * FROM sales_order_table_moves WHERE id = ?", (cursor.lastrowid,)
        ).fetchone()
        record(db, "ORDER_MOVE", "ORDER", order_id, code=order["order_code"],
               from_table=order["table_name"], to_table=updated["table_name"])
        enqueue_sale_order(db, order_id)
        result = MoveResult(move=dict(move), order=order_to_output(db, updated))

    notify_cloud_sync()
    request_backup(reason="sale-order-moved")
    return result
