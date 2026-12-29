"""Append-only daily cash reconciliation. Saving never posts a voucher."""

import hashlib
import json
import sqlite3
from datetime import date, datetime
from typing import Annotated

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, StrictInt

from .audit import record
from .backup import request_backup
from .cloud_sync import enqueue_outbox, notify_cloud_sync
from .business_time import VIETNAM, business_day, vietnam_now
from .database import connect
from .report_queries import FLOWS, bounds, period, rows

router = APIRouter()

BALANCES = """
WITH ledger AS (
 SELECT fund_account_id, business_day day,transaction_type kind,
        CASE WHEN direction='IN' THEN amount ELSE -amount END amount
 FROM fund_transactions WHERE is_void=0 AND business_day<=:end
)
SELECT f.id,f.name,f.type,f.is_active,
       SUM(CASE WHEN day<:end THEN amount ELSE 0 END) opening,
       SUM(CASE WHEN day=:end AND kind='NORMAL' AND amount>0 THEN amount ELSE 0 END) income,
       SUM(CASE WHEN day=:end AND kind='NORMAL' AND amount<0 THEN -amount ELSE 0 END) expense,
       SUM(CASE WHEN day=:end AND kind='TRANSFER' THEN amount ELSE 0 END) transfer,
       SUM(CASE WHEN day=:end AND kind NOT IN ('NORMAL','TRANSFER') THEN amount ELSE 0 END) adjustment,
       COALESCE(SUM(amount),0) closing
FROM fund_accounts f LEFT JOIN ledger l ON l.fund_account_id=f.id
GROUP BY f.id HAVING f.is_active OR COUNT(l.day)>0
ORDER BY f.type DESC,f.id
"""


def _day_state(db: sqlite3.Connection, day: str) -> tuple[int, int]:
    """Return the latest reconciliation ID and the last one reopened for this day."""
    saved, reopened = db.execute(
        """SELECT
            (SELECT MAX(id) FROM daily_reconciliations WHERE business_day=:day),
            (SELECT reconciliation_id FROM daily_reopenings
             WHERE business_day=:day ORDER BY id DESC LIMIT 1)""",
        {"day": day},
    ).fetchone()
    return saved or 0, reopened or 0


def ensure_business_day_open(
    connection: sqlite3.Connection,
    day_value: date | str,
    *,
    allow_closed_day: bool = False,
    override_reason: str | None = None,
    entity_type: str,
    entity_id: str | None = None,
) -> int | None:
    """Check under the caller's write lock so overrides commit with the change."""
    if isinstance(day_value, str) and len(day_value) == 10:
        day = day_value
    elif isinstance(day_value, (datetime, str)):
        day = business_day(day_value).isoformat()
    else:
        day = day_value.isoformat()
    saved, reopened = _day_state(connection, day)
    if saved <= reopened:
        return None
    if not allow_closed_day:
        raise HTTPException(409, {
            "code": "DAY_CLOSED",
            "day": day,
            "message": (
                f"Ngày {day} đã chốt sổ. Vào Web quản lý → Báo cáo → Chốt ngày → "
                "Mở lại ngày để thay đổi."
            ),
        })
    reason = (override_reason or "").strip()
    if not reason:
        raise HTTPException(422, "Nhập lý do thay đổi ngày đã chốt sổ.")
    return connection.execute(
        """INSERT INTO closed_day_overrides (business_day, entity_type, entity_id, reason)
           VALUES (?, ?, ?, ?)""",
        (day, entity_type, entity_id, reason),
    ).lastrowid


def checksum(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True).encode()).hexdigest()


def daily_snapshot(db, day):
    args = bounds(day, day)
    accounts = rows(db, BALANCES, args)
    totals = period(db, "closing", day, day)["totals"]
    # Only day-of-payment vouchers determine cash movement, including debts.
    totals.update(
        dict(
            db.execute(
                f"""
        SELECT COALESCE(SUM(CASE WHEN source_type='SALE' AND fund_type='CASH' THEN income END),0) cash_sales,
               COALESCE(SUM(CASE WHEN source_type='SALE' AND fund_type='BANK' THEN income END),0) bank_sales,
               COALESCE(SUM(CASE WHEN source_type='SALE' AND kind='Thu nợ bán hàng' THEN income END),0) old_debt,
               COALESCE(SUM(CASE WHEN source_type IN ('PURCHASE_RECEIPT','PURCHASE_RECEIPT_BATCH') THEN expense END),0) buying,
               COALESCE(SUM(CASE WHEN source_component='SHIPPING' THEN expense
                   WHEN kind='Chi gộp nhập hàng' AND source_component IS NULL THEN purchase_shipping_fee
                   WHEN source_type='PURCHASE_RECEIPT_BATCH' AND source_component IS NULL THEN
                       (SELECT SUM(shipping_fee) FROM purchase_receipts WHERE batch_payment_id=flows.id)
                   END),0) freight
        FROM ({FLOWS}) flows
    """,
                args,
            ).fetchone()
        )
    )
    open_orders = rows(
        db,
        """SELECT s.order_code, s.order_time, t.name AS table_name, a.name AS area_name
           FROM sales_orders s
           LEFT JOIN restaurant_tables t ON t.id=s.table_id
           LEFT JOIN restaurant_areas a ON a.id=t.area_id
           WHERE s.status='OPEN' AND s.business_day<=:end
           ORDER BY s.order_time, s.id""",
        args,
    )
    totals["open_orders"] = len(open_orders)
    for key in ("opening", "transfer", "adjustment", "closing"):
        totals[key] = sum(r[key] for r in accounts)
    # Keep the stored snapshot comparable to records from earlier versions.
    return {"day": day.isoformat(), "accounts": accounts, "totals": totals}, open_orders


