"""Editable 80 mm POS receipt templates. Presentation only: no sale or stock mutation."""
from __future__ import annotations

import logging
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

from .pos_printing import group_kitchen_items, thermal_text

logger = logging.getLogger(__name__)

TemplateKind = Literal["KITCHEN", "CHECK", "ESTIMATE", "RECEIPT"]
KINDS: tuple[TemplateKind, ...] = ("KITCHEN", "CHECK", "ESTIMATE", "RECEIPT")


class PrintTemplate(BaseModel):
    title_font_pt: int = Field(default=18, ge=12, le=24)
    body_font_pt: int = Field(default=12, ge=10, le=18)
    total_font_pt: int = Field(default=20, ge=14, le=26)
    line_spacing: float = Field(default=1.0, ge=1.0, le=1.8)
    left_margin_mm: int = Field(default=2, ge=1, le=8)
    # Empty means inherit the existing POS printer routing (legacy compatible).
    printer_name: str = Field(default="", max_length=300)
    title_text: str = Field(default="", max_length=80)
    shop_name: str = Field(default="ỐC 11", max_length=80)
    shop_phone: str = Field(default="", max_length=60)
    shop_address: str = Field(default="", max_length=180)
    footer_text: str = Field(default="Cảm ơn quý khách!", max_length=180)
    show_shop_name: bool = True
    show_phone: bool = False
    show_address: bool = False
    show_table: bool = True
    show_time: bool = True
    show_options: bool = True
    show_notes: bool = True
    show_surcharges: bool = True
    show_prices: bool = True
    show_payment: bool = False
    show_footer: bool = True


class TemplatePreviewInput(BaseModel):
    kind: TemplateKind
    template: PrintTemplate


def default_template(kind: TemplateKind) -> PrintTemplate:
    base = {
        "KITCHEN": dict(show_shop_name=False, show_prices=False, show_payment=False,
                        show_footer=False, show_surcharges=True),
        "CHECK": dict(show_shop_name=False, show_prices=False, show_payment=False,
                      show_footer=False, show_surcharges=False),
        "ESTIMATE": dict(show_shop_name=True, show_prices=True, show_notes=False,
                         show_payment=False),
        "RECEIPT": dict(show_shop_name=True, show_prices=True, show_notes=False,
                        show_payment=True),
    }
    return PrintTemplate(**base[kind])


def get_templates(settings: dict) -> dict[str, PrintTemplate]:
    saved = settings.get("print_templates")
    saved = saved if isinstance(saved, dict) else {}
    result = {}
    for kind in KINDS:
        default = default_template(kind)
        payload = saved.get(kind)
        if isinstance(payload, dict):
            try:
                default = PrintTemplate.model_validate({**default.model_dump(), **payload})
            except ValueError:
                logger.warning("Invalid %s print template, using defaults", kind)
        result[kind] = default
    return result


def put_template(settings: dict, kind: TemplateKind, template: PrintTemplate) -> None:
    configs = settings.get("print_templates")
    configs = dict(configs) if isinstance(configs, dict) else {}
    configs[kind] = template.model_dump()
    settings["print_templates"] = configs


def plain_money(value: int | float) -> str:
    return f"{round(value):,}".replace(",", ".") + " đ"


def quantity(value: float) -> str:
    return str(int(value)) if float(value).is_integer() else f"{value:g}"


def heading(kind: TemplateKind) -> str:
    return {
        "KITCHEN": "CHẾ BIẾN",
        "CHECK": "KIỂM ĐỒ",
        "ESTIMATE": "PHIẾU TẠM TÍNH",
        "RECEIPT": "PHIẾU THANH TOÁN",
    }[kind]


def _rows(text: str, width: int = 32) -> list[str]:
    """Keep Unicode strings intact; Windows GDI performs final physical wrapping."""
    import textwrap
    return textwrap.wrap(thermal_text(text), width=width,
                         break_long_words=False, break_on_hyphens=False) or [""]


