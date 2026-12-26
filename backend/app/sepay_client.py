"""SePay eInvoice v1. The HTTPS sandbox is the only remote destination."""
import base64
import json
import re
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP

import httpx
from fastapi import HTTPException

BASE = "https://einvoice-api-sandbox.sepay.vn/v1"
VN = timezone(timedelta(hours=7))
LIMIT = 12 * 1024 * 1024
ERRORS = {
    "EINVOICE_DOCUMENT_EXISTED": "Mã đã tồn tại. Đối soát theo mã hiện có.",
    "REGISTRATION_NOT_TAX_APPROVED": "Tài khoản chưa được duyệt đăng ký hóa đơn.",
    "REGISTRATION_NOT_COMPLETE": "Chưa hoàn tất đăng ký eInvoice.",
    "QUOTA_HAS_BEEN_USERD_UP": "Hết lượt phát hành thử.",
    "BILLING_IS_UNPAID": "Kiểm tra trạng thái gói eInvoice.",
    "INVOICE_DATE_BEFORE_TAX_APPROVAL": "Ngày lập trước ngày được duyệt.",
    "ISSUED_DATE_INVALID": "Ngày lập không hợp lệ.",
    "SELLER_STORE_NOT_FOUND": "Không tìm thấy địa điểm kinh doanh.",
    "SELLER_STORE_INACTIVE": "Địa điểm kinh doanh đã ngừng hoạt động.",
}


def now():
    return datetime.now(VN)


def series_type(series):
    if isinstance(series, str) and re.fullmatch(f"C{now():%y}[MT][A-Z]{{2}}", series):
        return "MTT" if series[3] == "M" else "STANDARD"
    return None


def sample(account, template, series, ref):
    lines = []
    for i, (name, gross) in enumerate((("Món mực", 150000), ("Sốt", 3000), ("Dịch vụ", 7000)), 1):
        line = dict(line_number=i, line_type=1, item_code=f"OC11TEST{i}", item_name=name,
                    unit="Suất", quantity=1, unit_price=gross)
        if template == "1":
            net = int((Decimal(gross) / Decimal("1.10")).quantize(Decimal(1), rounding=ROUND_HALF_UP))
            line.update(unit_price=net, tax_rate=10, tax_amount=gross-net)
        lines.append(line)
    return dict(provider_account_id=account, template_code=template, invoice_series=series,
                issued_date=now().strftime("%Y-%m-%d %H:%M:%S"), currency="VND", payment_method="TM",
                is_draft=True, reference_code=ref, buyer={"type": "personal", "name": "Khách lẻ mẫu OC11"},
                items=lines, total_amount=160000)


def invalid():
    return HTTPException(502, "Phản hồi SePay không hợp lệ. Kiểm tra lại trên cổng sandbox.")


def checked_code(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value):
        raise invalid()
    return value


def client_for_request():
    return httpx.Client(timeout=12, follow_redirects=False)


def call(path, *, token=None, credentials=None, body=None):
    # No redirects, arbitrary URLs, automatic write retries or raw provider errors.
    headers = {"Accept": "application/json", "Accept-Encoding": "identity"}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        with client_for_request() as client:
            method = "POST" if credentials or body is not None else "GET"
            timeout = 90 if "/download?" in path else 20
            with client.stream(method, BASE + path, headers=headers, auth=credentials, json=body, timeout=timeout) as response:
                status = response.status_code
                if status in (401, 403):
                    raise HTTPException(401, "Kiểm tra khóa eInvoice sandbox hoặc kết nối lại nếu phiên đã hết hạn.")
                raw = bytearray()
                for chunk in response.iter_bytes():
                    raw.extend(chunk)
                    if len(raw) > (LIMIT if "/download?" in path else 1024 * 1024):
                        raise invalid()
                result = json.loads(raw)
    except (httpx.HTTPError, OSError):
        raise HTTPException(502, "Không nhận được phản hồi từ SePay sandbox.") from None
    except (ValueError, TypeError, RecursionError):
        raise invalid() from None
    if not isinstance(result, dict):
        raise invalid()
    if not 200 <= status < 300 or result.get("success", True) is not True:
        error = result.get("error")
        code = error.get("code") if isinstance(error, dict) else result.get("code")
        message = ERRORS.get(str(code), f"SePay không xác nhận yêu cầu (HTTP {status}).")
        raise HTTPException(502, message)
    if not isinstance(result.get("data"), dict):
        raise invalid()
    return result["data"]


class Sandbox:
    mode = "SANDBOX"

    def __init__(self, client_id, secret):
        data = call("/token", credentials=(client_id, secret))
        token = data.get("access_token")
        if not isinstance(token, str) or not re.fullmatch(r"[!-~]{1,16384}", token):
            raise invalid()
        self.token = token

    def get(self, path):
        return call(path, token=self.token)

    def accounts(self):
        accounts = {}
        for page in range(1, 21):
            data = self.get(f"/provider-accounts?page={page}&per_page=20")
            if not isinstance(data.get("items"), list):
                raise invalid()
            for item in data["items"]:
                if isinstance(item, dict) and item.get("active") is True:
                    accounts[checked_code(item.get("id"))] = str(item.get("provider", ""))[:64]
            if not isinstance(data.get("paging"), dict) or not data["paging"].get("has_more"):
                break
        return accounts

    def templates(self, account):
        data = self.get("/provider-accounts/" + checked_code(account))
        if data.get("id") != account or data.get("active") is not True or not isinstance(data.get("templates"), list):
            raise invalid()
        return [(str(t.get("template_code")), t["invoice_series"]) for t in data["templates"]
                if isinstance(t, dict) and isinstance(t.get("invoice_series"), str)]

    def quota(self):
        value = str(self.get("/usage").get("quota_remaining"))
        if not re.fullmatch(r"[0-9]{1,12}", value):
            raise invalid()
        return int(value)

    def submit(self, action, payload):
        body = payload if action == "create" else {"reference_code": payload["reference_code"]}
        data = call("/invoices/" + action, token=self.token, body=body)
        return checked_code(data.get("tracking_code"))

    def status(self, action, tracking, ref):
        if tracking:
            return self.get(f"/invoices/{action}/check/{checked_code(tracking)}")
        return {"status": "Success", "invoice": self.get("/invoices/" + checked_code(ref))}

    def download(self, tracking, kind, payload):
        data = self.get(f"/invoices/{checked_code(tracking)}/download?type={kind}")
        if data.get("file_type") != kind or not isinstance(data.get("content"), str):
            raise invalid()
        try:
            content = base64.b64decode(data["content"], validate=True)
        except ValueError:
            raise invalid() from None
        if kind == "pdf" and content.startswith(b"%PDF-"):
            return content
        if kind == "xml" and content.removeprefix(b"\xef\xbb\xbf").lstrip().startswith(b"<"):
            return content
        raise invalid()
