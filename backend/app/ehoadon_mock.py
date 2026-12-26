"""Offline CashRegister fixtures. No network transport, credentials or shop data."""

from decimal import Decimal, ROUND_HALF_UP
from io import BytesIO
from xml.etree import ElementTree as ET

from PIL import Image, ImageDraw

from .receipt_image import font

ADAPTER = "EHOADON_ONLINE_MOCK"
SERIES = ("MTT-DEMO-01", "MTT-DEMO-02")
CERTIFICATE = "MOCK-CERT-2418"
SELLER = "MST-MAU"
WATERMARK = "MÔ PHỎNG · KHÔNG CÓ GIÁ TRỊ PHÁP LÝ"


def sample_invoice(guid: str, date: str, serial: str, buyer: str) -> dict:
    """Fixed, VAT-inclusive prices. Never substitute an actual order or customer."""
    lines = []
    for index, (name, total) in enumerate((
        ("Món mực", 150_000), ("Phụ thu món · Sốt", 3_000), ("Dịch vụ", 7_000)
    ), 1):
        net = int((Decimal(total) / Decimal("1.10")).to_integral_value(rounding=ROUND_HALF_UP))
        lines.append({
            "posNumber": 1, "displayOrder": index, "productNumber": f"TEST-{index}",
            "productName": name, "unit": "Suất", "quantity": 1, "price": net,
            "amount": net, "vatRate": 10, "vatAmount": total - net, "totalAmount": total,
            "free": False, "discount": False, "currencyType": 0,
        })
    customer = ({"companyName": "Công ty mẫu", "taxNumber": "MST-KH-MAU", "address": "Địa chỉ mẫu"}
                if buyer == "ORGANIZATION" else {"fullName": "Khách lẻ mẫu"})
    return {
        "guid": guid, "serial": serial, "arisingDate": date, "status": "New",
        "vatRate": 10, "paymentMethod": 1, "currencyType": 0, "exchangeRate": 0,
        "isUseCheckDiscount": False, "rateCheckDiscount": 0, "discountType": "NotDicount",
        "invoiceCustomer": customer, "eInvoiceItems": lines, "note": WATERMARK,
    }


def check_account(scenario: str) -> list[str]:
    if scenario == "AUTH_ERROR":
        raise ValueError("Mô phỏng đăng nhập thất bại. Chọn tình huống khác để thử lại.")
    if scenario == "INVALID_SERIAL":
        raise ValueError("Mô phỏng tài khoản không có ký hiệu máy tính tiền phù hợp.")
    return list(SERIES)


def mock_id(guid: str) -> str:
    return "TEST-" + guid


def add_einvoice(payload: dict, scenario: str) -> dict:
    if payload["serial"] not in SERIES:
        raise ValueError("Ký hiệu thử nghiệm không hợp lệ.")
    if scenario == "CREATE_TIMEOUT":
        raise TimeoutError
    return {"invoiceId": mock_id(payload["guid"]), "guid": payload["guid"]}


def send_to_tax_authority(body: dict, guid: str, scenario: str) -> dict:
    # In the documented API a null invoiceIds can select ALL unsent invoices.
    if body.get("invoiceIds") != [mock_id(guid)] or body.get("serial") != CERTIFICATE:
        raise ValueError("Cần đúng một ID thử và sê-ri chứng thư mẫu.")
    if scenario == "SEND_TIMEOUT":
        raise TimeoutError
    return {"Status": True, "ErrorInvoiceIds": None}


def get_status(guid: str, scenario: str) -> dict:
    # The explicit tax result is a simulation only, not inferred from provider status 2.
    reject = scenario == "TAX_REJECTED"
    return {"InvoiceId": mock_id(guid), "Status": 9 if reject else 2,
            "mockTaxResult": "REJECTED" if reject else "ACCEPTED"}


def render_xml(payload: dict, external_id: str) -> bytes:
    root = ET.Element("OC11MockInvoice", simulation="true", legalValue="false")
    ET.SubElement(root, "Notice").text = WATERMARK
    ET.SubElement(root, "InvoiceId").text = external_id
    for key, value in payload.items():
        node = ET.SubElement(root, key)
        if key in ("eInvoiceItems", "invoiceCustomer"):
            for obj in (value if isinstance(value, list) else [value]):
                item = ET.SubElement(node, "Item") if isinstance(value, list) else node
                for field, entry in obj.items():
                    ET.SubElement(item, field).text = str(entry)
        else:
            node.text = str(value)
    ET.SubElement(root, "Total").text = str(sum(i["totalAmount"] for i in payload["eInvoiceItems"]))
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def render_pdf(payload: dict, external_id: str) -> bytes:
    page = Image.new("RGB", (1240, 1754), "white")
    draw = ImageDraw.Draw(page)
    navy, red = "#12385e", "#a52218"

    def write(x, y, value, size=30, bold=False, color=navy, right=False):
        draw.text((x, y), value, font=font(size, bold), fill=color, anchor="ra" if right else "la")

    write(80, 95, WATERMARK, 36, True, red)
    write(80, 200, "OC11   /   Hóa đơn máy tính tiền mẫu", 48, True)
    write(80, 310, external_id)
    write(80, 370, f"Ký hiệu   {payload['serial']}     •     {payload['arisingDate']}")
    customer = payload["invoiceCustomer"]
    write(80, 430, "Người mua   " + (customer.get("companyName") or customer["fullName"]))
    amounts = [("amount", "Trước thuế", 730), ("vatAmount", "Thuế", 900), ("totalAmount", "Tổng", 1150)]
    draw.rectangle((65, 545, 1170, 625), fill="#e9f2fd")
    write(80, 560, "Nội dung", bold=True)
    for _, label, x in amounts:
        write(x, 560, label, bold=True, right=True)
    lines = payload["eInvoiceItems"]
    for n, item in enumerate(lines):
        y = 665 + 84 * n
        write(80, y, item["productName"])
        for key, _, x in amounts:
            write(x, y, f"{item[key]:,}".replace(",", "."), right=True)
    draw.line((80, 928, 1150, 928), fill=navy, width=2)
    write(80, 966, "Tổng cộng (đ)", bold=True)
    for key, _, x in amounts:
        write(x, 966, f"{sum(i[key] for i in lines):,}".replace(",", "."), bold=True, right=True)
    write(80, 1100, "Dữ liệu giả định giá gồm 10% thuế. Không gửi cơ quan thuế.", 29)
    write(80, 1560, WATERMARK, 36, True, red)
    buf = BytesIO()
    page.save(buf, format="PDF", resolution=150, quality=93, title=WATERMARK)
    return buf.getvalue()