def base_header(order: dict, kind: TemplateKind, tpl: PrintTemplate,
                *, sent_at: str | None = None, batch_number: int | None = 1) -> list[str]:
    result = []
    if tpl.show_shop_name and tpl.shop_name.strip():
        result.append(thermal_text(tpl.shop_name))
    if tpl.show_phone and tpl.shop_phone.strip():
        result.append("ĐT: " + thermal_text(tpl.shop_phone))
    if tpl.show_address and tpl.shop_address.strip():
        result.extend(_rows(tpl.shop_address.strip()))
    result += [
        thermal_text(tpl.title_text) or heading(kind), "=" * 32,
        "Mã đơn: " + thermal_text(order["order_code"]),
    ]
    if tpl.show_table:
        if order.get("order_type") == "DINE_IN":
            table_name = str(order.get("table_name") or "")
            if kind in ("KITCHEN", "CHECK") and table_name and order.get("is_new_table_after_move"):
                table_name += " (mới)"
            result.extend(_rows("Bàn: " + table_name
                                + "  (" + str(order.get("area_name") or "") + ")"))
        else:
            result.append("MANG VỀ")
    if tpl.show_time:
        timestamp = sent_at if sent_at else (
            order.get("paid_at") if kind == "RECEIPT" else order.get("order_time")
        )
        if timestamp:
            try:
                timestamp = datetime.fromisoformat(str(timestamp)).strftime("%d/%m/%Y %H:%M")
            except ValueError:
                timestamp = thermal_text(timestamp)
            result.append("Ngày: " + timestamp)
    if kind in ("KITCHEN", "CHECK"):
        result.append("MÓN MỚI" if batch_number is None else f"Lần gửi: {batch_number} - MÓN MỚI")
    result.append("-" * 32)
    return result


def render_kitchen_template(order: dict, items: list[dict], kind: TemplateKind,
                            tpl: PrintTemplate, *, sent_at: str,
                            batch_number: int | None, temporary_note: str = "") -> str:
    if kind not in ("KITCHEN", "CHECK"):
        raise ValueError("Not a kitchen or checking template")
    lines = base_header(order, kind, tpl, sent_at=sent_at, batch_number=batch_number)
    lines.append("Món                         SL")
    lines.append("-" * 32)
    for item in group_kitchen_items(items):
        prefix = "[ ] " if kind == "CHECK" else ""
        lines += _rows(prefix + str(item["name"]) + "   x " + quantity(float(item["quantity"])))
        if tpl.show_options and item.get("option"):
            lines += _rows("  + " + str(item["option"]))
        if tpl.show_surcharges:
            for surcharge in item.get("surcharges") or []:
                lines += _rows("  + " + str(surcharge))
        if tpl.show_notes and item.get("note"):
            lines += _rows("  * " + str(item["note"]))
        lines.append("-" * 32)
    if kind == "CHECK":
        lines.append("Đã kiểm: ______ / ______")
    if tpl.show_notes and temporary_note.strip():
        lines.append("GHI CHÚ GỬI BẾP:")
        lines.extend(_rows(temporary_note))
    if tpl.show_footer and tpl.footer_text.strip():
        lines.extend(_rows(tpl.footer_text.strip()))
    lines.extend(["=" * 32, "", "", ""])
    return "\r\n".join(lines)


def _table_money(value: int | float) -> str:
    return f"{round(value):,}".replace(",", ".")


def group_cashier_items(items: list[dict]) -> list[dict]:
    groups: dict[tuple, dict] = {}
    for item in items:
        extras = tuple(sorted(
            (thermal_text(extra["name"]), int(extra["amount"]))
            for extra in item.get("surcharges") or []
        ))
        key = (
            item.get("menu_item_id"), thermal_text(item["name"]),
            item.get("option_id"), thermal_text(item.get("option")), thermal_text(item.get("unit")),
            int(item.get("unit_price", 0)), thermal_text(item.get("note")), extras,
        )
        if key not in groups:
            groups[key] = {**item, "quantity": 0.0, "line_total": 0, "surcharge_total": 0}
        group = groups[key]
        group["quantity"] += float(item["quantity"])
        # Keep the original billed amounts, including rounding and add-ons per line.
        group["line_total"] += int(item["line_total"])
        group["surcharge_total"] += sum(amount for _, amount in extras)
    return list(groups.values())


