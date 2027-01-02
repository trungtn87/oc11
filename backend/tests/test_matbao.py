import base64
import json
from concurrent.futures import ThreadPoolExecutor

import httpx
import pytest

from backend.app import database, matbao_client as mb, matbao_test
from backend.tests.test_einvoice import local_client

ROOT = "/api/einvoice/matbao-test"
LOGIN = {"MST": "demo-tax", "TDNhap": "demo-user", "MKhau": "demo-secret"}
CONFIRM = {"confirm": "2C26MTT"}


def ok(data):
    return {"errorCode": 200, "success": True, "data": data}


class Provider:
    def __init__(self):
        self.templates = [{"khmshDon": "2", "khhDon": "C26MTT", "cLai": 3}]
        self.writes = []
        self.fail = None
        self.row = {}
        self.xml = b"""<HDon><DLHDon><TTChung><KHMSHDon>2</KHMSHDon>
            <KHHDon>C26MTT</KHHDon><SHDon>88</SHDon></TTChung>
            <NDHDon><TToan><TgTTTBSo>310000</TgTTTBSo></TToan></NDHDon></DLHDon></HDon>"""

    def respond(self, req):
        assert str(req.url).startswith("https://demo-api-hddt.matbao.in:11443/api/")
        path = req.url.path.split("/")[-1]
        if path == "login":
            if self.fail == "redirect":
                return httpx.Response(307, headers={"Location": "https://example.org"})
            assert req.method == "POST" and json.loads(req.content)["MKhau"] == "demo-secret"
            return httpx.Response(200, json=ok({"accessToken": "private-token"}))
        assert req.headers["authorization"] == "Bearer private-token"
        if path == "templates":
            assert req.method == "GET" and req.url.params["year"] == "2026"
            return httpx.Response(200, json=ok(self.templates))
        assert req.method == "POST"
        body = json.loads(req.content)
        if path == "create-invoice":
            item, = body
            self.writes.append(item)
            ref = item["MTChieu"]
            self.row = dict(mtChieu=ref, maTraCuu=ref, shDon=88, maSoHDon="private-id",
                            khmshDon="2", khhDon="C26MTT")
            if self.fail == "timeout":
                raise httpx.ReadTimeout("private-token")
            if self.fail == "nested":
                return httpx.Response(200, json=ok([{"errorCode": 305, "message": "private-token"}]))
            data = [ok(self.row)]
        elif path == "invoice-detail-batch":
            assert body == {"loai": 1, "mauSo": "2", "kiHieu": "C26MTT", "danhSach": [self.writes[0]["MTChieu"]]}
            data = {"invoices": [dict(self.row, maTThaiHDon=4, mccqt="M2-26-TEST")], "notFound": []}
        else:
            assert path == "download-invoice"
            assert body == {"MaSoHDon": "private-id", "MaTraCuu": self.row["mtChieu"]}
            data = {"data_XML_Base64": base64.b64encode(self.xml).decode(),
                    "data_PDF_Base64": base64.b64encode(b"%PDF-demo").decode()}
        return httpx.Response(200, json=ok(data))


def login(c, orders=False, **overrides):
    response = c.post(ROOT + "/login", params={"orders": orders}, json={**LOGIN, **overrides})
    assert response.is_success and "private-token" not in response.text
    c.headers["X-OC11-MatBao"] = response.json()["key"]
    return response.json()


@pytest.fixture
def shop(monkeypatch):
    p = Provider()
    monkeypatch.setattr(mb, "today", lambda: "2026-12-29")
    monkeypatch.setattr(matbao_test, "_sessions", {})
    monkeypatch.setattr(mb, "client_for_request", lambda: httpx.Client(transport=httpx.MockTransport(p.respond)))
    with local_client() as c:
        login(c)
        yield c, p


def preview(c):
    r = c.post(ROOT + "/runs")
    assert r.status_code == 200 and r.json()["phase"] == "READY"
    return ROOT + "/runs/" + r.json()["ref"]


def snapshot():
    excluded = (
        'INSERT INTO "matbao_demo_runs"',
        'INSERT INTO "electronic_invoices"',
        'INSERT INTO "einvoice_logs"',
        'INSERT INTO "audit_log"',
        "INSERT INTO \"sqlite_sequence\" VALUES('einvoice_logs',",
        "INSERT INTO \"sqlite_sequence\" VALUES('audit_log',",
    )
    with database.connect() as db:
        return [s for s in db.iterdump() if not s.startswith(excluded)]


