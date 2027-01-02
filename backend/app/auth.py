"""PIN accounts for the main Web/POS listener. Android has its own device credentials."""
import hashlib
import secrets
import sqlite3
from contextlib import closing
from time import time
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field, StringConstraints

from . import audit
from .api_access import is_cashier
from .backup import request_backup
from .database import connect
from .sync_service import local_only

router = APIRouter(prefix="/api/auth", tags=["auth"])
COOKIE = "oc11_session"
SESSION_SECONDS = 12 * 60 * 60
MAX_FAILURES = 5
COOLDOWN = 60

# Use the matched route template and HTTP method, never the UI's channel hint.
# New operations require a manager unless explicitly granted here.
_PUBLIC = {
    ("GET", "/api/health"), ("GET", "/api/runtime"),
    ("GET", "/api/auth/session"), ("POST", "/api/auth/setup"),
    ("POST", "/api/auth/login"), ("POST", "/api/auth/logout"),
}
_CASHIER = {
    ("GET", "/api/pos/areas"), ("GET", "/api/pos/tables"),
    ("GET", "/api/pos/menu"), ("GET", "/api/pos/payment-accounts"),
    ("GET", "/api/pos/customers"), ("POST", "/api/pos/customers"),
    ("GET", "/api/einvoice/availability"), ("GET", "/api/sales/surcharges"),
    ("GET", "/api/sales/table-moves"), ("GET", "/api/sales/table-splits"),
    ("GET", "/api/sales/orders"),
    ("POST", "/api/sales/orders"), ("GET", "/api/sales/orders/{order_id}"),
    ("PUT", "/api/sales/orders/{order_id}"),
    ("POST", "/api/sales/orders/{order_id}/move-table"),
    ("POST", "/api/sales/orders/{order_id}/split-table"),
    ("PATCH", "/api/sales/orders/{order_id}/discount"),
    ("POST", "/api/sales/orders/{order_id}/pay"),
    ("GET", "/api/sales/orders/{order_id}/receipt.png"),
    ("GET", "/api/pos/orders/{order_id}/kitchen-status"),
    ("POST", "/api/pos/orders/{order_id}/send-kitchen"),
    ("POST", "/api/pos/orders/{order_id}/payment-qr"),
    ("POST", "/api/pos/orders/{order_id}/print-payment-qr"),
    ("POST", "/api/pos/orders/{order_id}/print-estimate"),
    ("POST", "/api/pos/orders/{order_id}/print-receipt"),
    ("POST", "/api/backup/pos-reports"),
    ("GET", "/api/pos/attendance/day"),
    ("PUT", "/api/pos/attendance/day"),
    ("GET", "/api/pos/salary-advances/today"),
    ("POST", "/api/pos/salary-advances"),
    ("DELETE", "/api/pos/salary-advances/{transaction_id}"),
    ("GET", "/api/cloud-sync/status"),
    ("POST", "/api/cloud-sync/sync-now"),
}

Role = Literal["MANAGER", "CASHIER"]
Pin = Annotated[str, Field(strict=True, pattern=r"^[0-9]{6}$")]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]


class Login(BaseModel, extra="forbid"):
    pin: Pin


class Setup(Login):
    name: Name = "Quản lý"


class NewAccount(Login):
    name: Name
    role: Role


class ChangeAccount(BaseModel, extra="forbid"):
    role: Role | None = None
    active: bool | None = None
    pin: Pin | None = None


def _pin_hash(db, pin: str) -> bytes:
    # One random salt per installation allows indexed lookup without a username.
    salt = db.execute("SELECT value FROM app_meta WHERE key='pin_salt'").fetchone()[0]
    return hashlib.scrypt(pin.encode(), salt=bytes.fromhex(salt), n=2**15, r=8, p=1, maxmem=64 << 20)


def _token_hash(token: str) -> bytes:
    return hashlib.sha256(token.encode()).digest()


