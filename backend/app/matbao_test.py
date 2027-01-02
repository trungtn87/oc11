"""Manager-only sandbox exercise. Only the reviewed lines and test metadata are persisted."""
import hashlib
import json
import re
import secrets
import threading
import time
from dataclasses import dataclass
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, StrictInt

from . import matbao_client as mb
from .audit import record as audit_record
from .backup import request_backup
from .business_time import vietnam_now
from .database import connect
from .einvoice_policy import log_event
from .sandbox_orders import OrderSelection, paid_sale

router = APIRouter(prefix="/matbao-test")


@dataclass(frozen=True)
class Session:
    account: str
    token: str
    expires: float
    orders: bool


_sessions: dict[str, Session] = {}
_lock = threading.Lock()


def current(request: Request):
    with _lock:
        session = _sessions.get(request.headers.get("x-oc11-matbao"))
        if session and session.expires > time.monotonic():
            return session
    raise HTTPException(401, "Kết nối lại Mắt Bão DEMO để mở lịch sử.")


async def login_input(request: Request):
    # Do not echo login fields in validation errors.
    try:
        creds = await request.json()
    except (ValueError, RecursionError):
        creds = None
    if (not isinstance(creds, dict) or set(creds) != {"MST", "TDNhap", "MKhau"}
            or not all(isinstance(s, str) and s.strip() and len(s) <= 256 for s in creds.values())):
        raise HTTPException(422, "Cần MST, tên đăng nhập và mật khẩu API DEMO.")
    return creds


@router.post("/login")
def login(orders: bool = False, creds=Depends(login_input)):
    account = hashlib.sha256((creds["MST"] + "\n" + creds["TDNhap"]).encode()).hexdigest()
    token = mb.login(creds)
    valid_year = mb.today().startswith("2026-")
    remaining = mb.remaining(token) if valid_year else 0
    key = secrets.token_urlsafe(32)
    with _lock:
        now = time.monotonic()
        for old in list(_sessions):
            if _sessions[old].expires <= now:
                del _sessions[old]
        if len(_sessions) >= 32:
            del _sessions[next(iter(_sessions))]
        _sessions[key] = Session(account, token, now + 1800, orders)
    with connect() as db:
        history = db.execute("""SELECT ref, day, phase, number, sales_order_id, order_code
                                FROM matbao_demo_runs WHERE account=? AND (sales_order_id IS NOT NULL)=?
                                ORDER BY id DESC LIMIT 30""", (account, orders)).fetchall()
        return {"key": key, "remaining": remaining, "history": [dict(row) for row in history],
                "valid_year": valid_year,
                "orders": sale_choices(db, account) if orders else []}


@router.post("/logout")
def logout(request: Request):
    with _lock:
        _sessions.pop(request.headers.get("x-oc11-matbao"), None)
    return {"closed": True}


def load(db, session, ref):
    row = db.execute("SELECT * FROM matbao_demo_runs WHERE ref=? AND account=?",
                     (ref, session.account)).fetchone()
    if not row or (row["sales_order_id"] is not None) != session.orders:
        raise HTTPException(404, "Không tìm thấy lượt thử trong tài khoản này.")
    return row


def view(row):
    result = {k: row[k] for k in ("ref", "day", "phase", "number", "tax_status", "tax_code")}
    if row["sales_order_id"] is not None:
        result.update(sales_order_id=row["sales_order_id"], order_code=row["order_code"],
                      received=row["received"], payload=json.loads(row["payload"]))
    else:
        result["payload"] = mb.sample(row["ref"], row["day"])
    return result


def check_template(session, day):
    if not day.startswith("2026-") or day != mb.today():
        raise HTTPException(
            409,
            "Mẫu 2C26MTT chỉ dùng trong năm 2026. Để phát hành thử năm hiện tại, "
            "hãy cấu hình chế độ DEMO trong Cài đặt → Kết nối HĐĐT (einvoice.env).",
        )
    if not mb.remaining(session.token):
        raise HTTPException(409, "DEMO chưa cấp mẫu 2 / C26MTT hoặc đã hết số.")