def test_demo_only_once_and_no_business_changes(shop):
    c, p = shop
    before = snapshot()
    path = preview(c)
    assert not p.writes
    assert c.get(path + "/files/pdf").status_code == 409
    assert c.post(path + "/issue", json={**CONFIRM, "order_id": 1}).status_code == 422
    assert c.post(path + "/issue", json={"confirm": "2C26TSE"}).status_code == 422
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: c.post(path + "/issue", json=CONFIRM), range(2)))
    assert sorted(r.status_code for r in results) == [200, 409]
    item, = p.writes
    assert item["KHMSHDon"] == "2" and item["KHHDon"] == "C26MTT"
    assert item["MTChieu"] == item["MaTraCuu"] == path.split("/")[-1]
    assert len(item["MTChieu"]) == 20 and item["KTraMTChieuTrung"] == 1
    assert item["LoaiHDon"] == 1 and item["TgTTTBSo"] == 310000
    assert [v["TgTien"] for v in item["DSHHDVu"]] == [300000, 3000, 7000]
    assert c.get(path).json()["tax_status"] is None
    r = c.post(path + "/refresh")
    assert r.json()["number"] == 88 and r.json()["tax_status"] == 4
    assert r.json()["tax_code"] == "M2-26-TEST" and "private-id" not in r.text
    assert c.get(path + "/files/xml").content == p.xml
    assert c.get(path + "/files/pdf").content.startswith(b"%PDF-")
    p.xml = p.xml.replace(b"C26MTT", b"C26TSE")
    assert c.get(path + "/files/pdf").status_code == 502
    assert snapshot() == before
    with database.connect() as db:
        dump = str(list(db.iterdump()))
        assert all(value not in dump for value in [*LOGIN.values(), "private-token"])


@pytest.mark.parametrize("fail", ["timeout", "nested"])
def test_unknown_can_only_reconcile(shop, fail):
    c, p = shop
    path = preview(c)
    p.fail = fail
    r = c.post(path + "/issue", json=CONFIRM)
    assert r.status_code == 502 and "private-token" not in r.text
    c.post(ROOT + "/logout")
    assert c.get(path).status_code == 401
    assert not login(c, MST="other")["history"]
    assert c.get(path).status_code == 404
    assert login(c)["history"][0]["phase"] == "UNKNOWN"
    assert c.post(path + "/issue", json=CONFIRM).status_code == 409
    assert len(p.writes) == 1
    p.row["khhDon"] = "C26TSE"
    assert c.post(path + "/refresh").status_code == 502
    p.row["khhDon"] = "C26MTT"
    assert c.post(path + "/refresh").json()["phase"] == "NUMBERED"


@pytest.mark.parametrize("change", [{"khmshDon": "1"}, {"khhDon": "C26TSE"}, {"khhDon": "C26MKI"}, {"cLai": 0}])
def test_recheck_exact_template_and_date(shop, change, monkeypatch):
    c, p = shop
    path = preview(c)
    p.templates[0].update(change)
    assert c.post(path + "/issue", json=CONFIRM).status_code == 409
    assert c.post(ROOT + "/runs").status_code == 409
    monkeypatch.setattr(mb, "today", lambda: "2027-01-01")
    p.templates = [{"khmshDon": "2", "khhDon": "C26MTT", "cLai": 1}]
    assert c.post(path + "/issue", json=CONFIRM).status_code == 409
    assert not p.writes


def test_auth_and_origin(shop):
    c, p = shop
    assert c.post(ROOT + "/login", json=LOGIN, headers={"Origin": "https://example.org"}).status_code == 403
    response = c.post(ROOT + "/login", json={**LOGIN, "base": "https://example.org"})
    assert response.status_code == 422 and "demo-secret" not in response.text
    p.fail = "redirect"
    assert c.post(ROOT + "/login", json=LOGIN).status_code == 502


def make_order(c, bank=True, request_einvoice=True):
    from backend.tests.test_einvoice import enable, seed_sale_data

    ids = seed_sale_data(database.get_db_path())
    enable(c)
    if bank:
        with database.connect() as db:
            db.execute("UPDATE fund_accounts SET type='BANK' WHERE id=?", (ids["fund_account_id"],))
    response = c.post("/api/sales/orders", json={
        "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1.5, "note": "PRIVATE-KITCHEN",
                   "surcharges": [{"name": "Sốt", "amount": 3000}]}],
        "surcharges": [{"name": "Dịch vụ", "amount": 7000}], "note": "PRIVATE-NOTE",
    })
    assert response.status_code == 201
    oid = response.json()["id"]
    payload = {"fund_account_id": ids["fund_account_id"], "actual_received_amount": 234000}
    if request_einvoice:
        payload.update({
            "request_einvoice": True,
            "invoice_buyer": {"name": "PRIVATE-NAME", "phone": "PRIVATE-PHONE"},
        })
    paid = c.post(f"/api/sales/orders/{oid}/pay", json=payload)
    assert paid.status_code == 200
    return {"order_id": oid, "order_version": paid.json()["version"]}


