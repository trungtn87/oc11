"""Matbao-invoice REST v1.0.1 client for sales invoices (DEMO and PRODUCTION)."""
import base64
import binascii
import json
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from xml.etree import ElementTree

import httpx
from fastapi import HTTPException

from .sandbox_orders import Line

BASE = "https://demo-api-hddt.matbao.in:11443/api/"
SERIES = "C26MTT"
LIMIT = 16 * 1024 * 1024


class NotSent(HTTPException):
    """The connection never opened, so Mắt Bão cannot have created anything."""


class NotFound(HTTPException):
    """Mắt Bão answered and holds no invoice for the reference."""


def today():
    return datetime.now(timezone(timedelta(hours=7))).date().isoformat()


def sample(ref, day):
    example = payload(ref, day, "TM", [
        Line("Mực hấp", "kg", 2, 150000, 300000),
        Line("Phụ thu món Sốt", "Lần", 1, 3000, 3000),
        Line("Phụ thu Dịch vụ", "Lần", 1, 7000, 7000),
    ])
    example["GChu"] = "OC11 DEMO - Dữ liệu giả"
    return example


def vnd_words(total: int) -> str:
    digits = "không một hai ba bốn năm sáu bảy tám chín".split()
    scales = ("", "nghìn", "triệu", "tỷ", "nghìn tỷ", "triệu tỷ")
    if not 0 < total <= 2**53 - 1:
        raise HTTPException(422, "Tổng tiền vượt phạm vi hiển thị chính xác.")
    groups = []
    while total:
        total, group = divmod(total, 1000)
        groups.append(group)
    parts = []
    for i in reversed(range(len(groups))):
        if not groups[i]:
            continue
        hundreds, rest = divmod(groups[i], 100)
        tens, units = divmod(rest, 10)
        if hundreds or parts:
            parts.extend([digits[hundreds], "trăm"])
        if tens > 1:
            parts.extend([digits[tens], "mươi"])
        elif tens == 1:
            parts.append("mười")
        elif units and parts:
            parts.append("lẻ")
        if units:
            parts.append("mốt" if units == 1 and tens > 1 else
                         "lăm" if units == 5 and tens else digits[units])
        if i:
            parts.append(scales[i])
    return " ".join(parts).capitalize() + " đồng"


def payload(ref: str, day: str, payment: str, lines: list[Line],
            discount: int = 0, discount_reason: str | None = None,
            *, template: str = "2", series: str = SERIES,
            buyer: dict | None = None, is_demo: bool = True):
    items = []
    for i, line in enumerate(lines, 1):
        qty = Decimal(str(line.quantity))
        if (len(line.name) > 500 or len(line.unit) > 50 or i > 9999
                or qty >= 10**15 or qty != qty.quantize(Decimal("0.000001"))):
            raise HTTPException(422, "Tên, đơn vị hoặc số lượng vượt giới hạn của Mắt Bão.")
        amount = line.gross
        items.append(dict(TChat=1, STT=i, MHHDVu=(f"OC11TEST{i}" if is_demo else f"OC11{i}"),
                          THHDVu=line.name,
                          DVTinh=line.unit, SLuong=line.quantity, DGia=line.price, ThTienChuaCK=amount,
                          TLCKhau=0, STCKhau=0, ThTien=amount, TSuat=-2, TThue=0, TgTien=amount))
    gross_total = sum(x["TgTien"] for x in items)
    if discount < 0 or discount >= gross_total:
        raise HTTPException(422, "Giảm giá không hợp lệ cho hóa đơn điện tử.")
    if discount > 0:
        label = "Chiết khấu thương mại"
        if discount_reason and discount_reason.strip():
            label += " · " + discount_reason.strip()
        items.append(dict(
            TChat=3, STT=len(items) + 1, MHHDVu="", THHDVu=label[:500],
            DVTinh="", SLuong=0, DGia=0, ThTienChuaCK=0,
            TLCKhau=0, STCKhau=0, ThTien=discount, TSuat=-2, TThue=0, TgTien=discount,
        ))
    net_total = gross_total - discount
    body = dict(KHMSHDon=template, KHHDon=series, MaTraCuu=ref, MTChieu=ref,
                KTraMTChieuTrung=1, KTraMaTraCuuTrung=0, NLap=day+"T00:00:00",
                LoaiHDon=1, TCHDon=0, LoaiTraHang=0, DVTTe=704, TGia=1, HTTToan=payment,
                DSHHDVu=items, TTCKTMai=discount, TGTKhac=0, TgThTien=net_total, TgTThue=0,
                TgTTTBSo=net_total, TgTTTBChu=vnd_words(net_total))
    if is_demo:
        body["NMua_Ten"] = "Khách lẻ mẫu OC11 DEMO"
        body["GChu"] = "OC11 DEMO - Hóa đơn thử"
    else:
        b = buyer or {}
        body["NMua_Ten"] = str(b.get("name") or "").strip() or "Bán cho người tiêu dùng"
        for src_key, dst_key in (
            ("address", "NMua_DChi"),
            ("tax_code", "NMua_MST"),
            ("contact_name", "NMua_HVTNMHang"),
            ("email", "NMua_DCTDTu"),
            ("phone", "NMua_SDThoai"),
        ):
            val = str(b.get(src_key) or "").strip()
            if val:
                body[dst_key] = val
    return body


