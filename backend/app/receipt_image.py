"""Create a customer-safe PNG from the same sale snapshots as the cashier slip."""

import logging
import os
import re
from datetime import datetime
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock
from typing import TYPE_CHECKING
from unicodedata import normalize

from PIL import Image, ImageDraw, ImageFont

from .database import get_db_path
from .pos_templates import get_templates, group_cashier_items, plain_money, quantity
from .settings import load_settings

if TYPE_CHECKING:
    from .sales import SaleOrderOutput

log = logging.getLogger(__name__)
archive_lock = Lock()
WIDTH = 960
INK, MUTED, GREEN = "#122f4b", "#52687c", "#006c59"


def paid(order: "SaleOrderOutput") -> bool:
    return order.status == "PAID" and order.settlement_status == "PAID"


def filename(order: "SaleOrderOutput") -> str:
    code = order.order_code
    if not re.fullmatch(r"BH[0-9]{1,20}", code):
        code = f"Don-{order.id}"
    return f"OC11-{code}.png"


@lru_cache(maxsize=48)
def font(size, bold):
    windows = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
    candidates = (
        windows / ("segoeuib.ttf" if bold else "segoeui.ttf"),
        windows / ("arialbd.ttf" if bold else "arial.ttf"),
        "DejaVuSans-Bold.ttf" if bold else "DejaVuSans.ttf",
        "LiberationSans-Bold.ttf" if bold else "LiberationSans-Regular.ttf",
    )
    for path in candidates:
        try:
            return ImageFont.truetype(str(path), size)
        except OSError:
            continue
    raise OSError("Không tìm thấy phông chữ tiếng Việt.")


def wrap(value, face, width):
    """Measure in pixels, including Vietnamese accents and unbroken words."""
    line = ""
    for word in normalize("NFC", str(value)).split():
        test = (line + " " + word).strip()
        if face.getlength(test) <= width:
            line = test
            continue
        if line:
            yield line
        line = ""
        for ch in word:
            if face.getlength(line + ch) > width:
                yield line
                line = ""
            line += ch
    if line:
        yield line


