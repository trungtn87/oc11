"""Regression tests for #173 (DEMO->PROD), #174 (seller MST), #175 (confirm snapshot), and #177 (walk-in buyer)."""
import json
import sqlite3

import httpx
import pytest

from backend.app import matbao_client as mb
from backend.app import matbao_live, matbao_test
from backend.tests.test_matbao_env import (
    _create_paid_order,
    _FakeHttpxClient,
    _FakeStreamResp,
    enable_einvoice,
    local_client,
)
from backend.tests.test_sales import seed_sale_data

LIVE_URL = "https://api-hddt.matbao.in/api/"
DEMO_URL = mb.BASE
PROD_SERIES = "C27MHS"
DEMO_SERIES = "C26MTT"
SHOP_MST = "004087006348"
DEMO_MST = "0312770607"


class FakeMatBao:
    def __init__(self, db_path, env_path):
        self.db_path = db_path
        self.env_path = env_path
        self.calls: list[tuple[str, str]] = []
        self.sent: list[dict] = []
        self.tax_status = 4
        self.left = 10
        self.known = True
        self.create_error = None
        self.on_templates = None

    def handle(self, method, url, body, headers):
        self.calls.append((method, url))
        if url.endswith("auth/login"):
            return _FakeStreamResp(200, {"errorCode": 200, "data": {"accessToken": "tok"}})
        if "invoice/templates" in url:
            if self.on_templates:
                self.on_templates()
            return _FakeStreamResp(200, {
                "errorCode": 200,
                "data": [
                    {"khmshDon": "2", "khhDon": PROD_SERIES, "cLai": self.left},
                    {"khmshDon": "2", "khhDon": DEMO_SERIES, "cLai": self.left},
                    {"khmshDon": "2", "khhDon": "C27MTT", "cLai": self.left},
                ],
            })
        if url.endswith("create-invoice"):
            if self.create_error:
                raise self.create_error
            item = body[0]
            self.sent.append(item)
            return _FakeStreamResp(200, {
                "errorCode": 200,
                "data": [{
                    "errorCode": 200,
                    "data": {
                        "khmshDon": item["KHMSHDon"],
                        "khhDon": item["KHHDon"],
                        "mtChieu": item["MTChieu"],
                        "maTraCuu": item["MTChieu"],
                        "maSoHDon": f"MB-{len(self.sent)}",
                        "shDon": 500 + len(self.sent),
                        "maTThaiHDon": self.tax_status,
                        "mccqt": f"M2-27-{len(self.sent)}" if self.tax_status == 4 else "",
                        "tgTTTBSo": item["TgTTTBSo"],
                    },
                }],
            })
        if url.endswith("invoice-detail-batch"):
            if not self.known or not self.sent:
                return _FakeStreamResp(200, {"errorCode": 200, "data": {"invoices": []}})
            ref = body["danhSach"][0]
            match = next((s for s in reversed(self.sent) if s["MTChieu"] == ref), None)
            if not match:
                return _FakeStreamResp(200, {"errorCode": 200, "data": {"invoices": []}})
            return _FakeStreamResp(200, {
                "errorCode": 200,
                "data": {
                    "invoices": [{
                        "khmshDon": match["KHMSHDon"],
                        "khhDon": match["KHHDon"],
                        "mtChieu": match["MTChieu"],
                        "maTraCuu": match["MTChieu"],
                        "maSoHDon": f"MB-{len(self.sent)}",
                        "shDon": 500 + len(self.sent),
                        "maTThaiHDon": self.tax_status,
                        "mccqt": f"M2-27-{len(self.sent)}" if self.tax_status == 4 else "",
                        "tgTTTBSo": match["TgTTTBSo"],
                    }],
                },
            })
        raise AssertionError(f"Unexpected URL: {method} {url}")

    def configure_prod(self, client, **overrides):
        return client.put("/api/einvoice/matbao-config", json={
            "mode": "PRODUCTION",
            "api_url": LIVE_URL,
            "tax_code": SHOP_MST,
            "username": "prod_u",
            "password": "prod_p",
            "template_code": "2",
            "invoice_series": PROD_SERIES,
            **overrides,
        })

    def configure_demo(self, client, **overrides):
        return client.put("/api/einvoice/matbao-config", json={
            "mode": "DEMO",
            "api_url": DEMO_URL,
            "tax_code": DEMO_MST,
            "username": "demo_u",
            "password": "demo_p",
            "template_code": "2",
            "invoice_series": "C27MTT",
            **overrides,
        })

    def row(self, invoice_id: int) -> dict:
        with sqlite3.connect(self.db_path) as db:
            db.row_factory = sqlite3.Row
            return dict(db.execute("SELECT * FROM electronic_invoices WHERE id=?", (invoice_id,)).fetchone())

    def logs(self, invoice_id: int) -> list[dict]:
        with sqlite3.connect(self.db_path) as db:
            db.row_factory = sqlite3.Row
            rows = db.execute(
                "SELECT action, details FROM einvoice_logs WHERE invoice_id=? ORDER BY id",
                (invoice_id,),
            ).fetchall()
            return [{"action": r["action"], "details": json.loads(r["details"])} for r in rows]


