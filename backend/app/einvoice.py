"""Manual invoice requests and non-secret connection profiles. Sandbox runs are local only."""
import json
import re
import sqlite3
import time
from datetime import date
from typing import Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from .audit import record
from .backup import request_backup
from .database import connect
from .business_time import vietnam_now
from .einvoice_policy import DEFAULT_WALKIN_BUYER, InvoiceBuyer, create_draft, log_event, order_snapshot
from .sync_service import local_only
from .matbao_config import load_matbao_config, seller_tax_code_error, series_year_error
from .matbao_live import router as matbao_live_router
from .matbao_test import router as matbao_router

router = APIRouter(prefix="/api/einvoice", tags=["einvoice"])
admin = APIRouter(dependencies=[Depends(local_only)])


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class Settings(Input):
    enabled: StrictBool
    seller_name: str = Field(max_length=200)
    company_tax_code: str = Field(max_length=40)
    seller_address: str = Field(max_length=500)


class Profile(Input):
    name: str = Field(min_length=1, max_length=100)
    provider: str = Field(min_length=1, max_length=100)
    environment: Literal["SANDBOX", "PRODUCTION"]
    company_tax_code: str = Field(min_length=1, max_length=40)
    invoice_type: Literal["CASH_REGISTER", "STANDARD"]
    template: str = Field(max_length=40)
    invoice_series: str = Field(max_length=40)


class ProfileEdit(Profile):
    revision: int = Field(ge=1)


class Selection(Input):
    connection_id: int | None
    revision: int | None = None


def _settings(db):
    row = db.execute("SELECT * FROM einvoice_integration_settings WHERE id=1").fetchone()
    cfg = load_matbao_config()
    return {
        **dict(row), "enabled": bool(row["enabled"]), "issuance_source": "MANUAL",
        "live_enabled": False, "sandbox_publish_enabled": False,
        "credential_storage": "NOT_CONFIGURED",
        "message": "Chỉ lưu yêu cầu." if row["enabled"] else "HĐĐT đang tạm dừng.",
        "warning": cfg.read_error or seller_tax_code_error(
            cfg.mode, cfg.tax_code, row["company_tax_code"], source_label="Cài đặt HĐĐT"
        ),
    }


@router.get("/availability")
def availability():
    with connect() as db:
        return {"enabled": bool(db.execute(
            "SELECT enabled FROM einvoice_integration_settings WHERE id=1"
        ).fetchone()[0])}


@admin.get("/settings")
def read_settings():
    with connect() as db:
        return _settings(db)


@admin.put("/settings")
def update_settings(payload: Settings):
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        old = _settings(db)
        if old["connection_id"] and old["company_tax_code"] != payload.company_tax_code:
            raise HTTPException(409, "Bỏ chọn cấu hình kết nối trước khi thay đổi MST.")
        db.execute(
            """UPDATE einvoice_integration_settings SET enabled=:enabled,
               seller_name=:seller_name, company_tax_code=:company_tax_code,
               seller_address=:seller_address, updated_at=CURRENT_TIMESTAMP WHERE id=1""",
            payload.model_dump(),
        )
        log_event(db, "SETTINGS", details={"from": old["enabled"], "to": payload.enabled})
        changed = [key for key, value in payload.model_dump().items() if old[key] != value]
        if changed:
            record(db, "SETTINGS_CHANGE", "SETTINGS", "einvoice", fields=changed)
        result = _settings(db)
    request_backup(reason="einvoice-settings-updated")
    return result


@admin.get("/connections")
def profiles():
    with connect() as db:
        return [dict(row) for row in db.execute("SELECT * FROM einvoice_connections ORDER BY id")]


