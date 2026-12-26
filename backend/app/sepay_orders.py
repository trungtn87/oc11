"""Map a settled OC11 order to sandbox data. Never serialize a whole sales snapshot."""
from decimal import Decimal, ROUND_HALF_UP

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictInt

from .einvoice_policy import order_snapshot
from .sepay_client import now

PAYMENTS = {"CASH": "TM", "BANK": "CK"}


class OrderChoice(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    order_id: int = Field(gt=0)
    order_version: int = Field(ge=0)
    vat_rate: StrictInt | None = None


def available_orders(db, account):
    # Keep the selector free of customer data, including for orders with a manual draft.
    rows = db.execute("""
        SELECT so.id,so.order_code,so.version,so.paid_at,so.total_amount,so.actual_received_amount,
               f.type AS payment_method,r.id AS run_id,r.phase
        FROM sales_orders so JOIN fund_accounts f ON so.fund_account_id=f.id
        LEFT JOIN sepay_test_runs r ON r.sales_order_id=so.id AND r.mode='SANDBOX' AND r.account=?
        WHERE so.status='PAID' AND so.settlement_status='PAID' AND so.total_amount>0
          AND so.paid_at IS NOT NULL AND f.type IN ('CASH','BANK')
        ORDER BY so.paid_at DESC,so.id DESC LIMIT 500
    """, (account,))
    return [dict(row) for row in rows]


def rounded(number):
    return int(number.to_integral_value(rounding=ROUND_HALF_UP))


def order_payload(db, choice, account, template, series, ref):
    order = order_snapshot(db, choice.order_id)
    if (order["sale_status"] != "PAID" or order["settlement_status"] != "PAID" or not order["paid_at"]
            or order["payment_method"] not in PAYMENTS or order["total_amount"] <= 0):
        raise HTTPException(409, "Chỉ thử đơn đã thu tiền mặt hoặc chuyển khoản, tổng tiền dương.")
    if order["version"] != choice.order_version:
        raise HTTPException(409, "Đơn đã thay đổi. Tải lại danh sách trước khi thử.")
    rate = choice.vat_rate
    if ((template == "2" and rate is not None) or (template == "1" and rate not in (0, 5, 8, 10))
            or template not in ("1", "2")):
        raise HTTPException(422, "Chọn thuế suất thử cho mẫu GTGT. Mẫu bán hàng không tách thuế.")
    items = []
    total = 0

    def append(name, unit, quantity, price, gross):
        nonlocal total
        qty = Decimal(str(quantity))
        if (not qty.is_finite() or qty <= 0 or not name.strip() or not unit.strip() or gross <= 0
                or rounded(qty * price) != gross):
            raise HTTPException(422, "Kiểm tra tên, đơn vị, số lượng, giá và thành tiền từng dòng. Chưa hỗ trợ món 0 đ.")
        n = len(items) + 1
        line = dict(line_number=n, line_type=1, item_code=f"OC11TEST{n}", item_name=name, unit=unit,
                    quantity=quantity, unit_price=price)
        if rate is not None:
            net = rounded(Decimal(gross) * 100 / (100 + rate))
            net_price = (Decimal(net) / qty).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)
            if rounded(net_price * qty) != net:
                raise HTTPException(422, "Không thể quy đổi đơn giá trước thuế khớp thành tiền.")
            line.update(unit_price=int(net_price) if net_price == int(net_price) else float(net_price),
                        tax_rate=rate, tax_amount=gross - net)
        items.append(line)
        total += gross

    for item in order["items"]:
        name = item["item_name_snapshot"]
        if item["option_name_snapshot"]:
            name += " · " + item["option_name_snapshot"]
        append(name, item["unit_name_snapshot"], item["quantity"], item["unit_price"], item["line_total"])
        for extra in item["surcharges"]:
            append("Phụ thu món · " + extra["name"], "Lần", 1, extra["amount"], extra["amount"])
    for extra in order["order_surcharges"]:
        append("Phụ thu đơn · " + extra["name"], "Lần", 1, extra["amount"], extra["amount"])
    if not order["items"] or total != order["total_amount"]:
        raise HTTPException(409, "Tổng món và phụ thu không khớp tổng đơn. Dừng gửi thử.")

    # Customer, original order identifiers, notes and payment references stay local.
    payload = dict(provider_account_id=account, template_code=template, invoice_series=series,
                   issued_date=now().strftime("%Y-%m-%d %H:%M:%S"), currency="VND",
                   payment_method=PAYMENTS[order["payment_method"]], is_draft=True, reference_code=ref,
                   buyer={"type": "personal", "name": "Khách lẻ mẫu OC11"}, items=items, total_amount=total)
    return payload, order["order_code"], order["actual_received_amount"]
