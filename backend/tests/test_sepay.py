import base64
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from xml.etree import ElementTree

import httpx
import pytest
from fastapi.testclient import TestClient as Remote

from backend.app import database, sepay_client, sepay_test
from backend.app.main import app
from backend.tests.test_einvoice import local_client

ROOT = "/api/einvoice/sepay-test"
ACCOUNT = "provider-id"
SERIES = f"C{sepay_client.now():%y}TSE"
LOGIN = {"mode": "SANDBOX", "client_id": "test-client", "client_secret": "test-secret"}
HEADER = "X-OC11-SePay"


class Provider:
    def __init__(self):
        self.writes = []
        self.fail = None
        self.phase = "draft"
        self.status = "Success"
        self.total = 160000

    def respond(self, request):
        assert request.url.scheme == "https" and request.url.host == "einvoice-api-sandbox.sepay.vn"
        path = request.url.path.removeprefix("/v1/")
        if path == "token":
            assert request.method == "POST" and request.content == b""
            assert request.headers["authorization"] == "Basic " + base64.b64encode(b"test-client:test-secret").decode()
            if self.fail == "auth":
                return httpx.Response(401, json={"message": "test-secret"})
            if self.fail == "redirect":
                return httpx.Response(307, headers={"Location": "https://invalid.example/"})
            data = {"access_token": "sandbox-token", "expires_in": 86400}
        else:
            assert request.headers["authorization"] == "Bearer sandbox-token"
            if path == "provider-accounts":
                data = {"items": [{"active": True, "provider": "matbao", "id": ACCOUNT}]}
            elif path == "provider-accounts/" + ACCOUNT:
                data = {"id": ACCOUNT, "active": True, "templates": [
                    {"template_code": "2", "invoice_series": SERIES}]}
            elif path == "usage":
                data = {"quota_remaining": "999"}
            elif path in ("invoices/create", "invoices/issue"):
                assert request.method == "POST"
                payload = json.loads(request.content)
                self.writes.append(payload)
                self.ref = payload["reference_code"]
                if self.fail == path:
                    raise httpx.ReadTimeout("private")
                data = {"tracking_code": "tracking-" + path.split("/")[1]}
            elif path.endswith("/download"):
                assert path == "invoices/tracking-issue/download"
                data = {"file_type": "xml", "content": base64.b64encode(b"<Invoice/>").decode()}
            else:
                assert path in ("invoices/" + self.ref, "invoices/create/check/tracking-create",
                                "invoices/issue/check/tracking-issue")
                invoice = {"reference_code": self.ref, "total_amount": self.total,
                           "status": self.phase, "invoice_number": "123"}
                data = invoice if path.endswith(self.ref) else {"status": self.status, "invoice": invoice}
        return httpx.Response(200, json={"success": True, "data": data})


@pytest.fixture
def shop(monkeypatch):
    p = Provider()
    monkeypatch.setattr(sepay_test, "_sessions", {})
    monkeypatch.setattr(sepay_client, "client_for_request", lambda: httpx.Client(
        transport=httpx.MockTransport(p.respond), follow_redirects=False))
    with local_client() as c:
        yield c, p


def login(c, data=LOGIN):
    response = c.post(ROOT + "/login", json=data)
    assert response.status_code == 200
    assert "test-secret" not in response.text and "sandbox-token" not in response.text
    result = response.json()
    c.headers[HEADER] = result["key"]
    account = next(iter(result["accounts"]))
    options = c.get(ROOT + "/accounts/" + account).json()["templates"]
    return {"account": account, **options[0]}


def preview(c):
    response = c.post(ROOT + "/runs", json=login(c))
    assert response.status_code == 200
    return response.json()


def path(run):
    return ROOT + "/runs/" + str(run["id"])


def send(c, row, action="create"):
    return c.post(path(row) + "/submit/" + action, json={k: row[k] for k in ("reference_code", "version")})


def refresh(c, run):
    return c.post(path(run) + "/refresh").json()