def save_profile(payload: Profile, profile_id: int | None = None):
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        try:
            if profile_id is None:
                profile_id = db.execute(
                    """INSERT INTO einvoice_connections
                       (name, provider, environment, company_tax_code, invoice_type, template, invoice_series)
                       VALUES (:name,:provider,:environment,:company_tax_code,:invoice_type,:template,:invoice_series)""",
                    payload.model_dump(),
                ).lastrowid
            else:
                if _settings(db)["connection_id"] == profile_id:
                    raise HTTPException(409, "Bỏ chọn cấu hình trước khi sửa.")
                if not db.execute(
                    """UPDATE einvoice_connections SET name=:name, provider=:provider,
                       environment=:environment, company_tax_code=:company_tax_code,
                       invoice_type=:invoice_type, template=:template, invoice_series=:invoice_series,
                       revision=revision+1, updated_at=CURRENT_TIMESTAMP
                       WHERE id=:id AND revision=:revision""",
                    {**payload.model_dump(), "id": profile_id},
                ).rowcount:
                    raise HTTPException(409, "Cấu hình đã thay đổi. Vui lòng tải lại.")
        except sqlite3.IntegrityError as exc:
            raise HTTPException(409, "Tên kết nối đã tồn tại.") from exc
        result = dict(db.execute("SELECT * FROM einvoice_connections WHERE id=?", (profile_id,)).fetchone())
        record(db, "SETTINGS_CHANGE", "SETTINGS", "einvoice_profile", code=str(profile_id))
        log_event(db, "PROFILE_SAVED", details=result)
    request_backup(reason="einvoice-profile")
    return result


@admin.post("/connections", status_code=201)
def add_profile(payload: Profile):
    return save_profile(payload)


@admin.put("/connections/{profile_id}")
def edit_profile(profile_id: int, payload: ProfileEdit):
    return save_profile(payload, profile_id)


@admin.put("/selection")
def select_profile(payload: Selection):
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        current = _settings(db)
        if payload.connection_id is not None:
            row = db.execute("SELECT * FROM einvoice_connections WHERE id=?",
                             (payload.connection_id,)).fetchone()
            if not row or row["revision"] != payload.revision:
                raise HTTPException(409, "Cấu hình đã thay đổi. Vui lòng tải lại.")
            if row["environment"] != "PRODUCTION":
                raise HTTPException(409, "Không dùng cấu hình thử nghiệm cho đơn bán.")
            if current["company_tax_code"] != row["company_tax_code"]:
                raise HTTPException(409, "Cần khai báo cùng MST người bán trong tab Hóa đơn điện tử.")
        db.execute("""UPDATE einvoice_integration_settings SET connection_id=?,
                   updated_at=CURRENT_TIMESTAMP WHERE id=1""", (payload.connection_id,))
        log_event(db, "SELECTION", details={"from": current["connection_id"], **payload.model_dump()})
        if current["connection_id"] != payload.connection_id:
            record(db, "SETTINGS_CHANGE", "SETTINGS", "einvoice_selection", code=str(payload.connection_id or "—"))
        result = _settings(db)
    request_backup(reason="einvoice-selection")
    return result


