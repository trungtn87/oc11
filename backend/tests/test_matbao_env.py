"""Local einvoice.env configuration and direct Mắt Bão PRODUCTION issuance tests."""
import base64
import json
import sqlite3

import httpx
import pytest
from fastapi.testclient import TestClient

from backend.app import matbao_client as mb
from backend.app import matbao_live
from backend.app.main import app
from backend.tests.test_sales import seed_sale_data


def local_client():
    return TestClient(
        app,
        base_url="http://127.0.0.1",
        client=("127.0.0.1", 1234),
        headers={"X-OC11-Local": "1"},
    )


def enable_einvoice(client):
    res = client.put("/api/einvoice/settings", json={
        "enabled": True,
        "seller_name": "HỘ KINH DOANH HẢI SẢN 11",
        "company_tax_code": "004087006348",
        "seller_address": "Cao Bằng",
    })
    assert res.status_code == 200, res.text


def _create_paid_order(client, ids, *, request_einvoice=True, invoice_buyer=None):
    created = client.post(
        "/api/sales/orders",
        json={"items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}]},
    )
    assert created.status_code == 201, created.text
    order = created.json()
    body = {
        "fund_account_id": ids["fund_account_id"],
        "actual_received_amount": order["total_amount"],
        "request_einvoice": request_einvoice,
    }
    if invoice_buyer:
        body["invoice_buyer"] = invoice_buyer
    paid = client.post(f"/api/sales/orders/{order['id']}/pay", json=body)
    assert paid.status_code == 200, paid.text
    return paid.json()


class _FakeStreamResp:
    def __init__(self, status_code: int, payload: dict):
        self.status_code = status_code
        self._raw = json.dumps(payload).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def iter_bytes(self):
        yield self._raw


class _FakeHttpxClient:
    def __init__(self, handler):
        self._handler = handler

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def stream(self, method, url, json=None, headers=None, timeout=None):
        return self._handler(method, url, json, headers)


def test_env_config_roundtrip_manual_edit_and_security(tmp_path, monkeypatch, cashier_client):
    db_path = tmp_path / "oc11.db"
    env_path = tmp_path / "einvoice.env"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("OC11_EINVOICE_ENV_PATH", str(env_path))
    matbao_live._clear_token()

    with local_client() as client:
        initial = client.get("/api/einvoice/matbao-config")
        assert initial.status_code == 200
        assert initial.json()["mode"] == "DEMO"
        assert initial.json()["ready"] is False
        assert initial.json()["file_exists"] is False
        assert "password" not in initial.json()

        bad = client.put("/api/einvoice/matbao-config", json={
            "mode": "PRODUCTION",
            "api_url": "http://insecure.example.com/api/",
            "tax_code": "004087006348",
            "username": "api_user",
            "password": "secret#value",
            "template_code": "2",
            "invoice_series": "C26MHS",
        })
        assert bad.status_code == 422

        saved = client.put("/api/einvoice/matbao-config", json={
            "mode": "PRODUCTION",
            "api_url": "https://api-hddt.matbao.in/api",
            "tax_code": "004087006348",
            "username": "api_user",
            "password": "secret#value",
            "template_code": "2",
            "invoice_series": "C26MHS",
        })
        assert saved.status_code == 200, saved.text
        data = saved.json()
        assert data["api_url"] == "https://api-hddt.matbao.in/api/"
        assert data["has_password"] is True
        assert data["ready"] is True
        assert data["file_exists"] is True
        assert "password" not in data
        assert env_path.is_file()
        assert 'MATBAO_API_PASSWORD="secret#value"' in env_path.read_text("utf-8")

        # Updating without password preserves the saved password.
        updated = client.put("/api/einvoice/matbao-config", json={
            "mode": "PRODUCTION",
            "api_url": "https://api-hddt.matbao.in/api/",
            "tax_code": "004087006348",
            "username": "api_user",
            "template_code": "2",
            "invoice_series": "C27MHS",
        })
        assert updated.status_code == 200
        assert updated.json()["has_password"] is True
        assert updated.json()["invoice_series"] == "C27MHS"
        assert 'MATBAO_API_PASSWORD="secret#value"' in env_path.read_text("utf-8")

        # Direct manual edit on disk takes effect immediately on next GET.
        text = env_path.read_text("utf-8").replace("C27MHS", "C28MHS")
        env_path.write_text(text, encoding="utf-8")
        reloaded = client.get("/api/einvoice/matbao-config").json()
        assert reloaded["invoice_series"] == "C28MHS"

    remote = cashier_client(app, client=("192.168.1.42", 50000))
    assert remote.get("/api/einvoice/matbao-config").status_code == 403
    assert remote.put("/api/einvoice/matbao-config", json={}).status_code == 403


def test_direct_production_issue_refresh_and_pdf(tmp_path, monkeypatch):
    monkeypatch.setattr(mb, "today", lambda: "2026-12-30")
    db_path = tmp_path / "oc11.db"
    env_path = tmp_path / "einvoice.env"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("OC11_EINVOICE_ENV_PATH", str(env_path))
    matbao_live._clear_token()

    calls = []
    sent_payloads = []
    total_holder = {"value": 0}
    ref_holder = {"ref": ""}

    def fake_handler(method, url, body, headers):
        calls.append((method, url))
        if url.endswith("/auth/login"):
            assert url == "https://api-hddt.matbao.in/api/auth/login"
            assert body == {"MST": "004087006348", "TDNhap": "api_user", "MKhau": "prod-pass"}
            return _FakeStreamResp(200, {"errorCode": 200, "success": True, "data": {"accessToken": "tok-1"}})
        if "/invoice/templates?year=" in url:
            assert url.endswith(f"year={mb.today()[:4]}")
            return _FakeStreamResp(200, {
                "errorCode": 200, "success": True,
                "data": [{"khmshDon": "2", "khhDon": "C26MHS", "cLai": 450}],
            })
        if url.endswith("/invoice/create-invoice"):
            item = body[0]
            sent_payloads.append(item)
            ref_holder["ref"] = item["MTChieu"]
            total_holder["value"] = item["TgTTTBSo"]
            return _FakeStreamResp(200, {
                "errorCode": 200, "success": True,
                "data": [{
                    "errorCode": 200, "success": True,
                    "data": {
                        "khmshDon": "2", "khhDon": "C26MHS",
                        "mtChieu": item["MTChieu"], "maTraCuu": item["MTChieu"],
                        "maSoHDon": "MB-EXT-1", "shDon": 1142, "maTThaiHDon": 3, "mccqt": "",
                    },
                }],
            })
        if url.endswith("/invoice/invoice-detail-batch"):
            assert body == {
                "loai": 1, "mauSo": "2", "kiHieu": "C26MHS", "danhSach": [ref_holder["ref"]],
            }
            return _FakeStreamResp(200, {
                "errorCode": 200, "success": True,
                "data": {
                    "invoices": [{
                        "khmshDon": "2", "khhDon": "C26MHS",
                        "mtChieu": ref_holder["ref"], "maTraCuu": ref_holder["ref"],
                        "maSoHDon": "MB-EXT-1", "shDon": 1142,
                        "maTThaiHDon": 4, "mccqt": "M2-26-PROD-1142",
                        "tgTTTBSo": total_holder["value"],
                    }],
                },
            })
        if url.endswith("/invoice/download-invoice"):
            xml = (
                f"<HDon><DLHDon><TTChung><KHMSHDon>2</KHMSHDon><KHHDon>C26MHS</KHHDon>"
                f"<SHDon>1142</SHDon></TTChung><TToan><TgTTTBSo>{total_holder['value']}</TgTTTBSo>"
                f"</TToan></DLHDon></HDon>"
            ).encode("utf-8")
            pdf = b"%PDF-1.4 mock-invoice"
            return _FakeStreamResp(200, {
                "errorCode": 200, "success": True,
                "data": {
                    "data_XML_Base64": base64.b64encode(xml).decode(),
                    "data_PDF_Base64": base64.b64encode(pdf).decode(),
                },
            })
        raise AssertionError(f"Unexpected request: {method} {url}")

    monkeypatch.setattr(mb, "client_for_request", lambda: _FakeHttpxClient(fake_handler))

    with local_client() as client:
        ids = seed_sale_data(db_path)
        enable_einvoice(client)
        assert client.put("/api/einvoice/matbao-config", json={
            "mode": "PRODUCTION",
            "api_url": "https://api-hddt.matbao.in/api/",
            "tax_code": "004087006348",
            "username": "api_user",
            "password": "prod-pass",
            "template_code": "2",
            "invoice_series": "C26MHS",
        }).status_code == 200

        test_res = client.post("/api/einvoice/matbao-config/test")
        assert test_res.status_code == 200, test_res.text
        assert test_res.json()["remaining"] == 450
        assert test_res.json()["mode"] == "PRODUCTION"

        _create_paid_order(
            client,
            ids,
            invoice_buyer={
                "customer_type": "ORGANIZATION",
                "name": "CÔNG TY ĐẦU TƯ XÂY DỰNG VÀ THƯƠNG MẠI 3 - 10",
                "tax_code": "4800105746",
                "address": "Cao Bằng",
                "contact_name": "Lương Nguyệt Tâm",
                "email": "kt@cty310.vn",
            },
        )
        rows = client.get("/api/einvoice/records").json()["rows"]
        invoice_id = rows[0]["id"]

        confirm = {
            "mode": "PRODUCTION",
            "template_code": "2",
            "invoice_series": "C26MHS",
            "total_amount": rows[0]["total_amount"],
        }
        issued = client.post(f"/api/einvoice/records/{invoice_id}/issue", json=confirm)
        assert issued.status_code == 200, issued.text
        body = issued.json()
        assert body["status"] == "DRAFT"  # tax_status=3 waits for CQT
        assert body["environment"] == "PRODUCTION"
        assert body["invoice_series"] == "C26MHS"
        assert body["invoice_number"] == "1142"
        assert sent_payloads[0]["KHMSHDon"] == "2"
        assert sent_payloads[0]["KHHDon"] == "C26MHS"
        assert sent_payloads[0]["NMua_Ten"] == "CÔNG TY ĐẦU TƯ XÂY DỰNG VÀ THƯƠNG MẠI 3 - 10"
        assert sent_payloads[0]["NMua_MST"] == "4800105746"
        assert sent_payloads[0]["NMua_HVTNMHang"] == "Lương Nguyệt Tâm"
        assert "GChu" not in sent_payloads[0]

        # Double-issue must be rejected.
        assert client.post(f"/api/einvoice/records/{invoice_id}/issue", json=confirm).status_code == 409

        # Refresh updates status to ISSUED once CQT approves (tax_status == 4).
        refreshed = client.post(f"/api/einvoice/records/{invoice_id}/refresh")
        assert refreshed.status_code == 200, refreshed.text
        rb = refreshed.json()
        assert rb["status"] == "ISSUED"
        assert rb["tax_status"] == 4
        assert rb["tax_authority_code"] == "M2-26-PROD-1142"
        assert rb["issued_at"] is not None

        with sqlite3.connect(db_path) as db:
            row = db.execute(
                "SELECT status, environment, invoice_series, invoice_number, tax_authority_code FROM electronic_invoices WHERE id=?",
                (invoice_id,),
            ).fetchone()
            assert row == ("ISSUED", "PRODUCTION", "C26MHS", "1142", "M2-26-PROD-1142")

        pdf = client.get(f"/api/einvoice/records/{invoice_id}/files/pdf")
        assert pdf.status_code == 200
        assert pdf.content.startswith(b"%PDF-")
        assert "OC11-C26MHS-1142.pdf" in pdf.headers["content-disposition"]


@pytest.mark.parametrize("kind,raw_bytes", [
    (
        "utf16_le",
        (
            "MATBAO_MODE=PRODUCTION\n"
            "MATBAO_API_URL=https://api-hddt.matbao.in/api/\n"
            "MATBAO_TAX_CODE=004087006348\n"
            "MATBAO_API_USER=api_user\n"
            "MATBAO_API_PASSWORD=TopSecret181\n"
        ).encode("utf-16"),
    ),
    (
        "utf16_be",
        (
            "MATBAO_MODE=PRODUCTION\n"
            "MATBAO_API_PASSWORD=TopSecret181\n"
        ).encode("utf-16-be"),
    ),
    (
        "utf16_le_nobom",
        (
            "MATBAO_MODE=PRODUCTION\n"
            "MATBAO_API_PASSWORD=TopSecret181\n"
        ).encode("utf-16-le"),
    ),
    (
        "ansi_vi",
        b"# C\xe1u h\xecnh h\xf3a \x11\x1a\x6e\nMATBAO_MODE=PRODUCTION\nMATBAO_API_PASSWORD=TopSecret181\n",
    ),
])
def test_181_corrupted_env_file_reports_cause_never_crashes_and_backs_up_on_overwrite(
    tmp_path, monkeypatch, kind, raw_bytes
):
    monkeypatch.setattr(mb, "today", lambda: "2027-01-02")
    db_path = tmp_path / "oc11.db"
    env_path = tmp_path / "einvoice.env"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("OC11_EINVOICE_ENV_PATH", str(env_path))
    matbao_live._clear_token()

    env_path.write_bytes(raw_bytes)
    calls = []
    monkeypatch.setattr(mb, "client_for_request", lambda: _FakeHttpxClient(lambda *a: calls.append(a)))

    with local_client() as client:
        ids = seed_sale_data(db_path)

        # GET matbao-config must return 200 with clear read_error, ready=False, never leak password.
        cfg_res = client.get("/api/einvoice/matbao-config")
        assert cfg_res.status_code == 200, cfg_res.text
        cfg = cfg_res.json()
        assert cfg["ready"] is False
        assert cfg["has_password"] is False
        assert cfg["file_exists"] is True
        assert cfg["read_error"]
        assert "UTF-8" in cfg["read_error"]
        assert "TopSecret181" not in cfg_res.text

        # GET/PUT einvoice settings and normal sales checkout must NOT crash (500).
        settings_res = client.get("/api/einvoice/settings")
        assert settings_res.status_code == 200, settings_res.text
        assert settings_res.json()["warning"] == cfg["read_error"]
        assert "TopSecret181" not in settings_res.text

        enable_einvoice(client)
        order = _create_paid_order(client, ids, request_einvoice=True)
        invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]

        # Test connection and direct issue must fail closed (409) without any network call.
        test_res = client.post("/api/einvoice/matbao-config/test")
        assert test_res.status_code == 409
        assert "UTF-8" in test_res.json()["detail"]

        issue_res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
            "mode": "DEMO",
            "template_code": "2",
            "invoice_series": "C27MTT",
            "total_amount": order["total_amount"],
        })
        assert issue_res.status_code == 409
        assert "UTF-8" in issue_res.json()["detail"]
        assert calls == []

        # Saving new UTF-8 config from web page succeeds and preserves a backup of the old file.
        saved = client.put("/api/einvoice/matbao-config", json={
            "mode": "DEMO",
            "api_url": mb.BASE,
            "tax_code": "0312770607",
            "username": "demo_u",
            "password": "new-password",
            "template_code": "2",
            "invoice_series": "C27MTT",
        })
        assert saved.status_code == 200, saved.text
        body = saved.json()
        assert body["ready"] is True
        assert body["read_error"] is None
        assert body["preserved_backup"]
        assert "TopSecret181" not in saved.text
        assert "new-password" not in saved.text

        backup_file = tmp_path / body["preserved_backup"]
        assert backup_file.is_file()
        assert backup_file.read_bytes() == raw_bytes
        assert "MATBAO_INVOICE_SERIES=C27MTT" in env_path.read_text(encoding="utf-8")

        with sqlite3.connect(db_path) as db:
            dump = str(list(db.iterdump()))
            assert "TopSecret181" not in dump
            assert "new-password" not in dump