def test_sandbox_draft_issue_once(shop):
    c, provider = shop
    run = preview(c)
    assert send(c, run).json()["phase"] == "CREATING"
    assert send(c, run).status_code == 409
    assert provider.writes == [run["payload"]]
    assert run["payload"]["is_draft"] is True
    assert sum(x["unit_price"] for x in run["payload"]["items"]) == 160000
    assert all("tax_rate" not in x for x in run["payload"]["items"])
    provider.status = "Pending"
    assert refresh(c, run)["phase"] == "CREATING"
    provider.status = "Success"
    draft = refresh(c, run)
    assert draft["phase"] == "DRAFT"
    assert c.get(path(run) + "/files/xml").status_code == 409
    with ThreadPoolExecutor(2) as workers:
        assert sorted(workers.map(lambda _: send(c, draft, "issue").status_code, range(2))) == [200, 409]
    assert provider.writes[1:] == [{"reference_code": run["reference_code"]}]
    provider.phase = "issued"
    assert refresh(c, run)["phase"] == "ISSUED"
    assert c.get(path(run) + "/files/xml").content == b"<Invoice/>"
    with sqlite3.connect(database.get_db_path()) as db:
        dump = "".join(db.iterdump())
        assert "sandbox-token" not in dump and "test-secret" not in dump
    c.post(ROOT + "/logout")
    assert c.get(path(run)).status_code == 401
    login(c)
    assert c.get(path(run)).json()["invoice_number"] == "123"


def test_lost_response_reconcile_without_retry(shop):
    c, p = shop
    run = preview(c)
    p.fail = "invoices/create"
    assert send(c, run).json()["phase"] == "CREATE_UNKNOWN"
    draft = refresh(c, run)
    p.fail = "invoices/issue"
    assert send(c, draft, "issue").json()["phase"] == "ISSUE_UNKNOWN"
    unknown = refresh(c, run)
    assert unknown["phase"] == "ISSUE_UNKNOWN"
    assert send(c, unknown, "issue").status_code == 409
    p.phase = "issued"
    assert refresh(c, run)["phase"] == "ISSUED"
    assert len(p.writes) == 2


@pytest.mark.parametrize("failed", [True, False])
def test_invalid_result_blocks_issue(shop, failed):
    c, p = shop
    run = preview(c)
    send(c, run)
    if failed:
        p.status = "Failed"
    else:
        p.total = 150000
    review = refresh(c, run)
    assert review["phase"] == "REVIEW"
    assert send(c, review, "issue").status_code == 409


def test_credential_and_template_guards(shop):
    c, p = shop
    assert Remote(app, base_url="http://127.0.0.1", client=("192.168.0.1", 42),
                  headers={"X-OC11-Local": "1"}).post(ROOT + "/login", json=LOGIN).status_code == 403
    assert c.post(ROOT + "/login", json=LOGIN, headers={"Origin": "https://other.example"}).status_code == 403
    bad = c.post(ROOT + "/login", json={**LOGIN, "url": "https://other.example"})
    assert bad.status_code == 422 and "test-secret" not in bad.text
    for error in ("redirect", "auth"):
        p.fail = error
        response = c.post(ROOT + "/login", json=LOGIN)
        assert response.status_code in (401, 502) and "test-secret" not in response.text
    p.fail = None
    option = login(c)
    for extra in ({"account": "other"}, {"kind": "MTT"}, {"series": SERIES.replace("T", "M"), "kind": "MTT"},
                  {"order_id": 1}, {"buyer": {}}, {"is_draft": False}):
        assert c.post(ROOT + "/runs", json={**option, **extra}).status_code in (404, 422)
    assert not p.writes


def test_offline_mode_isolated(shop, monkeypatch):
    c, _ = shop
    other = preview(c)
    monkeypatch.setattr(sepay_client, "client_for_request", lambda: pytest.fail("network"))
    option = login(c, {"mode": "DEMO"})
    assert c.get(path(other)).status_code == 404
    assert option["kind"] == "MTT"
    run = c.post(ROOT + "/runs", json={**option, "template": "1"}).json()
    assert sum(i["tax_amount"] for i in run["payload"]["items"]) == 14545
    send(c, run)
    send(c, refresh(c, run), "issue")
    assert refresh(c, run)["phase"] == "ISSUED"
    assert c.get(path(run) + "/files/pdf").content.startswith(b"%PDF")
    assert ElementTree.fromstring(c.get(path(run) + "/files/xml").content).attrib["legalValue"] == "false"


def test_v2_upgrade_keeps_live_profile_and_orders_untouched(shop):
    c, _ = shop
    with sqlite3.connect(database.get_db_path()) as db:
        db.execute("DROP TABLE sepay_test_runs")
        db.execute("PRAGMA user_version=2")
    database.init_db()
    database.init_db()

    def business_data():
        with sqlite3.connect(database.get_db_path()) as db:
            assert db.execute("PRAGMA user_version").fetchone()[0] == database.SCHEMA_VERSION
            return [line for line in db.iterdump() if not line.startswith('INSERT INTO "sepay_test_runs"')]

    before = business_data()
    run = preview(c)
    send(c, run)
    send(c, refresh(c, run), "issue")
    assert business_data() == before