@admin.get("/records")
def records(q: str = Query("", max_length=120), status: str = "", provider: str = "",
            day: str = Query("", pattern=r"^(?:\d{4}-\d{2}-\d{2})?$"),
            day_from: str = Query("", pattern=r"^(?:\d{4}-\d{2}-\d{2})?$"),
            day_to: str = Query("", pattern=r"^(?:\d{4}-\d{2}-\d{2})?$"),
            page: int = Query(1, ge=1, le=100000000)):
    # Use frozen buyer/totals, including cancelled drafts. Never infer the
    # issuer of a legacy draft from the old hard-coded provider default.
    sql = """
        WITH records AS (
          SELECT i.id, i.sales_order_id, s.order_code, i.created_at, i.status,
                 i.environment, i.template_code, i.invoice_series,
                 i.tax_authority_code, i.tax_status, i.lookup_code, i.issued_at,
                 COALESCE(
                   NULLIF(i.seller_tax_code, ''),
                   (SELECT json_extract(l.details, '$.seller_tax_code')
                      FROM einvoice_logs l
                     WHERE l.invoice_id = i.id AND l.action = 'ISSUE_SENT'
                       AND json_extract(l.details, '$.lookup_code') = i.lookup_code
                     ORDER BY l.id DESC LIMIT 1)
                 ) AS seller_tax_code,
                 s.status AS sale_status, s.settlement_status, s.version AS order_version,
                 s.total_amount AS current_total_amount,
                 m.ref AS demo_ref, m.phase AS demo_phase, m.number AS demo_number,
                 m.tax_status AS demo_tax_status, m.tax_code AS demo_tax_code,
                 CASE WHEN i.snapshot IS NULL AND i.issued_at IS NULL THEN '' ELSE i.provider END provider,
                 i.invoice_number, i.needs_review OR i.snapshot IS NULL AS needs_review,
                 COALESCE(json_extract(i.snapshot,'$.total_amount'),s.total_amount) total_amount,
                 COALESCE(json_extract(i.snapshot,'$.customer.name'),c.name,'') buyer,
                 COALESCE(json_extract(i.snapshot,'$.customer.tax_code'),'') tax_code
          FROM electronic_invoices i JOIN sales_orders s ON s.id=i.sales_order_id
          LEFT JOIN customers c ON c.id=s.customer_id
          LEFT JOIN matbao_demo_runs m ON m.sales_order_id=i.sales_order_id
        ) SELECT * FROM records
          WHERE (:status='' OR status=:status) AND (:provider='' OR provider=:provider)
          AND (:day='' OR date(created_at,'+7 hours')=:day)
          AND (:day_from='' OR date(created_at,'+7 hours')>=:day_from)
          AND (:day_to='' OR date(created_at,'+7 hours')<=:day_to)
          AND (instr(lower(order_code || ' ' || buyer || ' ' || tax_code || ' ' ||
               COALESCE(invoice_number,'') || ' ' || id),lower(:query))>0)
    """
    params = {"day": day, "day_from": day_from, "day_to": day_to,
              "query": q.strip(), "status": status, "provider": provider, "offset": (page-1)*25}
    with connect() as db:
        total = db.execute(f"SELECT COUNT(*) FROM ({sql})", params).fetchone()[0]
        rows = db.execute(sql + " ORDER BY id DESC LIMIT 25 OFFSET :offset", params)
        return {"rows": [dict(row) for row in rows], "total": total,
                "providers": [r[0] for r in db.execute(
                    """SELECT DISTINCT provider FROM electronic_invoices WHERE provider!=''
                       AND (snapshot IS NOT NULL OR issued_at IS NOT NULL) ORDER BY provider""")]}


@admin.get("/orders")
def list_invoice_orders():
    with connect() as db:
        rows = db.execute("""
            SELECT so.id AS sales_order_id, so.order_code, so.order_time,
                   so.total_amount, so.status AS sale_status, so.settlement_status,
                   c.id AS customer_id, c.customer_type AS customer_type,
                   c.name AS customer_name, c.tax_code AS customer_tax_code,
                   c.address AS customer_address, c.phone AS customer_phone,
                   c.email AS customer_email, c.contact_name AS customer_contact_name,
                   ei.id AS invoice_id, COALESCE(ei.status,'NOT_REQUESTED') AS invoice_status,
                   ei.invoice_series, ei.invoice_number, ei.issued_at, ei.created_at AS requested_at
            FROM sales_orders so LEFT JOIN customers c ON c.id=so.customer_id
            LEFT JOIN electronic_invoices ei ON ei.id=(
                SELECT id FROM electronic_invoices WHERE sales_order_id=so.id ORDER BY id DESC LIMIT 1)
            WHERE so.status='PAID'
            ORDER BY COALESCE(so.paid_at,so.order_time) DESC, so.id DESC LIMIT 500
        """)
        return [dict(row) for row in rows]