@pytest.fixture
def env(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    env_path = tmp_path / "einvoice.env"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("OC11_EINVOICE_ENV_PATH", str(env_path))
    monkeypatch.setattr(mb, "today", lambda: "2027-01-01")
    matbao_live._clear_token()
    monkeypatch.setattr(matbao_test, "_sessions", {})
    fake = FakeMatBao(db_path, env_path)
    monkeypatch.setattr(matbao_live, "request_backup", lambda reason: None)
    monkeypatch.setattr(mb, "client_for_request", lambda: _FakeHttpxClient(fake.handle))
    with local_client() as client:
        ids = seed_sale_data(db_path)
        enable_einvoice(client)
        assert fake.configure_prod(client).status_code == 200
        yield client, ids, fake


# --- #173: DEMO-issued invoices can be officially issued in PRODUCTION ---


def test_173_demo_issued_via_direct_mode_can_issue_production_with_new_ref_and_logs(env):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]
    total = order["total_amount"]

    # First issue in direct DEMO mode (tax_status=4 -> ISSUED with environment='DEMO').
    assert fake.configure_demo(client).status_code == 200
    demo_res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
        "mode": "DEMO", "template_code": "2", "invoice_series": "C27MTT", "total_amount": total,
    })
    assert demo_res.status_code == 200, demo_res.text
    demo_body = demo_res.json()
    assert demo_body["status"] == "ISSUED"
    assert demo_body["environment"] == "DEMO"
    demo_ref = demo_body["lookup_code"]
    demo_num = demo_body["invoice_number"]
    demo_cqt = demo_body["tax_authority_code"]

    # Re-issuing again in DEMO must still be blocked.
    again_demo = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
        "mode": "DEMO", "template_code": "2", "invoice_series": "C27MTT", "total_amount": total,
    })
    assert again_demo.status_code == 409

    # Switch to PRODUCTION and issue the official invoice.
    assert fake.configure_prod(client).status_code == 200
    prod_res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
        "mode": "PRODUCTION", "template_code": "2", "invoice_series": PROD_SERIES, "total_amount": total,
    })
    assert prod_res.status_code == 200, prod_res.text
    prod_body = prod_res.json()
    assert prod_body["status"] == "ISSUED"
    assert prod_body["environment"] == "PRODUCTION"
    assert prod_body["invoice_series"] == PROD_SERIES
    assert prod_body["lookup_code"] != demo_ref
    assert fake.sent[-1]["MTChieu"] == prod_body["lookup_code"]
    assert fake.sent[-1]["MTChieu"] != demo_ref

    # Logs preserve full DEMO result: number, series, lookup/reference code, tax authority code.
    logs = fake.logs(invoice_id)
    demo_issued_log = next(l["details"] for l in logs if l["action"] == "ISSUED" and l["details"].get("environment") == "DEMO")
    assert demo_issued_log["invoice_number"] == demo_num
    assert demo_issued_log["invoice_series"] == "C27MTT"
    assert demo_issued_log["lookup_code"] == demo_ref
    assert demo_issued_log["tax_authority_code"] == demo_cqt

    replaced_log = next(l["details"] for l in logs if l["action"] == "DEMO_REPLACED")
    assert replaced_log["invoice_number"] == demo_num
    assert replaced_log["invoice_series"] == "C27MTT"
    assert replaced_log["lookup_code"] == demo_ref
    assert replaced_log["reference_code"] == demo_ref
    assert replaced_log["tax_authority_code"] == demo_cqt

    # Official ISSUED invoice can NEVER be issued again.
    calls_before = len(fake.calls)
    assert client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
        "mode": "PRODUCTION", "template_code": "2", "invoice_series": PROD_SERIES, "total_amount": total,
    }).status_code == 409
    assert len(fake.calls) == calls_before