@pytest.mark.parametrize("failure_kind,expected_status", [
    ("http_401", 401),
    ("api_401", 401),
    ("api_305", 502),
    ("http_500", 502),
    ("timeout", 502),
])
def test_181_matbao_client_errors_never_say_demo_in_production(
    tmp_path, monkeypatch, failure_kind, expected_status
):
    monkeypatch.setattr(mb, "today", lambda: "2027-01-02")
    db_path = tmp_path / "oc11.db"
    env_path = tmp_path / "einvoice.env"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("OC11_EINVOICE_ENV_PATH", str(env_path))
    matbao_live._clear_token()

    def handler(method, url, body, headers):
        if url.endswith("/auth/login"):
            if failure_kind == "http_401":
                return _FakeStreamResp(401, {})
            if failure_kind == "api_401":
                return _FakeStreamResp(200, {"errorCode": 401, "success": False})
            if failure_kind == "api_305":
                return _FakeStreamResp(200, {"errorCode": 305, "success": False})
            if failure_kind == "http_500":
                return _FakeStreamResp(500, {})
            if failure_kind == "timeout":
                raise httpx.ReadTimeout("slow")
        raise AssertionError(f"Unexpected call: {url}")

    monkeypatch.setattr(mb, "client_for_request", lambda: _FakeHttpxClient(handler))

    with local_client() as client:
        seed_sale_data(db_path)
        enable_einvoice(client)
        assert client.put("/api/einvoice/matbao-config", json={
            "mode": "PRODUCTION",
            "api_url": "https://api-hddt.matbao.in/api/",
            "tax_code": "004087006348",
            "username": "prod_u",
            "password": "prod-secret-password",
            "template_code": "2",
            "invoice_series": "C27MHS",
        }).status_code == 200

        res = client.post("/api/einvoice/matbao-config/test")
        assert res.status_code == expected_status
        detail = res.json()["detail"]
        assert "DEMO" not in detail
        assert "prod-secret-password" not in detail