def invalid():
    return HTTPException(502, "Phản hồi từ Mắt Bão không khớp. Kiểm tra trên cổng Mắt Bão, không gửi lại.")


def checked(result):
    if not isinstance(result, dict):
        raise invalid()
    code = result.get("errorCode")
    if code != 200 or result.get("success") is False:
        if code in (401, 403):
            raise HTTPException(401, "Kiểm tra tài khoản API Mắt Bão hoặc kết nối lại.")
        if type(code) is not int or not 0 < code < 1000:
            raise invalid()
        raise HTTPException(502, f"Mắt Bão trả mã {code}. Kiểm tra trạng thái trước khi tiếp tục.")
    return result.get("data")


def client_for_request():
    return httpx.Client(timeout=35, follow_redirects=False)


def call(path, body=None, token=None, *, base_url: str = BASE):
    headers = {"Accept-Encoding": "identity"}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        with client_for_request() as client:
            with client.stream("GET" if body is None else "POST", base_url + path,
                               json=body, headers=headers,
                               timeout=100 if path == "invoice/download-invoice" else 35) as res:
                if res.status_code in (401, 403):
                    raise HTTPException(401, "Cần kết nối lại Mắt Bão.")
                if res.status_code != 200:
                    raise invalid()
                raw = bytearray()
                for chunk in res.iter_bytes():
                    raw.extend(chunk)
                    if len(raw) > LIMIT:
                        raise invalid()
        return checked(json.loads(raw))
    except (httpx.ConnectError, httpx.ConnectTimeout):
        raise NotSent(502, "Không kết nối được Mắt Bão. Kiểm tra mạng rồi thử lại.") from None
    except (httpx.HTTPError, ValueError, RecursionError):
        raise HTTPException(502, "Không đọc được kết quả từ Mắt Bão. Hãy tra lại theo mã.") from None


def login(credentials, *, base_url: str = BASE):
    result = call("auth/login", credentials, base_url=base_url)
    token = result.get("accessToken") if isinstance(result, dict) else None
    if not isinstance(token, str) or not token.isascii() or not token.isprintable() or not token:
        raise invalid()
    return token


def remaining(token, *, base_url: str = BASE, template: str = "2", series: str = SERIES,
              year: str | int | None = None):
    target_year = str(year or today()[:4])
    rows = call(f"invoice/templates?year={target_year}", token=token, base_url=base_url)
    if not isinstance(rows, list):
        raise invalid()
    for row in rows:
        if isinstance(row, dict) and row.get("khmshDon") == template and row.get("khhDon") == series:
            count = row.get("cLai")
            if type(count) is int and count >= 0:
                return count
            raise invalid()
    return 0


