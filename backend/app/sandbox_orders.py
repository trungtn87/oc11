"""Allowlisted sale data for Mắt Bão DEMO order testing."""
from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_UP

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from .einvoice_policy import order_snapshot

PAYMENTS = {"CASH": "TM", "BANK": "CK"}


class OrderSelection(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    order_id: int = Field(gt=0, le=2**63 - 1)
    order_version: int = Field(ge=0)


@dataclass(frozen=True)
class Line:
    name: str
    unit: str
    quantity: float
    price: int
    gross: int


@dataclass(frozen=True)
class Sale:
    code: str
    received: int | None
    payment: str
    lines: list[Line]
    total: int
    discount: int = 0
    discount_reason: str | None = None


def rounded(number):
    return int(number.to_integral_value(rounding=ROUND_HALF_UP))


def paid_sale(db, choice: OrderSelection) -> Sale:
    order = order_snapshot(db, choice.order_id)
    if (order["sale_status"] != "PAID" or order["settlement_status"] != "PAID" or not order["paid_at"]
            or order["payment_method"] not in PAYMENTS or order["total_amount"] <= 0):
        raise HTTPException(409, "Chỉ thử đơn đã thu tiền mặt hoặc chuyển khoản, tổng tiền dương.")
    if order["version"] != choice.order_version:
        raise HTTPException(409, "Đơn đã thay đổi. Tải lại danh sách trước khi thử.")

    lines = []
    for item in order["items"]:
        name = item["item_name_snapshot"]
        if item["option_name_snapshot"]:
            name += " · " + item["option_name_snapshot"]
        lines.append(Line(name, item["unit_name_snapshot"], item["quantity"], item["unit_price"], item["line_total"]))
        for extra in item["surcharges"]:
            lines.append(Line("Phụ thu món · " + extra["name"], "Lần", 1, extra["amount"], extra["amount"]))
    for extra in order["order_surcharges"]:
        lines.append(Line("Phụ thu đơn · " + extra["name"], "Lần", 1, extra["amount"], extra["amount"]))

    for line in lines:
        qty = Decimal(str(line.quantity))
        if (not qty.is_finite() or qty <= 0 or not line.name.strip() or not line.unit.strip() or line.gross <= 0
                or rounded(qty * line.price) != line.gross):
            raise HTTPException(422, "Kiểm tra tên, đơn vị, số lượng, giá và thành tiền từng dòng. Chưa hỗ trợ món 0 đ.")
    gross_total = sum(line.gross for line in lines)
    discount = int(order.get("discount_amount") or 0)
    if not order["items"] or discount < 0 or gross_total - discount != order["total_amount"]:
        raise HTTPException(409, "Tổng món, phụ thu và giảm giá không khớp tổng đơn. Dừng gửi thử.")
    return Sale(order["order_code"], order["actual_received_amount"], PAYMENTS[order["payment_method"]],
                lines, order["total_amount"], discount, order.get("discount_reason"))
