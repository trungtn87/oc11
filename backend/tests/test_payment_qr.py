"""VietQR interoperability, exact invoice amount and read-only estimate printing."""
import binascii
from codecs import BOM_UTF8
from pathlib import Path
import sqlite3
from subprocess import CompletedProcess
from tempfile import NamedTemporaryFile
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from backend.app import pos
from backend.app.main import app
from backend.app.payment_qr import QR_PRINT_PREFIX, build_vietqr_payload
from backend.tests.test_pos import seed_menu


# Expected payloads from the official VietQR SDK's test vectors:
# https://github.com/vietqr/vietqr-node/blob/main/test/index.js
@pytest.mark.parametrize("bank_bin,account,amount,memo,expected", [
    ("970416", "123456789", 150000, "thanh toan",
     "00020101021238530010A0000007270123000697041601091234567890208QRIBFTTA"
     "530370454061500005802VN62140810thanh toan6304565D"),
    ("970422", "0123456789", 10000, "",
     "00020101021238540010A00000072701240006970422011001234567890208QRIBFTTA"
     "53037045405100005802VN630440A9"),
    ("970415", "113366668888", 790000, "dong qop quy vac xin",
     "00020101021238560010A0000007270126000697041501121133666688880208QRIBFTTA"
     "530370454067900005802VN62240820dong qop quy vac xin6304528C"),
])
def test_payload_matches_official_vietqr_vectors(bank_bin, account, amount, memo, expected):
    payload = build_vietqr_payload(bank_bin, account, amount, memo)
    assert payload == expected
    assert binascii.crc_hqx(payload[:-4].encode("ascii"), 0xFFFF) == int(payload[-4:], 16)


@pytest.mark.parametrize("amount", [0, -1, 1.5, True, "150000", 10_000_000_000_000])
def test_payload_rejects_invalid_amounts(amount):
    with pytest.raises(ValueError):
        build_vietqr_payload("970422", "0012345678", amount, "OC11 BH000001")


@pytest.mark.parametrize("bank_bin,account,memo", [
    ("MBBank", "0012345678", "OC11 BH000001"),
    ("９７０４２２", "0012345678", "OC11 BH000001"),
    ("970422", "123 456", "OC11 BH000001"),
    ("970422", "1" * 20, "OC11 BH000001"),
    ("970422", "0012345678", "OC11\n__OC11_QR__"),
    ("970422", "0012345678", "Hóa đơn"),
    ("970422", "0012345678", "A" * 51),
])
def test_payload_rejects_ambiguous_or_unsafe_transfer_fields(bank_bin, account, memo):
    with pytest.raises(ValueError):
        build_vietqr_payload(bank_bin, account, 150000, memo)


def bank_input(name="Nhận chuyển khoản", **overrides):
    return {
        "name": name, "type": "BANK", "bank_bin": "970422", "bank_name": "MB",
        "account_number": "001234567890", "account_name": "NGUYEN VAN TEST",
        "is_active": True, "is_default": False, **overrides,
    }


@pytest.fixture
def checkout(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "data"))
    with TestClient(app) as client:
        menu_id = seed_menu(db_path)
        default = client.post("/api/fund-accounts", json=bank_input(
            "Ngân hàng mặc định", account_number="999999999", is_default=True,
        ))
        assert default.status_code == 201, default.text
        selected = client.post("/api/fund-accounts", json=bank_input())
        assert selected.status_code == 201, selected.text
        sale = client.post("/api/sales/orders", json={
            "order_type": "TAKEAWAY",
            "items": [{"menu_item_id": menu_id, "quantity": 2,
                       "surcharges": [{"name": "Thêm sốt", "amount": 5000}]}],
            "surcharges": [{"name": "Phụ thu", "amount": 8000}],
        })
        assert sale.status_code == 201, sale.text
        yield client, db_path, sale.json(), selected.json()


def request_body(order, account, *, printing=False):
    result = {"fund_account_id": account["id"], "expected_total_amount": order["total_amount"]}
    if printing:
        result["expected_qr_payload"] = build_vietqr_payload(
            account["bank_bin"], account["account_number"], order["total_amount"],
            "OC11 " + order["order_code"],
        )
    return result


