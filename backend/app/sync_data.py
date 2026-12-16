"""Data operations for the isolated, authenticated Android listener."""
import hashlib
import json
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.encoders import jsonable_encoder
from pydantic import ValidationError

from .database import connect
from .fund_accounts import read_fund_accounts
from .inventory import read_inventory_stock
from .item_groups import read_item_groups
from .items import read_items
from .purchase_defaults import read_item_purchase_defaults
from .purchase_receipts import PurchaseReceiptInput, create_purchase_receipt, purchase_hash
from .stocktake import StocktakeBatchInput, create_stocktake_batch, fingerprint
from .suppliers import read_suppliers

router = APIRouter(prefix="/api/sync")


@router.get("/snapshot")
def snapshot(request: Request):
    with connect() as db:
        db.execute("BEGIN")
        now = datetime.now().isoformat(timespec="microseconds")
        data = {
            "items": read_items(db),
            "item_groups": read_item_groups(db),
            "inventory": read_inventory_stock(db, None, None, now, "ALL"),
            "purchase_defaults": read_item_purchase_defaults(db, now),
            "fund_accounts": read_fund_accounts(db, None),
            "suppliers": read_suppliers(db),
        }
    body = json.dumps(jsonable_encoder(data), sort_keys=True, ensure_ascii=False,
                      separators=(",", ":"), allow_nan=False).encode()
    etag = '"' + hashlib.sha256(body).hexdigest() + '"'
    headers = {"ETag": etag, "Cache-Control": "private, no-store"}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(body, media_type="application/json", headers=headers)


@router.post("/{kind}/{operation}")
def transfer(kind: Literal["purchase", "stocktake"], operation: Literal["check", "send"],
             payload: dict, request: Request):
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
