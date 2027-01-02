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
from pydantic import BaseModel, ConfigDict, Field, StrictInt

from . import matbao_client as mb
from .audit import record as audit_record
from .backup import request_backup
from .business_time import vietnam_now
from .database import connect
from .einvoice_policy import DEFAULT_WALKIN_BUYER, log_event, order_snapshot, snapshot_is_stale
from .matbao_config import (
    MatBaoEnvConfig,
    demo_tax_code_note,
    load_matbao_config,
    mode_url_error,
    public_config,
    save_matbao_config,
    seller_tax_code_error,
    series_year_error,
)
from .sandbox_orders import OrderSelection, paid_sale

router = APIRouter()

_TOKEN_TTL = 1200.0
TAX_REJECTED = 6  # "Không đủ điều kiện cấp mã": final, a new invoice is needed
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
    if cfg.read_error:
        raise HTTPException(409, cfg.read_error)
    if not cfg.ready:
        raise HTTPException(
            409,
            "Chưa cấu hình đủ API Mắt Bão trong Cài đặt → Kết nối HĐĐT (hoặc file data/einvoice.env).",
        )
    # The file can also be edited by hand, so the check on save is not enough.
    mismatch = mode_url_error(cfg.mode, cfg.api_url)
    if mismatch:
        raise HTTPException(409, mismatch)
    return cfg


def _check_series_year(cfg: MatBaoEnvConfig, day: str) -> None:
    error = series_year_error(cfg.invoice_series, day)
    if error:
        raise HTTPException(409, error)


def _record_seller_tax_code(db, row) -> str | None:
    direct = (row["seller_tax_code"] or "").strip() if "seller_tax_code" in row.keys() else ""
    if direct:
        return direct
    ref = (row["lookup_code"] or "").strip()
    sent = None
    if ref:
        sent = db.execute(
            """SELECT details FROM einvoice_logs
                WHERE invoice_id=? AND action='ISSUE_SENT'
                  AND json_extract(details, '$.lookup_code')=?
                ORDER BY id DESC LIMIT 1""",
            (row["id"], ref),
        ).fetchone()
    if not sent:
        sent = db.execute(
            """SELECT details FROM einvoice_logs
                WHERE invoice_id=? AND action='ISSUE_SENT'
                  AND json_extract(details, '$.lookup_code') IS NULL
                ORDER BY id DESC LIMIT 1""",
            (row["id"],),
        ).fetchone()
    if not sent or not sent["details"]:
        return None
    try:
        details = json.loads(sent["details"])
    except ValueError:
        return None
    if not isinstance(details, dict):
        return None
    seller = (details.get("seller_tax_code") or "").strip()
    return seller or None


def _check_record_account(db, cfg: MatBaoEnvConfig, row) -> None:
    """A reference is only known to the environment and seller account it was sent with."""
    rec_env = (row["environment"] or "").strip()
    rec_mst = _record_seller_tax_code(db, row)
    env_diff = bool(rec_env and rec_env != cfg.mode)
    mst_diff = bool(rec_mst and rec_mst != cfg.tax_code)
    if env_diff and mst_diff:
        raise HTTPException(
            409,
            f"Hồ sơ này đã gửi ở môi trường {rec_env} bằng MST {rec_mst}, "
            f"nhưng cấu hình hiện tại là {cfg.mode} (MST {cfg.tax_code}). "
            f"Đổi lại đúng môi trường {rec_env} và tài khoản MST {rec_mst} trong Cài đặt → Kết nối HĐĐT rồi thử lại.",
        )
    if env_diff:
        mst_note = f" (MST {rec_mst})" if rec_mst else ""
        raise HTTPException(
            409,
            f"Hồ sơ này thuộc môi trường {rec_env}{mst_note} nhưng cấu hình đang là {cfg.mode}. "
            "Đổi lại cấu hình trong Cài đặt → Kết nối HĐĐT rồi thử lại.",
        )
    if mst_diff:
        env_note = f" ({rec_env})" if rec_env else ""
        raise HTTPException(
            409,
            f"Hồ sơ này đã gửi bằng tài khoản MST {rec_mst}{env_note}, "
            f"nhưng cấu hình hiện tại đang dùng MST {cfg.tax_code}. "
            f"Đổi lại tài khoản MST {rec_mst} trong Cài đặt → Kết nối HĐĐT rồi thử lại.",
        )