@admin.get("/orders/{order_id}/preview")
def preview_invoice(order_id: int, invoice_id: int | None = None):
    with connect() as db:
        row = db.execute(
            """SELECT * FROM electronic_invoices WHERE sales_order_id=?
               AND (? IS NULL OR id=?) ORDER BY id DESC LIMIT 1""",
            (order_id, invoice_id, invoice_id),
        ).fetchone()
        if invoice_id is not None and not row:
            raise HTTPException(404, "Không tìm thấy hồ sơ.")
        invoice = dict(row) if row else {}
        if invoice and not (invoice.get("seller_tax_code") or "").strip() and (invoice.get("lookup_code") or "").strip():
            sent = db.execute(
                """SELECT json_extract(details, '$.seller_tax_code')
                     FROM einvoice_logs
                    WHERE invoice_id=? AND action='ISSUE_SENT'
                      AND json_extract(details, '$.lookup_code')=?
                    ORDER BY id DESC LIMIT 1""",
                (invoice["id"], invoice["lookup_code"]),
            ).fetchone()
            if sent and sent[0]:
                invoice["seller_tax_code"] = sent[0]
        snapshot = invoice.pop("snapshot", None)
        invoice.pop("request_id", None)
        invoice.pop("request_hash", None)
        data = json.loads(snapshot) if snapshot else order_snapshot(db, order_id)
        sale = db.execute(
            """SELECT so.status, so.settlement_status, so.version,
                      COALESCE(f.type, so.settlement_status) AS payment_method
               FROM sales_orders so LEFT JOIN fund_accounts f ON f.id = so.fund_account_id
               WHERE so.id=?""",
            (order_id,),
        ).fetchone()
        demo = db.execute(
            """SELECT ref, day, phase, number, tax_status, tax_code
               FROM matbao_demo_runs WHERE sales_order_id=?""",
            (order_id,),
        ).fetchone()
        warnings = []
        if not _settings(db)["enabled"]:
            warnings.append("HĐĐT đang tạm dừng.")
        if row and not snapshot:
            warnings.append("Hồ sơ cũ chưa có bản chụp. Dữ liệu hiển thị từ đơn hiện tại, cần kiểm tra.")
        if invoice.get("needs_review"):
            warnings.append("Đơn đã sửa sau khi lập nháp. Cần đối chiếu với đơn gốc.")
        if sale and sale["settlement_status"] == "DEBT":
            warnings.append("Đơn đang ghi nợ. Cần thu đủ tiền mặt hoặc chuyển khoản trước khi phát hành hóa đơn.")
        return {
            **data,
            "current_sale_status": sale["status"] if sale else None,
            "current_settlement_status": sale["settlement_status"] if sale else None,
            "current_order_version": sale["version"] if sale else None,
            "current_payment_method": sale["payment_method"] if sale else None,
            "demo_run": dict(demo) if demo else None,
            "invoice": invoice or None,
            "can_publish": False,
            "warnings": warnings,
        }


@admin.put("/records/{invoice_id}/buyer")
def update_buyer(invoice_id: int, buyer: InvoiceBuyer):
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Không tìm thấy hồ sơ HĐĐT.")
        unsent = row["status"] == "DRAFT" and row["issued_at"] is None and not row["lookup_code"]
        replaceable_demo = row["environment"] == "DEMO" and row["status"] in ("DRAFT", "ISSUED")
        if not (unsent or replaceable_demo):
            if row["status"] != "DRAFT" or row["issued_at"] is not None:
                raise HTTPException(409, "Chỉ sửa thông tin người mua cho hồ sơ chờ phát hành.")
            raise HTTPException(409, "Hồ sơ đã gửi sang Mắt Bão nên không thể sửa người mua.")
        data = json.loads(row["snapshot"]) if row["snapshot"] else order_snapshot(db, row["sales_order_id"])
        fields = buyer.model_dump()
        data["customer"] = {"id": None, "type": fields.pop("customer_type"), **fields}
        db.execute(
            """UPDATE electronic_invoices SET snapshot=?, updated_at=CURRENT_TIMESTAMP WHERE id=?""",
            (json.dumps(data, ensure_ascii=False), invoice_id),
        )
        log_event(db, "BUYER_UPDATED", invoice_id, {
            "order_id": row["sales_order_id"],
            "customer_type": data["customer"]["type"],
        })
        record(db, "EINVOICE_BUYER_UPDATE", "EINVOICE", invoice_id, code=str(row["sales_order_id"]))
    request_backup(reason="einvoice-buyer-updated")
    return {"id": invoice_id, "sales_order_id": row["sales_order_id"], "customer": data["customer"]}


