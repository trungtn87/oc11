"""Local Manager routes for offline eHoaDon Online rehearsals only."""

import json
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, UUID4

from . import ehoadon_mock as mock
from .database import connect
from .einvoice_policy import log_event


def same_origin(request: Request, response: Response):
    # Also inherits the local_only dependency on the einvoice admin router.
    if request.headers.get("origin", str(request.base_url).rstrip("/")) != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "Chỉ dùng tại Web quản lý trên máy thu ngân.")
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(dependencies=[Depends(same_origin)])


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Check(Input):
    scenario: Literal["OK", "AUTH_ERROR", "INVALID_SERIAL", "CREATE_TIMEOUT", "SEND_TIMEOUT", "TAX_REJECTED"]


class Create(Input):
    revision: int = Field(ge=1)
    guid: UUID4 = Field(strict=False)
    serial: str = Field(max_length=40)
    buyer: Literal["PERSON", "ORGANIZATION"]


class Action(Input):
    version: int = Field(ge=1)


class Send(Action):
    confirm_id: str = Field(min_length=1, max_length=50)


def mock_profile(db):
    profile = db.execute(
        "SELECT id,revision FROM einvoice_connections WHERE adapter_code=? "
        "AND environment='SANDBOX' AND invoice_type='CASH_REGISTER' AND company_tax_code=?",
        (mock.ADAPTER, mock.SELLER),
    ).fetchone()
    if not profile:
        raise HTTPException(409, "Không tìm thấy kết nối mô phỏng hợp lệ.")
    return profile


def get_run(db, run_id: int):
    row = db.execute(
        """SELECT d.* FROM einvoice_dispatches d JOIN einvoice_connections c ON c.id=d.connection_id
           WHERE d.id=? AND d.environment='SANDBOX' AND c.environment=d.environment
             AND c.revision=d.connection_revision AND c.invoice_type='CASH_REGISTER'
             AND c.adapter_code=? AND c.company_tax_code=?""", (run_id, mock.ADAPTER, mock.SELLER)
    ).fetchone()
    if row is None:
        raise HTTPException(404, "Không tìm thấy lượt thử hoặc cấu hình đã thay đổi.")
    return row


def result(row):
    data = dict(row)
    data["payload"] = json.loads(row["payload"]) if row["payload"] else None
    data["series"] = list(mock.SERIES)
    data["certificate"] = mock.CERTIFICATE
    return data


def event(db, run_id, phase):
    log_event(db, "MOCK_" + phase, details={"dispatch_id": run_id})


@router.post("/sandbox/check")
def check(payload: Check):
    try:
        mock.check_account(payload.scenario)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        if not db.execute("SELECT 1 FROM einvoice_connections WHERE adapter_code=?", (mock.ADAPTER,)).fetchone():
            # Never promote an existing profile by matching its display name.
            name = "eHoaDon Online · Mô phỏng"
            if db.execute("SELECT 1 FROM einvoice_connections WHERE name=?", (name,)).fetchone():
                name += " " + uuid4().hex[:8]
            db.execute(
                """INSERT INTO einvoice_connections
                   (name,provider,environment,company_tax_code,invoice_type,adapter_code,template,invoice_series)
                   VALUES (?, 'eHoaDon Online', 'SANDBOX', ?, 'CASH_REGISTER', ?, 'Mẫu', '')""",
                (name, mock.SELLER, mock.ADAPTER),
            )
        profile = mock_profile(db)
        run_id = db.execute(
            """INSERT INTO einvoice_dispatches(connection_id,connection_revision,guid,scenario,phase)
               VALUES(?,?,?,?,'READY')""",
            (profile["id"], profile["revision"], str(uuid4()), payload.scenario),
        ).lastrowid
        event(db, run_id, "READY")
        return result(get_run(db, run_id))


@router.get("/sandbox/runs")
def history():
    with connect() as db:
        rows = db.execute(
            """SELECT d.id,d.phase,d.created_at,d.scenario FROM einvoice_dispatches d
               JOIN einvoice_connections c ON c.id=d.connection_id
               WHERE c.adapter_code=? AND c.environment=d.environment AND d.environment='SANDBOX'
                 AND c.company_tax_code=? AND c.invoice_type='CASH_REGISTER'
                 AND c.revision=d.connection_revision ORDER BY d.id DESC LIMIT 20""",
            (mock.ADAPTER, mock.SELLER),
        )
        return [dict(row) for row in rows]


@router.get("/dispatches/{run_id}")
def detail(run_id: int):
    with connect() as db:
        return result(get_run(db, run_id))


