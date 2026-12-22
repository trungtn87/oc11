"""S1a-HKD tax ledger (Thông tư 152/2025/TT-BTC) with per-order selection.

This module is strictly read-only against sales_orders, inventory, and funds.
It stores per-order inclusion/exclusion decisions in ledger_order_decisions
and immutable period snapshots in tax_ledger_snapshots.
"""

from __future__ import annotations

import csv
import io
import json
import re
from datetime import date, datetime
from typing import Literal

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field

from .backup import backup_database
from .business_time import VIETNAM
from .database import connect
from .inventory import normalize_stock_search
from .settings import load_settings, update_settings

router = APIRouter(prefix="/api/reports/tax-ledger", tags=["tax-ledger"])

BOOK_CODE = "S1a-HKD"
LEGAL_REF = "Ban hành kèm theo Thông tư số 152/2025/TT-BTC"
DEFAULT_THRESHOLD = 1_000_000_000
TAX_CODE_RE = re.compile(r"^[0-9A-Za-z-]*$")

GroupingMode = Literal["DAILY", "ORDER"]
DecisionValue = Literal["INCLUDE", "EXCLUDE"]

ORDERS_BASE_SQL = """
SELECT
    s.id,
    s.order_code,
    s.order_time,
    date(s.order_time) AS day,
    COALESCE(
        rt.name,
        CASE WHEN s.order_type = 'TAKEAWAY' THEN 'Mang về' ELSE 'Tại quán' END
    ) AS place,
    COALESCE(c.name, 'Khách lẻ') AS customer,
    s.total_amount AS pos_amount,
    CASE
        WHEN s.settlement_status = 'PAID'
            THEN COALESCE(s.actual_received_amount, s.total_amount)
        ELSE 0
    END AS collected_amount,
    s.settlement_status,
    CASE
        WHEN s.settlement_status = 'DEBT' THEN 'Ghi nợ'
        WHEN f.type = 'BANK' THEN 'Chuyển khoản'
        WHEN f.type = 'CASH' THEN 'Tiền mặt'
        ELSE 'Chưa rõ quỹ'
    END AS payment_method,
    COALESCE(s.note, '') AS order_note,
    COALESCE(d.decision, 'INCLUDE') AS decision,
    COALESCE(d.reason, '') AS reason,
    d.updated_at AS decision_updated_at,
    COALESCE((
        SELECT GROUP_CONCAT(
            CASE
                WHEN COALESCE(l.option_name_snapshot, '') = ''
                    THEN l.item_name_snapshot
                ELSE l.item_name_snapshot || ' · ' || l.option_name_snapshot
            END,
            ', '
        )
        FROM sales_order_items l
        WHERE l.sales_order_id = s.id
    ), '') AS items_summary
FROM sales_orders s
LEFT JOIN ledger_order_decisions d ON d.sales_order_id = s.id
LEFT JOIN customers c ON c.id = s.customer_id
LEFT JOIN restaurant_tables rt ON rt.id = s.table_id
LEFT JOIN fund_accounts f ON f.id = s.fund_account_id
WHERE s.status = 'PAID'
  AND date(s.order_time) BETWEEN :start AND :end
"""


def _validate_range(start: date, end: date) -> None:
    if start > end or (end - start).days >= 366 or start.year < 1900:
        raise HTTPException(422, "Chọn khoảng thời gian hợp lệ, tối đa 366 ngày.")


def _csv_cell(value: str | int | float | None) -> str:
    text = "" if value is None else str(value)
    if isinstance(value, str) and re.match(r"^[\s]*[=+@-]", text):
        text = "'" + text
    return text


def _read_header_settings() -> dict:
    s = load_settings()
    grouping = s.get("tax_ledger_grouping", "DAILY")
    if grouping not in ("DAILY", "ORDER"):
        grouping = "DAILY"
    threshold = s.get("tax_ledger_annual_threshold", DEFAULT_THRESHOLD)
    try:
        threshold = int(threshold)
    except (TypeError, ValueError):
        threshold = DEFAULT_THRESHOLD
    if threshold <= 0:
        threshold = DEFAULT_THRESHOLD
    return {
        "business_name": str(s.get("tax_ledger_business_name") or "HỘ KINH DOANH ỐC 11").strip(),
        "tax_code": str(s.get("tax_ledger_tax_code") or "").strip(),
        "address": str(s.get("tax_ledger_address") or "").strip(),
        "owner_name": str(s.get("tax_ledger_owner_name") or "").strip(),
        "annual_threshold": threshold,
        "default_grouping": grouping,
        "show_order_selection": bool(s.get("tax_ledger_show_order_selection", True)),
    }