def sale_choices(db, account):
    rows = db.execute("""
        SELECT so.id,so.order_code,so.version,so.paid_at,so.total_amount,so.actual_received_amount,
               f.type AS payment_method,r.ref,r.phase
          FROM sales_orders so JOIN fund_accounts f ON so.fund_account_id=f.id
          LEFT JOIN matbao_demo_runs r ON r.sales_order_id=so.id AND r.account=?
         WHERE so.status='PAID' AND so.settlement_status='PAID' AND so.total_amount>0
           AND so.paid_at IS NOT NULL AND f.type IN ('CASH','BANK')
         ORDER BY so.paid_at DESC,so.id DESC LIMIT 500
    """, (account,))
    return [dict(r) for r in rows]


@router.get("/orders")
def orders(session=Depends(current)):
    if not session.orders:
        raise HTTPException(403, "Mở thử từ đơn bán trong mục Hóa đơn điện tử.")
    with connect() as db:
        return sale_choices(db, session.account)


@router.post("/order-runs")
def preview_sale(body: OrderSelection, session=Depends(current)):
    if not session.orders:
        raise HTTPException(403, "Cần phiên thử từ đơn bán.")
    day = mb.today()
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        previous = db.execute("SELECT * FROM matbao_demo_runs WHERE sales_order_id=?", (body.order_id,)).fetchone()
        if previous and previous["phase"] != "READY":
            if previous["account"] != session.account:
                raise HTTPException(409, "Đơn đã gửi thử trên tài khoản khác. Hãy tra lại tại đó.")
            return view(previous)
        if not day.startswith("2026-"):
            raise HTTPException(
                409,
                "Mẫu 2C26MTT chỉ dùng trong năm 2026. Để phát hành thử năm hiện tại, "
                "hãy cấu hình chế độ DEMO trong Cài đặt → Kết nối HĐĐT (einvoice.env).",
            )
        sale = paid_sale(db, body)
        ref = "OC11" + secrets.token_hex(8).upper()
        payload = mb.payload(ref, day, sale.payment, sale.lines, sale.discount, sale.discount_reason)
        # Rotate the reference on a new local preview. Other tabs cannot send an old confirmation.
        db.execute("""INSERT INTO matbao_demo_runs(account,ref,day,phase,sales_order_id,order_version,
                        order_code,received,payload) VALUES(?,?,?,'READY',?,?,?,?,?)
                      ON CONFLICT(sales_order_id) WHERE sales_order_id IS NOT NULL DO UPDATE SET
                        account=excluded.account, ref=excluded.ref, day=excluded.day,
                        order_version=excluded.order_version, order_code=excluded.order_code,
                        received=excluded.received, payload=excluded.payload
                      WHERE matbao_demo_runs.phase='READY'""",
                   (session.account, ref, day, body.order_id, body.order_version, sale.code, sale.received,
                    json.dumps(payload, ensure_ascii=False)))
        return view(load(db, session, ref))


@router.post("/runs")
def preview(session=Depends(current)):
    if session.orders:
        raise HTTPException(403, "Hãy chọn đơn bán để xem trước.")
    day = mb.today()
    check_template(session, day)
    ref = "OC11" + secrets.token_hex(8).upper()
    with connect() as db:
        db.execute("INSERT INTO matbao_demo_runs(account,ref,day,phase) VALUES(?,?,?,'READY')",
                   (session.account, ref, day))
        return view(load(db, session, ref))


@router.get("/runs/{ref}")
def read(ref: str, session=Depends(current)):
    with connect() as db:
        return view(load(db, session, ref))


def sync_issued_invoice(db, row, number, invoice_id, tax_status, tax_code) -> bool:
    if row["sales_order_id"] is None or not number or tax_status != 4:
        return False
    draft = db.execute(
        """SELECT id FROM electronic_invoices
            WHERE sales_order_id=? AND status='DRAFT' AND issued_at IS NULL
              AND COALESCE(lookup_code,'')=''
            ORDER BY id DESC LIMIT 1""",
        (row["sales_order_id"],),
    ).fetchone()
    if not draft:
        return False
    updated = db.execute(
        """UPDATE electronic_invoices
              SET status='ISSUED', provider='MATBAO', environment='DEMO',
                  template_code='2', invoice_series=?, invoice_number=?,
                  external_id=?, lookup_code=?, tax_authority_code=?,
                  tax_status=4, issued_at=?, updated_at=CURRENT_TIMESTAMP
            WHERE id=? AND status='DRAFT' AND issued_at IS NULL
              AND COALESCE(lookup_code,'')=''""",
        (
            mb.SERIES, str(number), invoice_id, row["ref"], tax_code,
            vietnam_now(), draft["id"],
        ),
    )
    if updated.rowcount != 1:
        return False
    log_event(db, "ISSUED", draft["id"], {
        "order_id": row["sales_order_id"], "environment": "DEMO",
        "invoice_series": mb.SERIES, "invoice_number": str(number),
        "tax_authority_code": tax_code, "lookup_code": row["ref"],
    })
    audit_record(
        db, "EINVOICE_ISSUED", "EINVOICE", draft["id"],
        code=f"{mb.SERIES}-{number}", environment="DEMO",
    )
    return True