def test_173_demo_issued_via_matbao_test_sync_can_issue_production(env, monkeypatch):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]
    total = order["total_amount"]

    # Simulate sync_issued_invoice from matbao_test.py (2026 C26MTT DEMO).
    monkeypatch.setattr(mb, "today", lambda: "2026-12-30")
    demo_ref = "OC11DEMO2D0000000001"
    with sqlite3.connect(fake.db_path) as db:
        db.row_factory = sqlite3.Row
        synced = matbao_test.sync_issued_invoice(
            db,
            {"sales_order_id": order["id"], "ref": demo_ref},
            88,
            "MB-DEMO-88",
            4,
            "M2-26-DEMO-88",
        )
        db.commit()
    assert synced is True
    assert fake.row(invoice_id)["status"] == "ISSUED"
    assert fake.row(invoice_id)["environment"] == "DEMO"

    # Switch to 2027 PRODUCTION and issue officially.
    monkeypatch.setattr(mb, "today", lambda: "2027-01-01")
    assert fake.configure_prod(client).status_code == 200
    # Buyer can also be updated before official issuance on a DEMO record.
    upd = client.put(f"/api/einvoice/records/{invoice_id}/buyer", json={
        "customer_type": "ORGANIZATION",
        "name": "Công ty ABC",
        "tax_code": "4800105746",
        "address": "Cao Bằng",
    })
    assert upd.status_code == 200, upd.text

    res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
        "mode": "PRODUCTION", "template_code": "2", "invoice_series": PROD_SERIES, "total_amount": total,
    })
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["environment"] == "PRODUCTION"
    assert body["status"] == "ISSUED"
    assert body["lookup_code"] != demo_ref
    assert fake.sent[-1]["NMua_Ten"] == "Công ty ABC"
    assert fake.sent[-1]["MTChieu"] != demo_ref

    logs = fake.logs(invoice_id)
    replaced = next(l["details"] for l in logs if l["action"] == "DEMO_REPLACED")
    assert replaced["invoice_number"] == "88"
    assert replaced["invoice_series"] == DEMO_SERIES
    assert replaced["lookup_code"] == demo_ref
    assert replaced["reference_code"] == demo_ref
    assert replaced["tax_authority_code"] == "M2-26-DEMO-88"


def test_173_demo_reopened_ref_is_never_reused_in_production(env):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]
    total = order["total_amount"]

    # Insert a DEMO REOPENED log with reuse_ref, as if DEMO had timed out and been reopened.
    demo_ref = "OC11DEMOREOPEN000001"
    with sqlite3.connect(fake.db_path) as db:
        db.execute(
            "INSERT INTO einvoice_logs (invoice_id, action, details) VALUES (?, 'REOPENED', ?)",
            (invoice_id, json.dumps({"environment": "DEMO", "reuse_ref": demo_ref})),
        )
        db.commit()

    res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
        "mode": "PRODUCTION", "template_code": "2", "invoice_series": PROD_SERIES, "total_amount": total,
    })
    assert res.status_code == 200, res.text
    assert res.json()["lookup_code"] != demo_ref
    assert fake.sent[-1]["MTChieu"] != demo_ref


@pytest.mark.parametrize("environment,status,lookup_code,issued_at", [
    ("PRODUCTION", "DRAFT", "OC11PROD0001", None),
    ("PRODUCTION", "ISSUED", "OC11PROD0002", "2027-01-01T10:00:00"),
    (None, "ISSUED", None, "2026-12-30T10:00:00"),
    (None, "ISSUED", "OC11OLD0001", "2026-12-30T10:00:00"),
    ("", "ISSUED", None, "2026-12-30T10:00:00"),
    (None, "DRAFT", "OC11OLD0002", None),
    (None, "DRAFT", None, "2026-12-30T10:00:00"),
    ("DEMO", "CANCELLED", "OC11DEMO9999", None),
])
def test_173_official_and_legacy_records_without_environment_are_strictly_blocked(
    env, environment, status, lookup_code, issued_at
):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]
    with sqlite3.connect(fake.db_path) as db:
        db.execute(
            """UPDATE electronic_invoices
                  SET environment=?, status=?, lookup_code=?, issued_at=?
                WHERE id=?""",
            (environment, status, lookup_code, issued_at, invoice_id),
        )
        db.commit()

    res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
        "mode": "PRODUCTION",
        "template_code": "2",
        "invoice_series": PROD_SERIES,
        "total_amount": order["total_amount"],
    })
    assert res.status_code == 409
    assert fake.calls == []
    assert fake.sent == []


# --- #174: Seller MST validation in PRODUCTION vs DEMO + warnings on save ---


