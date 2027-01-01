"""S2a-HKD tax ledger (Điều 5, Thông tư 152/2025/TT-BTC) with per-order selection.

Book revenue is the total of official e-invoices already issued. Sales without one are
reported beside it, never silently dropped.

This module is strictly read-only against sales_orders, electronic_invoices, inventory, and funds.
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
from pydantic import BaseModel, Field, model_validator

from .audit import record
from .backup import request_backup
from .business_time import VIETNAM
from .database import connect
from .inventory import normalize_stock_search
from .report_queries import SALE_METHOD
from .settings import load_settings
from .audited_settings import update_settings

router = APIRouter(prefix="/api/reports/tax-ledger", tags=["tax-ledger"])

BOOK_CODE = "S2a-HKD"
LEGAL_REF = "Ban hành kèm theo Thông tư số 152/2025/TT-BTC"
DEFAULT_THRESHOLD = 3_000_000_000
DEFAULT_INDUSTRY = "Dịch vụ ăn uống"
DEFAULT_VAT_RATE = 3.0
DEFAULT_PIT_RATE = 1.5
PIT_EXEMPT_ANNUAL = 500_000_000
MIN_REASON_LENGTH = 5
TAX_CODE_RE = re.compile(r"^[0-9A-Za-z-]*$")

GroupingMode = Literal["DAILY", "ORDER"]
DecisionValue = Literal["INCLUDE", "EXCLUDE"]

# The latest official invoice of a sale. DEMO invoices never count.
OFFICIAL_INVOICE_JOIN = """LEFT JOIN electronic_invoices ei ON ei.id = (
    SELECT e2.id FROM electronic_invoices e2
    WHERE e2.sales_order_id = s.id
      AND e2.status = 'ISSUED'
      AND COALESCE(e2.environment, 'PRODUCTION') != 'DEMO'
      AND COALESCE(e2.invoice_number, '') != ''
    ORDER BY e2.id DESC LIMIT 1
)
"""
# Revenue enters the book on the invoice date. A sale without an invoice keeps its own date,
# so each sale falls in exactly one period, either booked, excluded or still without an invoice.
LEDGER_DAY = "CASE WHEN ei.id IS NULL THEN date(s.order_time) ELSE COALESCE(substr(ei.issued_at, 1, 10), date(s.order_time)) END"

ORDERS_BASE_SQL = f"""
SELECT
    s.id,
    s.order_code,
    s.order_time,
    {LEDGER_DAY} AS day,
    COALESCE(ei.invoice_number, '') != '' AS invoiced,
    COALESCE(
        rt.name,
        CASE WHEN s.order_type = 'TAKEAWAY' THEN 'Mang về' ELSE 'Tại quán' END
    ) AS place,
    COALESCE(c.name, 'Khách lẻ') AS customer,
    s.total_amount AS pos_amount,
    COALESCE(s.actual_received_amount,
             CASE WHEN s.settlement_status = 'PAID' THEN s.total_amount ELSE 0 END) AS collected_amount,
    s.settlement_status,
    {SALE_METHOD} AS payment_method,
    COALESCE(s.note, '') AS order_note,
    COALESCE(d.decision, 'INCLUDE') AS decision,
    COALESCE(d.reason, '') AS reason,
    d.updated_at AS decision_updated_at,
    COALESCE(ei.invoice_series, '') AS einvoice_series,
    COALESCE(ei.invoice_number, '') AS einvoice_number,
    COALESCE(ei.tax_authority_code, '') AS einvoice_tax_code,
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
{OFFICIAL_INVOICE_JOIN}LEFT JOIN customers c ON c.id = s.customer_id
LEFT JOIN restaurant_tables rt ON rt.id = s.table_id
LEFT JOIN fund_accounts f ON f.id = s.fund_account_id
WHERE s.status = 'PAID'
  AND {LEDGER_DAY} BETWEEN :start AND :end