def database_snapshot(db_path):
    with sqlite3.connect(db_path) as connection:
        return tuple(connection.iterdump())


def test_preview_uses_selected_bank_exact_order_total_and_does_not_write(checkout):
    client, db_path, order, account = checkout
    before = database_snapshot(db_path)
    response = client.post(f"/api/pos/orders/{order['id']}/payment-qr", json=request_body(order, account))
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["fund_account_id"] == account["id"]
    assert result["account_number"] == "001234567890"
    assert result["amount"] == order["total_amount"] == 173000
    assert result["transfer_content"] == f"OC11 {order['order_code']}"
    assert result["bank_name"] == "MBBank"  # canonical BIN name, not the free-text label
    assert result["bank_bin"] == "970422"
    assert "001234567890" in result["qr_payload"]
    assert "999999999" not in result["qr_payload"]
    assert "5406173000" in result["qr_payload"]
    assert database_snapshot(db_path) == before


def test_print_includes_the_estimate_and_qr_and_retry_does_not_settle(checkout, monkeypatch):
    client, db_path, order, account = checkout
    client.put("/api/pos/settings", json={
        "kitchen_printer_name": "Máy bếp", "cashier_printer_name": "Máy thu ngân",
        "send_kitchen_targets": "BOTH", "print_receipt_targets": "BOTH",
    })
    attempts = []

    def print_stub(printer, content):
        attempts.append((printer, content))
        return (False, "Máy in hết giấy") if len(attempts) == 1 else (True, None)

    monkeypatch.setattr("backend.app.pos.print_text", print_stub)
    before = database_snapshot(db_path)
    first = client.post(f"/api/pos/orders/{order['id']}/print-payment-qr", json=request_body(order, account, printing=True))
    assert first.status_code == 200 and first.json()["print_status"] == "FAILED"
    assert "hết giấy" in first.json()["error_message"]
    retried = client.post(f"/api/pos/orders/{order['id']}/print-payment-qr", json=request_body(order, account, printing=True))
    assert retried.status_code == 200 and retried.json()["print_status"] == "PRINTED"
    assert [printer for printer, _ in attempts] == ["Máy thu ngân", "Máy thu ngân"]
    assert attempts[0][1] == attempts[1][1]
    content = attempts[0][1]
    assert "PHIẾU TẠM TÍNH" in content and "Ốc luộc" in content
    assert "Thêm sốt" in content and "Phụ thu" in content
    assert "TỔNG THANH TOÁN: 173.000 đ" in content
    assert "Số tiền chuyển: 173.000 đ" in content
    assert "Ngân hàng: MBBank" in content and "Số tài khoản: 001234567890" in content
    assert "Chủ tài khoản: NGUYEN VAN TEST" in content
    assert f"Nội dung: OC11 {order['order_code']}" in content
    assert "CHƯA THANH TOÁN" in content and "ĐÃ THANH TOÁN" not in content
    assert "000201010212" not in content  # not a text-only imitation of a QR
    marker = next(line for line in content.splitlines() if line.startswith(QR_PRINT_PREFIX))
    matrix = marker[len(QR_PRINT_PREFIX):].split("/")
    assert len(matrix) > 29 and all(len(row) == len(matrix) for row in matrix)
    assert all(set(row) <= {"0", "1"} for row in matrix)
    assert all(set(row) == {"0"} for row in matrix[:4] + matrix[-4:])
    assert all(row[:4] == row[-4:] == "0000" for row in matrix)
    assert database_snapshot(db_path) == before
    assert client.get(f"/api/sales/orders/{order['id']}").json()["status"] == "OPEN"