def test_174_production_rejects_mismatched_settings_mst_without_calling_matbao(env):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]

    # Save PRODUCTION config with a different MST -> warns immediately on save.
    saved = fake.configure_prod(client, tax_code="0109999999")
    assert saved.status_code == 200, saved.text
    cfg_data = saved.json()
    assert cfg_data["warning"] is not None
    assert "0109999999" in cfg_data["warning"]
    assert SHOP_MST in cfg_data["warning"]
    assert cfg_data["seller_name"] == "HỘ KINH DOANH HẢI SẢN 11"
    assert cfg_data["seller_tax_code"] == SHOP_MST

    # Settings endpoint also reflects the mismatch warning immediately.
    settings_res = client.get("/api/einvoice/settings")
    assert settings_res.status_code == 200
    assert settings_res.json()["warning"] is not None

    # Issuing MUST fail with 409 and NOT even log in to Mắt Bão.
    res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
        "mode": "PRODUCTION",
        "template_code": "2",
        "invoice_series": PROD_SERIES,
        "total_amount": order["total_amount"],
    })
    assert res.status_code == 409
    assert "MST" in res.json()["detail"]
    assert fake.calls == []
    assert fake.row(invoice_id)["lookup_code"] is None


def test_174_production_rejects_mismatched_snapshot_seller_mst_without_login(env):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]

    # Update both einvoice.env and settings to a new MST, while the draft snapshot still has SHOP_MST.
    new_mst = "0108888888"
    upd_settings = client.put("/api/einvoice/settings", json={
        "enabled": True,
        "seller_name": "HỘ KINH DOANH HẢI SẢN 11",
        "company_tax_code": new_mst,
        "seller_address": "Cao Bằng",
    })
    assert upd_settings.status_code == 200
    assert upd_settings.json()["warning"] is not None  # differs from einvoice.env before env update

    assert fake.configure_prod(client, tax_code=new_mst).json()["warning"] is None

    # Snapshot still has seller.tax_code == SHOP_MST != new_mst -> 409, zero HTTP calls.
    res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
        "mode": "PRODUCTION",
        "template_code": "2",
        "invoice_series": PROD_SERIES,
        "total_amount": order["total_amount"],
    })
    assert res.status_code == 409
    assert "bản chụp" in res.json()["detail"]
    assert fake.calls == []


def test_174_demo_mode_allows_sandbox_mst_different_from_shop_mst(env):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]

    saved = fake.configure_demo(client, tax_code=DEMO_MST)
    assert saved.status_code == 200
    assert saved.json()["warning"] is None
    assert DEMO_MST in (saved.json()["notice"] or "")

    res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
        "mode": "DEMO",
        "template_code": "2",
        "invoice_series": "C27MTT",
        "total_amount": order["total_amount"],
    })
    assert res.status_code == 200, res.text
    assert res.json()["environment"] == "DEMO"


# --- #175: Confirmation snapshot check and single config read ---


def test_175_issue_requires_all_confirmation_fields(env):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]
    valid = {
        "mode": "PRODUCTION",
        "template_code": "2",
        "invoice_series": PROD_SERIES,
        "total_amount": order["total_amount"],
    }

    assert client.post(f"/api/einvoice/records/{invoice_id}/issue").status_code == 422
    for field in ("mode", "template_code", "invoice_series", "total_amount"):
        incomplete = {k: v for k, v in valid.items() if k != field}
        assert client.post(f"/api/einvoice/records/{invoice_id}/issue", json=incomplete).status_code == 422
    assert fake.calls == []


@pytest.mark.parametrize("changes", [
    {"mode": "DEMO"},
    {"template_code": "1"},
    {"invoice_series": "C27MTT"},
    {"total_amount": 999999},
])
def test_175_mismatch_returns_409_without_calling_matbao(env, changes):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]
    confirm = {
        "mode": "PRODUCTION",
        "template_code": "2",
        "invoice_series": PROD_SERIES,
        "total_amount": order["total_amount"],
        **changes,
    }

    res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json=confirm)
    assert res.status_code == 409
    assert fake.calls == []
    assert fake.sent == []
    assert fake.row(invoice_id)["lookup_code"] is None


def test_175_uses_single_matched_config_snapshot_throughout_issue(env, monkeypatch):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]

    real_load = matbao_live.load_matbao_config
    load_count = 0

    def counting_load():
        nonlocal load_count
        load_count += 1
        return real_load()

    monkeypatch.setattr(matbao_live, "load_matbao_config", counting_load)

    # Mutate einvoice.env on disk AFTER quota check starts, BEFORE create-invoice runs.
    def tamper_env_mid_request():
        text = fake.env_path.read_text("utf-8").replace(PROD_SERIES, "C27MTT")
        fake.env_path.write_text(text, encoding="utf-8")

    fake.on_templates = tamper_env_mid_request

    res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
        "mode": "PRODUCTION",
        "template_code": "2",
        "invoice_series": PROD_SERIES,
        "total_amount": order["total_amount"],
    })
    assert res.status_code == 200, res.text
    assert load_count == 1
    assert fake.sent[0]["KHHDon"] == PROD_SERIES
    assert res.json()["invoice_series"] == PROD_SERIES


