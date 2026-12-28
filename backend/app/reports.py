"""Local Manager reporting API. No reporting routes are added to phone sync."""

from datetime import date, timedelta
from typing import Literal

from fastapi import APIRouter, HTTPException, Query

from .daily_close import router as close_router
from .database import connect
from .inventory import normalize_stock_search
from .order_revisions import kitchen_reductions, order_history
from .report_queries import FLOWS, LINES, VIEWS, bounds, category_choices, operating_sql, period, rows, selected

router = APIRouter(prefix="/api/reports", tags=["reports"])
router.include_router(close_router)


def validate(start, end):
    if start > end or (end - start).days >= 366 or start.year < 1900:
        raise HTTPException(422, "Chọn khoảng thời gian hợp lệ, tối đa 366 ngày.")


@router.get("/orders/{order_id}/revisions")
def sale_revisions(order_id: int):
    with connect() as db:
        return order_history(db, order_id)


@router.get("/kitchen-reductions")
def reduction_report(start: date, end: date):
    validate(start, end)
    with connect() as db:
        return list(kitchen_reductions(db, start.isoformat(), end.isoformat()))


@router.get("/summary")
def summary(
    report: Literal["revenue", "purchases", "cash", "profit", "stock"],
    start: date,
    end: date,
    categories: str | None = None,
):
    validate(start, end)
    ids = selected(categories)
    span = timedelta(days=(end - start).days + 1)
    with connect() as db:
        db.execute("BEGIN")
        return {
            "current": period(db, report, start, end, ids),
            "previous": period(db, report, start - span, end - span, ids),
            "categories": category_choices(db) if report in ("cash", "profit") else [],
        }


@router.get("/rows")
def list_rows(
    view: str,
    start: date,
    end: date,
    skip: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=500),
    search: str = Query("", max_length=150),
    sort: str = "",
    descending: bool = True,
    status: str = "",
    fund: int | None = None,
    group: str = "",
    hour: int | None = Query(None, ge=0, le=23),
    dish: str = "",
    unit: str = "",
    vendor: int | None = None,
    kind: str = "",
    categories: str | None = None,
    operating: bool = False,
    shipping: bool = False,
    active_only: bool = False,
):
    validate(start, end)
    if view not in VIEWS:
        raise HTTPException(422, "Bảng báo cáo không hợp lệ.")
    sql, order = VIEWS[view]
    args = bounds(start, end)
    conditions = []
    if status and view in ("orders", "receipts", "stock", "alerts", "flows"):
        key = {"orders": "method", "flows": "flow"}.get(view, "status")
        conditions.append(key + "=:status")
        args["status"] = status
    if view == "orders":
        if hour is not None:
            conditions.append("CAST(strftime('%H',stamp) AS INTEGER)=:hour")
            args["hour"] = hour
        if dish:
            conditions.append(
                f"id IN (SELECT sale_id FROM ({LINES}) WHERE dish=:dish AND unit=:unit AND group_name=:grp)"
            )
            args.update(dish=dish, unit=unit, grp=group)
    if view == "dishes" and group:
        conditions.append("group_name=:grp")
        args["grp"] = group
    if view == "receipts":
        if vendor is not None:
            conditions.append("supplier_id=:vendor")
            args["vendor"] = vendor
        if shipping:
            conditions.append("shipping>0")
    if active_only and view in ("stock", "alerts"):
        conditions.append("is_active=1")
    if view == "flows":
        if kind:
            conditions.append("kind=:kind")
            args["kind"] = kind
        if fund is not None:
            conditions.append("fund_id=:fund")
            args["fund"] = fund
        if operating:
            conditions.append(operating_sql(args, selected(categories)))
    with connect() as db:
        db.execute("BEGIN")
        db.create_function("fold", 1, normalize_stock_search, deterministic=True)
        base = f"SELECT * FROM ({sql})"
        # Only server-defined result column names can be used as SQL identifiers.
        names = {c[0] for c in db.execute(base + " LIMIT 0", args).description}
        if search.strip():
            searchable = names.intersection(
                {
                    "code",
                    "stamp",
                    "dish",
                    "place",
                    "customer",
                    "item",
                    "vendor",
                    "kind",
                    "account",
                    "origin",
                    "description",
                    "group_name",
                    "note",
                    "unit",
                }
            )
            concat = "||' '||".join(f"COALESCE(\"{key}\",'')" for key in sorted(searchable))
            conditions.append(f"instr(fold({concat}),:search)>0")
            args["search"] = normalize_stock_search(search)
        if sort:
            if sort not in names:
                raise HTTPException(422, "Cột sắp xếp không hợp lệ.")
            order = f'"{sort}" ' + ("DESC" if descending else "ASC") + ",id"
        clause = " WHERE " + " AND ".join(conditions) if conditions else ""
        args.update(skip=skip, limit=limit)
        data = rows(db, base + clause + f" ORDER BY {order} LIMIT :limit OFFSET :skip", args)
        total = db.execute(f"SELECT COUNT(*) FROM ({sql})" + clause, args).fetchone()[0]
        options = []
        if view == "flows":
            options = rows(db, "SELECT id,name FROM fund_accounts ORDER BY name", ())
        elif view == "dishes":
            options = rows(db, f"SELECT DISTINCT group_name name FROM ({sql}) ORDER BY name", args)
        return {"items": data, "total": total, "options": options}


@router.get("/payments/{source}/{document_id}")
def payments(source: Literal["SALE", "PURCHASE_RECEIPT"], document_id: int):
    table = "sales_orders" if source == "SALE" else "purchase_receipts"
    with connect() as db:
        db.execute("BEGIN")
        batch_column = "batch_payment_id" if source == "PURCHASE_RECEIPT" else "NULL"
        record = db.execute(
            f"SELECT payment_reference_code, {batch_column} FROM {table} WHERE id=?", (document_id,)
        ).fetchone()
        if not record:
            raise HTTPException(404, "Chứng từ không tồn tại.")
        args = {
            "start": "0001-01-01",
            "end": "9999-12-31",
            "source": source,
            "id": str(document_id),
            "ref": record[0] or None,
            "direction": "Thu" if source == "SALE" else "Chi",
        }
        if record[1] is not None:
            return rows(
                db,
                f"""SELECT * FROM ({FLOWS})
                WHERE source_type='PURCHASE_RECEIPT_BATCH'
                  AND (id=:batch OR id IN (
                      SELECT st.id FROM fund_transactions bt
                      JOIN fund_transactions st ON st.group_id = bt.group_id
                      WHERE bt.id=:batch AND bt.group_id IS NOT NULL
                        AND st.source_type='PURCHASE_RECEIPT_BATCH'
                  ))
                ORDER BY id""",
                {**args, "batch": record[1]},
            )
        linked = rows(
            db,
            f"""SELECT * FROM ({FLOWS})
            WHERE raw_source_type=:source AND source_id=:id AND flow=:direction ORDER BY id""",
            args,
        )
        if args["ref"] and not any(r["source_component"] != "SHIPPING" for r in linked):
            legacy = rows(
                db,
                f"""SELECT * FROM ({FLOWS})
                WHERE code=:ref AND flow=:direction AND raw_source_type IS NULL
                  AND (:source='SALE' OR (source_type=:source AND source_id=:id))
                ORDER BY id DESC LIMIT 1""",
                args,
            )
            linked = legacy + linked
        return linked
