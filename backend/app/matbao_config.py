"""Local .env configuration for Mắt Bão e-invoice API.

Settings live in `data/einvoice.env` (or `OC11_EINVOICE_ENV_PATH` override) so
operators can update URL, mode, template, series, or credentials either from
Web Admin -> Cài đặt -> Kết nối HĐĐT or by editing the file directly on disk.
Secrets are never synced to cloud D1 and never returned by public getters.
"""
from __future__ import annotations

import os
import re
import shutil
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import RLock
from typing import Literal
from urllib.parse import urlsplit

from fastapi import HTTPException

from . import matbao_client as mb
from .settings import get_data_dir

DEFAULT_DEMO_URL = "https://demo-api-hddt.matbao.in:11443/api/"
DEFAULT_TEMPLATE_CODE = "2"
DEFAULT_INVOICE_SERIES = "C26MTT"


def default_demo_series() -> str:
    day = mb.today()
    return f"C{day[2:4]}MTT" if len(day) >= 4 and day[:4].isdigit() else DEFAULT_INVOICE_SERIES

_lock = RLock()
_ENV_LINE_RE = re.compile(r"^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$")


def get_env_path() -> Path:
    override = os.getenv("OC11_EINVOICE_ENV_PATH")
    if override:
        return Path(override)
    return get_data_dir() / "einvoice.env"


@dataclass(frozen=True)
class MatBaoEnvConfig:
    mode: Literal["DEMO", "PRODUCTION"]
    api_url: str
    tax_code: str
    username: str
    password: str
    template_code: str
    invoice_series: str
    env_path: str
    file_exists: bool
    read_error: str | None = None
    preserved_backup: str | None = None

    @property
    def ready(self) -> bool:
        return bool(
            not self.read_error
            and _valid_https_url(self.api_url)
            and self.tax_code
            and self.username
            and self.password
            and self.template_code
            and self.invoice_series
        )


def _valid_https_url(url: str) -> bool:
    if not url or any(ch.isspace() for ch in url):
        return False
    parts = urlsplit(url)
    return parts.scheme == "https" and bool(parts.netloc) and not parts.query and not parts.fragment


def mode_url_error(mode: str, url: str) -> str | None:
    """DEMO must never reach the live server, nor PRODUCTION the demo one."""
    host = (urlsplit(url).hostname or "").lower()
    demo_host = urlsplit(DEFAULT_DEMO_URL).hostname
    if mode == "DEMO" and host != demo_host:
        return f"Chế độ DEMO chỉ dùng được với máy chủ thử {DEFAULT_DEMO_URL}. Hãy sửa URL API."
    if mode == "PRODUCTION" and host == demo_host:
        return "Chế độ chính thức không dùng được URL của máy chủ DEMO. Hãy nhập URL API chính thức."
    return None


def series_year_error(series: str, year: str) -> str | None:
    """The two digits after C/K in an invoice series are the year of issue."""
    match = re.match(r"^\d?[CK](\d{2})", series.strip().upper())
    if match and match.group(1) != year[2:4]:
        return (
            f"Ký hiệu {series} dành cho năm 20{match.group(1)}, không dùng được cho năm {year[:4]}. "
            "Hãy lấy ký hiệu mới từ Mắt Bão và cập nhật trong Cài đặt → Kết nối HĐĐT."
        )
    return None


def seller_tax_code_error(
    mode: str,
    env_tax_code: str,
    other_tax_code: str | None,
    *,
    source_label: str = "Cài đặt HĐĐT",
) -> str | None:
    """In PRODUCTION, einvoice.env MST must match the declared seller MST when both exist."""
    if mode != "PRODUCTION":
        return None
    env_mst = (env_tax_code or "").strip()
    other_mst = (other_tax_code or "").strip()
    if env_mst and other_mst and env_mst != other_mst:
        return (
            f"MST trong einvoice.env ({env_mst}) không khớp MST người bán trong {source_label} ({other_mst}). "
            "Hãy kiểm tra lại trước khi phát hành hóa đơn chính thức."
        )
    return None


def demo_tax_code_note(mode: str, env_tax_code: str, settings_tax_code: str | None) -> str | None:
    """DEMO uses Mắt Bão's sandbox MST, which usually differs from the shop's real MST."""
    if mode != "DEMO":
        return None
    env_mst = (env_tax_code or "").strip()
    other_mst = (settings_tax_code or "").strip()
    if env_mst and other_mst and env_mst != other_mst:
        return (
            f"Chế độ DEMO đang dùng MST thử ({env_mst}), khác MST người bán của quán ({other_mst}). "
            "Vẫn phát hành thử DEMO bình thường; khi chuyển sang Chính thức bắt buộc phải khớp."
        )
    return None