def render(order: "SaleOrderOutput") -> bytes:
    if not paid(order):
        raise ValueError("Đơn chưa thu tiền hoặc đã hủy.")
    tpl = get_templates(load_settings())["RECEIPT"]
    # No cost, customer data, kitchen notes, fund names or bank details.
    items = group_cashier_items(
        [
            {
                "menu_item_id": l.menu_item_id,
                "option_id": l.menu_item_option_id,
                "name": l.item_name_snapshot,
                "option": l.option_name_snapshot,
                "quantity": l.quantity,
                "unit": l.unit_name_snapshot,
                "unit_price": l.unit_price,
                "line_total": l.line_total,
                "surcharges": [s.model_dump() for s in l.surcharges],
            }
            for l in order.items
        ]
    )
    operations = []

    def box(x, y, w, h, color, radius=0):
        operations.append(
            ("rounded_rectangle", ((x, y, x + w - 1, y + h - 1),), dict(radius=radius, fill=color))
        )

    def write(x, y, width, text, size=29, bold=False, color=INK, align="l"):
        # Preserve digit grouping when a large amount needs a narrower font.
        if align == "r" and text and str(text)[0].isdigit():
            while size > 18 and font(size, bold).getlength(str(text)) > width:
                size -= 1
        face = font(size, bold)
        for line in wrap(text, face, width):
            offset = {"l": 0, "m": width // 2, "r": width}[align]
            operations.append(
                (
                    "text",
                    ((x + offset, y + size + 2), line),
                    dict(anchor=align + "s", font=face, fill=color),
                )
            )
            y += round(size * 1.43)
            if y > 32000:
                raise ValueError("Hóa đơn quá dài để lưu một ảnh.")
        return y

    def pair(y, label, value, size=28, bold=False, color=INK):
        return max(
            write(48, y, 508, label, size, bold, color),
            write(560, y, 352, value, size, bold, color, "r"),
        )

    box(0, 0, WIDTH, 12, INK)
    y = 42
    if tpl.show_shop_name:
        y = write(48, y, 864, tpl.shop_name, 49, True, INK, "m")
    if tpl.show_address:
        y = write(48, y, 864, tpl.shop_address, 25, False, MUTED, "m")
    if tpl.show_phone and tpl.shop_phone.strip():
        y = write(48, y, 864, "ĐT " + tpl.shop_phone, 25, False, MUTED, "m")
    y = write(48, y + 12, 864, tpl.title_text.strip() or "PHIẾU THANH TOÁN", 34, True, INK, "m") + 24
    box(48, y, 864, 2, "#d7e1ea")
    y += 18
    date = ""
    if tpl.show_time:
        stamp = order.paid_at or order.order_time
        try:
            date = datetime.fromisoformat(stamp).strftime("%d/%m/%Y  %H:%M")
        except ValueError:
            date = stamp
    y = pair(y, order.order_code, date, 27, True)
    place = "Mang về"
    if order.order_type == "DINE_IN":
        table = order.table_name or ""
        if table.isdigit():
            table = "Bàn " + table
        place = " · ".join(s for s in (order.area_name, table) if s) or "Tại quán"
    if tpl.show_table:
        y = write(48, y, 864, place, 26, False, MUTED)
    y += 21
    box(32, y, 896, 64, "#eaf1f8", 10)
    write(48, y + 12, 405, "Món", 26, True)
    write(458, y + 12, 95, "SL", 26, True, INK, "r")
    if tpl.show_prices:
        write(564, y + 12, 160, "Đơn giá", 26, True, INK, "r")
    write(737, y + 12, 175, "Thành tiền", 26, True, INK, "r")
    y += 64
    goods = 0
    for item in items:
        name = item["name"]
        option = item["option"]
        if tpl.show_options and option and option.casefold() not in name.casefold():
            name += " · " + option
        total = item["line_total"] + item["surcharge_total"]
        goods += total
        y += 17
        name_end = write(48, y, 407, name, 29, True)
        if item["surcharge_total"]:
            extra = (
                ", ".join(s["name"] for s in item["surcharges"])
                if tpl.show_surcharges
                else "Phụ thu món"
            )
            name_end = write(
                48,
                name_end,
                407,
                "+ " + extra + " (" + plain_money(item["surcharge_total"]) + ")",
                23,
                False,
                MUTED,
            )
        qty = quantity(item["quantity"]).replace(".", ",")
        qty_end = write(460, y, 93, qty, 27, False, INK, "r")
        price_end = (
            write(562, y, 162, plain_money(item["unit_price"])[:-2], 26, False, MUTED, "r")
            if tpl.show_prices
            else y
        )
        total_end = write(733, y, 179, plain_money(total)[:-2], 27, True, INK, "r")
        y = max(name_end, qty_end, price_end, total_end) + 17
        box(48, y, 864, 2, "#e5ebf0")
    y += 20
    y = pair(y, "Tiền hàng", plain_money(goods))
    if tpl.show_surcharges:
        for extra in order.surcharges:
            y = pair(y, "Phụ thu " + extra.name, plain_money(extra.amount))
    elif order.surcharges:
        y = pair(y, "Phụ thu", plain_money(sum(e.amount for e in order.surcharges)))
    if order.discount_amount > 0:
        label = f"Giảm giá ({order.discount_reason})" if order.discount_reason else "Giảm giá"
        y = pair(y, label, "-" + plain_money(order.discount_amount))
    y += 18
    box(32, y, 896, 90, INK, 14)
    write(54, y + 19, 387, "Tổng thanh toán", 33, True, "white")
    write(442, y + 13, 464, plain_money(order.total_amount), 40, True, "white", "r")
    y += 110
    if tpl.show_payment:
        method = {"CASH": "Tiền mặt", "BANK": "Chuyển khoản"}.get(order.fund_account_type)
        if len(order.payments) > 1:
            for i, receipt in enumerate(order.payments, 1):
                y = pair(y, f"Thu lần {i}", plain_money(receipt.amount), 27)
        elif method:
            y = pair(y, "Hình thức", method, 27)
        if order.actual_received_amount is not None:
            y = pair(y, "Thực thu", plain_money(order.actual_received_amount), 28, True)
    y += 22
    box(277, y, 406, 68, "#ddf6eb", 34)
    write(277, y + 12, 406, "ĐÃ THANH TOÁN", 28, True, GREEN, "m")
    y += 86
    if tpl.show_footer:
        y = write(48, y, 864, tpl.footer_text, 27, False, MUTED, "m")
    image = Image.new("RGB", (WIDTH, y + 36), "white")
    draw = ImageDraw.Draw(image)
    for method, args, kwargs in operations:
        getattr(draw, method)(*args, **kwargs)
    stream = BytesIO()
    image.save(stream, format="PNG")
    return stream.getvalue()


def sync_archive(order: "SaleOrderOutput") -> bool | None:
    """Best effort after commit. A failed export must never trigger a payment retry."""
    from .sales import get_order

    try:
        with archive_lock:
            # Another cashier could have edited/voided this sale before the lock.
            latest = get_order(order.id)
            path = get_db_path().parent / "hoa-don" / filename(latest)
            if not paid(latest):
                path.unlink(missing_ok=True)
                return None
            path.parent.mkdir(parents=True, exist_ok=True)
            data = render(latest)
            temp = NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False)
            pending = Path(temp.name)
            try:
                with temp:
                    temp.write(data)
                pending.replace(path)
            finally:
                pending.unlink(missing_ok=True)
            return True
    except Exception:
        log.exception("Could not update receipt image for order %s", order.id)
        return False