# --- #177: Add from paid order saves exact form buyer for orders with/without customer ---


def test_177_request_from_paid_order_with_and_without_customer(env):
    client, ids, _ = env
    customer = client.post("/api/pos/customers", json={
        "customer_type": "ORGANIZATION",
        "name": "Công ty TNHH Hải Sản X",
        "tax_code": "4800105746",
        "address": "Cao Bằng",
        "phone": "0912345678",
        "email": "kt@haisanx.vn",
        "contact_name": "Chị Lan",
    }).json()

    # Order WITH customer attached (no einvoice requested at checkout).
    order_with_cust_raw = client.post(
        "/api/sales/orders",
        json={"items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}]},
    ).json()
    paid_with_cust = client.post(
        f"/api/sales/orders/{order_with_cust_raw['id']}/pay",
        json={
            "fund_account_id": ids["fund_account_id"],
            "actual_received_amount": order_with_cust_raw["total_amount"],
            "customer_id": customer["id"],
            "request_einvoice": False,
        },
    ).json()

    # Second order WITH customer, to test keeping the pre-filled customer.
    order_with_cust2_raw = client.post(
        "/api/sales/orders",
        json={"items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}]},
    ).json()
    paid_with_cust2 = client.post(
        f"/api/sales/orders/{order_with_cust2_raw['id']}/pay",
        json={
            "fund_account_id": ids["fund_account_id"],
            "actual_received_amount": order_with_cust2_raw["total_amount"],
            "customer_id": customer["id"],
            "request_einvoice": False,
        },
    ).json()

    # Order WITHOUT customer attached.
    paid_no_cust = _create_paid_order(client, ids, request_einvoice=False)

    # /api/einvoice/orders exposes full customer metadata so UI can pre-fill accurately.
    orders_by_id = {r["sales_order_id"]: r for r in client.get("/api/einvoice/orders").json()}
    with_cust_row = orders_by_id[paid_with_cust["id"]]
    assert with_cust_row["customer_name"] == "Công ty TNHH Hải Sản X"
    assert with_cust_row["customer_type"] == "ORGANIZATION"
    assert with_cust_row["customer_tax_code"] == "4800105746"
    assert with_cust_row["customer_address"] == "Cao Bằng"
    assert with_cust_row["customer_email"] == "kt@haisanx.vn"
    assert with_cust_row["customer_contact_name"] == "Chị Lan"
    assert orders_by_id[paid_no_cust["id"]]["customer_name"] is None

    # 1) Order WITH customer, user explicitly picks "Bán cho người tiêu dùng" -> MUST save walk-in buyer!
    walkin_payload = {
        "customer_type": "PERSON",
        "name": "Bán cho người tiêu dùng",
        "phone": None,
        "tax_code": None,
        "address": "Bán cho người tiêu dùng",
        "email": None,
        "contact_name": "Bán cho người tiêu dùng",
    }
    created_walkin = client.post(
        f"/api/einvoice/orders/{paid_with_cust['id']}/request",
        json=walkin_payload,
    )
    assert created_walkin.status_code == 201, created_walkin.text
    preview_walkin = client.get(f"/api/einvoice/orders/{paid_with_cust['id']}/preview").json()
    assert preview_walkin["customer"]["name"] == "Bán cho người tiêu dùng"
    assert preview_walkin["customer"]["tax_code"] is None
    assert preview_walkin["customer"]["type"] == "PERSON"

    # 2) Order WITH customer, user keeps pre-filled customer -> saves that customer.
    created_org = client.post(
        f"/api/einvoice/orders/{paid_with_cust2['id']}/request",
        json={
            "customer_type": "ORGANIZATION",
            "name": "Công ty TNHH Hải Sản X",
            "tax_code": "4800105746",
            "address": "Cao Bằng",
            "phone": "0912345678",
            "email": "kt@haisanx.vn",
            "contact_name": "Chị Lan",
        },
    )
    assert created_org.status_code == 201, created_org.text
    preview_org = client.get(f"/api/einvoice/orders/{paid_with_cust2['id']}/preview").json()
    assert preview_org["customer"]["name"] == "Công ty TNHH Hải Sản X"
    assert preview_org["customer"]["tax_code"] == "4800105746"

    # 3) Order WITHOUT customer, user submits walk-in buyer -> saves walk-in buyer.
    created_no_cust = client.post(
        f"/api/einvoice/orders/{paid_no_cust['id']}/request",
        json=walkin_payload,
    )
    assert created_no_cust.status_code == 201, created_no_cust.text
    preview_no_cust = client.get(f"/api/einvoice/orders/{paid_no_cust['id']}/preview").json()
    assert preview_no_cust["customer"]["name"] == "Bán cho người tiêu dùng"
    assert preview_no_cust["customer"]["tax_code"] is None


# --- Follow-up safety: PRODUCTION reuse_ref must survive intervening DEMO activity ---


def _timeout_and_reopen(client, fake: FakeMatBao, invoice_id: int, confirm: dict) -> str:
    fake.create_error = httpx.ReadTimeout("timeout")
    assert client.post(f"/api/einvoice/records/{invoice_id}/issue", json=confirm).status_code == 502
    ref = fake.row(invoice_id)["lookup_code"]
    assert ref
    fake.create_error = None
    fake.known = False
    with sqlite3.connect(fake.db_path) as db:
        db.execute("UPDATE einvoice_logs SET created_at=datetime('now','-11 minutes') WHERE invoice_id=?", (invoice_id,))
        db.commit()
    reopened = client.post(f"/api/einvoice/records/{invoice_id}/reopen")
    assert reopened.status_code == 200, reopened.text
    assert reopened.json()["lookup_code"] is None
    fake.known = True
    return ref


def test_173_prod_reuse_ref_preserved_across_direct_demo_issue(env):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]
    total = order["total_amount"]
    prod_confirm = {"mode": "PRODUCTION", "template_code": "2", "invoice_series": PROD_SERIES, "total_amount": total}
    demo_confirm = {"mode": "DEMO", "template_code": "2", "invoice_series": "C27MTT", "total_amount": total}

    # 1) PRODUCTION timeout -> reopen(NOT_FOUND) retains prod_ref.
    prod_ref = _timeout_and_reopen(client, fake, invoice_id, prod_confirm)

    # 2) Switch to DEMO and issue directly -> DEMO must NOT use prod_ref.
    assert fake.configure_demo(client).status_code == 200
    demo_res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json=demo_confirm)
    assert demo_res.status_code == 200, demo_res.text
    assert demo_res.json()["status"] == "ISSUED"
    assert demo_res.json()["environment"] == "DEMO"
    demo_ref = demo_res.json()["lookup_code"]
    assert demo_ref != prod_ref

    # 3) Switch back to PRODUCTION and issue (replacing_demo=True) -> MUST reuse prod_ref!
    assert fake.configure_prod(client).status_code == 200
    prod_res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json=prod_confirm)
    assert prod_res.status_code == 200, prod_res.text
    assert prod_res.json()["lookup_code"] == prod_ref
    assert fake.sent[-1]["MTChieu"] == prod_ref
    assert fake.sent[-1]["KTraMTChieuTrung"] == 1