def _snapshot_overlap_count(db, start: str, end: str) -> int:
    row = db.execute(
        """
        SELECT COUNT(*) FROM tax_ledger_snapshots
        WHERE period_start <= :end AND period_end >= :start
        """,
        {"start": start, "end": end},
    ).fetchone()
    return int(row[0]) if row else 0


def _order_in_snapshot(db, days: list[str]) -> bool:
    if not days:
        return False
    first_day, last_day = min(days), max(days)
    return _snapshot_overlap_count(db, first_day, last_day) > 0


def _compute_summary(db, start: date, end: date, mode: GroupingMode) -> dict:
    start_iso = start.isoformat()
    end_iso = end.isoformat()
    header = _read_header_settings()

    records = [
        dict(r)
        for r in db.execute(
            f"SELECT * FROM ({ORDERS_BASE_SQL}) ORDER BY day ASC, order_time ASC, id ASC",
            {"start": start_iso, "end": end_iso},
        )
    ]

    pos_revenue = 0
    ledger_revenue = 0
    excluded_revenue = 0
    included_orders = 0
    excluded_orders = 0
    received_diff = 0
    debt_ledger_amount = 0

    daily_map: dict[str, dict] = {}
    ledger_rows: list[dict] = []
    excluded_items: list[dict] = []

    for rec in records:
        amount = int(rec["pos_amount"])
        pos_revenue += amount
        if rec["decision"] == "EXCLUDE":
            excluded_revenue += amount
            excluded_orders += 1
            excluded_items.append(
                {
                    "id": rec["id"],
                    "order_code": rec["order_code"],
                    "day": rec["day"],
                    "order_time": rec["order_time"],
                    "amount": amount,
                    "reason": rec["reason"],
                    "items_summary": rec["items_summary"],
                }
            )
            continue

        ledger_revenue += amount
        included_orders += 1
        if rec["settlement_status"] == "DEBT":
            debt_ledger_amount += amount
        else:
            received_diff += int(rec["collected_amount"]) - amount

        if mode == "ORDER":
            ledger_rows.append(
                {
                    "key": f"order-{rec['id']}",
                    "order_id": rec["id"],
                    "order_code": rec["order_code"],
                    "date": rec["day"],
                    "order_time": rec["order_time"],
                    "description": f"Doanh thu bán hàng hóa, dịch vụ - Đơn {rec['order_code']}",
                    "order_count": 1,
                    "amount": amount,
                }
            )
        else:
            bucket = daily_map.setdefault(
                rec["day"],
                {
                    "date": rec["day"],
                    "order_count": 0,
                    "amount": 0,
                },
            )
            bucket["order_count"] += 1
            bucket["amount"] += amount

    if mode == "DAILY":
        for day_key in sorted(daily_map):
            bucket = daily_map[day_key]
            ledger_rows.append(
                {
                    "key": f"day-{day_key}",
                    "date": day_key,
                    "description": (
                        "Doanh thu bán hàng hóa, dịch vụ ăn uống trong ngày "
                        f"({bucket['order_count']} đơn)"
                    ),
                    "order_count": bucket["order_count"],
                    "amount": bucket["amount"],
                }
            )

    # Cumulative revenue for the calendar year up to `end`.
    ytd_start = f"{end.year}-01-01"
    ytd_row = db.execute(
        """
        SELECT
            COALESCE(SUM(s.total_amount), 0) AS ytd_pos,
            COALESCE(SUM(CASE WHEN COALESCE(d.decision, 'INCLUDE') = 'INCLUDE'
                              THEN s.total_amount ELSE 0 END), 0) AS ytd_ledger,
            COALESCE(SUM(CASE WHEN d.decision = 'EXCLUDE'
                              THEN s.total_amount ELSE 0 END), 0) AS ytd_excluded
        FROM sales_orders s
        LEFT JOIN ledger_order_decisions d ON d.sales_order_id = s.id
        WHERE s.status = 'PAID'
          AND date(s.order_time) BETWEEN ? AND ?
        """,
        (ytd_start, end_iso),
    ).fetchone()
    ytd_pos = int(ytd_row["ytd_pos"])
    ytd_ledger = int(ytd_row["ytd_ledger"])
    ytd_excluded = int(ytd_row["ytd_excluded"])
    threshold = header["annual_threshold"]
    ratio = (ytd_ledger / threshold) if threshold > 0 else 0.0
    if ytd_ledger >= threshold:
        threshold_status = "EXCEEDED"
    elif ratio >= 0.8:
        threshold_status = "WARNING"
    else:
        threshold_status = "SAFE"

    overlap_count = _snapshot_overlap_count(db, start_iso, end_iso)

    warnings: list[str] = []
    if not header["tax_code"] or not header["address"] or not header["owner_name"]:
        warnings.append(
            "Chưa điền đủ thông tin đầu sổ (MST, địa điểm kinh doanh, người đại diện). "
            "Cập nhật tại tab Cài đặt & Lịch sử chốt trước khi in."
        )
    if threshold_status == "EXCEEDED":
        warnings.append(
            f"Doanh thu lũy kế năm {end.year} đã đạt {ytd_ledger:,.0f} đ (vượt ngưỡng "
            f"{threshold:,.0f} đ). Tham khảo nghĩa vụ kê khai ngành ăn uống: GTGT 3%, TNCN 1,5%."
            .replace(",", ".")
        )
    elif threshold_status == "WARNING":
        warnings.append(
            f"Doanh thu lũy kế năm {end.year} đã đạt {ratio * 100:.1f}% ngưỡng "
            f"{threshold:,.0f} đ. Cần theo dõi sát trước khi vượt ngưỡng."
            .replace(",", ".")
        )
    if received_diff != 0:
        warnings.append(
            f"Số thực nhận của các đơn đã thu trong sổ lệch {received_diff:,.0f} đ so với "
            "giá trị đơn bán hàng. Sổ S1a-HKD ghi theo giá trị đơn bán hàng."
            .replace(",", ".")
        )
    if debt_ledger_amount > 0:
        warnings.append(
            f"Trong sổ có {debt_ledger_amount:,.0f} đ là đơn ghi nợ đã chốt bán."
            .replace(",", ".")
        )

    return {
        "book_code": BOOK_CODE,
        "legal_ref": LEGAL_REF,
        "period": {"start": start_iso, "end": end_iso},
        "mode": mode,
        "header": header,
        "totals": {
            "pos_revenue": pos_revenue,
            "ledger_revenue": ledger_revenue,
            "excluded_revenue": excluded_revenue,
            "included_orders": included_orders,
            "excluded_orders": excluded_orders,
            "total_orders": included_orders + excluded_orders,
            "received_difference": received_diff,
            "debt_ledger_amount": debt_ledger_amount,
        },
        "ytd": {
            "year": end.year,
            "through": end_iso,
            "pos_revenue": ytd_pos,
            "ledger_revenue": ytd_ledger,
            "excluded_revenue": ytd_excluded,
            "annual_threshold": threshold,
            "ratio": round(ratio, 4),
            "status": threshold_status,
        },
        "rows": ledger_rows,
        "excluded_items": excluded_items,
        "snapshot_overlap_count": overlap_count,
        "warnings": warnings,
    }


