"""Local provider with no network access or external credentials."""
from io import BytesIO
from xml.etree import ElementTree as ET

from PIL import Image, ImageDraw

from .receipt_image import font
from .sepay_client import now


class Demo:
    mode = "DEMO"

    def accounts(self):
        return {"OC11-DEMO": "Mô phỏng trên máy"}

    def templates(self, account):
        return [(code, f"C{now():%y}MOC") for code in ("2", "1")]

    def quota(self):
        return None

    def submit(self, action, payload):
        return payload["reference_code"]

    def status(self, action, tracking, ref):
        draft = action == "create"
        return {"status": "Success", "reference_code": ref, "invoice": {
            "reference_code": ref, "status": "draft" if draft else "issued",
            "total_amount": 160000, "invoice_number": "0" if draft else "DEMO-" + ref[:8],
        }}

    def download(self, tracking, kind, payload):
        notice = "OC11 · MÔ PHỎNG · KHÔNG CÓ GIÁ TRỊ PHÁP LÝ"
        rows = [notice, payload["reference_code"], payload["invoice_series"] + "   " + payload["issued_date"],
                payload["buyer"]["name"], "Giá trước thuế + thuế" if payload["template_code"] == "1" else "Giá bán"]
        root = ET.Element("OC11Demo", legalValue="false")
        ET.SubElement(root, "Notice").text = notice
        for key in ("reference_code", "invoice_series", "template_code", "issued_date", "total_amount"):
            ET.SubElement(root, key).text = str(payload[key])
        for item in payload["items"]:
            price = f"{item['unit_price']:,}"
            if "tax_amount" in item:
                price += f" + {item['tax_amount']:,}"
            rows.append(item["item_name"] + "    " + price.replace(",", "."))
            ET.SubElement(root, "Item", {k: str(v) for k, v in item.items()})
        if kind == "xml":
            return ET.tostring(root, encoding="utf-8", xml_declaration=True)
        page = Image.new("RGB", (1050, 1200), "white")
        draw = ImageDraw.Draw(page)
        for n, row in enumerate([*rows, "Tổng cộng    160.000 đ", notice]):
            draw.text((60, 70 + n*110), row, font=font(32, n in (0, 8, 9)),
                      fill="#a52218" if row == notice else "#12385e")
        output = BytesIO()
        page.save(output, format="PDF", resolution=150, title=notice)
        return output.getvalue()
