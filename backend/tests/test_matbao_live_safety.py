"""Direct issuing must stay consistent when a send fails, is rejected, or the order changes."""
import base64
import json
import sqlite3

import httpx
import pytest

from backend.app import database
from backend.app import matbao_client as mb
from backend.app import matbao_live
from backend.tests.test_matbao_env import (
    _create_paid_order, _FakeHttpxClient, _FakeStreamResp, enable_einvoice, local_client,
)
from backend.tests.test_sales import seed_sale_data

LIVE = "https://api-hddt.matbao.in/api/"
SERIES = "C27MHS"


class Live:
    """A fake Mắt Bão plus the client, one requested invoice and its paid order."""

    def __init__(self, db_path):
        self.db_path = db_path
        self.login_status = 200
        self.create_error = None
        self.tax_status = 3
        self.left = 9
        self.known = True
        self.sent = []
        self.hosts = set()

    def handle(self, method, url, body, headers):
        self.hosts.add(httpx.URL(url).host)
        if url.endswith("auth/login"):
            return _FakeStreamResp(self.login_status, {"errorCode": 200, "data": {"accessToken": "t"}})
        if "invoice/templates" in url:
            return _FakeStreamResp(200, {"errorCode": 200, "data": [
                {"khmshDon": "2", "khhDon": SERIES, "cLai": self.left}]})
        if url.endswith("create-invoice"):
            if self.create_error:
                raise self.create_error
            self.sent.append(body[0])
            return _FakeStreamResp(200, {"errorCode": 200, "data": [{"errorCode": 200, "data": self.invoice()}]})
        if url.endswith("download-invoice"):
            item = self.sent[-1]
            inv = self.invoice()
            xml = (
                f"<HDon><DLHDon><TTChung><KHMSHDon>{item['KHMSHDon']}</KHMSHDon>"
                f"<KHHDon>{item['KHHDon']}</KHHDon><SHDon>{inv['shDon']}</SHDon></TTChung>"
                f"<TToan><TgTTTBSo>{item['TgTTTBSo']}</TgTTTBSo></TToan></DLHDon></HDon>"
            ).encode("utf-8")
            return _FakeStreamResp(200, {
                "errorCode": 200,
                "data": {
                    "data_XML_Base64": base64.b64encode(xml).decode(),
                    "data_PDF_Base64": base64.b64encode(b"%PDF-1.4 test").decode(),
                },
            })
        rows = [self.invoice()] if self.known and self.sent else []
        return _FakeStreamResp(200, {"errorCode": 200, "data": {"invoices": rows}})

    def invoice(self):
        item = self.sent[-1]
        return {
            "khmshDon": "2", "khhDon": item["KHHDon"], "mtChieu": item["MTChieu"], "maTraCuu": item["MTChieu"],
            "maSoHDon": f"MB-{len(self.sent)}", "shDon": 10 + len(self.sent), "maTThaiHDon": self.tax_status,
            "mccqt": "M2-27-X" if self.tax_status == 4 else "", "tgTTTBSo": item["TgTTTBSo"],
        }

    def configure(self, **changes):
        return self.client.put("/api/einvoice/matbao-config", json={
            "mode": "PRODUCTION", "api_url": LIVE, "tax_code": "004087006348", "username": "u",
            "password": "p", "template_code": "2", "invoice_series": SERIES, **changes})

    def issue_confirm(self, **overrides):
        cfg = self.client.get("/api/einvoice/matbao-config").json()
        row = self.row()
        snap = json.loads(row["snapshot"]) if row["snapshot"] else {}
        return {
            "mode": cfg["mode"],
            "template_code": cfg["template_code"],
            "invoice_series": cfg["invoice_series"],
            "total_amount": snap.get("total_amount", self.order["total_amount"]),
            **overrides,
        }

    def do(self, action, payload=None):
        if action == "issue":
            return self.client.post(
                f"/api/einvoice/records/{self.invoice_id}/issue",
                json=self.issue_confirm() if payload is None else payload,
            )
        return self.client.post(f"/api/einvoice/records/{self.invoice_id}/{action}")

    def row(self):
        with sqlite3.connect(self.db_path) as db:
            db.row_factory = sqlite3.Row
            return dict(db.execute("SELECT * FROM electronic_invoices WHERE id=?", (self.invoice_id,)).fetchone())

    def sql(self, statement):
        with sqlite3.connect(self.db_path) as db:
            db.execute(statement)

    def order_now(self):
        return self.client.get(f"/api/sales/orders/{self.order['id']}").json()

    def delete_order(self):
        return self.client.delete(f"/api/sales/orders/{self.order['id']}?version={self.order_now()['version']}&reason=x")