def _normalize_api_url(raw: str) -> str:
    url = raw.strip()
    if not url:
        return ""
    if not url.endswith("/"):
        url += "/"
    return url


def _reject_control(value: str, label: str, max_len: int) -> str:
    if len(value) > max_len:
        raise HTTPException(422, f"{label} quá dài (tối đa {max_len} ký tự).")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
        raise HTTPException(422, f"{label} chứa ký tự điều khiển không hợp lệ.")
    return value


def _parse_value(raw: str) -> str:
    text = raw.strip()
    if len(text) >= 2 and text[0] == text[-1] == '"':
        inner = text[1:-1]
        out: list[str] = []
        i = 0
        while i < len(inner):
            ch = inner[i]
            if ch == "\\" and i + 1 < len(inner) and inner[i + 1] in ('"', "\\"):
                out.append(inner[i + 1])
                i += 2
            else:
                out.append(ch)
                i += 1
        return "".join(out)
    if len(text) >= 2 and text[0] == text[-1] == "'":
        return text[1:-1]
    if " #" in text:
        text = text.split(" #", 1)[0].rstrip()
    return text


def _read_env_file(path: Path) -> tuple[dict[str, str], str | None]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values, None
    try:
        raw_bytes = path.read_bytes()
    except OSError:
        return values, (
            "Không đọc được file einvoice.env. Kiểm tra quyền truy cập file rồi thử lại, "
            "hoặc nhập cấu hình mới và bấm Lưu để ghi đè."
        )
    if raw_bytes.startswith((b"\xff\xfe", b"\xfe\xff")) or b"\x00" in raw_bytes:
        return values, (
            "File einvoice.env đang lưu ở mã hóa UTF-16 hoặc có dữ liệu nhị phân không hợp lệ "
            "(OC11 yêu cầu UTF-8). Hãy mở file bằng Notepad và lưu lại dạng UTF-8, "
            "hoặc nhập lại cấu hình và bấm Lưu để ghi đè (file cũ sẽ được sao lưu dự phòng)."
        )
    try:
        content = raw_bytes.decode("utf-8-sig")
    except UnicodeDecodeError:
        return values, (
            "File einvoice.env không đúng mã hóa UTF-8 (có thể đang lưu dạng ANSI có dấu hoặc UTF-16). "
            "Hãy mở file bằng Notepad và lưu lại dạng UTF-8, "
            "hoặc nhập lại cấu hình và bấm Lưu để ghi đè (file cũ sẽ được sao lưu dự phòng)."
        )
    for line in content.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        match = _ENV_LINE_RE.match(stripped)
        if match:
            values[match.group(1)] = _parse_value(match.group(2))
    return values, None


def _format_value(value: str) -> str:
    if not value:
        return ""
    needs_quotes = (
        value != value.strip()
        or any(ch.isspace() or ch in ('#', '"', "'", "\\") for ch in value)
    )
    if not needs_quotes:
        return value
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _lookup(file_values: dict[str, str], key: str, default: str = "") -> str:
    if key in file_values:
        return file_values[key].strip()
    env_val = os.getenv(key)
    if env_val is not None:
        return env_val.strip()
    return default


def load_matbao_config() -> MatBaoEnvConfig:
    with _lock:
        path = get_env_path()
        file_exists = path.is_file()
        raw, read_error = _read_env_file(path)

    if read_error:
        # Never silently fall back to misread values or process env when the file itself is corrupted.
        return MatBaoEnvConfig(
            mode="DEMO",
            api_url=DEFAULT_DEMO_URL,
            tax_code="",
            username="",
            password="",
            template_code=DEFAULT_TEMPLATE_CODE,
            invoice_series=default_demo_series(),
            env_path=str(path),
            file_exists=file_exists,
            read_error=read_error,
        )

    mode_raw = _lookup(raw, "MATBAO_MODE", "DEMO").upper()
    mode: Literal["DEMO", "PRODUCTION"] = "PRODUCTION" if mode_raw == "PRODUCTION" else "DEMO"
    default_url = DEFAULT_DEMO_URL if mode == "DEMO" else ""
    api_url = _normalize_api_url(_lookup(raw, "MATBAO_API_URL", default_url))
    tax_code = _lookup(raw, "MATBAO_TAX_CODE")
    username = _lookup(raw, "MATBAO_API_USER")
    password = raw["MATBAO_API_PASSWORD"] if "MATBAO_API_PASSWORD" in raw else (os.getenv("MATBAO_API_PASSWORD") or "")
    template_code = _lookup(raw, "MATBAO_TEMPLATE_CODE", DEFAULT_TEMPLATE_CODE)
    invoice_series = _lookup(raw, "MATBAO_INVOICE_SERIES", default_demo_series())

    return MatBaoEnvConfig(
        mode=mode,
        api_url=api_url,
        tax_code=tax_code,
        username=username,
        password=password,
        template_code=template_code,
        invoice_series=invoice_series,
        env_path=str(path),
        file_exists=file_exists,
    )