def test_173_prod_reuse_ref_preserved_across_matbao_test_sync(env, monkeypatch):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]
    total = order["total_amount"]
    prod_confirm = {"mode": "PRODUCTION", "template_code": "2", "invoice_series": PROD_SERIES, "total_amount": total}

    # 1) PRODUCTION timeout -> reopen(NOT_FOUND).
    prod_ref = _timeout_and_reopen(client, fake, invoice_id, prod_confirm)

    # 2) DEMO test window sync_issued_invoice marks the draft as DEMO ISSUED.
    monkeypatch.setattr(mb, "today", lambda: "2026-12-30")
    demo_ref = "OC11DEMO2D0000000099"
    with sqlite3.connect(fake.db_path) as db:
        db.row_factory = sqlite3.Row
        assert matbao_test.sync_issued_invoice(
            db, {"sales_order_id": order["id"], "ref": demo_ref}, 99, "MB-DEMO-99", 4, "M2-26-DEMO-99"
        ) is True
        db.commit()
    assert fake.row(invoice_id)["status"] == "ISSUED"
    assert fake.row(invoice_id)["environment"] == "DEMO"

    # 3) Back to PRODUCTION -> MUST reuse prod_ref (not demo_ref and not a brand-new ref).
    monkeypatch.setattr(mb, "today", lambda: "2027-01-01")
    prod_res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json=prod_confirm)
    assert prod_res.status_code == 200, prod_res.text
    assert prod_res.json()["lookup_code"] == prod_ref
    assert fake.sent[-1]["MTChieu"] == prod_ref