@pytest.fixture
def live(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("OC11_EINVOICE_ENV_PATH", str(tmp_path / "einvoice.env"))
    monkeypatch.setattr(mb, "today", lambda: "2027-01-01")
    matbao_live._clear_token()
    state = Live(db_path)
    state.env_path = tmp_path / "einvoice.env"
    state.backups = []
    monkeypatch.setattr(matbao_live, "request_backup", lambda reason: state.backups.append((reason, len(state.sent))))
    monkeypatch.setattr(mb, "client_for_request", lambda: _FakeHttpxClient(state.handle))
    with local_client() as client:
        state.client = client
        ids = seed_sale_data(db_path)
        enable_einvoice(client)
        assert state.configure().status_code == 200
        state.order = _create_paid_order(client, ids)
        state.invoice_id = client.get("/api/einvoice/records").json()["rows"][0]["id"]
        yield state


def test_sent_invoice_locks_order_and_buyer_until_the_result_is_known(live):
    assert live.order_now()["can_edit"] is True
    assert live.do("issue").json()["tax_status"] == 3
    order = live.order_now()
    assert order["einvoice_sent"] is True and order["has_einvoice"] is False
    assert order["can_edit"] is False and order["can_delete"] is False
    refused = live.delete_order()
    assert refused.status_code == 409 and "đã gửi" in refused.json()["detail"]
    assert live.client.put(
        f"/api/einvoice/records/{live.invoice_id}/buyer", json={"name": "Khác"}).status_code == 409
    live.tax_status = 4
    assert live.do("refresh").json()["status"] == "ISSUED"
    assert live.delete_order().status_code == 409


def test_demo_mode_and_live_server_cannot_be_mixed(live):
    assert live.configure(mode="DEMO").status_code == 422
    assert live.configure(api_url=mb.BASE).status_code == 422
    # The file can be edited by hand, so issuing checks again.
    text = live.env_path.read_text("utf-8").replace("MATBAO_MODE=PRODUCTION", "MATBAO_MODE=DEMO")
    live.env_path.write_text(text, encoding="utf-8")
    assert "DEMO" in live.client.get("/api/einvoice/matbao-config").json()["warning"]
    assert live.do("issue").status_code == 409
    assert live.hosts == set() and live.row()["lookup_code"] is None


def test_series_of_another_year_is_refused(live):
    saved = live.configure(invoice_series="C26MHS")
    assert saved.status_code == 200 and "2026" in saved.json()["warning"]
    assert live.client.post("/api/einvoice/matbao-config/test").status_code == 409
    assert live.do("issue").status_code == 409
    assert not live.sent and live.row()["lookup_code"] is None
    assert live.configure().json()["warning"] is None


@pytest.mark.parametrize("fault", ["login", "quota", "connect"])
def test_failure_before_sending_leaves_the_draft_issuable(live, fault):
    if fault == "login":
        live.login_status = 401
    elif fault == "quota":
        live.left = 0
    else:
        live.create_error = httpx.ConnectError("down")
    assert live.do("issue").status_code in (401, 409, 502)
    row = live.row()
    assert row["lookup_code"] is None and row["environment"] is None
    live.login_status, live.left, live.create_error = 200, 9, None
    assert live.do("issue").status_code == 200
    assert len(live.sent) == 1


def test_unknown_outcome_keeps_the_claim_and_resends_the_same_reference(live):
    live.create_error = httpx.ReadTimeout("slow")
    assert live.do("issue").status_code == 502
    ref = live.row()["lookup_code"]
    assert ref and live.do("issue").status_code == 409
    assert live.delete_order().status_code == 409
    live.create_error = None
    assert "10 phút" in live.do("reopen").json()["detail"]
    live.sql("UPDATE einvoice_logs SET created_at=datetime('now','-11 minutes')")
    assert live.configure(tax_code="0100000000").status_code == 200
    assert live.do("reopen").status_code == 409  # another seller cannot know the reference
    live.configure()
    assert live.do("reopen").status_code == 200
    assert live.order_now()["can_edit"] is True
    assert live.do("issue").status_code == 200
    assert live.sent[0]["MTChieu"] == ref and live.sent[0]["KTraMTChieuTrung"] == 1


def test_order_edited_after_the_draft_needs_a_resync(live):
    live.sql("UPDATE sales_order_items SET unit_price=unit_price+1000, line_total=line_total+1000")
    live.sql("UPDATE sales_orders SET total_amount=total_amount+1000, version=version+1")
    live.sql("UPDATE electronic_invoices SET needs_review=1")
    refused = live.do("issue")
    assert refused.status_code == 409 and "Cập nhật theo đơn" in refused.json()["detail"]
    assert not live.sent
    total = live.order_now()["total_amount"]
    assert live.do("resync").json()["total_amount"] == total
    shown = live.client.get("/api/einvoice/records").json()["rows"][0]
    assert shown["total_amount"] == total and not shown["needs_review"]
    assert shown["buyer"] == "Bán cho người tiêu dùng"
    assert live.do("issue").status_code == 200
    assert live.sent[0]["TgTTTBSo"] == total
    assert live.do("resync").status_code == 409
    live.tax_status = 4
    assert live.do("refresh").json()["status"] == "ISSUED"


def test_rejected_invoice_can_be_corrected_and_issued_again(live):
    live.do("issue")
    assert live.do("reopen").status_code == 409  # still waiting
    first = live.row()["lookup_code"]
    live.tax_status = 6
    assert live.do("refresh").json()["tax_status"] == 6
    assert live.delete_order().status_code == 409
    assert live.do("reopen").json()["lookup_code"] is None
    assert live.client.put(
        f"/api/einvoice/records/{live.invoice_id}/buyer", json={"name": "Đã sửa"}).status_code == 200
    live.tax_status = 4
    again = live.do("issue").json()
    assert again["status"] == "ISSUED" and again["lookup_code"] != first
    assert live.sent[1]["NMua_Ten"] == "Đã sửa"
    assert live.do("reopen").status_code == 409


def test_reopen_refuses_the_wrong_environment(live):
    live.do("issue")
    live.known = False
    live.sql("UPDATE electronic_invoices SET environment='DEMO', external_id=NULL")
    assert live.do("reopen").status_code == 409
    assert live.row()["lookup_code"]


def test_backup_is_requested_before_the_invoice_leaves(live):
    live.do("issue")
    assert ("einvoice-sent", 0) in live.backups
    live.do("refresh")
    assert live.backups[-1] == ("einvoice-synced", 1)


def test_invoice_date_is_the_day_it_was_sent(live):
    live.do("issue")
    live.sql("UPDATE einvoice_logs SET created_at='2026-12-31 16:59:00' WHERE action='ISSUE_SENT'")
    live.tax_status = 4
    assert live.do("refresh").json()["issued_at"] == "2026-12-31T23:59:00"


def test_176_account_or_env_mismatch_reports_exact_mst_for_refresh_download_and_reopen(live):
    # Issue under PRODUCTION with MST 004087006348.
    issued = live.do("issue")
    assert issued.status_code == 200
    assert issued.json()["seller_tax_code"] == "004087006348"
    assert live.row()["seller_tax_code"] == "004087006348"
    assert live.row()["environment"] == "PRODUCTION"

    # Switch to a different PRODUCTION account MST -> all lookup/download/reopen fail 409 naming 004087006348 without HTTP calls.
    assert live.configure(tax_code="0109999999", password="other-secret-password").status_code == 200
    live.hosts.clear()
    for call in (
        lambda: live.do("refresh"),
        lambda: live.client.get(f"/api/einvoice/records/{live.invoice_id}/files/xml"),
        lambda: live.client.get(f"/api/einvoice/records/{live.invoice_id}/files/pdf"),
        lambda: live.do("reopen"),
    ):
        res = call()
        assert res.status_code == 409
        assert "004087006348" in res.json()["detail"]
        assert "other-secret-password" not in res.json()["detail"]
    assert live.hosts == set()

    # Switch to DEMO with DEMO MST -> all 4 report BOTH PRODUCTION and 004087006348 without HTTP calls.
    assert live.configure(
        mode="DEMO", api_url=mb.BASE, tax_code="0312770607", invoice_series="C27MTT"
    ).status_code == 200
    live.hosts.clear()
    for call in (
        lambda: live.do("refresh"),
        lambda: live.client.get(f"/api/einvoice/records/{live.invoice_id}/files/xml"),
        lambda: live.client.get(f"/api/einvoice/records/{live.invoice_id}/files/pdf"),
        lambda: live.do("reopen"),
    ):
        res = call()
        assert res.status_code == 409
        detail = res.json()["detail"]
        assert "PRODUCTION" in detail
        assert "004087006348" in detail
    assert live.hosts == set()

    # Switching back to the original account allows refresh and XML/PDF download.
    assert live.configure().status_code == 200
    live.tax_status = 4
    assert live.do("refresh").json()["status"] == "ISSUED"
    assert live.client.get(f"/api/einvoice/records/{live.invoice_id}/files/xml").status_code == 200
    assert live.client.get(f"/api/einvoice/records/{live.invoice_id}/files/pdf").content.startswith(b"%PDF-")

    # Password must never be stored anywhere in SQLite.
    with sqlite3.connect(live.db_path) as db:
        dump = str(list(db.iterdump()))
        assert "other-secret-password" not in dump


def test_176_legacy_record_without_column_infers_mst_from_issue_sent_and_upgrade_backfills(live):
    assert live.do("issue").status_code == 200
    assert live.row()["seller_tax_code"] == "004087006348"

    # Simulate an older record before the seller_tax_code column existed.
    live.sql(f"UPDATE electronic_invoices SET seller_tax_code=NULL WHERE id={live.invoice_id}")
    assert live.row()["seller_tax_code"] is None

    # API records and preview still infer seller_tax_code from ISSUE_SENT log.
    rec_row = live.client.get("/api/einvoice/records").json()["rows"][0]
    assert rec_row["seller_tax_code"] == "004087006348"
    preview = live.client.get(f"/api/einvoice/orders/{live.order['id']}/preview").json()
    assert preview["invoice"]["seller_tax_code"] == "004087006348"

    # Mismatched account still refuses refresh/download/reopen naming 004087006348.
    assert live.configure(tax_code="0109999999").status_code == 200
    live.hosts.clear()
    for call in (
        lambda: live.do("refresh"),
        lambda: live.client.get(f"/api/einvoice/records/{live.invoice_id}/files/xml"),
        lambda: live.client.get(f"/api/einvoice/records/{live.invoice_id}/files/pdf"),
        lambda: live.do("reopen"),
    ):
        res = call()
        assert res.status_code == 409
        assert "004087006348" in res.json()["detail"]
    assert live.hosts == set()

    # Running init_db() backfills seller_tax_code cleanly without losing data.
    database.init_db()
    assert live.row()["seller_tax_code"] == "004087006348"