class TaxLedgerSettingsInput(BaseModel):
    business_name: str = Field(min_length=1, max_length=160)
    tax_code: str = Field(default="", max_length=32)
    address: str = Field(default="", max_length=240)
    owner_name: str = Field(default="", max_length=120)
    annual_threshold: int = Field(default=DEFAULT_THRESHOLD, gt=0, le=100_000_000_000)
    default_grouping: GroupingMode = "DAILY"
    show_order_selection: bool = True


class OrderDecisionInput(BaseModel):
    decision: DecisionValue
    reason: str = Field(default="", max_length=300)


class BulkDecisionInput(BaseModel):
    order_ids: list[int] = Field(min_length=1, max_length=500)
    decision: DecisionValue
    reason: str = Field(default="", max_length=300)


class SnapshotCreateInput(BaseModel):
    start: date
    end: date
    mode: GroupingMode = "DAILY"
    note: str = Field(default="", max_length=500)


@router.get("/settings")
def get_settings() -> dict:
    return _read_header_settings()


@router.put("/settings")
def save_settings(payload: TaxLedgerSettingsInput) -> dict:
    business_name = payload.business_name.strip()
    if not business_name:
        raise HTTPException(422, "Tên hộ kinh doanh không được để trống.")
    tax_code = payload.tax_code.strip()
    if not TAX_CODE_RE.match(tax_code):
        raise HTTPException(422, "Mã số thuế chỉ gồm chữ, số và dấu gạch ngang.")

    def mutate(s: dict) -> None:
        s["tax_ledger_business_name"] = business_name
        s["tax_ledger_tax_code"] = tax_code
        s["tax_ledger_address"] = payload.address.strip()
        s["tax_ledger_owner_name"] = payload.owner_name.strip()
        s["tax_ledger_annual_threshold"] = int(payload.annual_threshold)
        s["tax_ledger_grouping"] = payload.default_grouping
        s["tax_ledger_show_order_selection"] = bool(payload.show_order_selection)

    update_settings(mutate)
    return _read_header_settings()


