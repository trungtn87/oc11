"""Cashier-only SePay exercises. Persist test progress, never credentials."""
import json
import secrets
import threading
import time
from dataclasses import dataclass
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from .database import connect
from .sepay_client import Sandbox, checked_code, now, sample, series_type
from .sepay_demo import Demo
from .sepay_orders import OrderChoice, available_orders, order_payload


def local(request: Request, response: Response):
    # The parent router already checks the TCP peer and X-OC11-Local.
    if request.url.hostname not in ("localhost", "127.0.0.1", "::1"):
        raise HTTPException(403, "Chỉ thử trên máy thu ngân.")
    if request.headers.getlist("origin") not in ([], [str(request.base_url).rstrip("/")]):
        raise HTTPException(403, "Hãy mở từ Web quản lý trên máy thu ngân.")
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(prefix="/sepay-test", dependencies=[Depends(local)])


@dataclass
class Session:
    api: Sandbox | Demo
    accounts: dict
    expires: float


_sessions = {}
_lock = threading.Lock()


def current(request: Request):
    with _lock:
        session = _sessions.get(request.headers.get("x-oc11-sepay"))
        if session and session.expires > time.monotonic():
            return session
    raise HTTPException(401, "Phiên thử đã hết hạn. Kết nối lại để mở lịch sử.")


async def login_input(request: Request):
    # Avoid FastAPI's validation response reflecting credential fields.
    try:
        data = await request.json()
    except (ValueError, RecursionError):
        data = None
    if data == {"mode": "DEMO"}:
        return None
    if (not isinstance(data, dict) or set(data) != {"mode", "client_id", "client_secret"}
            or data["mode"] != "SANDBOX" or not all(
                isinstance(s, str) and 0 < len(s.strip()) <= 2048 for s in data.values())):
        raise HTTPException(422, "Cần Client ID và Client Secret của eInvoice sandbox.")
    return data["client_id"].strip(), data["client_secret"].strip()


@router.post("/login")
def login(credentials=Depends(login_input)):
    api = Sandbox(*credentials) if credentials else Demo()
    accounts = api.accounts()
    if not accounts:
        raise HTTPException(409, "Chưa có nhà cung cấp hoạt động. Nhờ SePay bật eInvoice sandbox và mẫu MTT.")
    try:
        quota = api.quota()
    except HTTPException:
        quota = None  # Advisory, a usage outage should not block reconciliation.
    key = secrets.token_urlsafe(32)
    with _lock:
        for old in list(_sessions):
            if _sessions[old].expires <= time.monotonic():
                del _sessions[old]
        if len(_sessions) >= 32:
            del _sessions[next(iter(_sessions))]
        _sessions[key] = Session(api, accounts, time.monotonic() + 1800)
    return {"key": key, "mode": api.mode, "accounts": accounts, "quota": quota}


@router.post("/logout")
def logout(request: Request):
    with _lock:
        _sessions.pop(request.headers.get("x-oc11-sepay"), None)
    return {"closed": True}


def check_account(session, account):
    if account not in session.accounts:
        raise HTTPException(404, "Tài khoản không thuộc phiên thử.")


@router.get("/accounts/{account}")
def details(account: str, orders: bool = False, session=Depends(current)):
    check_account(session, account)
    if orders and session.api.mode != "SANDBOX":
        raise HTTPException(403, "Chỉ thử đơn bán qua tài khoản sandbox.")
    templates = [{"template": code, "series": series, "kind": series_type(series) if code in ("1", "2") else None}
                 for code, series in session.api.templates(account)]
    with connect() as db:
        history = db.execute(
            """SELECT id,reference_code,phase,order_code FROM sepay_test_runs
               WHERE mode=? AND account=? AND (sales_order_id IS NOT NULL)=?
               ORDER BY updated_at DESC,id DESC LIMIT 30""", (session.api.mode, account, orders))
        return {"templates": templates, "history": [dict(row) for row in history],
                "orders": available_orders(db, account) if orders else []}