def order_run(c, choice):
    r = c.post(ROOT + "/order-runs", json=choice)
    assert r.status_code == 200, r.text
    return r.json()


def test_sale_snapshot_is_local_until_explicit_confirmation(shop):
    c, p = shop
    sample_path = preview(c)
    choice = make_order(c)
    before = snapshot()
    assert c.post(ROOT + "/order-runs", json=choice).status_code == 403
    assert c.get(ROOT + "/orders").status_code == 403
    session = login(c, orders=True)
    assert session["history"] == []
    assert session["orders"] == c.get(ROOT + "/orders").json()
    assert session["orders"][0]["id"] == choice["order_id"]
    assert "PRIVATE" not in json.dumps(session)
    assert c.post(ROOT + "/runs").status_code == 403
    assert c.get(sample_path).status_code == 404
    for extra in ({"amount": 1}, {"payload": {}}, {"buyer": "custom"}, {"order_id": True}):
        assert c.post(ROOT + "/order-runs", json={**choice, **extra}).status_code == 422
    old = order_run(c, choice)
    run = order_run(c, choice)
    assert run["ref"] != old["ref"] and run["received"] == 234000
    path = ROOT + "/runs/" + run["ref"]
    confirm = {**CONFIRM, "confirm_order_id": choice["order_id"]}
    assert c.post(ROOT + "/runs/" + old["ref"] + "/issue", json=confirm).status_code == 404
    assert c.post(path + "/issue", json=CONFIRM).status_code == 409
    assert c.post(path + "/issue", json={**CONFIRM, "confirm_order_id": 999}).status_code == 409
    assert not p.writes
    assert "PRIVATE" not in json.dumps(run)
    with ThreadPoolExecutor(2) as workers:
        replies = workers.map(lambda _: c.post(path + "/issue", json=confirm).status_code, range(2))
        assert sorted(replies) == [200, 409]
    invoice, = p.writes
    assert invoice == run["payload"]
    assert run["order_code"] not in json.dumps(invoice)
    assert invoice["NMua_Ten"] == "Khách lẻ mẫu OC11 DEMO" and invoice["HTTToan"] == "CK"
    assert [i["TgTien"] for i in invoice["DSHHDVu"]] == [225000, 3000, 7000]
    assert invoice["DSHHDVu"][0]["SLuong"] == 1.5
    assert invoice["TgTTTBSo"] == 235000
    assert invoice["TgTTTBChu"] == "Hai trăm ba mươi lăm nghìn đồng"
    assert order_run(c, choice)["number"] == 88
    p.row["tgTTTBSo"] = 310000
    assert c.post(path + "/refresh").status_code == 502
    p.row["tgTTTBSo"] = 235000
    assert c.post(path + "/refresh").json()["tax_status"] == 4
    with database.connect() as db:
        inv = db.execute(
            """SELECT status, provider, environment, template_code, invoice_series,
                      invoice_number, external_id, lookup_code, tax_authority_code,
                      tax_status, issued_at
                 FROM electronic_invoices WHERE sales_order_id=?""",
            (choice["order_id"],),
        ).fetchone()
        assert inv["status"] == "ISSUED"
        assert inv["provider"] == "MATBAO"
        assert inv["environment"] == "DEMO"
        assert inv["template_code"] == "2"
        assert inv["invoice_series"] == "C26MTT"
        assert inv["invoice_number"] == "88"
        assert inv["external_id"] == "private-id"
        assert inv["lookup_code"] == run["ref"]
        assert inv["tax_authority_code"] == "M2-26-TEST"
        assert inv["tax_status"] == 4
        assert inv["issued_at"] is not None
        log_count = db.execute(
            "SELECT COUNT(*) FROM einvoice_logs WHERE action='ISSUED'"
        ).fetchone()[0]
        assert log_count == 1
    # Refreshing again must be idempotent and never duplicate ISSUED logs.
    assert c.post(path + "/refresh").json()["tax_status"] == 4
    with database.connect() as db:
        assert db.execute("SELECT COUNT(*) FROM einvoice_logs WHERE action='ISSUED'").fetchone()[0] == 1
    # DEMO invoices must never lock edits/deletes on real sales orders.
    sale_order = c.get(f"/api/sales/orders/{choice['order_id']}").json()
    assert sale_order["has_einvoice"] is False
    assert sale_order["can_edit"] is True
    assert c.get(path + "/files/xml").status_code == 502
    lines = "".join("<HHDVu>" + "".join(f"<{key}>{item[key]}</{key}>"
                    for key in ("THHDVu", "DVTinh", "SLuong", "DGia", "ThTien")) + "</HHDVu>"
                    for item in invoice["DSHHDVu"])
    p.xml = p.xml.replace(b"310000", b"235000").replace(
        b"</TTChung>", b"<NLap>2026-12-29</NLap><HTTToan>CK</HTTToan></TTChung>").replace(
        b"<NDHDon>", f"<NDHDon><DSHHDVu>{lines}</DSHHDVu>".encode())
    assert c.get(path + "/files/xml").content == p.xml
    p.xml = p.xml.replace(b"1.5", b"1.4")
    assert c.get(path + "/files/pdf").status_code == 502
    assert c.get(ROOT + "/orders").json()[0]["phase"] == "NUMBERED"
    assert snapshot() == before