def _seller_settings(db) -> tuple[str, str]:
    row = db.execute(
        "SELECT seller_name, company_tax_code FROM einvoice_integration_settings WHERE id=1"
    ).fetchone()
    if not row:
        return "", ""
    return (row["seller_name"] or "").strip(), (row["company_tax_code"] or "").strip()


def _public(cfg: MatBaoEnvConfig) -> dict:
    with connect() as db:
        seller_name, seller_tax_code = _seller_settings(db)
    return {
        **public_config(cfg),
        "seller_name": seller_name,
        "seller_tax_code": seller_tax_code,
        "legacy_2c26mtt_active": mb.today().startswith("2026-"),
        "warning": (
            cfg.read_error
            or mode_url_error(cfg.mode, cfg.api_url)
            or series_year_error(cfg.invoice_series, mb.today())
            or seller_tax_code_error(cfg.mode, cfg.tax_code, seller_tax_code, source_label="Cài đặt HĐĐT")
        ),
        "notice": None if cfg.read_error else demo_tax_code_note(cfg.mode, cfg.tax_code, seller_tax_code),
    }


class IssueConfirmation(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    mode: Literal["DEMO", "PRODUCTION"]
    template_code: str = Field(min_length=1, max_length=40)
    invoice_series: str = Field(min_length=1, max_length=40)
    total_amount: StrictInt = Field(ge=0)


def _check_confirmation_config(cfg: MatBaoEnvConfig, confirm: IssueConfirmation) -> None:
    diffs: list[str] = []
    if confirm.mode != cfg.mode:
        diffs.append(f"chế độ (xác nhận: {confirm.mode}, hiện tại: {cfg.mode})")
    if confirm.template_code != cfg.template_code:
        diffs.append(f"mẫu số (xác nhận: {confirm.template_code}, hiện tại: {cfg.template_code})")
    if confirm.invoice_series != cfg.invoice_series:
        diffs.append(f"ký hiệu (xác nhận: {confirm.invoice_series}, hiện tại: {cfg.invoice_series})")
    if diffs:
        raise HTTPException(
            409,
            "Cấu hình phát hành đã thay đổi: "
            + ", ".join(diffs)
            + ". Vui lòng tải lại cấu hình và xác nhận lại.",
        )


def _check_confirmation_total(confirm: IssueConfirmation, actual_total: int) -> None:
    if confirm.total_amount != actual_total:
        raise HTTPException(
            409,
            f"Tổng tiền hóa đơn đã thay đổi (xác nhận: {confirm.total_amount:,} đ, hiện tại: {actual_total:,} đ). "
            "Vui lòng tải lại và xác nhận lại.",
        )


def _check_seller_tax_codes(cfg: MatBaoEnvConfig, settings_tax_code: str, snapshot: dict) -> None:
    err = seller_tax_code_error(
        cfg.mode, cfg.tax_code, settings_tax_code, source_label="Cài đặt HĐĐT"
    )
    if err:
        raise HTTPException(409, err)
    seller = snapshot.get("seller") if isinstance(snapshot, dict) else None
    snap_tax = seller.get("tax_code") if isinstance(seller, dict) else None
    err = seller_tax_code_error(
        cfg.mode, cfg.tax_code, snap_tax, source_label="bản chụp hồ sơ"
    )
    if err:
        raise HTTPException(409, err)


def _is_replacing_demo(cfg: MatBaoEnvConfig, row) -> bool:
    return (
        cfg.mode == "PRODUCTION"
        and row["environment"] == "DEMO"
        and row["status"] in ("DRAFT", "ISSUED")
    )


def _check_issuable(cfg: MatBaoEnvConfig, row) -> bool:
    """Return True if replacing a DEMO invoice in PRODUCTION, False for a fresh unsent draft."""
    unsent = row["status"] == "DRAFT" and row["issued_at"] is None and not row["lookup_code"]
    replacing_demo = _is_replacing_demo(cfg, row)
    if not (unsent or replacing_demo):
        if row["status"] != "DRAFT" or row["issued_at"] is not None:
            raise HTTPException(409, "Hồ sơ đã phát hành hoặc đã hủy, không thể phát hành lại.")
        raise HTTPException(
            409,
            "Hồ sơ đã được gửi sang Mắt Bão. Hãy bấm Tra trạng thái để đối soát, không gửi lại.",
        )
    return replacing_demo


def _resolve_reuse_ref(db, invoice_id: int, target_mode: Literal["DEMO", "PRODUCTION"]) -> str | None:
    """Return the reference to reuse for target_mode after an unresolved NOT_FOUND reopen.

    Tracks PRODUCTION and DEMO independently so intervening DEMO sends, syncs,
    reopens, or replacements never erase a pending PRODUCTION reuse_ref, and a
    DEMO reference can never be reused for PRODUCTION (or vice versa).

    Legacy REOPENED logs from PR #172 omitted `environment`; infer it from the
    matching ISSUE_SENT log with the same lookup_code. If it still cannot be
    inferred and a reuse_ref is present, fail closed (409) in PRODUCTION so we
    neither risk double-issuing an official invoice nor leaking a DEMO ref.
    """
    rows = db.execute(
        """SELECT action, details FROM einvoice_logs
            WHERE invoice_id=? AND action IN ('ISSUE_SENT', 'ISSUED', 'REOPENED', 'DEMO_REPLACED')
            ORDER BY id ASC""",
        (invoice_id,),
    ).fetchall()

    sent_env_by_ref: dict[str, str] = {}
    pending_by_env: dict[str, str | None] = {"PRODUCTION": None, "DEMO": None}
    ambiguous_refs: set[str] = set()

    for log_row in rows:
        try:
            details = json.loads(log_row["details"]) if log_row["details"] else {}
        except ValueError:
            details = {}
        if not isinstance(details, dict):
            continue

        action = log_row["action"]
        env = details.get("environment")
        if env not in ("PRODUCTION", "DEMO"):
            env = None

        if action == "ISSUE_SENT":
            ref = details.get("lookup_code")
            if env and isinstance(ref, str) and ref:
                sent_env_by_ref[ref] = env
        elif action == "ISSUED":
            ref = details.get("lookup_code")
            if not env and isinstance(ref, str) and ref:
                env = sent_env_by_ref.get(ref)
            if env:
                pending_by_env[env] = None
            if isinstance(ref, str) and ref:
                ambiguous_refs.discard(ref)
        elif action == "DEMO_REPLACED":
            pending_by_env["DEMO"] = None
        elif action == "REOPENED":
            reuse = details.get("reuse_ref")
            ref = reuse or details.get("lookup_code")
            if not env and isinstance(ref, str) and ref:
                env = sent_env_by_ref.get(ref)
            if env:
                if isinstance(reuse, str) and reuse:
                    pending_by_env[env] = reuse
                else:
                    pending_by_env[env] = None
                if isinstance(ref, str) and ref:
                    ambiguous_refs.discard(ref)
            elif isinstance(reuse, str) and reuse:
                ambiguous_refs.add(reuse)

    if target_mode == "PRODUCTION" and ambiguous_refs:
        raise HTTPException(
            409,
            "Không xác định được môi trường của lượt lập lại trước đó trong nhật ký. "
            "Hãy kiểm tra trên cổng Mắt Bão trước khi phát hành chính thức.",
        )

    return pending_by_env[target_mode]


def _prepare_sale_for_issue(db, invoice_id: int, cfg: MatBaoEnvConfig, confirm: IssueConfirmation):
    row = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Không tìm thấy hồ sơ HĐĐT.")
    replacing_demo = _check_issuable(cfg, row)
    reuse_ref = _resolve_reuse_ref(db, invoice_id, cfg.mode)
    _, settings_tax_code = _seller_settings(db)
    snapshot = json.loads(row["snapshot"]) if row["snapshot"] else {}
    _check_seller_tax_codes(cfg, settings_tax_code, snapshot)
    order_row = db.execute(
        "SELECT version, total_amount FROM sales_orders WHERE id=?",
        (row["sales_order_id"],),
    ).fetchone()
    if not order_row:
        raise HTTPException(404, "Không tìm thấy đơn bán gốc.")
    sale = paid_sale(db, OrderSelection(order_id=row["sales_order_id"], order_version=order_row["version"]))
    snap_total = snapshot.get("total_amount") if isinstance(snapshot, dict) else None
    if snap_total is not None:
        _check_confirmation_total(confirm, int(snap_total))
    current_snap = order_snapshot(db, row["sales_order_id"])
    if snapshot_is_stale(snapshot, current_snap):
        raise HTTPException(
            409,
            "Đơn đã sửa sau khi lập hồ sơ. Mở Xử lý, bấm Cập nhật theo đơn và kiểm tra lại trước khi phát hành.",
        )
    _check_confirmation_total(confirm, int(current_snap["total_amount"]))
    return row, replacing_demo, reuse_ref, snapshot, sale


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
    return _public(load_matbao_config())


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
    if before.read_error and "file_recovered" not in changed:
        changed.append("file_recovered")
    if changed:
        details = {
            "mode": after.mode,
            "template_code": after.template_code,
            "invoice_series": after.invoice_series,
            "fields": changed,
        }
        if after.preserved_backup:
            details["preserved_backup"] = after.preserved_backup
        with connect() as db:
            db.execute("BEGIN IMMEDIATE")
            audit_record(db, "SETTINGS_CHANGE", "SETTINGS", "einvoice_matbao_env", fields=changed)
            log_event(db, "MATBAO_ENV_SAVED", details=details)
    request_backup(reason="einvoice-matbao-config")
    return _public(after)


@router.post("/matbao-config/test")
def test_matbao_config():
    cfg = _require_ready()
    _check_series_year(cfg, mb.today())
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
        "seller_tax_code": row["seller_tax_code"] if "seller_tax_code" in row.keys() else None,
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
    seller_tax_code: str | None = None,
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
        if row["lookup_code"] != lookup_code or (row["environment"] and row["environment"] != env_mode):
            raise HTTPException(409, "Hồ sơ đã chuyển sang lượt phát hành khác. Hãy tải lại.")
        if row["external_id"] not in (None, "", external_id):
            raise mb.invalid()
        if row["invoice_number"] not in (None, "", number_str) and number_str is not None:
            raise mb.invalid()
        if code and row["tax_authority_code"] not in (None, "", code):
            raise mb.invalid()

        effective_tax_status = status if status is not None else row["tax_status"]
        effective_tax_code = code if code is not None else row["tax_authority_code"]
        effective_number = number_str if number_str is not None else row["invoice_number"]
        effective_seller_mst = (
            (row["seller_tax_code"] if "seller_tax_code" in row.keys() else None)
            or seller_tax_code
        )
        should_issue = bool(
            row["status"] == "DRAFT"
            and row["issued_at"] is None
            and effective_number
            and effective_tax_status == 4
        )
        if should_issue:
            # The invoice carries the day it was sent, which the books must use too.
            sent = db.execute(
                """SELECT strftime('%Y-%m-%dT%H:%M:%S', created_at, '+7 hours') FROM einvoice_logs
                    WHERE invoice_id=? AND action='ISSUE_SENT'
                      AND json_extract(details, '$.lookup_code')=?
                    ORDER BY id DESC LIMIT 1""",
                (invoice_id, lookup_code),
            ).fetchone() or db.execute(
                """SELECT strftime('%Y-%m-%dT%H:%M:%S', created_at, '+7 hours') FROM einvoice_logs
                    WHERE invoice_id=? AND action='ISSUE_SENT' ORDER BY id DESC LIMIT 1""",
                (invoice_id,),
            ).fetchone()
            db.execute(
                """UPDATE electronic_invoices
                      SET status='ISSUED', provider='MATBAO', environment=?,
                          seller_tax_code=?, template_code=?, invoice_series=?, invoice_number=?,
                          external_id=?, lookup_code=?, tax_status=?,
                          tax_authority_code=?, issued_at=?, updated_at=CURRENT_TIMESTAMP
                    WHERE id=? AND status='DRAFT' AND issued_at IS NULL""",
                (
                    row["environment"] or env_mode,
                    effective_seller_mst,
                    row["template_code"] or template_code,
                    row["invoice_series"] or invoice_series,
                    effective_number,
                    external_id,
                    row["lookup_code"] or lookup_code,
                    effective_tax_status,
                    effective_tax_code,
                    sent[0] if sent else vietnam_now(),
                    invoice_id,
                ),
            )
            became_issued = True
            log_event(db, "ISSUED", invoice_id, {
                "order_id": row["sales_order_id"],
                "environment": row["environment"] or env_mode,
                "seller_tax_code": effective_seller_mst,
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
                      SET seller_tax_code=COALESCE(NULLIF(seller_tax_code,''), ?),
                          external_id=?, invoice_number=?, tax_status=?,
                          tax_authority_code=?, updated_at=CURRENT_TIMESTAMP
                    WHERE id=?""",
                (
                    effective_seller_mst,
                    external_id,
                    effective_number,
                    effective_tax_status,
                    effective_tax_code,
                    invoice_id,
                ),
            )
            log_event(db, "ISSUE_SYNCED", invoice_id, {
                "order_id": row["sales_order_id"],
                "environment": row["environment"] or env_mode,
                "seller_tax_code": effective_seller_mst,
                "invoice_series": row["invoice_series"] or invoice_series,
                "lookup_code": row["lookup_code"] or lookup_code,
                "invoice_number": effective_number,
                "tax_status": effective_tax_status,
                "tax_authority_code": effective_tax_code,
            })
        updated = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
    request_backup(reason="einvoice-issued" if became_issued else "einvoice-synced")
    return _record_summary(updated)


def _release(db, invoice_id: int, ref: str, action: str, details: dict) -> None:
    """Return a sent draft to the unsent state. The reference stays in the log."""
    updated = db.execute(
        """UPDATE electronic_invoices
              SET lookup_code=NULL, external_id=NULL, invoice_number=NULL, tax_status=NULL,
                  tax_authority_code=NULL, environment=NULL, seller_tax_code=NULL,
                  template_code=NULL, invoice_series=NULL, updated_at=CURRENT_TIMESTAMP
            WHERE id=? AND status='DRAFT' AND issued_at IS NULL AND lookup_code=?""",
        (invoice_id, ref),
    )
    if updated.rowcount != 1:
        raise HTTPException(409, "Hồ sơ vừa thay đổi. Hãy tải lại.")
    log_event(db, action, invoice_id, details)


@router.post("/records/{invoice_id}/issue")
def issue_record(invoice_id: int, confirm: IssueConfirmation):
    # Load configuration once and use this exact snapshot for the entire issuance flow.
    cfg = _require_ready()
    day = mb.today()
    _check_series_year(cfg, day)
    _check_confirmation_config(cfg, confirm)

    # Validate seller MST, confirmation total, record state, and snapshot before any network call.
    with connect() as db:
        _prepare_sale_for_issue(db, invoice_id, cfg, confirm)

    # Login and quota problems must surface before the record is claimed as sent.
    left = _with_token(
        cfg,
        lambda token: mb.remaining(
            token,
            base_url=cfg.api_url,
            template=cfg.template_code,
            series=cfg.invoice_series,
            year=day[:4],
        ),
    )
    if not left:
        raise HTTPException(
            409,
            f"Mắt Bão chưa cấp mẫu {cfg.template_code} / ký hiệu {cfg.invoice_series} cho năm {day[:4]} hoặc đã hết số.",
        )
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        if mb.today() != day:
            raise HTTPException(409, "Vừa sang ngày mới. Hãy bấm phát hành lại.")
        row, replacing_demo, reuse_ref, snapshot, sale = _prepare_sale_for_issue(db, invoice_id, cfg, confirm)
        buyer = snapshot.get("customer") if isinstance(snapshot, dict) else None
        if not isinstance(buyer, dict) or not str(buyer.get("name") or "").strip():
            buyer = dict(DEFAULT_WALKIN_BUYER)

        old_ref = row["lookup_code"]
        if reuse_ref:
            ref = reuse_ref
        else:
            ref = f"OC11{invoice_id:06d}{secrets.token_hex(5).upper()}"
            while old_ref and ref == old_ref:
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
        if replacing_demo:
            log_event(db, "DEMO_REPLACED", invoice_id, {
                "order_id": row["sales_order_id"],
                "environment": "DEMO",
                "seller_tax_code": _record_seller_tax_code(db, row),
                "status": row["status"],
                "template_code": row["template_code"],
                "invoice_series": row["invoice_series"],
                "invoice_number": row["invoice_number"],
                "lookup_code": row["lookup_code"],
                "reference_code": row["lookup_code"],
                "tax_authority_code": row["tax_authority_code"],
                "external_id": row["external_id"],
                "tax_status": row["tax_status"],
                "issued_at": row["issued_at"],
            })
            claimed = db.execute(
                """UPDATE electronic_invoices
                      SET status='DRAFT', provider='MATBAO', environment=?, seller_tax_code=?,
                          template_code=?, invoice_series=?, lookup_code=?, external_id=NULL,
                          invoice_number=NULL, tax_status=NULL, tax_authority_code=NULL,
                          issued_at=NULL, updated_at=CURRENT_TIMESTAMP
                    WHERE id=? AND environment='DEMO' AND status IN ('DRAFT', 'ISSUED')""",
                (cfg.mode, cfg.tax_code, cfg.template_code, cfg.invoice_series, ref, invoice_id),
            )
        else:
            claimed = db.execute(
                """UPDATE electronic_invoices
                      SET provider='MATBAO', environment=?, seller_tax_code=?, template_code=?,
                          invoice_series=?, lookup_code=?, updated_at=CURRENT_TIMESTAMP
                    WHERE id=? AND status='DRAFT' AND issued_at IS NULL AND lookup_code IS NULL""",
                (cfg.mode, cfg.tax_code, cfg.template_code, cfg.invoice_series, ref, invoice_id),
            )
        if claimed.rowcount != 1:
            raise HTTPException(409, "Hồ sơ vừa thay đổi. Hãy tải lại.")
        sent_details = {
            "order_id": row["sales_order_id"],
            "environment": cfg.mode,
            "template_code": cfg.template_code,
            "invoice_series": cfg.invoice_series,
            "lookup_code": ref,
            "seller_tax_code": cfg.tax_code,
        }
        if replacing_demo:
            sent_details["replaced_demo_ref"] = old_ref
        log_event(db, "ISSUE_SENT", invoice_id, sent_details)
    # A backup without the claim would let a restored draft be issued twice.
    request_backup(reason="einvoice-sent")

    try:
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
    except HTTPException as exc:
        # Only these two prove nothing was created. Any other failure keeps the claim.
        if isinstance(exc, mb.NotSent) or exc.status_code == 401:
            with connect() as db:
                db.execute("BEGIN IMMEDIATE")
                _release(db, invoice_id, ref, "ISSUE_NOT_SENT", {"lookup_code": ref, "reason": exc.detail})
            request_backup(reason="einvoice-not-sent")
        raise
    return _persist_result(
        invoice_id,
        result,
        env_mode=cfg.mode,
        template_code=cfg.template_code,
        invoice_series=cfg.invoice_series,
        lookup_code=ref,
        seller_tax_code=cfg.tax_code,
    )


def _refresh_record_with_cfg(invoice_id: int, cfg: MatBaoEnvConfig) -> tuple[dict, str, str | None]:
    with connect() as db:
        row = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Không tìm thấy hồ sơ HĐĐT.")
        if row["status"] == "CANCELLED":
            raise HTTPException(409, "Hồ sơ đã hủy.")
        ref = (row["lookup_code"] or "").strip()
        if not ref:
            raise HTTPException(409, "Hồ sơ chưa được gửi sang Mắt Bão.")
        _check_record_account(db, cfg, row)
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
        stored_env = row["environment"]

    try:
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
    except mb.NotFound as exc:
        exc.checked_ref = ref
        exc.checked_env = stored_env
        raise
    summary = _persist_result(
        invoice_id,
        result,
        env_mode=env_mode,
        template_code=template,
        invoice_series=series,
        lookup_code=ref,
        seller_tax_code=cfg.tax_code,
    )
    return summary, ref, stored_env


@router.post("/records/{invoice_id}/refresh")
def refresh_record(invoice_id: int):
    cfg = _require_ready()
    summary, _, _ = _refresh_record_with_cfg(invoice_id, cfg)
    return summary


@router.post("/records/{invoice_id}/reopen")
def reopen_record(invoice_id: int):
    """Make a sent draft issuable again, once Mắt Bão confirms that no valid invoice exists for it."""
    cfg = _require_ready()
    try:
        summary, checked_ref, checked_env = _refresh_record_with_cfg(invoice_id, cfg)
        reason = "TAX_REJECTED"
    except mb.NotFound as exc:
        summary = None
        checked_ref = getattr(exc, "checked_ref", None)
        checked_env = getattr(exc, "checked_env", None)
        reason = "NOT_FOUND"
    if summary and (summary["status"] != "DRAFT" or summary["tax_status"] != TAX_REJECTED):
        raise HTTPException(409, "Hóa đơn chưa bị từ chối cấp mã nên không thể lập lại.")

    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
        if not row or row["lookup_code"] != checked_ref or row["environment"] != checked_env:
            raise HTTPException(409, "Hồ sơ vừa thay đổi. Hãy tải lại.")
        _check_record_account(db, cfg, row)
        ref = row["lookup_code"]
        details = {
            "order_id": row["sales_order_id"], "reason": reason, "lookup_code": ref,
            "environment": row["environment"] or cfg.mode,
            "seller_tax_code": _record_seller_tax_code(db, row),
            "invoice_series": row["invoice_series"], "invoice_number": row["invoice_number"],
            "external_id": row["external_id"],
        }
        if reason == "NOT_FOUND":
            sent = db.execute(
                """SELECT details, created_at > datetime('now','-10 minutes') AS recent
                     FROM einvoice_logs
                    WHERE invoice_id=? AND action='ISSUE_SENT'
                      AND json_extract(details, '$.lookup_code')=?
                    ORDER BY id DESC LIMIT 1""",
                (invoice_id, ref),
            ).fetchone() or db.execute(
                """SELECT details, created_at > datetime('now','-10 minutes') AS recent
                     FROM einvoice_logs WHERE invoice_id=? AND action='ISSUE_SENT' ORDER BY id DESC LIMIT 1""",
                (invoice_id,),
            ).fetchone()
            seller = _record_seller_tax_code(db, row) or (
                json.loads(sent["details"]).get("seller_tax_code") if sent else None
            )
            if seller and seller != cfg.tax_code:
                raise HTTPException(409, f"Hồ sơ đã gửi bằng MST {seller}. Dùng lại cấu hình đó để đối soát.")
            if row["external_id"]:
                raise HTTPException(409, "Mắt Bão từng nhận hóa đơn này. Hãy kiểm tra trên cổng Mắt Bão.")
            if sent and sent["recent"]:
                raise HTTPException(409, "Vừa gửi chưa đủ 10 phút. Hãy chờ rồi thử lại.")
            details["reuse_ref"] = ref
        _release(db, invoice_id, ref, "REOPENED", details)
        audit_record(db, "EINVOICE_REOPENED", "EINVOICE", invoice_id, code=ref)
        updated = db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone()
    request_backup(reason="einvoice-reopened")
    return _record_summary(updated)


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
        _check_record_account(db, cfg, row)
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