def record(session, ref, result):
    status, code = result.get("maTThaiHDon"), result.get("mccqt") or None
    if status is not None and (type(status) is not int or status not in range(1, 10)):
        raise mb.invalid()
    if code is not None and (not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9-]{1,100}", code)):
        raise mb.invalid()
    number = result["shDon"] or None
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = load(db, session, ref)
        if (row["invoice_id"] not in (None, result["maSoHDon"]) or row["number"] not in (None, number)
                or (code and row["tax_code"] not in (None, code))):
            raise mb.invalid()
        db.execute("""UPDATE matbao_demo_runs SET phase=?, invoice_id=?, number=?,
                      tax_status=coalesce(?,tax_status), tax_code=coalesce(?,tax_code) WHERE id=?""",
                   ("NUMBERED" if number else "DRAFT", result["maSoHDon"], number, status, code, row["id"]))
        updated_row = load(db, session, ref)
        synced = sync_issued_invoice(
            db, updated_row, number, result["maSoHDon"],
            updated_row["tax_status"], updated_row["tax_code"],
        )
        output = view(updated_row)
    if synced:
        request_backup(reason="einvoice-issued")
    return output


class Confirmation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    confirm: Literal["2C26MTT"]
    confirm_order_id: StrictInt | None = None


@router.post("/runs/{ref}/issue")
def issue(ref: str, body: Confirmation, session=Depends(current)):
    with connect() as db:
        row = load(db, session, ref)
        if row["sales_order_id"] != body.confirm_order_id:
            raise HTTPException(409, "Xác nhận không khớp đơn đã xem trước.")
        if row["phase"] != "READY":
            raise HTTPException(409, "Đã gửi lượt này. Hãy tra trạng thái, không phát hành lại.")
    check_template(session, row["day"])
    # Re-read after the network check and commit the claim before sending anything.
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = load(db, session, ref)
        if row["phase"] != "READY" or row["day"] != mb.today():
            raise HTTPException(409, "Lượt thử đã gửi hoặc qua ngày. Kiểm tra lại lịch sử.")
        if session.orders:
            selection = OrderSelection(order_id=row["sales_order_id"], order_version=row["order_version"])
            sale = paid_sale(db, selection)
            payload = mb.payload(ref, row["day"], sale.payment, sale.lines, sale.discount, sale.discount_reason)
            if (sale.code != row["order_code"] or sale.received != row["received"]
                    or payload != json.loads(row["payload"])):
                raise HTTPException(409, "Đơn đã thay đổi. Xem trước lại trước khi gửi.")
        else:
            payload = mb.sample(ref, row["day"])
        db.execute("UPDATE matbao_demo_runs SET phase='UNKNOWN' WHERE id=?", (row["id"],))
    return record(session, ref, mb.issue(session.token, payload))


@router.post("/runs/{ref}/refresh")
def refresh(ref: str, session=Depends(current)):
    with connect() as db:
        row = load(db, session, ref)
    if row["phase"] == "READY":
        raise HTTPException(409, "Lượt này chưa gửi.")
    return record(session, ref, mb.detail(session.token, ref, view(row)["payload"]["TgTTTBSo"]))


@router.get("/runs/{ref}/files/{kind}")
def download(ref: str, kind: Literal["xml", "pdf"], session=Depends(current)):
    with connect() as db:
        row = load(db, session, ref)
    if not row["number"]:
        raise HTTPException(409, "Chưa có số hóa đơn thử.")
    files = mb.download(session.token, ref, row["invoice_id"], row["number"],
                        view(row)["payload"], from_order=session.orders)
    return Response(files[kind], media_type=f"application/{kind}", headers={
        "Content-Disposition": f'attachment; filename="OC11-DEMO-2C26MTT-{row["number"]}.{kind}"',
        "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
    })