"""


def _validate_range(start: date, end: date) -> None:
    if start > end or (end - start).days >= 366 or start.year < 1900:
        raise HTTPException(422, "Chọn khoảng thời gian hợp lệ, tối đa 366 ngày.")


def _csv_cell(value: str | int | float | None) -> str:
    text = "" if value is None else str(value)
    if isinstance(value, str) and re.match(r"^[\s]*[=+@-]", text):
        text = "'" + text
    return text


def _sanitize_rate(value, fallback: float) -> float:
    try:
        rate = float(value)
    except (TypeError, ValueError):
        return fallback
    if not (0.0 <= rate <= 20.0):
        return fallback
    return round(rate, 4)


def _format_einvoice_ref(series: str, number: str) -> str:
    s = (series or "").strip()
    n = (number or "").strip()
    if not n:
        return ""
    return f"{s}-{n}" if s else n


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
    industry_name = str(s.get("tax_ledger_industry_name") or DEFAULT_INDUSTRY).strip() or DEFAULT_INDUSTRY
    vat_rate = _sanitize_rate(s.get("tax_ledger_vat_rate", DEFAULT_VAT_RATE), DEFAULT_VAT_RATE)
    pit_rate = _sanitize_rate(s.get("tax_ledger_pit_rate", DEFAULT_PIT_RATE), DEFAULT_PIT_RATE)
    return {
        "business_name": str(s.get("tax_ledger_business_name") or "HỘ KINH DOANH ỐC 11").strip(),
        "tax_code": str(s.get("tax_ledger_tax_code") or "").strip(),
        "address": str(s.get("tax_ledger_address") or "").strip(),
        "owner_name": str(s.get("tax_ledger_owner_name") or "").strip(),
        "industry_name": industry_name,
        "vat_rate": vat_rate,
        "pit_rate": pit_rate,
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


def _money(value: int) -> str:
    return f"{value:,} đ".replace(",", ".")


def _missing_reason(reason: str) -> bool:
    return len(reason.strip()) < MIN_REASON_LENGTH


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
    missing_reason_count = 0
    received_diff = 0
    debt_ledger_amount = 0
    uninvoiced_revenue = 0
    uninvoiced_orders = 0

    daily_map: dict[str, dict] = {}
    ledger_rows: list[dict] = []
    excluded_items: list[dict] = []

    for rec in records:
        amount = int(rec["pos_amount"])
        pos_revenue += amount
        if rec["decision"] == "EXCLUDE":
            excluded_revenue += amount
            excluded_orders += 1
            if _missing_reason(rec["reason"]):
                missing_reason_count += 1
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
        if not rec["invoiced"]:
            uninvoiced_revenue += amount
            uninvoiced_orders += 1
            continue

        ledger_revenue += amount
        included_orders += 1
        if rec["settlement_status"] == "DEBT":
            debt_ledger_amount += amount - int(rec["collected_amount"])
        else:
            received_diff += int(rec["collected_amount"]) - amount

        einvoice_ref = _format_einvoice_ref(rec["einvoice_series"], rec["einvoice_number"])
        if mode == "ORDER":
            ledger_rows.append(
                {
                    "key": f"order-{rec['id']}",
                    "order_id": rec["id"],
                    "order_code": rec["order_code"],
                    "document_no": einvoice_ref or rec["order_code"],
                    "einvoice_number": einvoice_ref,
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
                    "einvoice_refs": [],
                },
            )
            bucket["order_count"] += 1
            bucket["amount"] += amount
            if einvoice_ref:
                bucket["einvoice_refs"].append(einvoice_ref)

    if mode == "DAILY":
        for day_key in sorted(daily_map):
            bucket = daily_map[day_key]
            refs = bucket["einvoice_refs"]
            if len(refs) == 1:
                doc_no = refs[0]
            else:
                doc_no = f"{refs[0]} .. {refs[-1]}"
            ledger_rows.append(
                {
                    "key": f"day-{day_key}",
                    "document_no": doc_no,
                    "einvoice_count": len(refs),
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
        f"""
        SELECT
            COALESCE(SUM(CASE WHEN COALESCE(d.decision, 'INCLUDE') = 'INCLUDE' AND ei.id IS NOT NULL
                              THEN s.total_amount ELSE 0 END), 0) AS ytd_ledger,
            COALESCE(SUM(CASE WHEN COALESCE(d.decision, 'INCLUDE') = 'INCLUDE' AND ei.id IS NULL
                              THEN s.total_amount ELSE 0 END), 0) AS ytd_uninvoiced,
            COALESCE(SUM(CASE WHEN d.decision = 'EXCLUDE'
                              THEN s.total_amount ELSE 0 END), 0) AS ytd_excluded
        FROM sales_orders s
        LEFT JOIN ledger_order_decisions d ON d.sales_order_id = s.id
        {OFFICIAL_INVOICE_JOIN}
        WHERE s.status = 'PAID'
          AND {LEDGER_DAY} BETWEEN ? AND ?
        """,
        (ytd_start, end_iso),
    ).fetchone()
    # The threshold tracks sales, so it goes by sale date, not invoice date.
    ytd_pos = int(db.execute(
        """SELECT COALESCE(SUM(total_amount), 0) FROM sales_orders
            WHERE status = 'PAID' AND date(order_time) BETWEEN ? AND ?""",
        (ytd_start, end_iso),
    ).fetchone()[0])
    ytd_ledger = int(ytd_row["ytd_ledger"])
    ytd_excluded = int(ytd_row["ytd_excluded"])
    ytd_uninvoiced = int(ytd_row["ytd_uninvoiced"])
    threshold = header["annual_threshold"]
    ratio = ytd_pos / threshold
    if ytd_pos >= threshold:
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
    if uninvoiced_orders:
        warnings.append(
            f"Có {uninvoiced_orders} đơn đã bán, tổng {_money(uninvoiced_revenue)}, chưa có hóa đơn điện tử nên "
            "chưa tính vào sổ và chưa tính thuế. Xuất hoặc nhập hóa đơn cho các đơn này trước khi chốt sổ."
        )
    if threshold_status != "SAFE":
        level = "đã đạt hoặc vượt ngưỡng" if threshold_status == "EXCEEDED" else "đang gần ngưỡng"
        warnings.append(
            f"Doanh thu POS lũy kế năm {end.year} {level} {_money(threshold)} "
            f"({ytd_pos * 1000 // threshold / 10:.1f}%). Tổng POS {_money(ytd_pos)}, vào sổ {_money(ytd_ledger)}, "
            f"đã loại {_money(ytd_excluded)}, chưa có hóa đơn {_money(ytd_uninvoiced)}. Hãy đối chiếu với kế toán."
        )
    if missing_reason_count:
        hint = "Bổ sung tại Chọn lọc đơn → Thiếu lý do."
        if not header["show_order_selection"]:
            hint = "Bật Chọn lọc đơn trong Cài đặt & Lịch sử chốt để bổ sung lý do."
        warnings.append(
            f"Có {missing_reason_count} đơn đã loại trong kỳ thiếu lý do hoặc có lý do dưới "
            f"{MIN_REASON_LENGTH} ký tự. {hint}"
        )
    if received_diff != 0:
        warnings.append(
            f"Số thực nhận của các đơn đã thu trong sổ lệch {received_diff:,.0f} đ so với "
            "giá trị đơn bán hàng. Sổ S2a-HKD ghi theo giá trị đơn bán hàng."
            .replace(",", ".")
        )
    if debt_ledger_amount > 0:
        warnings.append(
            f"Trong sổ có {debt_ledger_amount:,.0f} đ là đơn ghi nợ đã chốt bán."
            .replace(",", ".")
        )

    vat_rate = header["vat_rate"]
    pit_rate = header["pit_rate"]
    vat_amount = round(ledger_revenue * vat_rate / 100)
    pit_amount = round(ledger_revenue * pit_rate / 100)
    ytd_vat_amount = round(ytd_ledger * vat_rate / 100)
    ytd_pit_taxable = max(0, ytd_ledger - PIT_EXEMPT_ANNUAL)
    ytd_pit_amount = round(ytd_pit_taxable * pit_rate / 100)

    return {
        "book_code": BOOK_CODE,
        "legal_ref": LEGAL_REF,
        "period": {"start": start_iso, "end": end_iso},
        "mode": mode,
        "header": header,
        "tax": {
            "industry_name": header["industry_name"],
            "vat_rate": vat_rate,
            "pit_rate": pit_rate,
            "pit_exempt_annual": PIT_EXEMPT_ANNUAL,
            "vat_amount": vat_amount,
            "pit_amount": pit_amount,
            "total_tax": vat_amount + pit_amount,
            "ytd_vat_amount": ytd_vat_amount,
            "ytd_pit_taxable": ytd_pit_taxable,
            "ytd_pit_amount": ytd_pit_amount,
        },
        "totals": {
            "pos_revenue": pos_revenue,
            "ledger_revenue": ledger_revenue,
            "excluded_revenue": excluded_revenue,
            "included_orders": included_orders,
            "excluded_orders": excluded_orders,
            "missing_reason_count": missing_reason_count,
            "uninvoiced_revenue": uninvoiced_revenue,
            "uninvoiced_orders": uninvoiced_orders,
            "total_orders": included_orders + excluded_orders + uninvoiced_orders,
            "received_difference": received_diff,
            "debt_ledger_amount": debt_ledger_amount,
        },
        "ytd": {
            "year": end.year,
            "through": end_iso,
            "pos_revenue": ytd_pos,
            "ledger_revenue": ytd_ledger,
            "excluded_revenue": ytd_excluded,
            "uninvoiced_revenue": ytd_uninvoiced,
            "annual_threshold": threshold,
            "ratio": ratio,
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
    industry_name: str = Field(default=DEFAULT_INDUSTRY, min_length=1, max_length=120)
    vat_rate: float = Field(default=DEFAULT_VAT_RATE, ge=0, le=20)
    pit_rate: float = Field(default=DEFAULT_PIT_RATE, ge=0, le=20)
    annual_threshold: int = Field(default=DEFAULT_THRESHOLD, gt=0, le=100_000_000_000)
    default_grouping: GroupingMode = "DAILY"
    show_order_selection: bool = True


class OrderDecisionInput(BaseModel):
    decision: DecisionValue
    reason: str = Field(default="", max_length=300)

    @model_validator(mode="after")
    def validate_reason(self):
        self.reason = self.reason.strip()
        if self.decision == "EXCLUDE" and _missing_reason(self.reason):
            raise ValueError(f"Lý do loại đơn phải có ít nhất {MIN_REASON_LENGTH} ký tự.")
        return self


class BulkDecisionInput(OrderDecisionInput):
    order_ids: list[int] = Field(min_length=1, max_length=500)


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
        s["tax_ledger_industry_name"] = payload.industry_name.strip() or DEFAULT_INDUSTRY
        s["tax_ledger_vat_rate"] = round(float(payload.vat_rate), 4)
        s["tax_ledger_pit_rate"] = round(float(payload.pit_rate), 4)
        s["tax_ledger_annual_threshold"] = int(payload.annual_threshold)
        s["tax_ledger_grouping"] = payload.default_grouping
        s["tax_ledger_show_order_selection"] = bool(payload.show_order_selection)

    update_settings("tax_ledger", mutate)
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
    filter: Literal["all", "included", "uninvoiced", "excluded", "missing_reason"] = "all",
    search: str = Query("", max_length=150),
    skip: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=500),
) -> dict:
    _validate_range(start, end)
    args: dict = {"start": start.isoformat(), "end": end.isoformat()}
    with connect() as db:
        db.execute("BEGIN")
        db.create_function("fold", 1, normalize_stock_search, deterministic=True)
        db.create_function("missing_reason", 1, _missing_reason, deterministic=True)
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

        filters = {
            "all": "1",
            "included": "decision = 'INCLUDE' AND invoiced",
            "uninvoiced": "decision = 'INCLUDE' AND NOT invoiced",
            "excluded": "decision = 'EXCLUDE'",
            "missing_reason": "decision = 'EXCLUDE' AND missing_reason(reason)",
        }
        count_columns = ", ".join(
            f"COUNT(*) FILTER (WHERE {condition}) AS total_{key}"
            for key, condition in filters.items()
        )
        counts_row = db.execute(
            f"SELECT {count_columns} FROM ({ORDERS_BASE_SQL}){search_clause}", args
        ).fetchone()
        counts = {key: counts_row[f"total_{key}"] for key in filters}
        decision_clause = (" AND " if search_clause else " WHERE ") + filters[filter]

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
        overlap = _snapshot_overlap_count(db, start.isoformat(), end.isoformat()) > 0
        return {
            "items": items,
            "total": counts[filter],
            "counts": counts,
            "snapshot_overlap": overlap,
        }


def _apply_decision(db, order_id: int, decision: DecisionValue, reason: str) -> bool:
    previous = db.execute(
        "SELECT decision, reason FROM ledger_order_decisions WHERE sales_order_id = ?", (order_id,)
    ).fetchone()
    old_decision, old_reason = tuple(previous) if previous else ("INCLUDE", "")
    if (old_decision, old_reason) == (decision, reason):
        return False
    db.execute("""
        INSERT INTO ledger_order_decisions (sales_order_id, decision, reason)
        VALUES (?, ?, ?)
        ON CONFLICT(sales_order_id) DO UPDATE SET
            decision = excluded.decision, reason = excluded.reason, updated_at = CURRENT_TIMESTAMP
    """, (order_id, decision, reason))
    db.execute("""
        INSERT INTO ledger_order_decision_history
            (sales_order_id, old_decision, new_decision, reason)
        VALUES (?, ?, ?, ?)
    """, (order_id, old_decision, decision, reason))
    return True


def _change_decisions(db, orders, payload: OrderDecisionInput) -> None:
    changed = [row for row in orders if _apply_decision(db, row["id"], payload.decision, payload.reason)]
    if changed:
        # One action even for bulk selection. Each changed order remains searchable.
        ids = [row["id"] for row in changed]
        record(db, "TAX_" + payload.decision, "ORDER", ids[0], ids=ids,
               code=", ".join(row["order_code"] for row in changed), reason=payload.reason)


@router.get("/orders/{order_id}/history")
def order_decision_history(order_id: int) -> list[dict]:
    with connect() as db:
        db.execute("BEGIN")
        if not db.execute("SELECT 1 FROM sales_orders WHERE id = ?", (order_id,)).fetchone():
            raise HTTPException(404, "Không tìm thấy đơn bán hàng.")
        rows = db.execute("""
            SELECT id, sales_order_id, old_decision, new_decision, reason, changed_at
            FROM ledger_order_decision_history WHERE sales_order_id = ? ORDER BY id DESC
        """, (order_id,))
        return [dict(row) for row in rows]


@router.put("/orders/{order_id}")
def update_order_decision(order_id: int, payload: OrderDecisionInput) -> dict:
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute(
            f"SELECT s.id, s.order_code, s.status, {LEDGER_DAY} AS day FROM sales_orders s {OFFICIAL_INVOICE_JOIN} WHERE s.id = ?",
            (order_id,),
        ).fetchone()
        if row is None:
            raise HTTPException(404, "Không tìm thấy đơn bán hàng.")
        if row["status"] != "PAID":
            raise HTTPException(409, "Chỉ chọn lọc được các đơn đã chốt bán (PAID).")
        _change_decisions(db, [row], payload)
        warning = _order_in_snapshot(db, [row["day"]])
        db.commit()
    request_backup(reason="tax-ledger-decision")
    return {
        "order_id": order_id,
        "decision": payload.decision,
        "reason": payload.reason,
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
            f"SELECT s.id, s.order_code, s.status, {LEDGER_DAY} AS day FROM sales_orders s {OFFICIAL_INVOICE_JOIN} WHERE s.id IN ({placeholders}) ORDER BY s.id",
            unique_ids,
        ).fetchall()
        if len(found) != len(unique_ids):
            raise HTTPException(404, "Một hoặc nhiều đơn không tồn tại.")
        non_paid = [r["id"] for r in found if r["status"] != "PAID"]
        if non_paid:
            raise HTTPException(409, "Chỉ chọn lọc được các đơn đã chốt bán (PAID).")
        _change_decisions(db, found, payload)
        warning = _order_in_snapshot(db, [r["day"] for r in found])
        db.commit()
    request_backup(reason="tax-ledger-decision")
    return {
        "updated": len(unique_ids),
        "decision": payload.decision,
        "reason": payload.reason,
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
            "uninvoiced": {"orders": totals["uninvoiced_orders"], "revenue": totals["uninvoiced_revenue"]},
            "tax": summary["tax"],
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

    request_backup(reason="tax-ledger-snapshot")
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
            tax = summary["tax"]
            writer.writerow([f"SỔ DOANH THU BÁN HÀNG HÓA, DỊCH VỤ ({BOOK_CODE})"])
            writer.writerow([LEGAL_REF])
            writer.writerow(["Hộ kinh doanh", _csv_cell(header["business_name"])])
            writer.writerow(["Mã số thuế", _csv_cell(header["tax_code"])])
            writer.writerow(["Địa điểm kinh doanh", _csv_cell(header["address"])])
            writer.writerow(
                [
                    "Nhóm ngành nghề",
                    _csv_cell(f"{tax['industry_name']} (GTGT {tax['vat_rate']:g}% · TNCN {tax['pit_rate']:g}%)"),
                ]
            )
            writer.writerow(
                [
                    "Kỳ báo cáo",
                    f"{start.strftime('%d/%m/%Y')} - {end.strftime('%d/%m/%Y')}",
                ]
            )
            writer.writerow([])
            writer.writerow(["Số hiệu chứng từ (A)", "Ngày, tháng (B)", "Diễn giải (C)", "Số tiền (1)"])
            for row in summary["rows"]:
                day_label = date.fromisoformat(row["date"]).strftime("%d/%m/%Y")
                writer.writerow(
                    [
                        _csv_cell(row.get("document_no", "")),
                        day_label,
                        _csv_cell(row["description"]),
                        int(row["amount"]),
                    ]
                )
            writer.writerow(["", "", f"Tổng cộng doanh thu ({tax['industry_name']})", int(summary["totals"]["ledger_revenue"])])
            writer.writerow(["", "", f"Thuế GTGT phải nộp ({tax['vat_rate']:g}%)", int(tax["vat_amount"])])
            writer.writerow(["", "", f"Thuế TNCN phải nộp ({tax['pit_rate']:g}%)", int(tax["pit_amount"])])
            writer.writerow(["", "", "Tổng cộng tiền thuế phải nộp (ước tính kỳ)", int(tax["total_tax"])])
            filename = f"S2a-HKD_{start.isoformat()}_{end.isoformat()}.csv"
        else:
            records = db.execute(
                f"SELECT * FROM ({ORDERS_BASE_SQL}) ORDER BY order_time ASC, id ASC",
                {"start": start.isoformat(), "end": end.isoformat()},
            ).fetchall()
            writer.writerow(
                [
                    "Mã đơn",
                    "Số HĐĐT",
                    "Ngày",
                    "Thời gian",
                    "Bàn/Kênh",
                    "Khách hàng",
                    "Tóm tắt món",
                    "Tiền POS",
                    "Vào sổ S2a-HKD",
                    "Loại trừ",
                    "Chưa có HĐĐT",
                    "Trạng thái",
                    "Lý do loại trừ",
                ]
            )
            excluded_count = excluded_total = uninvoiced_count = uninvoiced_total = 0
            for rec in records:
                amount = int(rec["pos_amount"])
                excluded = rec["decision"] == "EXCLUDE"
                waiting = not excluded and not rec["invoiced"]
                included = not excluded and not waiting
                if waiting:
                    uninvoiced_count += 1
                    uninvoiced_total += amount
                if excluded:
                    excluded_count += 1
                    excluded_total += amount
                writer.writerow(
                    [
                        _csv_cell(rec["order_code"]),
                        _csv_cell(_format_einvoice_ref(rec["einvoice_series"], rec["einvoice_number"])),
                        date.fromisoformat(rec["day"]).strftime("%d/%m/%Y"),
                        _csv_cell(rec["order_time"]),
                        _csv_cell(rec["place"]),
                        _csv_cell(rec["customer"]),
                        _csv_cell(rec["items_summary"]),
                        amount,
                        amount if included else 0,
                        amount if excluded else 0,
                        amount if waiting else 0,
                        "Vào sổ" if included else "Loại trừ" if excluded else "Chưa có HĐĐT",
                        _csv_cell(rec["reason"]),
                    ]
                )
            writer.writerow(["Tổng loại trừ", "", "", "", "", "", "", "", "", excluded_total, "",
                             "Số đơn đã loại", excluded_count])
            writer.writerow(["Tổng chưa có HĐĐT", "", "", "", "", "", "", "", "", "", uninvoiced_total,
                             "Số đơn chưa có HĐĐT", uninvoiced_count])
            filename = f"Doi-chieu-S2a-HKD_{start.isoformat()}_{end.isoformat()}.csv"

    content = ("\ufeff" + buffer.getvalue()).encode("utf-8")
    return Response(
        content=content,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