def _refreshed_snapshot(db, row):
    old = json.loads(row["snapshot"]) if row["snapshot"] else {}
    data = {**old, **order_snapshot(db, row["sales_order_id"])}
    if old.get("customer"):
        data["customer"] = old["customer"]
    elif not data["customer"]["id"]:
        data["customer"] = dict(DEFAULT_WALKIN_BUYER)
    return old, data


class ExternalInvoice(Input):
    invoice_series: str = Field(pattern=r"^\s*[0-9]?[CKck][0-9]{2}[A-Za-z]{3}\s*$")
    invoice_number: str = Field(pattern=r"^\s*[0-9]{1,8}\s*$")
    invoice_date: date


EXTERNAL_PROVIDER = "MISA"


def _is_external(row) -> bool:
    return row["provider"] == EXTERNAL_PROVIDER and row["status"] == "ISSUED" and not row["lookup_code"]


@admin.post("/orders/{order_id}/external")
def record_external_invoice(order_id: int, payload: ExternalInvoice):
    """Note an official invoice already issued in MISA. Nothing is sent anywhere."""
    series = payload.invoice_series.upper()
    number = str(int(payload.invoice_number))
    day = payload.invoice_date.isoformat()
    if number == "0":
        raise HTTPException(422, "Số hóa đơn phải lớn hơn 0.")
    if day > vietnam_now()[:10]:
        raise HTTPException(422, "Ngày hóa đơn không được ở tương lai.")
    if series_year_error(series, day):
        raise HTTPException(422, f"Ký hiệu {series} không khớp năm của ngày hóa đơn {day[:4]}.")
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        query = "SELECT * FROM electronic_invoices WHERE sales_order_id=? ORDER BY id DESC LIMIT 1"
        row = db.execute(query, (order_id,)).fetchone()
        if not row:
            create_draft(db, order_id, require_enabled=False)
            row = db.execute(query, (order_id,)).fetchone()
        unsent = row["status"] == "DRAFT" and row["issued_at"] is None and not row["lookup_code"]
        # A DEMO invoice has no legal value, so the real one may replace it.
        demo = row["environment"] == "DEMO" and row["status"] in ("DRAFT", "ISSUED")
        if not (unsent or demo):
            raise HTTPException(409, "Đơn đã có hóa đơn đã gửi hoặc đã phát hành nên không thể ghi nhận thêm.")
        _, data = _refreshed_snapshot(db, row)
        if data["sale_status"] != "PAID":
            raise HTTPException(409, "Chỉ ghi nhận hóa đơn cho đơn đã chốt.")
        used = db.execute(
            """SELECT s.order_code FROM electronic_invoices i JOIN sales_orders s ON s.id=i.sales_order_id
               WHERE i.id!=? AND i.status='ISSUED' AND COALESCE(i.environment,'')!='DEMO'
                 AND upper(i.invoice_series)=? AND ltrim(i.invoice_number,'0')=?""",
            (row["id"], series, number),
        ).fetchone()
        if used:
            raise HTTPException(409, f"Hóa đơn {series}-{number} đã ghi nhận cho đơn {used[0]}.")
        db.execute(
            """UPDATE electronic_invoices
                  SET status='ISSUED', provider=?, environment='PRODUCTION', template_code=NULL,
                      invoice_series=?, invoice_number=?, issued_at=?, snapshot=?, needs_review=0,
                      external_id=NULL, lookup_code=NULL, tax_status=NULL, tax_authority_code=NULL,
                      seller_tax_code=NULL, updated_at=CURRENT_TIMESTAMP
                WHERE id=?""",
            (EXTERNAL_PROVIDER, series, number, day, json.dumps(data, ensure_ascii=False), row["id"]),
        )
        log_event(db, "EXTERNAL_RECORDED", row["id"], {
            "order_id": order_id, "provider": EXTERNAL_PROVIDER, "invoice_series": series,
            "invoice_number": number, "invoice_date": day,
            "replaced_demo": row["lookup_code"] if demo else None,
        })
        record(db, "EINVOICE_EXTERNAL", "EINVOICE", row["id"], code=f"{series}-{number}")
    request_backup(reason="einvoice-external")
    return {"id": row["id"], "status": "ISSUED", "invoice_series": series, "invoice_number": number}


