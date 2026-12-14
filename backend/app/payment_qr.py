"""Offline VietQR account transfers and a printer-safe QR matrix.

The NAPAS account-transfer TLV layout and CRC match VietQR's reference SDK:
https://github.com/vietqr/vietqr-node/blob/main/lib/payload.js
No account or invoice data is sent to a QR image service.
"""
from __future__ import annotations

import binascii
import re

import qrcode
from qrcode.constants import ERROR_CORRECT_M


QR_PRINT_PREFIX = "__OC11_QR__\t"


def _tlv(tag: str, value: str) -> str:
    # QR transfer fields below are ASCII; character count is also byte count.
    if len(value) > 99:
        raise ValueError("Thông tin chuyển khoản vượt quá độ dài cho phép.")
    return f"{tag}{len(value):02d}{value}"


def build_vietqr_payload(
    bank_bin: str, account_number: str, amount: int, transfer_content: str = "",
) -> str:
    """Build NAPAS QRIBFTTA (account transfer), including exact VND amount."""
    if not re.fullmatch(r"[0-9]{6}", bank_bin):
        raise ValueError("Chọn ngân hàng VietQR cho tài khoản nhận tiền.")
    if not re.fullmatch(r"[A-Za-z0-9]{1,19}", account_number):
        raise ValueError("Số tài khoản VietQR phải gồm 1–19 chữ hoặc số, không có dấu cách.")
    if type(amount) is not int or not 0 < amount <= 9_999_999_999_999:
        raise ValueError("Số tiền tạo QR phải là số nguyên dương, tối đa 13 chữ số.")
    if transfer_content and not re.fullmatch(r"[A-Za-z0-9 ]{1,50}", transfer_content):
        raise ValueError("Nội dung chuyển khoản chỉ gồm chữ không dấu, số và dấu cách, tối đa 50 ký tự.")

    beneficiary = _tlv("00", bank_bin) + _tlv("01", account_number)
    merchant = _tlv("00", "A000000727") + _tlv("01", beneficiary) + _tlv("02", "QRIBFTTA")
    payload = (
        _tlv("00", "01") + _tlv("01", "12") + _tlv("38", merchant)
        + _tlv("53", "704") + _tlv("54", str(amount)) + _tlv("58", "VN")
    )
    if transfer_content:
        payload += _tlv("62", _tlv("08", transfer_content))
    payload += "6304"
    return payload + f"{binascii.crc_hqx(payload.encode('ascii'), 0xFFFF):04X}"


def qr_matrix(payload: str) -> list[list[bool]]:
    """Return a normal QR matrix with its required four-module white border."""
    code = qrcode.QRCode(error_correction=ERROR_CORRECT_M, box_size=1, border=4)
    code.add_data(payload)
    code.make(fit=True)
    return code.get_matrix()


def payment_qr_print_lines(payment: dict) -> list[str]:
    """Only the generated binary matrix enters the native printer protocol."""
    matrix = qr_matrix(payment["qr_payload"])
    encoded = "/".join("".join("1" if cell else "0" for cell in row) for row in matrix)

    def single_line(value: object) -> str:
        return " ".join(str(value or "").split())

    amount_label = f"{payment['amount']:,}".replace(",", ".") + " đ"
    return [
        "QUÉT QR CHUYỂN KHOẢN",
        QR_PRINT_PREFIX + encoded,
        "Ngân hàng: " + single_line(payment["bank_name"]),
        "Số tài khoản: " + single_line(payment["account_number"]),
        "Chủ tài khoản: " + single_line(payment["account_name"]),
        "Số tiền chuyển: " + amount_label,
        "Nội dung: " + single_line(payment["transfer_content"]),
        "Vui lòng kiểm tra người nhận trước khi chuyển tiền.",
    ]