def current(db, day):
    snapshot, open_orders = daily_snapshot(db, day)
    saved, reopened = _day_state(db, day.isoformat())
    return snapshot, checksum([snapshot, saved, reopened]), open_orders, saved > reopened


@router.get("/closing")
def get_close(day: date):
    with connect() as db:
        db.execute("BEGIN")
        snapshot, token, open_orders, is_closed = current(db, day)
        history = rows(
            db,
            """SELECT c.id, c.recorded_at, c.counts, c.note, c.snapshot,
                      r.reopened_at, r.reason AS reopen_reason
               FROM daily_reconciliations c
               LEFT JOIN daily_reopenings r ON r.reconciliation_id=c.id
               WHERE c.business_day=? ORDER BY c.id DESC""",
            (day.isoformat(),),
        )
        for entry in history:
            entry["counts"] = json.loads(entry["counts"])
            entry["snapshot"] = json.loads(entry["snapshot"])
            entry["changed"] = snapshot != entry["snapshot"]
    return {
        **snapshot, "token": token, "history": history,
        "is_closed": is_closed, "open_orders": open_orders,
    }


class Reopening(BaseModel):
    day: date
    reconciliation_id: StrictInt = Field(gt=0)
    reason: str = Field(max_length=1000)


@router.post("/closing/reopen", status_code=201)
def reopen_day(form: Reopening):
    reason = form.reason.strip()
    if not reason:
        raise HTTPException(422, "Nhập lý do mở lại ngày.")
    day = form.day.isoformat()
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        saved, reopened = _day_state(db, day)
        if saved != form.reconciliation_id or saved <= reopened:
            raise HTTPException(409, "Trạng thái chốt ngày đã thay đổi. Tải lại để kiểm tra.")
        reopening = db.execute(
            """INSERT INTO daily_reopenings(business_day, reconciliation_id, reason, reopened_at)
               VALUES (?, ?, ?, ?)""",
            (day, saved, reason, vietnam_now()),
        ).lastrowid
        record(db, "DAY_REOPEN", "DAY", day, code=day, reason=reason)
        enqueue_outbox(
            db,
            op_type="DAILY_CLOSE_SYNC",
            entity_type="DAILY_REOPENING",
            entity_uid=f"reopen-{day}-{reopening}",
            payload={"business_day": day, "reconciliation_id": saved, "reason": reason},
        )
    notify_cloud_sync()
    request_backup(reason="daily-reopening")
    return {"id": reopening}


class Reconciliation(BaseModel):
    day: date
    token: str = Field(min_length=64, max_length=64)
    counts: dict[int, Annotated[StrictInt, Field(ge=0, le=9_007_199_254_740_991)]]
    note: str = Field(default="", max_length=1000)


@router.post("/closing", status_code=201)
def save_close(form: Reconciliation):
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        if form.day > business_day(datetime.now(VIETNAM)):
            raise HTTPException(422, "Không thể chốt ngày tương lai.")
        snapshot, token, open_orders, _ = current(db, form.day)
        if snapshot["totals"]["open_orders"]:
            raise HTTPException(409, {
                "code": "OPEN_ORDERS",
                "message": "Còn đơn đang mở. Thanh toán hoặc hủy các đơn này trước khi chốt ngày.",
                "open_orders": open_orders,
            })
        if token != form.token:
            raise HTTPException(
                409, "Sổ quỹ hoặc biên bản đã thay đổi. Tải lại để đối chiếu trước khi chốt."
            )
        accounts = {r["id"]: r for r in snapshot["accounts"]}
        if not form.counts or form.counts.keys() - accounts.keys():
            raise HTTPException(422, "Kiểm tra số thực tế và quỹ cần đối chiếu.")
        if any(
            r["type"] == "CASH" and r["is_active"] and i not in form.counts for i, r in accounts.items()
        ):
            raise HTTPException(422, "Nhập số đếm thực tế của từng quỹ tiền mặt đang dùng.")
        if any(v != accounts[k]["closing"] for k, v in form.counts.items()) and not form.note.strip():
            raise HTTPException(422, "Ghi chú lý do chênh lệch trước khi lưu.")
        saved = db.execute(
            """
            INSERT INTO daily_reconciliations(business_day,recorded_at,snapshot,counts,note)
            VALUES(?,?,?,?,?)
        """,
            (
                form.day.isoformat(),
                vietnam_now(),
                json.dumps(snapshot),
                json.dumps(form.counts),
                form.note.strip(),
            ),
        ).lastrowid
        enqueue_outbox(
            db,
            op_type="DAILY_CLOSE_SYNC",
            entity_type="DAILY_RECONCILIATION",
            entity_uid=f"close-{form.day.isoformat()}-{saved}",
            payload={"business_day": form.day.isoformat(), "reconciliation_id": saved, "note": form.note.strip()},
        )
    notify_cloud_sync()
    request_backup(reason="daily-reconciliation")
    return {"id": saved}