@router.get("/summary")
def get_summary(
    start: date,
    end: date,
    mode: GroupingMode = "DAILY",
) -> dict:
    _validate_range(start, end)
    with connect() as db:
        db.execute("BEGIN")
        return _compute_summary(db, start, end, mode)


@router.get("/orders")
def list_orders(
    start: date,
    end: date,
    filter: Literal["all", "included", "excluded"] = "all",
    search: str = Query("", max_length=150),
    skip: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=500),
) -> dict:
    _validate_range(start, end)
    args: dict = {"start": start.isoformat(), "end": end.isoformat()}
    with connect() as db:
        db.execute("BEGIN")
        db.create_function("fold", 1, normalize_stock_search, deterministic=True)

        search_clause = ""
        if search.strip():
            args["search"] = normalize_stock_search(search)
            search_clause = (
                " WHERE instr(fold("
                "COALESCE(order_code,'') || ' ' || "
                "COALESCE(customer,'') || ' ' || "
                "COALESCE(place,'') || ' ' || "
                "COALESCE(order_note,'') || ' ' || "
                "COALESCE(reason,'') || ' ' || "
                "COALESCE(items_summary,'')"
                "), :search) > 0"
            )

        counts_row = db.execute(
            f"""
            SELECT
                COUNT(*) AS total_all,
                COUNT(*) FILTER (WHERE decision = 'INCLUDE') AS total_included,
                COUNT(*) FILTER (WHERE decision = 'EXCLUDE') AS total_excluded
            FROM ({ORDERS_BASE_SQL}){search_clause}
            """,
            args,
        ).fetchone()

        decision_clause = ""
        if filter == "included":
            decision_clause = (" AND " if search_clause else " WHERE ") + "decision = 'INCLUDE'"
        elif filter == "excluded":
            decision_clause = (" AND " if search_clause else " WHERE ") + "decision = 'EXCLUDE'"

        page_args = {**args, "limit": limit, "skip": skip}
        items = [
            dict(r)
            for r in db.execute(
                f"""
                SELECT * FROM ({ORDERS_BASE_SQL}){search_clause}{decision_clause}
                ORDER BY order_time DESC, id DESC
                LIMIT :limit OFFSET :skip
                """,
                page_args,
            )
        ]
        filtered_total = (
            int(counts_row["total_all"])
            if filter == "all"
            else int(counts_row["total_included"])
            if filter == "included"
            else int(counts_row["total_excluded"])
        )
        overlap = _snapshot_overlap_count(db, start.isoformat(), end.isoformat()) > 0
        return {
            "items": items,
            "total": filtered_total,
            "counts": {
                "all": int(counts_row["total_all"]),
                "included": int(counts_row["total_included"]),
                "excluded": int(counts_row["total_excluded"]),
            },
            "snapshot_overlap": overlap,
        }