def render_money_template(order: dict, items: list[dict],
                          surcharges: list[dict], kind: TemplateKind,
                          tpl: PrintTemplate, *,
                          payment_qr_lines: list[str] | None = None) -> str:
    if kind not in ("ESTIMATE", "RECEIPT"):
        raise ValueError("Not a cashier template")
    lines = base_header(order, kind, tpl)
    # The 80mm Windows renderer turns these rows into a real ruled table.
    # The web preview understands the same markers, so print/preview stay aligned.
    lines.append("__OC11_TABLE_START__")
    goods_total = 0
    hidden_surcharges = 0
    for number, item in enumerate(group_cashier_items(items), 1):
        name = thermal_text(item["name"])
        option = thermal_text(item.get("option"))
        if tpl.show_options and option and option.casefold() not in name.casefold():
            name += " " + option

        item_extras = (item.get("surcharges") or []) if tpl.show_surcharges else []
        extra_amount = item["surcharge_total"] if tpl.show_surcharges else 0
        if not tpl.show_surcharges:
            hidden_surcharges += item["surcharge_total"]
        if item_extras:
            names = ", ".join(thermal_text(extra["name"]) for extra in item_extras)
            name += " (+" + names + ")"
        if tpl.show_notes and item.get("note"):
            name += " (" + thermal_text(item["note"]) + ")"

        row_total = int(item["line_total"]) + extra_amount
        goods_total += row_total
        columns = [
            str(number), name, quantity(float(item["quantity"])),
            _table_money(item.get("unit_price", 0)) if tpl.show_prices else "",
            "",  # No item discount percentage exists in the current POS data.
            _table_money(row_total),
        ]
        lines.append("__OC11_TABLE_ROW__\t" + "\t".join(columns))
    lines.append("__OC11_TABLE_END__")

    if tpl.show_surcharges:
        for extra in surcharges:
            lines.extend(_rows("Phụ thu " + str(extra["name"]) + ": "
                               + plain_money(extra["amount"])))
    else:
        hidden_surcharges += sum(extra["amount"] for extra in surcharges)
        if hidden_surcharges:
            lines.append("Phụ thu: " + plain_money(hidden_surcharges))
    lines.append("Tiền hàng: " + plain_money(goods_total))
    discount = int(order.get("discount_amount") or 0)
    if discount > 0:
        reason = str(order.get("discount_reason") or "").strip()
        label = f"Giảm giá ({thermal_text(reason)}): -" if reason else "Giảm giá: -"
        lines.extend(_rows(label + plain_money(discount)))
    lines.append("TỔNG THANH TOÁN: " + plain_money(order["total_amount"]))
    if kind == "ESTIMATE":
        lines.append("Còn phải thu: " + plain_money(order["total_amount"]))
        if payment_qr_lines:
            lines.extend(payment_qr_lines)
        lines.append("CHƯA THANH TOÁN")
    else:
        if tpl.show_payment:
            account_type = order.get("fund_account_type")
            method = "Chuyển khoản" if account_type == "BANK" else "Tiền mặt"
            if order.get("settlement_status") == "DEBT":
                method = "Ghi nợ"
            lines.append("Thanh toán: " + method)
            if order.get("actual_received_amount") is not None:
                lines.append("THỰC THU: " + plain_money(order["actual_received_amount"]))
        if order.get("settlement_status") == "DEBT" and order.get("actual_received_amount"):
            lines.append("CÒN NỢ: " + plain_money(order["total_amount"] - order["actual_received_amount"]))
        else:
            lines.append(
                "GHI NỢ - CHƯA THU" if order.get("settlement_status") == "DEBT" else "ĐÃ THANH TOÁN"
            )
    if tpl.show_footer and tpl.footer_text.strip():
        lines += _rows(tpl.footer_text.strip())
    lines += ["=" * 32, "", "", ""]
    return "\r\n".join(lines)

def with_print_style(content: str, tpl: PrintTemplate) -> str:
    """Private header decoded by print_text; no persisted changes to ticket snapshots."""
    return (f"__OC11_FONT:{tpl.title_font_pt},{tpl.body_font_pt},"
            f"{tpl.total_font_pt},{tpl.line_spacing},{tpl.left_margin_mm}__\r\n" + content)


def sample_print(kind: TemplateKind, tpl: PrintTemplate) -> str:
    order = dict(order_code="BH000031", order_type="DINE_IN",
                 area_name="Tầng 1", table_name="Bàn 1",
                 order_time="2026-10-09T16:59:00", paid_at="2026-10-09T16:59:00",
                 total_amount=420000, actual_received_amount=420000,
                 fund_account_type="CASH", settlement_status="PAID")
    items = [
        dict(name="Ốc hương", quantity=1, option="Hấp", unit_price=150000,
             line_total=150000, note="Ít cay", surcharges=[]),
        dict(name="Mực trứng", quantity=1, option="Hấp", unit_price=240000,
             line_total=240000, note="", surcharges=[]),
        dict(name="Bánh mỳ phô mai", quantity=1, option="", unit_price=30000,
             line_total=30000, note="", surcharges=[]),
    ]
    if kind in ("KITCHEN", "CHECK"):
        return render_kitchen_template(order, items, kind, tpl,
                                       sent_at=order["order_time"], batch_number=1,
                                       temporary_note="Ra đồ cùng lúc")
    return render_money_template(order, items, [], kind, tpl)