@router.post("/connections/{profile_id}/sandbox-runs")
def create(profile_id: int, payload: Create):
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        profile = mock_profile(db)
        row = db.execute("SELECT id FROM einvoice_dispatches WHERE guid=?", (str(payload.guid),)).fetchone()
        if not row or (profile_id, payload.revision) != tuple(profile):
            raise HTTPException(409, "Hãy kiểm tra lại kết nối thử.")
        run = get_run(db, row["id"])
        if payload.serial not in mock.SERIES:
            raise HTTPException(422, "Chọn một ký hiệu thử có trong danh sách.")
        date = run["created_at"].replace(" ", "T") + "Z"
        invoice = mock.sample_invoice(run["guid"], date, payload.serial, payload.buyer)
        if run["phase"] != "READY":
            if invoice != json.loads(run["payload"]):
                raise HTTPException(409, "Lượt thử đã tạo với dữ liệu khác.")
            return result(run)
        try:
            external_id = mock.add_einvoice(invoice, run["scenario"])["invoiceId"]
            phase = "CREATED"
        except TimeoutError:
            external_id, phase = None, "CREATE_UNKNOWN"
        db.execute(
            """UPDATE einvoice_dispatches SET payload=?,test_external_id=?,phase=?,provider_status=?,
               version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?""",
            (json.dumps(invoice, ensure_ascii=False), external_id, phase, 1 if external_id else None, run["id"]),
        )
        event(db, run["id"], phase)
        return result(get_run(db, run["id"]))


def transition(db, run, phase, status, tax_result="UNKNOWN"):
    db.execute(
        """UPDATE einvoice_dispatches SET phase=?,provider_status=?,tax_result=?,test_external_id=?,
           version=version+1,updated_at=CURRENT_TIMESTAMP WHERE id=?""",
        (phase, status, tax_result, mock.mock_id(run["guid"]), run["id"]),
    )
    event(db, run["id"], phase)
    return result(get_run(db, run["id"]))


@router.post("/dispatches/{run_id}/send")
def send(run_id: int, payload: Send):
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        run = get_run(db, run_id)
        if (run["version"] != payload.version or run["phase"] != "CREATED"
                or run["test_external_id"] != payload.confirm_id
                or payload.confirm_id != mock.mock_id(run["guid"])):
            raise HTTPException(409, "Không thể gửi. Kiểm tra lại ID và trạng thái lượt thử.")
        body = {"invoiceIds": [run["test_external_id"]], "serial": mock.CERTIFICATE}
        try:
            reply = mock.send_to_tax_authority(body, run["guid"], run["scenario"])
        except TimeoutError:
            return transition(db, run, "SEND_UNKNOWN", 1)
        if not reply["Status"] or reply["ErrorInvoiceIds"]:
            return transition(db, run, "REVIEW", 10)
        return transition(db, run, "SENT", 7)


@router.post("/dispatches/{run_id}/refresh")
def refresh(run_id: int, payload: Action):
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        run = get_run(db, run_id)
        if run["version"] != payload.version:
            raise HTTPException(409, "Trạng thái đã thay đổi. Tải lại lượt thử.")
        if run["phase"] == "CREATE_UNKNOWN":
            # Only the simulator guarantees a unique match by GUID.
            return transition(db, run, "CREATED", 1)
        if run["phase"] not in ("SENT", "SEND_UNKNOWN"):
            return result(run)
        reply = mock.get_status(run["guid"], run["scenario"])
        if reply["InvoiceId"] != run["test_external_id"]:
            raise HTTPException(409, "Kết quả không khớp ID hóa đơn thử.")
        phase = "DONE" if reply["Status"] == 2 and reply["mockTaxResult"] == "ACCEPTED" else "REVIEW"
        return transition(db, run, phase, reply["Status"], reply["mockTaxResult"])


@router.get("/dispatches/{run_id}/files/{format}")
def download(run_id: int, format: Literal["pdf", "xml"]):
    with connect() as db:
        run = get_run(db, run_id)
        if run["phase"] != "DONE" or run["tax_result"] != "ACCEPTED":
            raise HTTPException(409, "Chỉ tải được tệp khi lượt thử đã hoàn tất.")
        invoice = json.loads(run["payload"])
    renderer = mock.render_pdf if format == "pdf" else mock.render_xml
    return Response(renderer(invoice, run["test_external_id"]), media_type=f"application/{format}",
                    headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
                             "Content-Disposition": f'attachment; filename="OC11-MOCK-{run_id}.{format}"'})