def test_windows_qr_estimate_preserves_the_square_matrix_in_the_spool_file(checkout, monkeypatch):
    client, db_path, order, account = checkout
    client.put("/api/pos/settings", json={"cashier_printer_name": "XP-80C"})

    def windows_tempfile(*args, **kwargs):
        # Windows translates each LF to CRLF in text mode when newline is None.
        if kwargs.get("newline") is None:
            kwargs["newline"] = "\r\n"
        return NamedTemporaryFile(*args, **kwargs)

    def receive_spool_file(command, **kwargs):
        assert command[0] == "powershell"
        assert command[7] == "XP-80C"
        raw = Path(command[8]).read_bytes()
        assert raw.startswith(BOM_UTF8)

        # Match File.ReadAllText followed by Print's C# line splitting. Python
        # read_text/splitlines would swallow the extra CR and miss the regression.
        content = raw.decode("utf-8-sig").replace("\r\n", "\n")
        marker = next(line for line in content.split("\n") if line.startswith(QR_PRINT_PREFIX))
        rows = marker[len(QR_PRINT_PREFIX):].split("/")
        assert rows and set(map(len, rows)) == {len(rows)}
        assert all(set(row) <= {"0", "1"} for row in rows)
        assert "PHIẾU TẠM TÍNH" in content and "Số tiền chuyển: 173.000 đ" in content
        assert "CHƯA THANH TOÁN" in content
        return CompletedProcess(command, 0, stdout="", stderr="")

    monkeypatch.setattr(pos, "os", SimpleNamespace(name="nt"))
    monkeypatch.setattr(pos, "tempfile", SimpleNamespace(NamedTemporaryFile=windows_tempfile))
    monkeypatch.setattr(pos.subprocess, "run", receive_spool_file)
    before = database_snapshot(db_path)
    base = f"/api/pos/orders/{order['id']}"
    payload = request_body(order, account)
    preview = client.post(base + "/payment-qr", json=payload)
    assert preview.status_code == 200
    response = client.post(
        base + "/print-payment-qr",
        json={**payload, "expected_qr_payload": preview.json()["qr_payload"]},
    )
    assert response.status_code == 200 and response.json()["print_status"] == "PRINTED"
    assert database_snapshot(db_path) == before


@pytest.mark.parametrize("endpoint", ["payment-qr", "print-payment-qr"])
def test_stale_amount_or_client_amount_override_is_refused(checkout, endpoint, monkeypatch):
    client, db_path, order, account = checkout
    monkeypatch.setattr("backend.app.pos.print_text", lambda *_: pytest.fail("Must not print stale QR"))
    before = database_snapshot(db_path)
    url = f"/api/pos/orders/{order['id']}/{endpoint}"
    body = request_body(order, account, printing=endpoint == "print-payment-qr")
    response = client.post(url, json={**body, "expected_total_amount": order["total_amount"] - 1})
    assert response.status_code == 409 and "thay đổi" in response.json()["detail"]
    assert client.post(url, json={**body, "amount": 1}).status_code == 422
    assert client.post(url, json={"fund_account_id": account["id"]}).status_code == 422
    assert client.post(url, json={**body, "expected_total_amount": True}).status_code == 422
    assert database_snapshot(db_path) == before


@pytest.mark.parametrize("field,value", [
    ("bank_bin", None), ("account_number", None), ("account_number", "123 456"),
    ("account_name", "   "), ("is_active", 0), ("type", "CASH"),
])
def test_invalid_or_incomplete_selected_account_is_refused(checkout, field, value, monkeypatch):
    client, db_path, order, account = checkout
    monkeypatch.setattr("backend.app.pos.print_text", lambda *_: pytest.fail("Must not print invalid QR"))
    with sqlite3.connect(db_path) as connection:
        connection.execute(f"UPDATE fund_accounts SET {field} = ? WHERE id = ?", (value, account["id"]))
    for endpoint in ("payment-qr", "print-payment-qr"):
        response = client.post(f"/api/pos/orders/{order['id']}/{endpoint}",
                               json=request_body(order, account, printing=endpoint == "print-payment-qr"))
        assert response.status_code == 422, response.text


@pytest.mark.parametrize("order_status,settlement_status", [
    ("PAID", "PAID"), ("PAID", "DEBT"), ("VOID", "DEBT"),
])
def test_closed_debt_and_void_orders_cannot_create_or_print_collection_qr(
    checkout, order_status, settlement_status, monkeypatch,
):
    client, db_path, order, account = checkout
    monkeypatch.setattr("backend.app.pos.print_text", lambda *_: pytest.fail("Must not print closed order"))
    with sqlite3.connect(db_path) as connection:
        connection.execute("UPDATE sales_orders SET status = ?, settlement_status = ? WHERE id = ?",
                           (order_status, settlement_status, order["id"]))
    before = database_snapshot(db_path)
    for endpoint in ("payment-qr", "print-payment-qr"):
        response = client.post(f"/api/pos/orders/{order['id']}/{endpoint}",
                               json=request_body(order, account, printing=endpoint == "print-payment-qr"))
        assert response.status_code == 409, response.text
    assert database_snapshot(db_path) == before