def _apply_decision(db, order_id: int, decision: DecisionValue, reason: str) -> None:
    cleaned_reason = reason.strip()
    if decision == "INCLUDE" and not cleaned_reason:
        db.execute(
            "DELETE FROM ledger_order_decisions WHERE sales_order_id = ?",
            (order_id,),
        )
    else:
        db.execute(
            """
            INSERT INTO ledger_order_decisions (sales_order_id, decision, reason, updated_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(sales_order_id) DO UPDATE SET
                decision = excluded.decision,
                reason = excluded.reason,
                updated_at = CURRENT_TIMESTAMP
            """,
            (order_id, decision, cleaned_reason),
        )


@router.put("/orders/{order_id}")
def update_order_decision(order_id: int, payload: OrderDecisionInput) -> dict:
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute(
            "SELECT id, status, date(order_time) AS day FROM sales_orders WHERE id = ?",
            (order_id,),
        ).fetchone()
        if row is None:
            raise HTTPException(404, "Không tìm thấy đơn bán hàng.")
        if row["status"] != "PAID":
            raise HTTPException(409, "Chỉ chọn lọc được các đơn đã chốt bán (PAID).")
        _apply_decision(db, order_id, payload.decision, payload.reason)
        warning = _order_in_snapshot(db, [row["day"]])
        db.commit()
    return {
        "order_id": order_id,
        "decision": payload.decision,
        "reason": payload.reason.strip(),
        "snapshot_warning": warning,
    }


@router.post("/orders/bulk")
def bulk_update_order_decisions(payload: BulkDecisionInput) -> dict:
    unique_ids = sorted({int(i) for i in payload.order_ids if i > 0})
    if not unique_ids:
        raise HTTPException(422, "Chọn ít nhất một đơn hợp lệ.")
    placeholders = ",".join("?" for _ in unique_ids)
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        found = db.execute(
            f"SELECT id, status, date(order_time) AS day FROM sales_orders WHERE id IN ({placeholders})",
            unique_ids,
        ).fetchall()
        if len(found) != len(unique_ids):
            raise HTTPException(404, "Một hoặc nhiều đơn không tồn tại.")
        non_paid = [r["id"] for r in found if r["status"] != "PAID"]
        if non_paid:
            raise HTTPException(409, "Chỉ chọn lọc được các đơn đã chốt bán (PAID).")
        for order_id in unique_ids:
            _apply_decision(db, order_id, payload.decision, payload.reason)
        warning = _order_in_snapshot(db, [r["day"] for r in found])
        db.commit()
    return {
        "updated": len(unique_ids),
        "decision": payload.decision,
        "reason": payload.reason.strip(),
        "snapshot_warning": warning,
    }


@router.get("/snapshots")
def list_snapshots() -> list[dict]:
    with connect() as db:
        db.execute("BEGIN")
        rows = db.execute(
            """
            SELECT
                id, book_code, period_start, period_end, grouping_mode,
                recorded_at, pos_revenue, excluded_revenue, ledger_revenue,
                included_orders, excluded_orders, header_info, note
            FROM tax_ledger_snapshots
            ORDER BY id DESC
            """
        ).fetchall()
        result = []
        for r in rows:
            item = dict(r)
            item["header_info"] = json.loads(item["header_info"])
            result.append(item)
        return result


@router.get("/snapshots/{snapshot_id}")
def get_snapshot(snapshot_id: int) -> dict:
    with connect() as db:
        db.execute("BEGIN")
        row = db.execute(
            "SELECT * FROM tax_ledger_snapshots WHERE id = ?",
            (snapshot_id,),
        ).fetchone()
        if row is None:
            raise HTTPException(404, "Không tìm thấy bản chốt sổ.")
        item = dict(row)
        item["header_info"] = json.loads(item["header_info"])
        item["rows_snapshot"] = json.loads(item["rows_snapshot"])
        return item