def save_matbao_config(
    *,
    mode: Literal["DEMO", "PRODUCTION"],
    api_url: str,
    tax_code: str,
    username: str,
    password: str | None = None,
    template_code: str,
    invoice_series: str,
    clear_password: bool = False,
) -> MatBaoEnvConfig:
    if mode not in ("DEMO", "PRODUCTION"):
        raise HTTPException(422, "Chế độ phải là DEMO hoặc PRODUCTION.")
    norm_url = _normalize_api_url(_reject_control(api_url.strip(), "URL API", 300))
    if not _valid_https_url(norm_url):
        raise HTTPException(422, "URL API phải bắt đầu bằng https:// và không chứa khoảng trắng hay tham số.")
    mismatch = mode_url_error(mode, norm_url)
    if mismatch:
        raise HTTPException(422, mismatch)
    clean_tax = _reject_control(tax_code.strip(), "Mã số thuế", 40)
    clean_user = _reject_control(username.strip(), "Tên đăng nhập API", 256)
    clean_tpl = _reject_control(template_code.strip(), "Mẫu số hóa đơn", 40)
    clean_series = _reject_control(invoice_series.strip(), "Ký hiệu hóa đơn", 40)
    if not clean_tpl:
        raise HTTPException(422, "Vui lòng nhập Mẫu số hóa đơn (VD: 2).")
    if not clean_series:
        raise HTTPException(422, "Vui lòng nhập Ký hiệu hóa đơn (VD: C26MTT hoặc C27MHS).")

    preserved_name: str | None = None
    with _lock:
        current = load_matbao_config()
        if clear_password:
            final_password = ""
        elif password is not None:
            final_password = _reject_control(password, "Mật khẩu API", 256)
        elif current.read_error:
            final_password = ""
        else:
            final_password = current.password

        path = get_env_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        lines = [
            "# Cấu hình API hóa đơn điện tử Mắt Bão (chỉ lưu cục bộ trên máy thu ngân).",
            "# Có thể sửa trực tiếp file này bằng Notepad hoặc trong Cài đặt -> Kết nối HĐĐT.",
            "# Thay đổi có hiệu lực ngay, KHÔNG đồng bộ lên cloud và KHÔNG cần sửa code.",
            "",
            f"MATBAO_MODE={_format_value(mode)}",
            f"MATBAO_API_URL={_format_value(norm_url)}",
            f"MATBAO_TEMPLATE_CODE={_format_value(clean_tpl)}",
            f"MATBAO_INVOICE_SERIES={_format_value(clean_series)}",
            f"MATBAO_TAX_CODE={_format_value(clean_tax)}",
            f"MATBAO_API_USER={_format_value(clean_user)}",
            f"MATBAO_API_PASSWORD={_format_value(final_password)}",
            "",
        ]
        with NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent, suffix=".env.tmp", delete=False
        ) as handle:
            temp = Path(handle.name)
            handle.write("\n".join(lines))
        try:
            if current.read_error and path.is_file():
                stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
                backup_path = path.parent / f"{path.name}.{stamp}.bak"
                idx = 0
                while backup_path.exists():
                    idx += 1
                    backup_path = path.parent / f"{path.name}.{stamp}-{idx}.bak"
                shutil.copy2(path, backup_path)
                preserved_name = backup_path.name
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)

    loaded = load_matbao_config()
    return replace(loaded, preserved_backup=preserved_name) if preserved_name else loaded


def public_config(cfg: MatBaoEnvConfig) -> dict:
    return {
        "mode": cfg.mode,
        "api_url": cfg.api_url,
        "tax_code": cfg.tax_code,
        "username": cfg.username,
        "template_code": cfg.template_code,
        "invoice_series": cfg.invoice_series,
        "has_password": bool(cfg.password),
        "ready": cfg.ready,
        "env_path": cfg.env_path,
        "file_exists": cfg.file_exists,
        "read_error": cfg.read_error,
        "preserved_backup": cfg.preserved_backup,
    }