@pytest.mark.parametrize("sql", [
    "UPDATE sales_orders SET status='VOID'",
    "UPDATE sales_orders SET settlement_status='DEBT'",
    "UPDATE sales_orders SET version=version+1",
    "UPDATE sales_orders SET total_amount=1",
    "UPDATE sales_orders SET actual_received_amount=1",
    "UPDATE sales_order_items SET item_name_snapshot='Changed'",
    "UPDATE sales_order_surcharges SET amount=1",
    "UPDATE fund_accounts SET type='CASH'",
])
def test_order_changed_before_issue(shop, sql):
    c, p = shop
    choice = make_order(c)
    login(c, orders=True)
    run = order_run(c, choice)
    with database.connect() as db:
        db.execute(sql)
    r = c.post(ROOT + "/runs/" + run["ref"] + "/issue",
               json={**CONFIRM, "confirm_order_id": choice["order_id"]})
    assert r.status_code == 409
    assert not p.writes


def test_order_timeout_recovery_never_sends_again(shop):
    c, p = shop
    choice = make_order(c, bank=False)
    login(c, orders=True)
    run = order_run(c, choice)
    assert run["payload"]["HTTToan"] == "TM"
    path = ROOT + "/runs/" + run["ref"]
    confirm = {**CONFIRM, "confirm_order_id": choice["order_id"]}
    p.fail = "timeout"
    assert c.post(path + "/issue", json=confirm).status_code == 502
    c.post(ROOT + "/logout")
    assert login(c)["history"] == []
    assert c.get(path).status_code == 404
    assert not login(c, orders=True, MST="different")["history"]
    assert c.post(ROOT + "/order-runs", json=choice).status_code == 409
    assert login(c, orders=True)["history"][0]["phase"] == "UNKNOWN"
    assert order_run(c, choice)["ref"] == run["ref"]
    assert c.post(path + "/issue", json=confirm).status_code == 409
    with database.connect() as db:
        db.execute("UPDATE sales_orders SET status='VOID'")
    assert not c.get(ROOT + "/orders").json()
    assert c.post(path + "/refresh").json()["number"] == 88
    assert len(p.writes) == 1


@pytest.mark.parametrize("amount,words", [
    (310000, "Ba trăm mười nghìn đồng"),
    (105, "Một trăm lẻ năm đồng"),
    (1000021, "Một triệu không trăm hai mươi mốt đồng"),
    (1015000000, "Một tỷ không trăm mười lăm triệu đồng"),
])
def test_vnd_words(amount, words):
    assert mb.vnd_words(amount) == words


def test_demo_without_draft_does_not_create_electronic_invoice(shop):
    c, p = shop
    choice = make_order(c, request_einvoice=False)
    login(c, orders=True)
    run = order_run(c, choice)
    path = ROOT + "/runs/" + run["ref"]
    assert c.post(path + "/issue", json={**CONFIRM, "confirm_order_id": choice["order_id"]}).status_code == 200
    assert c.post(path + "/refresh").json()["tax_status"] == 4
    with database.connect() as db:
        assert db.execute(
            "SELECT COUNT(*) FROM electronic_invoices WHERE sales_order_id=?",
            (choice["order_id"],),
        ).fetchone()[0] == 0


