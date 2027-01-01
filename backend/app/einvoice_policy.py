"""Local invoice drafts. All writes use the caller's sales transaction."""
import json
import sqlite3
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator


class InvoiceBuyer(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    customer_type: Literal["PERSON", "ORGANIZATION"] = "PERSON"
    name: str = Field(min_length=1, max_length=200)
    phone: str | None = Field(default=None, max_length=40)
    tax_code: str | None = Field(default=None, max_length=40)
    address: str | None = Field(default=None, max_length=500)
    email: str | None = Field(default=None, max_length=200)
    contact_name: str | None = Field(default=None, max_length=200)

    @model_validator(mode="after")
    def check_buyer(self):
        if self.customer_type == "ORGANIZATION" and not self.tax_code:
            raise ValueError("Doanh nghiệp cần mã số thuế.")
        if self.tax_code and not self.address:
            raise ValueError("Có mã số thuế cần nhập địa chỉ.")
        if self.email and ("@" not in self.email or " " in self.email):
            raise ValueError("Email không hợp lệ.")
        return self


def ensure_einvoice_enabled(db: sqlite3.Connection):
    settings = db.execute("SELECT * FROM einvoice_integration_settings WHERE id=1").fetchone()
    if not settings["enabled"]:
        raise HTTPException(409, "HĐĐT đang tạm dừng. Bỏ chọn Xuất HĐĐT để thanh toán thường.")
    return settings


def log_event(db, action, invoice_id=None, details=None):
    db.execute(
        "INSERT INTO einvoice_logs (invoice_id, action, details) VALUES (?, ?, ?)",
        (invoice_id, action, json.dumps(details or {}, ensure_ascii=False)),
    )


def order_snapshot(db, order_id):
    order = db.execute(
        """SELECT so.id AS sales_order_id, so.order_code, so.order_time, so.version,
                  so.total_amount, so.discount_amount, so.discount_reason,
                  so.status AS sale_status, so.settlement_status,
                  so.actual_received_amount, so.paid_at, so.customer_id,
                  COALESCE(f.type, so.settlement_status) AS payment_method
           FROM sales_orders so LEFT JOIN fund_accounts f ON f.id = so.fund_account_id
           WHERE so.id=?""", (order_id,),
    ).fetchone()
    if not order:
        raise HTTPException(404, "Không tìm thấy đơn bán.")
    buyer = db.execute(
        """SELECT id, name, customer_type AS type, tax_code, address, email, phone, contact_name
           FROM customers WHERE id=?""", (order["customer_id"],),
    ).fetchone()
    items = db.execute(
        """SELECT id, item_name_snapshot, option_name_snapshot, unit_name_snapshot,
                  quantity, unit_price, line_total
           FROM sales_order_items WHERE sales_order_id=? ORDER BY id""", (order_id,),
    ).fetchall()
    extras = {}
    for row in db.execute(
        """SELECT s.sales_order_item_id, s.name, s.amount FROM sales_order_item_surcharges s
           JOIN sales_order_items i ON i.id=s.sales_order_item_id
           WHERE i.sales_order_id=? ORDER BY s.id""", (order_id,),
    ):
        extras.setdefault(row[0], []).append({"name": row[1], "amount": row[2]})
    surcharges = db.execute(
        "SELECT name, amount FROM sales_order_surcharges WHERE sales_order_id=? ORDER BY id",
        (order_id,),
    )
    return {
        **dict(order),
        "customer": dict(buyer) if buyer else {"id": None, "name": None},
        "items": [
            {**dict(item), "surcharges": extras.get(item["id"], []),
             "surcharge_total": sum(s["amount"] for s in extras.get(item["id"], []))}
            for item in items
        ],
        "order_surcharges": [dict(row) for row in surcharges],
    }


def _billable(data):
    """What the invoice charges for, without row ids, which change when an order is saved again."""
    return (
        data.get("total_amount"),
        data.get("discount_amount") or 0,
        (data.get("discount_reason") or "") if data.get("discount_amount") else "",
        [[item.get(key) for key in ("item_name_snapshot", "option_name_snapshot", "unit_name_snapshot",
                                    "quantity", "unit_price", "line_total")]
         + [[(s["name"], s["amount"]) for s in item.get("surcharges") or []]]
         for item in data.get("items") or []],
        [(s["name"], s["amount"]) for s in data.get("order_surcharges") or []],
    )


def snapshot_is_stale(snapshot, current) -> bool:
    return not snapshot or _billable(snapshot) != _billable(current)


DEFAULT_WALKIN_BUYER = {
    "id": None, "type": "PERSON", "name": "Bán cho người tiêu dùng",
    "phone": None, "tax_code": None, "address": "Bán cho người tiêu dùng",
    "email": None, "contact_name": "Bán cho người tiêu dùng",
}


def create_draft(db, order_id, buyer: InvoiceBuyer | None = None, request_id=None, request_hash=None,
                 *, require_enabled=True):
    settings = (ensure_einvoice_enabled(db) if require_enabled else
                db.execute("SELECT * FROM einvoice_integration_settings WHERE id=1").fetchone())
    data = order_snapshot(db, order_id)
    if data["sale_status"] != "PAID":
        raise HTTPException(409, "Chỉ lập yêu cầu cho đơn đã chốt.")
    if db.execute("SELECT 1 FROM electronic_invoices WHERE sales_order_id=?", (order_id,)).fetchone():
        raise HTTPException(409, "Đơn đã có hồ sơ HĐĐT.")
    if buyer:
        fields = buyer.model_dump()
        data["customer"] = {"id": None, "type": fields.pop("customer_type"), **fields}
    elif not data["customer"]["id"]:
        data["customer"] = dict(DEFAULT_WALKIN_BUYER)
    profile = db.execute(
        "SELECT * FROM einvoice_connections WHERE id=?", (settings["connection_id"],),
    ).fetchone()
    data["connection"] = dict(profile) if profile else None
    data["seller"] = {
        "name": settings["seller_name"], "address": settings["seller_address"],
        "tax_code": profile["company_tax_code"] if profile else settings["company_tax_code"],
    }
    data["mode"] = "MANUAL"
    cur = db.execute(
        """INSERT INTO electronic_invoices
           (sales_order_id, provider, status, snapshot, connection_id, request_id, request_hash)
           VALUES (?, ?, 'DRAFT', ?, ?, ?, ?)""",
        (order_id, profile["provider"] if profile else "", json.dumps(data, ensure_ascii=False),
         settings["connection_id"], request_id, request_hash),
    )
    log_event(db, "DRAFT", cur.lastrowid, {"order_id": order_id})
    return cur.lastrowid