@admin.delete("/records/{invoice_id}/external")
def undo_external_invoice(invoice_id: int):
    """Undo a mistyped note. The invoice in MISA is untouched."""
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Không tìm thấy hồ sơ HĐĐT.")
        if not _is_external(row):
            raise HTTPException(409, "Chỉ bỏ được hóa đơn ghi nhận từ MISA.")
        db.execute(
            """UPDATE electronic_invoices
                  SET status='DRAFT', provider='', environment=NULL, invoice_series=NULL,
                      invoice_number=NULL, issued_at=NULL, seller_tax_code=NULL,
                      updated_at=CURRENT_TIMESTAMP
                WHERE id=?""", (invoice_id,))
        code = f"{row['invoice_series']}-{row['invoice_number']}"
        log_event(db, "EXTERNAL_REMOVED", invoice_id, {"order_id": row["sales_order_id"], "invoice": code})
        record(db, "EINVOICE_EXTERNAL_UNDO", "EINVOICE", invoice_id, code=code)
    request_backup(reason="einvoice-external-undo")
    return {"id": invoice_id, "status": "DRAFT"}


@admin.post("/records/{invoice_id}/resync")
def resync_draft(invoice_id: int):
    """Take the edited order into an unsent draft. The buyer and seller stay as recorded."""
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Không tìm thấy hồ sơ HĐĐT.")
        unsent = row["status"] == "DRAFT" and row["issued_at"] is None and not row["lookup_code"]
        replaceable_demo = row["environment"] == "DEMO" and row["status"] in ("DRAFT", "ISSUED")
        if not (unsent or replaceable_demo):
            raise HTTPException(409, "Chỉ cập nhật được hồ sơ chưa gửi phát hành.")
        old, data = _refreshed_snapshot(db, row)
        db.execute(
            "UPDATE electronic_invoices SET snapshot=?, needs_review=0, updated_at=CURRENT_TIMESTAMP WHERE id=?",
            (json.dumps(data, ensure_ascii=False), invoice_id),
        )
        log_event(db, "RESYNCED", invoice_id, {
            "order_id": row["sales_order_id"], "from": old.get("total_amount"), "to": data["total_amount"],
        })
        record(db, "EINVOICE_RESYNC", "EINVOICE", invoice_id, code=str(row["sales_order_id"]))
    request_backup(reason="einvoice-draft-resynced")
    return {"id": invoice_id, "total_amount": data["total_amount"]}


@admin.post("/orders/{order_id}/request", status_code=201)
def request_invoice(order_id: int, buyer: InvoiceBuyer | None = None):
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        invoice_id = create_draft(db, order_id, buyer)
    request_backup(reason="einvoice-draft-created")
    return {"id": invoice_id, "sales_order_id": order_id, "status": "DRAFT", "can_publish": False}


_TAX_CODE_RE = re.compile(r"^(?:[0-9]{10}(?:-[0-9]{3})?|[0-9]{12})$")
_TAX_CACHE_TTL = 600.0
_TAX_CACHE_MAX = 200
_TAX_CACHE: dict[str, tuple[float, dict]] = {}
_VIETQR_BUSINESS_URL = "https://api.vietqr.io/v2/business/"


def client_for_tax_lookup() -> httpx.Client:
    return httpx.Client(timeout=8.0, follow_redirects=False)