def test_180_direct_demo_mode_in_2027_issues_discounted_order(tmp_path, monkeypatch):
    monkeypatch.setattr(mb, "today", lambda: "2027-01-02")
    db_path = tmp_path / "oc11.db"
    env_path = tmp_path / "einvoice.env"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("OC11_EINVOICE_ENV_PATH", str(env_path))
    matbao_live._clear_token()

    sent_payloads = []
    ref_holder = {"ref": ""}

    def handler(method, url, body, headers):
        if url.endswith("/auth/login"):
            assert url.startswith(mb.BASE)
            return _FakeStreamResp(200, {"errorCode": 200, "success": True, "data": {"accessToken": "tok-demo"}})
        if "/invoice/templates?year=2027" in url:
            return _FakeStreamResp(200, {
                "errorCode": 200, "success": True,
                "data": [{"khmshDon": "2", "khhDon": "C27MTT", "cLai": 50}],
            })
        if url.endswith("/invoice/create-invoice"):
            item = body[0]
            sent_payloads.append(item)
            ref_holder["ref"] = item["MTChieu"]
            return _FakeStreamResp(200, {
                "errorCode": 200, "success": True,
                "data": [{
                    "errorCode": 200, "success": True,
                    "data": {
                        "khmshDon": "2", "khhDon": "C27MTT",
                        "mtChieu": item["MTChieu"], "maTraCuu": item["MTChieu"],
                        "maSoHDon": "MB-DEMO-27-1", "shDon": 7, "maTThaiHDon": 4,
                        "mccqt": "M2-27-DEMO-7",
                    },
                }],
            })
        if url.endswith("/invoice/download-invoice"):
            total = sent_payloads[0]["TgTTTBSo"]
            xml = (
                f"<HDon><DLHDon><TTChung><KHMSHDon>2</KHMSHDon><KHHDon>C27MTT</KHHDon>"
                f"<SHDon>7</SHDon></TTChung><TToan><TgTTTBSo>{total}</TgTTTBSo></TToan></DLHDon></HDon>"
            ).encode("utf-8")
            return _FakeStreamResp(200, {
                "errorCode": 200, "success": True,
                "data": {
                    "data_XML_Base64": base64.b64encode(xml).decode(),
                    "data_PDF_Base64": base64.b64encode(b"%PDF-1.4 demo-27").decode(),
                },
            })
        raise AssertionError(f"Unexpected request: {method} {url}")

    monkeypatch.setattr(mb, "client_for_request", lambda: _FakeHttpxClient(handler))

    with local_client() as client:
        ids = seed_sale_data(db_path)
        enable_einvoice(client)

        initial = client.get("/api/einvoice/matbao-config").json()
        assert initial["invoice_series"] == "C27MTT"
        assert initial["legacy_2c26mtt_active"] is False
        assert initial["warning"] is None

        assert client.put("/api/einvoice/matbao-config", json={
            "mode": "DEMO",
            "api_url": mb.BASE,
            "tax_code": "0312770607",
            "username": "demo_u",
            "password": "demo_p",
            "template_code": "2",
            "invoice_series": "C27MTT",
        }).status_code == 200

        created = client.post(
            "/api/sales/orders",
            json={
                "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 2}],
                "discount_amount": 15000,
                "discount_reason": "Khách quen",
            },
        )
        assert created.status_code == 201, created.text
        order = created.json()
        assert order["total_amount"] == 285000
        paid = client.post(f"/api/sales/orders/{order['id']}/pay", json={
            "fund_account_id": ids["fund_account_id"],
            "actual_received_amount": 285000,
            "request_einvoice": True,
        })
        assert paid.status_code == 200, paid.text
        invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]

        issued = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
            "mode": "DEMO",
            "template_code": "2",
            "invoice_series": "C27MTT",
            "total_amount": 285000,
        })
        assert issued.status_code == 200, issued.text
        body = issued.json()
        assert body["status"] == "ISSUED"
        assert body["environment"] == "DEMO"
        assert body["seller_tax_code"] == "0312770607"
        assert body["invoice_series"] == "C27MTT"
        assert body["invoice_number"] == "7"

        item = sent_payloads[0]
        assert item["KHHDon"] == "C27MTT"
        assert item["TTCKTMai"] == 15000
        assert item["TgTTTBSo"] == 285000
        discount_line = item["DSHHDVu"][-1]
        assert discount_line["TChat"] == 3
        assert discount_line["THHDVu"] == "Chiết khấu thương mại · Khách quen"
        assert discount_line["TgTien"] == 15000

        assert client.get(f"/api/einvoice/records/{invoice_id}/files/xml").status_code == 200
        assert client.get(f"/api/einvoice/records/{invoice_id}/files/pdf").content.startswith(b"%PDF-")
