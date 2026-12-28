"""Business events belong to the caller's write transaction, never an HTTP access log."""
import json
import sqlite3
from contextvars import ContextVar
from datetime import date
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Query, Response

from .business_time import vietnam_now
from .database import connect
from .logging_setup import request_id

router = APIRouter(tags=["audit"])
actor = ContextVar("audit_actor", default=None)
channel = ContextVar("audit_channel", default="SYSTEM")


def record(db: sqlite3.Connection, action: str, entity_type: str, entity_id: int | str,
           **summary) -> str:
    """Pass only safe, explicitly selected fields. Never store a request body or infer an actor."""
    if not db.in_transaction:
        raise RuntimeError("Audit events require an active transaction")
    identifier = request_id.get() or uuid4().hex
    inserted = db.execute("""
        INSERT INTO audit_log(at, channel, actor, action, entity_type, entity_id, summary_json, request_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    """, (vietnam_now(), channel.get(), actor.get(), action, entity_type, str(entity_id),
          json.dumps(summary, ensure_ascii=False, allow_nan=False), identifier))
    if inserted.rowcount != 1:
        raise sqlite3.IntegrityError("Audit event was not recorded")
    return identifier


@router.get("/api/audit-log")
def list_events(response: Response, start: date | None = None, end: date | None = None,
                action: str = Query("", max_length=64), document: str = Query("", max_length=120),
                page: int = Query(1, ge=1, le=2_147_483_647), page_size: int = Query(25, ge=1, le=100)):
    if start and end and end < start:
        raise HTTPException(422, "Ngày kết thúc phải từ ngày bắt đầu trở đi.")
    conditions, params = [], []
    if start:
        conditions.append("at >= ?")
        params.append(start.isoformat())
    if end:
        conditions.append("at <= ?")
        params.append(end.isoformat() + "T23:59:59.999999")
    if action:
        conditions.append("action = ?")
        params.append(action)
    document = document.strip()
    if document:
        conditions.append("""(entity_id = ? OR instr(upper(json_extract(summary_json, '$.code')), upper(?)) > 0
            OR instr(upper(json_extract(summary_json, '$.reference')), upper(?)) > 0
            OR EXISTS (SELECT 1 FROM json_each(summary_json, '$.ids') WHERE CAST(value AS TEXT) = ?))""")
        params.extend([document] * 4)
    where = " WHERE " + " AND ".join(conditions) if conditions else ""
    response.headers["Cache-Control"] = "no-store"
    with connect() as db:
        db.execute("BEGIN")
        total = db.execute("SELECT count(*) FROM audit_log" + where, params).fetchone()[0]
        rows = db.execute("SELECT * FROM audit_log" + where + " ORDER BY at DESC, id DESC LIMIT ? OFFSET ?",
                          [*params, page_size, (page - 1) * page_size])
        items = [dict(row) for row in rows]
        for item in items:
            item["summary"] = json.loads(item.pop("summary_json"))
    return {"items": items, "total": total, "page": page, "page_size": page_size}