def match(row, ref, *, template: str = "2", series: str = SERIES):
    if (not isinstance(row, dict) or row.get("khmshDon") != template or row.get("khhDon") != series
            or row.get("mtChieu") != ref or row.get("maTraCuu") != ref
            or not isinstance(row.get("maSoHDon"), str) or not 0 < len(row["maSoHDon"]) <= 512
            or type(row.get("shDon")) is not int or row["shDon"] < 0):
        raise invalid()
    return row


def issue(token, payload, *, base_url: str = BASE, template: str = "2", series: str = SERIES):
    result = call("invoice/create-invoice", [payload], token, base_url=base_url)
    if not isinstance(result, list) or len(result) != 1:
        raise invalid()
    return match(checked(result[0]), payload["MTChieu"], template=template, series=series)


def detail(token, ref, total, *, base_url: str = BASE, template: str = "2", series: str = SERIES):
    result = call("invoice/invoice-detail-batch", {
        "loai": 1, "mauSo": template, "kiHieu": series, "danhSach": [ref]
    }, token, base_url=base_url)
    rows = result.get("invoices") if isinstance(result, dict) else None
    if rows == []:
        raise NotFound(409, "Chưa tìm thấy mã hóa đơn. Chờ rồi tra lại, không phát hành lại.")
    if not isinstance(rows, list) or len(rows) != 1:
        raise invalid()
    row = match(rows[0], ref, template=template, series=series)
    if "tgTTTBSo" in row and row["tgTTTBSo"] != total:
        raise invalid()
    return row


def verify_lines(root, expected):
    lines = root.findall(".//{*}DSHHDVu/{*}HHDVu")
    if len(lines) != len(expected):
        raise invalid()
    for line, item in zip(lines, expected):
        if item.get("TChat") == 3:
            if line.findtext("{*}TChat") != "3" or line.findtext("{*}THHDVu") != item["THHDVu"]:
                raise invalid()
            if Decimal(line.findtext("{*}ThTien")) != Decimal(str(item["ThTien"])):
                raise invalid()
            continue
        for field in ("THHDVu", "DVTinh"):
            if line.findtext("{*}" + field) != item[field]:
                raise invalid()
        for field in ("SLuong", "DGia", "ThTien"):
            if Decimal(line.findtext("{*}" + field)) != Decimal(str(item[field])):
                raise invalid()


def download(token, ref, invoice_id, number, expected, *, from_order,
             base_url: str = BASE, template: str = "2", series: str = SERIES):
    result = call("invoice/download-invoice", {"MaSoHDon": invoice_id, "MaTraCuu": ref},
                  token, base_url=base_url)
    try:
        xml = base64.b64decode(result["data_XML_Base64"], validate=True)
        pdf = base64.b64decode(result["data_PDF_Base64"], validate=True)
        if b"<!DOCTYPE" in xml.upper() or not pdf.startswith(b"%PDF-"):
            raise invalid()
        root = ElementTree.fromstring(xml)
        info = root.find(".//{*}DLHDon/{*}TTChung")
        if (info is None or info.findtext("{*}KHMSHDon") != template or info.findtext("{*}KHHDon") != series
                or int(info.findtext("{*}SHDon")) != number
                or Decimal(root.findtext(".//{*}TToan/{*}TgTTTBSo")) != expected["TgTTTBSo"]):
            raise invalid()
        if from_order:
            if (info.findtext("{*}NLap") != expected["NLap"][:10]
                    or info.findtext("{*}HTTToan") != expected["HTTToan"]):
                raise invalid()
            verify_lines(root, expected["DSHHDVu"])
    except (TypeError, ValueError, KeyError, InvalidOperation, binascii.Error, ElementTree.ParseError):
        raise invalid() from None
    return {"pdf": pdf, "xml": xml}
