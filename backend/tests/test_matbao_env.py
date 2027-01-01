"""Local einvoice.env configuration and direct Mắt Bão PRODUCTION issuance tests."""
import base64
import json
import sqlite3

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