def clear_sessions():
    # A restart (including installing an old backup) must never revive a session.
    with closing(connect()) as db, db:
        db.execute("DELETE FROM login_sessions")


def _lookup(db, request: Request):
    row = db.execute("""
        SELECT a.id, a.name, a.role FROM login_sessions s
        JOIN login_accounts a ON a.id=s.account_id
        WHERE s.token_hash=? AND s.expires_at>? AND a.active=1
    """, (_token_hash(request.cookies.get(COOKIE, "")), int(time()))).fetchone()
    return dict(row) if row else None


def session_user(request: Request):
    if request.cookies.get(COOKIE):
        with closing(connect()) as db:
            return _lookup(db, request)
    return None


async def authorize(request: Request, user=Depends(session_user)):
    operation = (request.method, request.scope["route"].path)
    if operation in _PUBLIC:
        yield
        return
    if not user:
        raise HTTPException(401, "Vui lòng đăng nhập bằng mã PIN.", headers={"WWW-Authenticate": "OC11"})
    if user["role"] != "MANAGER" and operation not in _CASHIER:
        raise HTTPException(403, "Chức năng này chỉ dành cho quản lý.")
    actor = audit.actor.set(user["name"])
    cashier = is_cashier.set(user["role"] == "CASHIER")
    try:
        yield
    finally:
        is_cashier.reset(cashier)
        audit.actor.reset(actor)


def _end_session(db, request):
    db.execute("DELETE FROM login_sessions WHERE token_hash=? OR expires_at<=?",
               (_token_hash(request.cookies.get(COOKIE, "")), int(time())))


def _start_session(db, user, request, response):
    _end_session(db, request)
    token = secrets.token_urlsafe(32)
    db.execute("INSERT INTO login_sessions VALUES (?,?,?)",
               (_token_hash(token), user["id"], int(time()) + SESSION_SECONDS))
    response.set_cookie(COOKIE, token, path="/api", httponly=True, samesite="strict",
                        secure=request.url.scheme == "https")
    return {"user": dict(user), "setup_required": False}


@router.get("/session")
def session(request: Request, user=Depends(session_user)):
    empty = False
    if not user:
        with closing(connect()) as db:
            empty = not db.execute("SELECT 1 FROM login_accounts LIMIT 1").fetchone()
    return {"user": user, "setup_required": empty,
            "local": bool(request.client and request.client.host in ("127.0.0.1", "::1"))}


def _create(db, payload, role):
    if db.execute("SELECT 1 FROM login_accounts WHERE name=?", (payload.name,)).fetchone():
        raise HTTPException(409, "Tên tài khoản đã được sử dụng.")
    digest = _pin_hash(db, payload.pin)
    if db.execute("SELECT 1 FROM login_accounts WHERE pin_hash=?", (digest,)).fetchone():
        raise HTTPException(409, "Mã PIN đã được sử dụng. Hãy chọn mã khác.")
    result = db.execute("INSERT INTO login_accounts(name, role, pin_hash) VALUES (?,?,?)",
                        (payload.name, role, digest))
    audit.record(db, "USER_CREATE", "USER", result.lastrowid, name=payload.name, role=role)
    return {"id": result.lastrowid, "name": payload.name, "role": role}


