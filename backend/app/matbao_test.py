"""Manager-only sandbox exercise. No sales input, credentials or tokens stored on disk."""
import hashlib
import re
import secrets
import threading
import time
from dataclasses import dataclass
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict

from . import matbao_client as mb
from .database import connect

router = APIRouter(prefix="/matbao-test")


@dataclass(frozen=True)
class Session:
    account: str
    token: str
    expires: float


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
def login(creds=Depends(login_input)):
    account = hashlib.sha256((creds["MST"] + "\n" + creds["TDNhap"]).encode()).hexdigest()
    token = mb.login(creds)
    remaining = mb.remaining(token)
    key = secrets.token_urlsafe(32)
    with _lock:
        now = time.monotonic()
        for old in list(_sessions):
            if _sessions[old].expires <= now:
                del _sessions[old]
        if len(_sessions) >= 32:
            del _sessions[next(iter(_sessions))]
        _sessions[key] = Session(account, token, now + 1800)
    with connect() as db:
        history = db.execute("""SELECT ref, day, phase, number FROM matbao_demo_runs
                                WHERE account=? ORDER BY id DESC LIMIT 30""", (account,)).fetchall()
    return {"key": key, "remaining": remaining, "history": [dict(row) for row in history],
            "valid_year": mb.today().startswith("2026-")}


@router.post("/logout")
def logout(request: Request):
    with _lock:
        _sessions.pop(request.headers.get("x-oc11-matbao"), None)
    return {"closed": True}


def load(db, session, ref):
    row = db.execute("SELECT * FROM matbao_demo_runs WHERE ref=? AND account=?",
                     (ref, session.account)).fetchone()
    if not row:
        raise HTTPException(404, "Không tìm thấy lượt thử trong tài khoản này.")
    return row


def view(row):
    result = {k: row[k] for k in ("ref", "day", "phase", "number", "tax_status", "tax_code")}
    result["payload"] = mb.sample(row["ref"], row["day"])
    return result


def check_template(session, day):
    if not day.startswith("2026-") or day != mb.today():
        raise HTTPException(409, "Ngày lập không còn phù hợp với lượt thử 2C26MTT.")
    if not mb.remaining(session.token):
        raise HTTPException(409, "DEMO chưa cấp mẫu 2 / C26MTT hoặc đã hết số.")


@router.post("/runs")
def preview(session=Depends(current)):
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
        return view(load(db, session, ref))


class Confirmation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    confirm: Literal["2C26MTT"]


@router.post("/runs/{ref}/issue")
def issue(ref: str, body: Confirmation, session=Depends(current)):
    with connect() as db:
        row = load(db, session, ref)
    check_template(session, row["day"])
    # Commit before external I/O. After a timeout or crash only lookup is allowed.
    with connect() as db:
        claimed = db.execute("""UPDATE matbao_demo_runs SET phase='UNKNOWN'
                                WHERE ref=? AND account=? AND phase='READY'""", (ref, session.account))
        if claimed.rowcount != 1:
            raise HTTPException(409, "Đã gửi lượt này. Hãy tra trạng thái, không phát hành lại.")
    return record(session, ref, mb.issue(session.token, mb.sample(ref, row["day"])))


@router.post("/runs/{ref}/refresh")
def refresh(ref: str, session=Depends(current)):
    with connect() as db:
        row = load(db, session, ref)
    if row["phase"] == "READY":
        raise HTTPException(409, "Lượt này chưa gửi.")
    return record(session, ref, mb.detail(session.token, ref))


@router.get("/runs/{ref}/files/{kind}")
def download(ref: str, kind: Literal["xml", "pdf"], session=Depends(current)):
    with connect() as db:
        row = load(db, session, ref)
    if not row["number"]:
        raise HTTPException(409, "Chưa có số hóa đơn thử.")
    files = mb.download(session.token, ref, row["invoice_id"], row["number"])
    return Response(files[kind], media_type=f"application/{kind}", headers={
        "Content-Disposition": f'attachment; filename="OC11-DEMO-2C26MTT-{row["number"]}.{kind}"',
        "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
    })