def _tax_not_found_message(code: str) -> str:
    if len(code) == 12:
        return "Dịch vụ tra cứu chưa có thông tin cho mã 12 số này. Vui lòng nhập tay thông tin người mua."
    return "Không tìm thấy thông tin mã số thuế trên dịch vụ tra cứu. Vui lòng kiểm tra lại hoặc nhập tay."


@admin.get("/tax-lookup/{tax_code}")
def lookup_tax_code(tax_code: str):
    code = tax_code.strip()
    if not _TAX_CODE_RE.fullmatch(code):
        raise HTTPException(
            422, "Mã số thuế phải gồm 10 chữ số (có thể kèm -3 số chi nhánh) hoặc 12 chữ số."
        )
    now = time.monotonic()
    cached = _TAX_CACHE.get(code)
    if cached and now - cached[0] < _TAX_CACHE_TTL:
        return {**cached[1], "cached": True}
    try:
        with client_for_tax_lookup() as client:
            resp = client.get(_VIETQR_BUSINESS_URL + code)
    except httpx.HTTPError as exc:
        raise HTTPException(
            502, "Không kết nối được dịch vụ tra cứu mã số thuế. Vui lòng thử lại hoặc nhập thủ công."
        ) from exc
    if resp.status_code == 404:
        raise HTTPException(404, _tax_not_found_message(code))
    if resp.status_code != 200:
        raise HTTPException(502, "Dịch vụ tra cứu mã số thuế tạm thời không phản hồi hợp lệ.")
    try:
        body = resp.json()
    except ValueError as exc:
        raise HTTPException(502, "Dịch vụ tra cứu mã số thuế trả về dữ liệu không hợp lệ.") from exc
    if not isinstance(body, dict):
        raise HTTPException(502, "Dịch vụ tra cứu mã số thuế trả về dữ liệu không hợp lệ.")
    data = body.get("data")
    if body.get("code") != "00" or not isinstance(data, dict):
        if body.get("code") in ("51", "52") or data is None:
            raise HTTPException(404, _tax_not_found_message(code))
        raise HTTPException(502, "Không thể tra cứu mã số thuế lúc này.")
    name = str(data.get("name") or "").strip()
    if not name:
        raise HTTPException(404, _tax_not_found_message(code))
    result = {
        "tax_code": str(data.get("id") or code).strip(),
        "name": name,
        "address": str(data.get("address") or "").strip(),
        "international_name": str(data.get("internationalName") or "").strip() or None,
        "short_name": str(data.get("shortName") or "").strip() or None,
        "status": str(data.get("status") or "").strip() or None,
        "source": "vietqr",
        "cached": False,
    }
    if len(_TAX_CACHE) >= _TAX_CACHE_MAX:
        expired = [k for k, (ts, _) in _TAX_CACHE.items() if now - ts >= _TAX_CACHE_TTL]
        for k in expired:
            _TAX_CACHE.pop(k, None)
        if len(_TAX_CACHE) >= _TAX_CACHE_MAX:
            oldest = min(_TAX_CACHE, key=lambda k: _TAX_CACHE[k][0])
            _TAX_CACHE.pop(oldest, None)
    _TAX_CACHE[code] = (now, result)
    return result


def sandbox_local(request: Request, response: Response):
    # The parent router already checks the TCP peer and X-OC11-Local.
    if request.url.hostname not in ("localhost", "127.0.0.1", "::1"):
        raise HTTPException(403, "Chỉ thử trên máy thu ngân.")
    if request.headers.getlist("origin") not in ([], [str(request.base_url).rstrip("/")]):
        raise HTTPException(403, "Hãy mở từ Web quản lý trên máy thu ngân.")
    response.headers["Cache-Control"] = "no-store"


admin.include_router(matbao_router, dependencies=[Depends(sandbox_local)])
admin.include_router(matbao_live_router, dependencies=[Depends(sandbox_local)])
router.include_router(admin)