def test_173_prod_reuse_ref_preserved_across_demo_reopen_and_env_isolation(env):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]
    total = order["total_amount"]
    prod_confirm = {"mode": "PRODUCTION", "template_code": "2", "invoice_series": PROD_SERIES, "total_amount": total}
    demo_confirm = {"mode": "DEMO", "template_code": "2", "invoice_series": "C27MTT", "total_amount": total}

    # 1) PRODUCTION timeout -> reopen(NOT_FOUND).
    prod_ref = _timeout_and_reopen(client, fake, invoice_id, prod_confirm)

    # 2) Switch to DEMO -> timeout -> DEMO reopen(NOT_FOUND).
    assert fake.configure_demo(client).status_code == 200
    demo_ref = _timeout_and_reopen(client, fake, invoice_id, demo_confirm)
    assert demo_ref != prod_ref

    # If retrying in DEMO, DEMO reuses demo_ref (never prod_ref).
    demo_retry = client.post(f"/api/einvoice/records/{invoice_id}/issue", json=demo_confirm)
    assert demo_retry.status_code == 200, demo_retry.text
    assert demo_retry.json()["lookup_code"] == demo_ref

    # 3) Switch back to PRODUCTION -> MUST reuse prod_ref (never demo_ref, never new ref).
    assert fake.configure_prod(client).status_code == 200
    prod_res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json=prod_confirm)
    assert prod_res.status_code == 200, prod_res.text
    assert prod_res.json()["lookup_code"] == prod_ref
    assert fake.sent[-1]["MTChieu"] == prod_ref


def test_173_legacy_reopened_log_infers_env_from_issue_sent_and_fails_closed_if_unknown(env):
    client, ids, fake = env
    prod_confirm_for = lambda total: {
        "mode": "PRODUCTION", "template_code": "2", "invoice_series": PROD_SERIES, "total_amount": total
    }
    demo_confirm_for = lambda total: {
        "mode": "DEMO", "template_code": "2", "invoice_series": "C27MTT", "total_amount": total
    }

    # Case A: Legacy REOPENED without `environment`, backed by ISSUE_SENT(PRODUCTION) -> inferred as PRODUCTION.
    o1 = _create_paid_order(client, ids)
    inv1 = [r for r in client.get("/api/einvoice/records").json()["rows"] if r["sales_order_id"] == o1["id"]][0]["id"]
    legacy_prod_ref = "OC11LEGACYPROD000001"
    with sqlite3.connect(fake.db_path) as db:
        db.execute(
            "INSERT INTO einvoice_logs (invoice_id, action, details) VALUES (?, 'ISSUE_SENT', ?)",
            (inv1, json.dumps({"order_id": o1["id"], "environment": "PRODUCTION", "lookup_code": legacy_prod_ref})),
        )
        db.execute(
            "INSERT INTO einvoice_logs (invoice_id, action, details) VALUES (?, 'REOPENED', ?)",
            (inv1, json.dumps({"order_id": o1["id"], "reason": "NOT_FOUND", "lookup_code": legacy_prod_ref, "reuse_ref": legacy_prod_ref})),
        )
        db.commit()
    # DEMO must NOT reuse the inferred PRODUCTION ref.
    assert fake.configure_demo(client).status_code == 200
    d1 = client.post(f"/api/einvoice/records/{inv1}/issue", json=demo_confirm_for(o1["total_amount"]))
    assert d1.status_code == 200 and d1.json()["lookup_code"] != legacy_prod_ref
    # PRODUCTION MUST reuse legacy_prod_ref even after DEMO ran in between.
    assert fake.configure_prod(client).status_code == 200
    p1 = client.post(f"/api/einvoice/records/{inv1}/issue", json=prod_confirm_for(o1["total_amount"]))
    assert p1.status_code == 200 and p1.json()["lookup_code"] == legacy_prod_ref

    # Case B: Legacy REOPENED without `environment`, backed by ISSUE_SENT(DEMO) -> inferred as DEMO, NOT used in PRODUCTION.
    o2 = _create_paid_order(client, ids)
    inv2 = [r for r in client.get("/api/einvoice/records").json()["rows"] if r["sales_order_id"] == o2["id"]][0]["id"]
    legacy_demo_ref = "OC11LEGACYDEMO000002"
    with sqlite3.connect(fake.db_path) as db:
        db.execute(
            "INSERT INTO einvoice_logs (invoice_id, action, details) VALUES (?, 'ISSUE_SENT', ?)",
            (inv2, json.dumps({"order_id": o2["id"], "environment": "DEMO", "lookup_code": legacy_demo_ref})),
        )
        db.execute(
            "INSERT INTO einvoice_logs (invoice_id, action, details) VALUES (?, 'REOPENED', ?)",
            (inv2, json.dumps({"order_id": o2["id"], "reason": "NOT_FOUND", "lookup_code": legacy_demo_ref, "reuse_ref": legacy_demo_ref})),
        )
        db.commit()
    p2 = client.post(f"/api/einvoice/records/{inv2}/issue", json=prod_confirm_for(o2["total_amount"]))
    assert p2.status_code == 200 and p2.json()["lookup_code"] != legacy_demo_ref

    # Case C: Legacy REOPENED without `environment` and NO matching ISSUE_SENT -> fail closed (409) in PRODUCTION.
    o3 = _create_paid_order(client, ids)
    inv3 = [r for r in client.get("/api/einvoice/records").json()["rows"] if r["sales_order_id"] == o3["id"]][0]["id"]
    orphan_ref = "OC11LEGACYORPHAN0003"
    with sqlite3.connect(fake.db_path) as db:
        db.execute(
            "INSERT INTO einvoice_logs (invoice_id, action, details) VALUES (?, 'REOPENED', ?)",
            (inv3, json.dumps({"order_id": o3["id"], "reason": "NOT_FOUND", "lookup_code": orphan_ref, "reuse_ref": orphan_ref})),
        )
        db.commit()
    calls_before = len(fake.calls)
    p3 = client.post(f"/api/einvoice/records/{inv3}/issue", json=prod_confirm_for(o3["total_amount"]))
    assert p3.status_code == 409
    assert len(fake.calls) == calls_before
    # DEMO must also never reuse the uninferable ref.
    assert fake.configure_demo(client).status_code == 200
    d3 = client.post(f"/api/einvoice/records/{inv3}/issue", json=demo_confirm_for(o3["total_amount"]))
    assert d3.status_code == 200 and d3.json()["lookup_code"] != orphan_ref


