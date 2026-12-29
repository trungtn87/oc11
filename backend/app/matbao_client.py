"""Matbao-invoice REST v1.0.1. Synthetic sales invoice, DEMO only."""
import base64
import binascii
import json
from datetime import datetime, timedelta, timezone
from xml.etree import ElementTree

import httpx
from fastapi import HTTPException

BASE = "https://demo-api-hddt.matbao.in:11443/api/"
SERIES = "C26MTT"
LIMIT = 16 * 1024 * 1024


def today():
    return datetime.now(timezone(timedelta(hours=7))).date().isoformat()


def sample(ref, day):
    items = []
    for i, (name, unit, qty, price) in enumerate([
        ("Mực hấp", "kg", 2, 150000), ("Phụ thu món Sốt", "Lần", 1, 3000),
        ("Phụ thu Dịch vụ", "Lần", 1, 7000)
    ], 1):
        amount = qty * price
        items.append(dict(TChat=1, STT=i, MHHDVu=f"OC11TEST{i}", THHDVu=name,
                          DVTinh=unit, SLuong=qty, DGia=price, ThTienChuaCK=amount,
                          TLCKhau=0, STCKhau=0, ThTien=amount, TSuat=-2, TThue=0, TgTien=amount))
    total = sum(x["TgTien"] for x in items)
    return dict(KHMSHDon="2", KHHDon=SERIES, MaTraCuu=ref, MTChieu=ref,
                KTraMTChieuTrung=1, KTraMaTraCuuTrung=0, NLap=day+"T00:00:00",
                LoaiHDon=1, TCHDon=0, LoaiTraHang=0, DVTTe=704, TGia=1, HTTToan="TM",
                NMua_Ten="Khách lẻ mẫu OC11 DEMO", GChu="OC11 DEMO - Dữ liệu giả",
                DSHHDVu=items, TTCKTMai=0, TGTKhac=0, TgThTien=total, TgTThue=0,
                TgTTTBSo=total, TgTTTBChu="Ba trăm mười nghìn đồng")


def invalid():
    return HTTPException(502, "Phản hồi DEMO không khớp. Kiểm tra trên cổng Mắt Bão, không gửi lại.")


def checked(result):
    if not isinstance(result, dict):
        raise invalid()
    code = result.get("errorCode")
    if code != 200 or result.get("success") is False:
        if code in (401, 403):
            raise HTTPException(401, "Kiểm tra tài khoản DEMO hoặc kết nối lại.")
        if type(code) is not int or not 0 < code < 1000:
            raise invalid()
        raise HTTPException(502, f"Mắt Bão DEMO trả mã {code}. Kiểm tra trạng thái trước khi tiếp tục.")
    return result.get("data")


def client_for_request():
    return httpx.Client(timeout=35, follow_redirects=False)


def call(path, body=None, token=None):
    headers = {"Accept-Encoding": "identity"}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        with client_for_request() as client:
            with client.stream("GET" if body is None else "POST", BASE + path,
                               json=body, headers=headers,
                               timeout=100 if path == "invoice/download-invoice" else 35) as res:
                if res.status_code in (401, 403):
                    raise HTTPException(401, "Cần kết nối lại Mắt Bão DEMO.")
                if res.status_code != 200:
                    raise invalid()
                raw = bytearray()
                for chunk in res.iter_bytes():
                    raw.extend(chunk)
                    if len(raw) > LIMIT:
                        raise invalid()
        return checked(json.loads(raw))
    except (httpx.HTTPError, ValueError, RecursionError):
        raise HTTPException(502, "Không đọc được kết quả Mắt Bão DEMO. Hãy tra lại theo mã.") from None


def login(credentials):
    result = call("auth/login", credentials)
    token = result.get("accessToken") if isinstance(result, dict) else None
    if not isinstance(token, str) or not token.isascii() or not token.isprintable() or not token:
        raise invalid()
    return token


def remaining(token):
    rows = call("invoice/templates?year=2026", token=token)
    if not isinstance(rows, list):
        raise invalid()
    for row in rows:
        if isinstance(row, dict) and row.get("khmshDon") == "2" and row.get("khhDon") == SERIES:
            count = row.get("cLai")
            if type(count) is int and count >= 0:
                return count
            raise invalid()
    return 0


def match(row, ref):
    if (not isinstance(row, dict) or row.get("khmshDon") != "2" or row.get("khhDon") != SERIES
            or row.get("mtChieu") != ref or row.get("maTraCuu") != ref
            or not isinstance(row.get("maSoHDon"), str) or not 0 < len(row["maSoHDon"]) <= 512
            or type(row.get("shDon")) is not int or row["shDon"] < 0):
        raise invalid()
    return row


def issue(token, payload):
    result = call("invoice/create-invoice", [payload], token)
    if not isinstance(result, list) or len(result) != 1:
        raise invalid()
    return match(checked(result[0]), payload["MTChieu"])


def detail(token, ref):
    result = call("invoice/invoice-detail-batch", {
        "loai": 1, "mauSo": "2", "kiHieu": SERIES, "danhSach": [ref]
    }, token)
    rows = result.get("invoices") if isinstance(result, dict) else None
    if rows == []:
        raise HTTPException(409, "Chưa tìm thấy mã thử. Chờ rồi tra lại, không phát hành lại.")
    if not isinstance(rows, list) or len(rows) != 1:
        raise invalid()
    row = match(rows[0], ref)
    if "tgTTTBSo" in row and row["tgTTTBSo"] != 310000:
        raise invalid()
    return row


def download(token, ref, invoice_id, number):
    result = call("invoice/download-invoice", {"MaSoHDon": invoice_id, "MaTraCuu": ref}, token)
    try:
        xml = base64.b64decode(result["data_XML_Base64"], validate=True)
        pdf = base64.b64decode(result["data_PDF_Base64"], validate=True)
        if b"<!DOCTYPE" in xml.upper() or not pdf.startswith(b"%PDF-"):
            raise invalid()
        root = ElementTree.fromstring(xml)
        info = root.find(".//{*}DLHDon/{*}TTChung")
        if (info is None or info.findtext("{*}KHMSHDon") != "2" or info.findtext("{*}KHHDon") != SERIES
                or int(info.findtext("{*}SHDon")) != number
                or float(root.findtext(".//{*}TToan/{*}TgTTTBSo")) != 310000):
            raise invalid()
    except (TypeError, ValueError, KeyError, binascii.Error, ElementTree.ParseError):
        raise invalid() from None
    return {"pdf": pdf, "xml": xml}