def test_zero_total_missing_account_and_missing_order_are_refused(checkout):
    client, db_path, order, account = checkout
    body = request_body(order, account)
    assert client.post("/api/pos/orders/999999/payment-qr", json=body).status_code == 404
    assert client.post(f"/api/pos/orders/{order['id']}/payment-qr", json={
        **body, "fund_account_id": 999999,
    }).status_code == 404
    with sqlite3.connect(db_path) as connection:
        connection.execute("UPDATE sales_orders SET total_amount = 0 WHERE id = ?", (order["id"],))
    assert client.post(f"/api/pos/orders/{order['id']}/payment-qr", json={
        **body, "expected_total_amount": 0,
    }).status_code == 422


def test_plain_estimate_does_not_require_bank_details_or_include_qr(checkout, monkeypatch):
    client, db_path, order, _ = checkout
    with sqlite3.connect(db_path) as connection:
        connection.execute("UPDATE fund_accounts SET bank_bin = NULL")
    client.put("/api/pos/settings", json={"cashier_printer_name": "Thu ngân"})
    sent = []
    monkeypatch.setattr("backend.app.pos.print_text", lambda printer, content: (sent.append(content) or True, None))
    response = client.post(f"/api/pos/orders/{order['id']}/print-estimate")
    assert response.status_code == 200 and response.json()["print_status"] == "PRINTED"
    assert "PHIẾU TẠM TÍNH" in sent[0]
    assert QR_PRINT_PREFIX not in sent[0]


@pytest.mark.parametrize("changed", [
    {"account_number": "00987654321"},
    {"bank_bin": "970416", "bank_name": "ACB"},
])
def test_print_refuses_changed_recipient_after_preview(checkout, monkeypatch, changed):
    client, db_path, order, account = checkout
    url = f"/api/pos/orders/{order['id']}"
    preview = client.post(url + "/payment-qr", json=request_body(order, account)).json()
    edited = client.put(
        f"/api/fund-accounts/{account['id']}", json={**bank_input(), **changed},
    )
    assert edited.status_code == 200
    attempts = []
    monkeypatch.setattr("backend.app.pos.print_text", lambda *args: (attempts.append(args) or True, None))
    before = database_snapshot(db_path)
    old_request = {**request_body(order, account), "expected_qr_payload": preview["qr_payload"]}
    blocked = client.post(url + "/print-payment-qr", json=old_request)
    assert blocked.status_code == 409
    assert "tài khoản nhận tiền đã thay đổi" in blocked.json()["detail"]
    assert not attempts
    assert database_snapshot(db_path) == before

    settings = client.put("/api/pos/settings", json={"cashier_printer_name": "Thu ngân"})
    assert settings.status_code == 200
    with sqlite3.connect(db_path) as db:
        assert db.execute("SELECT action, entity_id FROM audit_log WHERE request_id=?",
                          (settings.headers["X-Request-ID"],)).fetchall() == [("SETTINGS_CHANGE", "printing")]
    # Start the read-only check after the audited printer change.
    before = database_snapshot(db_path)
    refreshed = client.post(url + "/payment-qr", json=request_body(order, account)).json()
    assert refreshed["qr_payload"] != preview["qr_payload"]
    printed = client.post(url + "/print-payment-qr", json={
        **request_body(order, account), "expected_qr_payload": refreshed["qr_payload"],
    })
    assert printed.status_code == 200 and printed.json()["print_status"] == "PRINTED"
    assert len(attempts) == 1
    assert database_snapshot(db_path) == before


def test_print_requires_the_previewed_payload(checkout, monkeypatch):
    client, _, order, account = checkout
    monkeypatch.setattr("backend.app.pos.print_text", lambda *_: pytest.fail("Unreviewed QR must not print"))
    response = client.post(f"/api/pos/orders/{order['id']}/print-payment-qr",
                           json=request_body(order, account))
    assert response.status_code == 422