def test_173_tax_rejected_clears_prod_reuse_ref_and_generates_fresh_ref(env):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]
    total = order["total_amount"]
    prod_confirm = {"mode": "PRODUCTION", "template_code": "2", "invoice_series": PROD_SERIES, "total_amount": total}
    demo_confirm = {"mode": "DEMO", "template_code": "2", "invoice_series": "C27MTT", "total_amount": total}

    # 1) PRODUCTION timeout -> reopen(NOT_FOUND) -> retry reuses prod_ref1, then CQT rejects (tax_status=6).
    prod_ref1 = _timeout_and_reopen(client, fake, invoice_id, prod_confirm)
    fake.tax_status = 6
    retry_res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json=prod_confirm)
    assert retry_res.status_code == 200 and retry_res.json()["lookup_code"] == prod_ref1
    assert retry_res.json()["tax_status"] == 6

    # 2) Reopen with TAX_REJECTED clears pending PRODUCTION reuse_ref.
    reopen_rej = client.post(f"/api/einvoice/records/{invoice_id}/reopen")
    assert reopen_rej.status_code == 200, reopen_rej.text

    # 3) Even with a DEMO run in between, the next PRODUCTION issue generates a brand-new ref.
    fake.tax_status = 4
    assert fake.configure_demo(client).status_code == 200
    demo_res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json=demo_confirm)
    assert demo_res.status_code == 200
    demo_ref = demo_res.json()["lookup_code"]

    assert fake.configure_prod(client).status_code == 200
    prod_res2 = client.post(f"/api/einvoice/records/{invoice_id}/issue", json=prod_confirm)
    assert prod_res2.status_code == 200, prod_res2.text
    prod_ref2 = prod_res2.json()["lookup_code"]
    assert prod_ref2 != prod_ref1
    assert prod_ref2 != demo_ref
    assert fake.sent[-1]["MTChieu"] == prod_ref2


def test_173_stale_demo_persist_cannot_overwrite_production_claim(env):
    client, ids, fake = env
    order = _create_paid_order(client, ids)
    invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]
    total = order["total_amount"]

    # Claim row in PRODUCTION (in-flight / tax_status=3).
    fake.tax_status = 3
    res = client.post(f"/api/einvoice/records/{invoice_id}/issue", json={
        "mode": "PRODUCTION", "template_code": "2", "invoice_series": PROD_SERIES, "total_amount": total,
    })
    assert res.status_code == 200
    prod_ref = res.json()["lookup_code"]

    # A stale DEMO response arriving late MUST be rejected (409) and leave the PRODUCTION row intact.
    with pytest.raises(matbao_live.HTTPException) as exc_info:
        matbao_live._persist_result(
            invoice_id,
            {"maSoHDon": "MB-STALE-DEMO", "shDon": 777, "maTThaiHDon": 4, "mccqt": "M2-DEMO-777"},
            env_mode="DEMO",
            template_code="2",
            invoice_series="C27MTT",
            lookup_code="OC11STALEDEMO0000001",
        )
    assert exc_info.value.status_code == 409
    row = fake.row(invoice_id)
    assert row["environment"] == "PRODUCTION"
    assert row["lookup_code"] == prod_ref
    assert row["status"] == "DRAFT"
    assert row["external_id"] != "MB-STALE-DEMO"

