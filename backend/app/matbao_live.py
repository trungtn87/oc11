"""Direct Mắt Bão API configuration and invoice issuance backed by local einvoice.env."""
from __future__ import annotations

import hashlib
import json
import re
import secrets
import threading
import time
from typing import Literal

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

from . import matbao_client as mb
from .audit import record as audit_record
from .backup import request_backup
from .business_time import vietnam_now
from .database import connect
from .einvoice_policy import DEFAULT_WALKIN_BUYER, log_event
from .matbao_config import (
    MatBaoEnvConfig,
    load_matbao_config,
    public_config,
    save_matbao_config,
)
from .sandbox_orders import OrderSelection, paid_sale

router = APIRouter()

_TOKEN_TTL = 1200.0
_token_lock = threading.Lock()
_cached_token: tuple[tuple[str, str, str, str], str, float] | None = None


def _clear_token() -> None:
    global _cached_token
    with _token_lock:
        _cached_token = None


def _creds_key(cfg: MatBaoEnvConfig) -> tuple[str, str, str, str]:
    pwd_hash = hashlib.sha256(cfg.password.encode("utf-8")).hexdigest()
    return (cfg.api_url, cfg.tax_code, cfg.username, pwd_hash)


def _credentials(cfg: MatBaoEnvConfig) -> dict[str, str]:
    return {"MST": cfg.tax_code, "TDNhap": cfg.username, "MKhau": cfg.password}


def _get_token(cfg: MatBaoEnvConfig, *, force_fresh: bool = False) -> str:
    global _cached_token
    key = _creds_key(cfg)
    now = time.monotonic()
    if not force_fresh:
        with _token_lock:
            if _cached_token and _cached_token[0] == key and _cached_token[2] > now:
                return _cached_token[1]
    token = mb.login(_credentials(cfg), base_url=cfg.api_url)
    with _token_lock:
        _cached_token = (key, token, now + _TOKEN_TTL)
    return token


def _with_token(cfg: MatBaoEnvConfig, fn):
    token = _get_token(cfg)
    try:
        return fn(token)
    except HTTPException as exc:
        if exc.status_code != 401:
            raise
        _clear_token()
        fresh = _get_token(cfg, force_fresh=True)
        return fn(fresh)


def _require_ready() -> MatBaoEnvConfig:
    cfg = load_matbao_config()
    if not cfg.ready:
        raise HTTPException(
            409,
            "Chưa cấu hình đủ API Mắt Bão trong Cài đặt → Kết nối HĐĐT (hoặc file data/einvoice.env).",
        )
    return cfg


class MatBaoConfigInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: Literal["DEMO", "PRODUCTION"]
    api_url: str = Field(min_length=1, max_length=300)
    tax_code: str = Field(default="", max_length=40)
    username: str = Field(default="", max_length=256)
    password: str | None = Field(default=None, max_length=256)
    clear_password: bool = False
    template_code: str = Field(min_length=1, max_length=40)
    invoice_series: str = Field(min_length=1, max_length=40)


@router.get("/matbao-config")
def read_matbao_config():
    return public_config(load_matbao_config())


@router.put("/matbao-config")
def write_matbao_config(body: MatBaoConfigInput):
    before = load_matbao_config()
    after = save_matbao_config(
        mode=body.mode,
        api_url=body.api_url,
        tax_code=body.tax_code,
        username=body.username,
        password=body.password,
        template_code=body.template_code,
        invoice_series=body.invoice_series,
        clear_password=body.clear_password,
    )
    _clear_token()
    changed = [
        key
        for key in ("mode", "api_url", "tax_code", "username", "template_code", "invoice_series")
        if getattr(before, key) != getattr(after, key)
    ]
    if before.password != after.password:
        changed.append("password")
    if changed:
        with connect() as db:
            db.execute("BEGIN IMMEDIATE")
            audit_record(db, "SETTINGS_CHANGE", "SETTINGS", "einvoice_matbao_env", fields=changed)
            log_event(
                db,
                "MATBAO_ENV_SAVED",
                details={
                    "mode": after.mode,
                    "template_code": after.template_code,
                    "invoice_series": after.invoice_series,
                    "fields": changed,
                },
            )
    request_backup(reason="einvoice-matbao-config")
    return public_config(after)


@router.post("/matbao-config/test")
def test_matbao_config():
    cfg = _require_ready()
    year = mb.today()[:4]
    token = _get_token(cfg, force_fresh=True)
    left = mb.remaining(
        token,
        base_url=cfg.api_url,
        template=cfg.template_code,
        series=cfg.invoice_series,
        year=year,
    )
    return {
        "ok": True,
        "mode": cfg.mode,
        "api_url": cfg.api_url,
        "template_code": cfg.template_code,
        "invoice_series": cfg.invoice_series,
        "year": year,
        "remaining": left,
    }