def test_180_legacy_matbao_test_issues_discounted_order(shop):
    from backend.tests.test_einvoice import enable, seed_sale_data

    c, p = shop
    ids = seed_sale_data(database.get_db_path())
    enable(c)
    created = c.post("/api/sales/orders", json={
        "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 2}],
        "discount_amount": 15000,
        "discount_reason": "Giảm khách quen",
    })
    assert created.status_code == 201
    oid = created.json()["id"]
    paid = c.post(f"/api/sales/orders/{oid}/pay", json={
        "fund_account_id": ids["fund_account_id"],
        "actual_received_amount": 285000,
    })
    assert paid.status_code == 200
    choice = {"order_id": oid, "order_version": paid.json()["version"]}

    login(c, orders=True)
    run = order_run(c, choice)
    assert run["payload"]["TTCKTMai"] == 15000
    assert run["payload"]["TgTTTBSo"] == 285000
    path = ROOT + "/runs/" + run["ref"]
    issued = c.post(path + "/issue", json={**CONFIRM, "confirm_order_id": oid})
    assert issued.status_code == 200, issued.text
    assert p.writes[0]["TTCKTMai"] == 15000
    assert p.writes[0]["TgTTTBSo"] == 285000
    assert p.writes[0]["DSHHDVu"][-1]["TChat"] == 3
    assert p.writes[0]["DSHHDVu"][-1]["THHDVu"] == "Chiết khấu thương mại · Giảm khách quen"


def test_180_legacy_window_in_2027_still_looks_up_and_downloads_old_runs(shop, monkeypatch):
    from backend.tests.test_einvoice import enable, seed_sale_data

    c, p = shop
    ids = seed_sale_data(database.get_db_path())
    enable(c)
    with database.connect() as db:
        db.execute("UPDATE fund_accounts SET type='BANK' WHERE id=?", (ids["fund_account_id"],))

    def new_paid_order():
        created = c.post("/api/sales/orders", json={
            "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1.5,
                       "surcharges": [{"name": "Sốt", "amount": 3000}]}],
            "surcharges": [{"name": "Dịch vụ", "amount": 7000}],
        })
        assert created.status_code == 201
        oid = created.json()["id"]
        paid = c.post(f"/api/sales/orders/{oid}/pay", json={
            "fund_account_id": ids["fund_account_id"], "actual_received_amount": 234000,
        })
        assert paid.status_code == 200
        return {"order_id": oid, "order_version": paid.json()["version"]}

    choice_old = new_paid_order()
    login(c, orders=True)
    run = order_run(c, choice_old)
    path = ROOT + "/runs/" + run["ref"]
    assert c.post(path + "/issue", json={**CONFIRM, "confirm_order_id": choice_old["order_id"]}).status_code == 200
    lines = "".join(
        "<HHDVu>" + "".join(f"<{key}>{item[key]}</{key}>"
        for key in ("THHDVu", "DVTinh", "SLuong", "DGia", "ThTien")) + "</HHDVu>"
        for item in run["payload"]["DSHHDVu"]
    )
    p.xml = p.xml.replace(b"310000", b"235000").replace(
        b"</TTChung>", b"<NLap>2026-12-29</NLap><HTTToan>CK</HTTToan></TTChung>").replace(
        b"<NDHDon>", f"<NDHDon><DSHHDVu>{lines}</DSHHDVu>".encode())

    # Move clock to 2027: login must succeed without needing 2027 C26MTT templates,
    # old runs remain lookupable/downloadable, and new runs are blocked with guidance.
    c.post(ROOT + "/logout")
    monkeypatch.setattr(mb, "today", lambda: "2027-01-02")
    session = login(c, orders=True)
    assert session["valid_year"] is False
    assert session["remaining"] == 0
    assert session["history"][0]["ref"] == run["ref"]
    assert order_run(c, choice_old)["ref"] == run["ref"]
    assert c.post(path + "/refresh").json()["tax_status"] == 4
    assert c.get(path + "/files/xml").content == p.xml
    assert c.get(path + "/files/pdf").content.startswith(b"%PDF-")

    choice_new = new_paid_order()
    blocked = c.post(ROOT + "/order-runs", json=choice_new)
    assert blocked.status_code == 409
    assert "einvoice.env" in blocked.json()["detail"]