class Preview(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    account: str
    template: Literal["1", "2"]
    series: str = Field(max_length=6)
    kind: Literal["MTT", "STANDARD"]


class OrderPreview(Preview, OrderChoice):
    pass


class Confirm(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    reference_code: str
    confirm_order_id: int | None = None
    version: int = Field(ge=1)


def load(db, session, run_id):
    row = db.execute("SELECT * FROM sepay_test_runs WHERE id=? AND mode=?",
                     (run_id, session.api.mode)).fetchone()
    if not row:
        raise HTTPException(404, "Không tìm thấy lượt thử.")
    check_account(session, row["account"])
    return {**dict(row), "payload": json.loads(row["payload"])}


def validate_template(body, session):
    check_account(session, body.account)
    if series_type(body.series) != body.kind or (body.template, body.series) not in session.api.templates(body.account):
        raise HTTPException(422, "Cần đúng mẫu, loại và ký hiệu đã cấp trong năm hiện tại.")


@router.post("/order-runs")
def preview_sale(body: OrderPreview, session=Depends(current)):
    if session.api.mode != "SANDBOX":
        raise HTTPException(403, "Đơn bán chỉ dùng với SePay sandbox.")
    validate_template(body, session)
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        previous = db.execute(
            "SELECT id,phase,account FROM sepay_test_runs WHERE mode='SANDBOX' AND sales_order_id=?",
            (body.order_id,)).fetchone()
        if previous and previous["phase"] != "READY":
            if previous["account"] != body.account:
                raise HTTPException(409, "Đơn đã gửi thử trên tài khoản khác. Hãy đối soát tại đó.")
            return load(db, session, previous["id"])
        ref = str(uuid4())
        payload, code, received = order_payload(db, body, body.account, body.template, body.series, ref)
        values = (body.account, ref, json.dumps(payload, ensure_ascii=False), body.order_version,
                  code, body.vat_rate, received, body.order_id)
        if previous:
            # Only an unsent local preview may be replaced. Invalidate confirmations in other tabs.
            db.execute("""UPDATE sepay_test_runs SET account=?,reference_code=?,payload=?,order_version=?,
                          order_code=?,vat_rate=?,received=?,version=version+1,updated_at=CURRENT_TIMESTAMP
                          WHERE sales_order_id=? AND mode='SANDBOX' AND phase='READY'""", values)
            return load(db, session, previous["id"])
        result = db.execute("""INSERT INTO sepay_test_runs(mode,account,reference_code,payload,
                            order_version,order_code,vat_rate,received,sales_order_id)
                            VALUES('SANDBOX',?,?,?,?,?,?,?,?)""", values)
        return load(db, session, result.lastrowid)


@router.post("/runs")
def preview(body: Preview, session=Depends(current)):
    validate_template(body, session)
    ref = str(uuid4())
    payload = sample(body.account, body.template, body.series, ref)
    with connect() as db:
        result = db.execute(
            "INSERT INTO sepay_test_runs(mode,account,reference_code,payload) VALUES(?,?,?,?)",
            (session.api.mode, body.account, ref, json.dumps(payload, ensure_ascii=False)))
        return load(db, session, result.lastrowid)


@router.get("/runs/{run_id}")
def detail(run_id: int, session=Depends(current)):
    with connect() as db:
        return load(db, session, run_id)


def update(session, run, phase, notice=None, *, tracking=None, number=None):
    with connect() as db:
        db.execute(
            """UPDATE sepay_test_runs SET version=version+1, phase=?, notice=?, updated_at=CURRENT_TIMESTAMP,
               create_tracking=COALESCE(?,create_tracking), issue_tracking=COALESCE(?,issue_tracking),
               invoice_number=COALESCE(?,invoice_number) WHERE id=? AND version=? AND reference_code=?""",
            (phase, notice, tracking if phase == "CREATING" else None, tracking if phase == "ISSUING" else None,
             number, run["id"], run["version"], run["reference_code"]))
        return load(db, session, run["id"])


@router.post("/runs/{run_id}/submit/{action}")
def submit(run_id: int, action: Literal["create", "issue"], body: Confirm, session=Depends(current)):
    creating = action == "create"
    # Claim and commit BEFORE the network call. After a crash only GETs may resume this step.
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        run = load(db, session, run_id)
        if (run["sales_order_id"] != body.confirm_order_id or run["version"] != body.version or run["reference_code"] != body.reference_code
                or run["phase"] != ("READY" if creating else "DRAFT")):
            raise HTTPException(409, "Lượt thử đã thay đổi. Tải lại và đối soát trước khi tiếp tục.")
        p = run["payload"]
        if run["sales_order_id"] is not None:
            choice = OrderChoice(order_id=run["sales_order_id"], order_version=run["order_version"],
                                 vat_rate=run["vat_rate"])
            expected, code, received = order_payload(db, choice, run["account"], p["template_code"],
                                                     p["invoice_series"], run["reference_code"])
            if code != run["order_code"] or received != run["received"]:
                raise HTTPException(409, "Đơn đã thay đổi. Dừng gửi thử.")
        else:
            expected = sample(run["account"], p["template_code"], p["invoice_series"], run["reference_code"])
        if (p != {**expected, "issued_date": p["issued_date"]} or p["is_draft"] is not True
                or not series_type(p["invoice_series"]) or not p["issued_date"].startswith(now().date().isoformat())):
            raise HTTPException(409, "Mẫu đã thay đổi hoặc qua ngày. Kiểm tra lại trên sandbox.")
        unknown = "CREATE_UNKNOWN" if creating else "ISSUE_UNKNOWN"
        db.execute("UPDATE sepay_test_runs SET phase=?,version=version+1,notice=NULL WHERE id=?", (unknown, run_id))
        run = load(db, session, run_id)
    try:
        tracking = session.api.submit(action, p)
    except HTTPException as exc:
        return update(session, run, unknown, exc.detail)
    return update(session, run, "CREATING" if creating else "ISSUING", tracking=tracking)


@router.post("/runs/{run_id}/refresh")
def refresh(run_id: int, session=Depends(current)):
    run = detail(run_id, session)
    if run["phase"] not in ("CREATE_UNKNOWN", "ISSUE_UNKNOWN", "CREATING", "ISSUING"):
        return run
    creating = run["phase"].startswith("CREAT")
    action = "create" if creating else "issue"
    tracking = run[action + "_tracking"]
    ref = run["reference_code"]
    data = session.api.status(action, tracking, ref)
    status = data.get("status")
    if data.get("reference_code", ref) != ref:
        return update(session, run, "REVIEW", "Mã tham chiếu trả về không khớp.")
    if status == "Pending":
        return run
    if status == "Failed":
        return update(session, run, "REVIEW", "SePay báo lỗi. Đối soát trên cổng sandbox, không gửi lại.")
    invoice = data.get("invoice")
    if status != "Success" or not isinstance(invoice, dict):
        raise HTTPException(502, "Chưa xác định được kết quả. Chỉ tra lại trạng thái.")
    total = run["payload"]["total_amount"]
    if invoice.get("reference_code") != ref or invoice.get("total_amount") not in (total, str(total)):
        return update(session, run, "REVIEW", "Sai mã tham chiếu hoặc tổng tiền. Dừng xử lý.")
    if invoice.get("status") == "draft":
        # A draft still visible after a lost issue response is not permission to issue twice.
        return update(session, run, "DRAFT") if creating else run
    if invoice.get("status") == "issued" and invoice.get("invoice_number") not in (None, "", 0, "0"):
        number = checked_code(str(invoice["invoice_number"]))
        return update(session, run, "ISSUED", number=number)
    return update(session, run, "REVIEW", "Trạng thái hóa đơn không khớp. Kiểm tra với SePay.")


@router.get("/runs/{run_id}/files/{kind}")
def download(run_id: int, kind: Literal["pdf", "xml"], session=Depends(current)):
    run = detail(run_id, session)
    if run["phase"] != "ISSUED":
        raise HTTPException(409, "Chỉ tải được sau khi phát hành thử thành công.")
    tracking = run["issue_tracking"] or run["reference_code"]
    content = session.api.download(tracking, kind, run["payload"])
    name = f"OC11-{run['mode']}-{run_id}.{kind}"
    return Response(content, media_type=f"application/{kind}", headers={
        "Content-Disposition": f'attachment; filename="{name}"',
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})