def _record_summary(row) -> dict:
    return {
        "id": row["id"],
        "sales_order_id": row["sales_order_id"],
        "status": row["status"],
        "environment": row["environment"],
        "provider": row["provider"],
        "template_code": row["template_code"],
        "invoice_series": row["invoice_series"],
        "invoice_number": row["invoice_number"],
        "lookup_code": row["lookup_code"],
        "tax_status": row["tax_status"],
        "tax_authority_code": row["tax_authority_code"],
        "issued_at": row["issued_at"],
    }


def _persist_result(
    invoice_id: int,
    result: dict,
    *,
    env_mode: str,
    template_code: str,
    invoice_series: str,
    lookup_code: str,
) -> dict:
    status = result.get("maTThaiHDon")
    code = result.get("mccqt") or None
    if status is not None and (type(status) is not int or status not in range(1, 10)):
        raise mb.invalid()
    if code is not None and (not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9-]{1,100}", code)):
        raise mb.invalid()
    number_val = result["shDon"] or None
    number_str = str(number_val) if number_val is not None else None
    external_id = result["maSoHDon"]

    became_issued = False
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Không tìm thấy hồ sơ HĐĐT.")
        if row["external_id"] not in (None, "", external_id):
            raise mb.invalid()
        if row["invoice_number"] not in (None, "", number_str) and number_str is not None:
            raise mb.invalid()
        if code and row["tax_authority_code"] not in (None, "", code):
            raise mb.invalid()

        effective_tax_status = status if status is not None else row["tax_status"]
        effective_tax_code = code if code is not None else row["tax_authority_code"]
        effective_number = number_str if number_str is not None else row["invoice_number"]
        should_issue = bool(
            row["status"] == "DRAFT"
            and row["issued_at"] is None
            and effective_number
            and effective_tax_status == 4
        )
        if should_issue:
            db.execute(
                """UPDATE electronic_invoices
                      SET status='ISSUED', provider='MATBAO', environment=?,
                          template_code=?, invoice_series=?, invoice_number=?,
                          external_id=?, lookup_code=?, tax_status=?,
                          tax_authority_code=?, issued_at=?, updated_at=CURRENT_TIMESTAMP
                    WHERE id=? AND status='DRAFT' AND issued_at IS NULL""",
                (
                    row["environment"] or env_mode,
                    row["template_code"] or template_code,
                    row["invoice_series"] or invoice_series,
                    effective_number,
                    external_id,
                    row["lookup_code"] or lookup_code,
                    effective_tax_status,
                    effective_tax_code,
                    vietnam_now(),
                    invoice_id,
                ),
            )
            became_issued = True
            log_event(db, "ISSUED", invoice_id, {
                "order_id": row["sales_order_id"],
                "environment": row["environment"] or env_mode,
                "invoice_series": row["invoice_series"] or invoice_series,
                "invoice_number": effective_number,
                "tax_authority_code": effective_tax_code,
                "lookup_code": row["lookup_code"] or lookup_code,
            })
            audit_record(
                db,
                "EINVOICE_ISSUED",
                "EINVOICE",
                invoice_id,
                code=f"{row['invoice_series'] or invoice_series}-{effective_number}",
                environment=row["environment"] or env_mode,
            )
        else:
            db.execute(
                """UPDATE electronic_invoices
                      SET external_id=?, invoice_number=?, tax_status=?,
                          tax_authority_code=?, updated_at=CURRENT_TIMESTAMP
                    WHERE id=?""",
                (
                    external_id,
                    effective_number,
                    effective_tax_status,
                    effective_tax_code,
                    invoice_id,
                ),
            )
            log_event(db, "ISSUE_SYNCED", invoice_id, {
                "order_id": row["sales_order_id"],
                "invoice_number": effective_number,
                "tax_status": effective_tax_status,
                "tax_authority_code": effective_tax_code,
            })
        updated = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
    if became_issued:
        request_backup(reason="einvoice-issued")
    return _record_summary(updated)