@router.post("/snapshots", status_code=201)
def create_snapshot(payload: SnapshotCreateInput) -> dict:
    _validate_range(payload.start, payload.end)
    recorded_at = datetime.now(VIETNAM).replace(tzinfo=None).isoformat(timespec="seconds")
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        summary = _compute_summary(db, payload.start, payload.end, payload.mode)
        totals = summary["totals"]
        rows_payload = {
            "rows": summary["rows"],
            "excluded_items": summary["excluded_items"],
            "ytd": summary["ytd"],
        }
        snapshot_id = db.execute(
            """
            INSERT INTO tax_ledger_snapshots (
                book_code, period_start, period_end, grouping_mode, recorded_at,
                pos_revenue, excluded_revenue, ledger_revenue,
                included_orders, excluded_orders, header_info, rows_snapshot, note
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                BOOK_CODE,
                payload.start.isoformat(),
                payload.end.isoformat(),
                payload.mode,
                recorded_at,
                totals["pos_revenue"],
                totals["excluded_revenue"],
                totals["ledger_revenue"],
                totals["included_orders"],
                totals["excluded_orders"],
                json.dumps(summary["header"], ensure_ascii=False),
                json.dumps(rows_payload, ensure_ascii=False),
                payload.note.strip(),
            ),
        ).lastrowid
        db.commit()

    backup_database(reason="tax-ledger-snapshot")
    return {"id": int(snapshot_id), "recorded_at": recorded_at}


@router.get("/export.csv")
def export_csv(
    start: date,
    end: date,
    mode: GroupingMode = "DAILY",
    kind: Literal["book", "reconciliation"] = "book",
) -> Response:
    _validate_range(start, end)
    buffer = io.StringIO()
    writer = csv.writer(buffer)

    with connect() as db:
        db.execute("BEGIN")
        if kind == "book":
            summary = _compute_summary(db, start, end, mode)
            header = summary["header"]
            writer.writerow([f"SỔ DOANH THU BÁN HÀNG HÓA, DỊCH VỤ ({BOOK_CODE})"])
            writer.writerow([LEGAL_REF])
            writer.writerow(["Hộ kinh doanh", _csv_cell(header["business_name"])])
            writer.writerow(["Mã số thuế", _csv_cell(header["tax_code"])])
            writer.writerow(["Địa điểm kinh doanh", _csv_cell(header["address"])])
            writer.writerow(
                [
                    "Kỳ báo cáo",
                    f"{start.strftime('%d/%m/%Y')} - {end.strftime('%d/%m/%Y')}",
                ]
            )
            writer.writerow([])
            writer.writerow(["Ngày tháng (A)", "Diễn giải (B)", "Số tiền (1)"])
            for row in summary["rows"]:
                day_label = date.fromisoformat(row["date"]).strftime("%d/%m/%Y")
                writer.writerow(
                    [
                        day_label,
                        _csv_cell(row["description"]),
                        int(row["amount"]),
                    ]
                )
            writer.writerow(["", "Tổng cộng", int(summary["totals"]["ledger_revenue"])])
            filename = f"S1a-HKD_{start.isoformat()}_{end.isoformat()}.csv"
        else:
            records = db.execute(
                f"SELECT * FROM ({ORDERS_BASE_SQL}) ORDER BY order_time ASC, id ASC",
                {"start": start.isoformat(), "end": end.isoformat()},
            ).fetchall()
            writer.writerow(
                [
                    "Mã đơn",
                    "Ngày",
                    "Thời gian",
                    "Bàn/Kênh",
                    "Khách hàng",
                    "Tóm tắt món",
                    "Tiền POS",
                    "Vào sổ S1a-HKD",
                    "Loại trừ",
                    "Trạng thái",
                    "Lý do loại trừ",
                ]
            )
            for rec in records:
                amount = int(rec["pos_amount"])
                included = rec["decision"] == "INCLUDE"
                writer.writerow(
                    [
                        _csv_cell(rec["order_code"]),
                        date.fromisoformat(rec["day"]).strftime("%d/%m/%Y"),
                        _csv_cell(rec["order_time"]),
                        _csv_cell(rec["place"]),
                        _csv_cell(rec["customer"]),
                        _csv_cell(rec["items_summary"]),
                        amount,
                        amount if included else 0,
                        0 if included else amount,
                        "Vào sổ" if included else "Loại trừ",
                        _csv_cell(rec["reason"]),
                    ]
                )
            filename = f"Doi-chieu-S1a-HKD_{start.isoformat()}_{end.isoformat()}.csv"

    content = ("\ufeff" + buffer.getvalue()).encode("utf-8")
    return Response(
        content=content,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
