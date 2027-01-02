"""Data operations for the isolated, authenticated Android listener."""
import hashlib
import json
import uuid
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel, Field, ValidationError

from .business_time import vietnam_now, vietnam_time
from .database import connect
from .fund_transactions import FundTransactionCreateInput, create_fund_transaction
from .inventory import read_inventory_stock
from .item_groups import read_item_groups
from .items import read_items
from .purchase_defaults import read_item_purchase_defaults
from .purchase_receipts import PurchaseReceiptInput, create_purchase_receipt, purchase_hash
from .stocktake import StocktakeBatchInput, create_stocktake_batch, fingerprint

router = APIRouter(prefix="/api/sync")

DEFAULT_TRANSFER_DESCRIPTION = "Chuyển tiền đi chợ từ Android"


class MarketTransferSyncInput(BaseModel):
    client_sync_id: str = Field(min_length=8, max_length=80)
    from_fund_account_id: int = Field(gt=0)
    to_fund_account_id: int = Field(gt=0)
    amount: int = Field(gt=0, le=2**63 - 1)
    transaction_time: str
    description: str | None = Field(default=None, max_length=500)
    note: str | None = Field(default=None, max_length=1000)


def _clean_text(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    return cleaned or None


def transfer_hash(payload: MarketTransferSyncInput) -> str:
    data = {
        "amount": int(payload.amount),
        "description": _clean_text(payload.description) or DEFAULT_TRANSFER_DESCRIPTION,
        "from_fund_account_id": int(payload.from_fund_account_id),
        "note": _clean_text(payload.note),
        "to_fund_account_id": int(payload.to_fund_account_id),
        "transaction_time": payload.transaction_time.strip(),
    }
    encoded = json.dumps(
        data, sort_keys=True, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


@router.get("/snapshot")
def snapshot(request: Request):
    with connect() as db:
        db.execute("BEGIN")
        now = vietnam_now()
        data = {
            # Reorder settings are Manager-only. Keep the Android catalog and ETag stable.
            "items": [
                item.model_dump(exclude={"min_stock_quantity", "target_stock_quantity"})
                for item in read_items(db)
            ],
            "item_groups": read_item_groups(db),
            "inventory": read_inventory_stock(db, None, None, now, "ALL"),
            "purchase_defaults": read_item_purchase_defaults(db, now),
            "fund_accounts": [
                dict(row, is_active=bool(row["is_active"]), is_default=bool(row["is_default"]))
                for row in db.execute("""
                    SELECT id, name, type, current_balance, is_active, is_default FROM fund_accounts
                    ORDER BY is_default DESC, is_active DESC, name COLLATE NOCASE, id
                """)
            ],
            "suppliers": [
                dict(row) for row in db.execute(
                    "SELECT id, name, phone FROM suppliers ORDER BY name COLLATE NOCASE, id"
                )
            ],
        }
    body = json.dumps(jsonable_encoder(data), sort_keys=True, ensure_ascii=False,
                      separators=(",", ":"), allow_nan=False).encode()
    etag = '"' + hashlib.sha256(body).hexdigest() + '"'
    headers = {"ETag": etag, "Cache-Control": "private, no-store"}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(body, media_type="application/json", headers=headers)


@router.post("/{kind}/{operation}")
def transfer(kind: Literal["purchase", "stocktake", "transfer"], operation: Literal["check", "send"],
             payload: dict, request: Request):
    if kind == "transfer":
        try:
            doc = MarketTransferSyncInput.model_validate(payload)
            tx_uuid = uuid.UUID(doc.client_sync_id)
            vietnam_time(doc.transaction_time)
        except (ValidationError, ValueError, OverflowError):
            raise HTTPException(422, "Nội dung chuyển tiền không hợp lệ. Vui lòng kiểm tra lại.")
        if doc.from_fund_account_id == doc.to_fund_account_id:
            raise HTTPException(422, "Không thể chuyển tiền trong cùng một quỹ.")
        key = doc.client_sync_id
        if key.strip() != key:
            raise HTTPException(422, "Thiếu mã đồng bộ hợp lệ.")
        digest = transfer_hash(doc)
        with connect() as db:
            existing = db.execute(
                "SELECT payload_hash, result_json FROM fund_transaction_requests WHERE client_sync_id = ?",
                (key,),
            ).fetchone()
        if existing:
            saved = json.loads(existing["result_json"])
            codes = ", ".join(saved.get("reference_codes") or [])
            if existing["payload_hash"] != digest:
                raise HTTPException(409, {
                    "code": "SYNC_ID_REUSED",
                    "message": f"Đối chiếu {codes} trên PC. Phiếu khác nội dung hoặc thiếu dấu kiểm tra.",
                    "server_code": codes,
                })
            code = codes
        elif operation == "check":
            return {"received": False, "client_sync_id": key}
        else:
            description = _clean_text(doc.description) or DEFAULT_TRANSFER_DESCRIPTION
            note = _clean_text(doc.note)
            out = create_fund_transaction(
                FundTransactionCreateInput(
                    client_sync_id=tx_uuid,
                    account_type="CASH",
                    fund_account_id=doc.from_fund_account_id,
                    related_fund_account_id=doc.to_fund_account_id,
                    direction="OUT",
                    transaction_type="TRANSFER",
                    amount=doc.amount,
                    transaction_time=doc.transaction_time,
                    description=description,
                    note=note,
                )
            )
            code = ", ".join(out.reference_codes)
            with connect() as db, db:
                db.execute(
                    "UPDATE fund_transaction_requests SET payload_hash = ? WHERE client_sync_id = ?",
                    (digest, key),
                )
        request.state.ack = (kind, key)
        return {"received": True, "client_sync_id": key, "code": code}

    purchase = kind == "purchase"
    try:
        doc = (PurchaseReceiptInput if purchase else StocktakeBatchInput).model_validate(payload)
    except ValidationError:
        raise HTTPException(422, "Nội dung phiếu không hợp lệ. Vui lòng kiểm tra lại.")
    key = doc.client_sync_id
    if not key or key.strip() != key:
        raise HTTPException(422, "Thiếu mã đồng bộ hợp lệ.")
    digest = purchase_hash(doc) if purchase else fingerprint(doc)
    query = ("SELECT receipt_code, client_payload_hash FROM purchase_receipts WHERE client_sync_id=?"
             if purchase else
             "SELECT adjustment_code, client_payload_hash FROM stock_adjustments WHERE client_sync_id=?")
    with connect() as db:
        existing = db.execute(query, (key,)).fetchone()
    if existing:
        if existing[1] != digest:
            raise HTTPException(409, {"code": "SYNC_ID_REUSED",
                "message": f"Đối chiếu {existing[0]} trên PC. Phiếu khác nội dung hoặc thiếu dấu kiểm tra.",
                "server_code": existing[0]})
        code = existing[0]
    elif operation == "check":
        return {"received": False, "client_sync_id": key}
    else:
        # Both writers check the key again under BEGIN IMMEDIATE. The persistent
        # document code + client ID + original hash form the acknowledgement.
        code = (create_purchase_receipt(doc).receipt_code if purchase
                else create_stocktake_batch(doc).adjustment_code)
    request.state.ack = (kind, key)
    return {"received": True, "client_sync_id": key, "code": code}