@router.post("/records/{invoice_id}/issue")
def issue_record(invoice_id: int):
    cfg = _require_ready()
    day = mb.today()
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Không tìm thấy hồ sơ HĐĐT.")
        if row["status"] != "DRAFT" or row["issued_at"] is not None:
            raise HTTPException(409, "Hồ sơ đã phát hành hoặc đã hủy, không thể phát hành lại.")
        if row["lookup_code"]:
            raise HTTPException(
                409,
                "Hồ sơ đã được gửi sang Mắt Bão. Hãy bấm Tra trạng thái để đối soát, không gửi lại.",
            )
        order_row = db.execute(
            "SELECT version FROM sales_orders WHERE id=?",
            (row["sales_order_id"],),
        ).fetchone()
        if not order_row:
            raise HTTPException(404, "Không tìm thấy đơn bán gốc.")
        sale = paid_sale(db, OrderSelection(order_id=row["sales_order_id"], order_version=order_row["version"]))
        snapshot = json.loads(row["snapshot"]) if row["snapshot"] else {}
        buyer = snapshot.get("customer") if isinstance(snapshot, dict) else None
        if not isinstance(buyer, dict) or not str(buyer.get("name") or "").strip():
            buyer = dict(DEFAULT_WALKIN_BUYER)

        ref = f"OC11{invoice_id:06d}{secrets.token_hex(5).upper()}"
        body = mb.payload(
            ref,
            day,
            sale.payment,
            sale.lines,
            sale.discount,
            sale.discount_reason,
            template=cfg.template_code,
            series=cfg.invoice_series,
            buyer=buyer,
            is_demo=(cfg.mode == "DEMO"),
        )
        # Claim reference before making the outbound API call so a network error cannot double-issue.
        db.execute(
            """UPDATE electronic_invoices
                  SET provider='MATBAO', environment=?, template_code=?, invoice_series=?,
                      lookup_code=?, updated_at=CURRENT_TIMESTAMP
                WHERE id=? AND status='DRAFT' AND lookup_code IS NULL""",
            (cfg.mode, cfg.template_code, cfg.invoice_series, ref, invoice_id),
        )
        log_event(db, "ISSUE_SENT", invoice_id, {
            "order_id": row["sales_order_id"],
            "environment": cfg.mode,
            "template_code": cfg.template_code,
            "invoice_series": cfg.invoice_series,
            "lookup_code": ref,
        })

    result = _with_token(
        cfg,
        lambda token: mb.issue(
            token,
            body,
            base_url=cfg.api_url,
            template=cfg.template_code,
            series=cfg.invoice_series,
        ),
    )
    return _persist_result(
        invoice_id,
        result,
        env_mode=cfg.mode,
        template_code=cfg.template_code,
        invoice_series=cfg.invoice_series,
        lookup_code=ref,
    )


@router.post("/records/{invoice_id}/refresh")
def refresh_record(invoice_id: int):
    cfg = _require_ready()
    with connect() as db:
        row = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Không tìm thấy hồ sơ HĐĐT.")
        if row["status"] == "CANCELLED":
            raise HTTPException(409, "Hồ sơ đã hủy.")
        ref = (row["lookup_code"] or "").strip()
        if not ref:
            raise HTTPException(409, "Hồ sơ chưa được gửi sang Mắt Bão.")
        snapshot = json.loads(row["snapshot"]) if row["snapshot"] else {}
        total = snapshot.get("total_amount") if isinstance(snapshot, dict) else None
        if total is None:
            sale = db.execute(
                "SELECT total_amount FROM sales_orders WHERE id=?",
                (row["sales_order_id"],),
            ).fetchone()
            total = sale["total_amount"] if sale else 0
        template = (row["template_code"] or cfg.template_code).strip()
        series = (row["invoice_series"] or cfg.invoice_series).strip()
        env_mode = row["environment"] or cfg.mode

    result = _with_token(
        cfg,
        lambda token: mb.detail(
            token,
            ref,
            total,
            base_url=cfg.api_url,
            template=template,
            series=series,
        ),
    )
    return _persist_result(
        invoice_id,
        result,
        env_mode=env_mode,
        template_code=template,
        invoice_series=series,
        lookup_code=ref,
    )


@router.get("/records/{invoice_id}/files/{kind}")
def download_record_file(invoice_id: int, kind: Literal["xml", "pdf"]):
    cfg = _require_ready()
    with connect() as db:
        row = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Không tìm thấy hồ sơ HĐĐT.")
        ref = (row["lookup_code"] or "").strip()
        external_id = (row["external_id"] or "").strip()
        raw_number = (row["invoice_number"] or "").strip()
        if not ref or not external_id or not raw_number:
            raise HTTPException(409, "Hóa đơn chưa được Mắt Bão cấp số để tải tệp.")
        number = int(raw_number)
        snapshot = json.loads(row["snapshot"]) if row["snapshot"] else {}
        total = snapshot.get("total_amount") if isinstance(snapshot, dict) else None
        if total is None:
            sale = db.execute(
                "SELECT total_amount FROM sales_orders WHERE id=?",
                (row["sales_order_id"],),
            ).fetchone()
            total = sale["total_amount"] if sale else 0
        template = (row["template_code"] or cfg.template_code).strip()
        series = (row["invoice_series"] or cfg.invoice_series).strip()

    files = _with_token(
        cfg,
        lambda token: mb.download(
            token,
            ref,
            external_id,
            number,
            {"TgTTTBSo": total},
            from_order=False,
            base_url=cfg.api_url,
            template=template,
            series=series,
        ),
    )
    filename = f"OC11-{series}-{number}.{kind}"
    return Response(
        files[kind],
        media_type=f"application/{kind}",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        },
    )