@router.post("/setup", dependencies=[Depends(local_only)], status_code=201)
def setup(payload: Setup, request: Request, response: Response):
    with closing(connect()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT 1 FROM login_accounts LIMIT 1").fetchone():
            raise HTTPException(409, "Đã có tài khoản quản lý. Hãy tải lại trang để đăng nhập.")
        user = _create(db, payload, "MANAGER")
        result = _start_session(db, user, request, response)
    request_backup(reason="account-created")
    return {**result, "local": True}


@router.post("/login")
def login(payload: Login, request: Request, response: Response):
    host = request.client.host if request.client else "unknown"
    with closing(connect()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        now = int(time())
        db.execute("DELETE FROM login_failures WHERE expires_at<=?", (now,))
        failure = db.execute("SELECT * FROM login_failures WHERE host=?", (host,)).fetchone()
        if failure and failure["attempts"] >= MAX_FAILURES:
            seconds = failure["expires_at"] - now
            raise HTTPException(429, f"Nhập sai nhiều lần. Thử lại sau {seconds} giây.",
                                headers={"Retry-After": str(seconds)})
        user = db.execute("SELECT id, name, role FROM login_accounts WHERE pin_hash=? AND active=1",
                          (_pin_hash(db, payload.pin),)).fetchone()
        if user:
            db.execute("DELETE FROM login_failures WHERE host=?", (host,))
            result = _start_session(db, user, request, response)
            return {**result, "local": host in ("127.0.0.1", "::1")}
        attempts = failure["attempts"] + 1 if failure else 1
        db.execute("INSERT OR REPLACE INTO login_failures VALUES (?,?,?)", (host, attempts, now + COOLDOWN))
    # Commit the failure count before returning an error.
    if attempts >= MAX_FAILURES:
        raise HTTPException(429, f"Nhập sai nhiều lần. Thử lại sau {COOLDOWN} giây.",
                            headers={"Retry-After": str(COOLDOWN)})
    raise HTTPException(401, "Mã PIN không đúng hoặc tài khoản đã bị khóa.")


@router.post("/logout")
def logout(request: Request, response: Response):
    with closing(connect()) as db, db:
        _end_session(db, request)
    response.delete_cookie(COOKIE, path="/api")
    return {"ok": True}


accounts = APIRouter(prefix="/accounts", dependencies=[Depends(local_only)])


@accounts.get("")
def list_accounts():
    with closing(connect()) as db:
        return [dict(row, active=bool(row["active"])) for row in db.execute(
            "SELECT id, name, role, active FROM login_accounts ORDER BY id")]


def _require_manager(db, request):
    # Check again inside the write transaction in case another manager just revoked us.
    user = _lookup(db, request)
    if not user or user["role"] != "MANAGER":
        raise HTTPException(401, "Vui lòng đăng nhập lại.", headers={"WWW-Authenticate": "OC11"})
    return user


@accounts.post("", status_code=201)
def create_account(payload: NewAccount, request: Request):
    with closing(connect()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        _require_manager(db, request)
        user = _create(db, payload, payload.role)
    request_backup(reason="account-created")
    return {**user, "active": True}


@accounts.patch("/{account_id}")
def update_account(account_id: int, payload: ChangeAccount, request: Request):
    with closing(connect()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        manager = _require_manager(db, request)
        row = db.execute("SELECT * FROM login_accounts WHERE id=?", (account_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Không tìm thấy tài khoản.")
        role = payload.role or row["role"]
        active = bool(row["active"]) if payload.active is None else payload.active
        if manager["id"] == account_id and (not active or role != "MANAGER"):
            raise HTTPException(409, "Không thể tự khóa hoặc hạ quyền tài khoản đang đăng nhập.")
        digest = row["pin_hash"]
        if payload.pin is not None:
            digest = _pin_hash(db, payload.pin)
            if db.execute("SELECT 1 FROM login_accounts WHERE pin_hash=?", (digest,)).fetchone():
                raise HTTPException(409, "Mã PIN đã được sử dụng. Hãy chọn mã khác.")
        if digest == row["pin_hash"] and role == row["role"] and active == row["active"]:
            raise HTTPException(422, "Chưa có thay đổi.")
        db.execute("UPDATE login_accounts SET role=?, active=?, pin_hash=? WHERE id=?",
                   (role, active, digest, account_id))
        db.execute("DELETE FROM login_sessions WHERE account_id=?", (account_id,))
        audit.record(db, "USER_CHANGE", "USER", account_id, name=row["name"], role=role,
                     active=active, pin_changed=payload.pin is not None)
    request_backup(reason="account-updated")
    return {"id": account_id, "name": row["name"], "role": role, "active": active}


router.include_router(accounts)
