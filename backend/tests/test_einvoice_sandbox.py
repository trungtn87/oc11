"""The Manager rehearsal must have no effect on the live checkout or issuer."""
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from xml.etree import ElementTree as ET

import pytest
from fastapi.testclient import TestClient as RemoteClient

from backend.app import database, ehoadon_mock as mock
from backend.app.main import app
from backend.tests.test_einvoice import local_client, profile, enable, new_order, seed_sale_data

ROOT = "/api/einvoice"


@pytest.fixture
def shop(tmp_path, monkeypatch):
    path = tmp_path / "shop.db"
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("OC11_DB_PATH", str(path))
    with local_client() as client:
        yield client, path


def check(client, scenario="OK"):
    response = client.post(ROOT + "/sandbox/check", json={"scenario": scenario})
    assert response.status_code == 200, response.text
    return response.json()


def create_args(run):
    return (f"{ROOT}/connections/{run['connection_id']}/sandbox-runs",
            {"guid": run["guid"], "revision": run["connection_revision"],
             "serial": run["series"][1], "buyer": "ORGANIZATION"})


def create(client, run):
    url, body = create_args(run)
    response = client.post(url, json=body)
    assert response.status_code == 200, response.text
    return response.json()


def url(run):
    return f"{ROOT}/dispatches/{run['id']}"


def advance(client, run, action="refresh"):
    data = {"version": run["version"]}
    if action == "send":
        data["confirm_id"] = run["test_external_id"]
    response = client.post(url(run) + "/" + action, json=data)
    assert response.status_code == 200, response.text
    return response.json()


def business_data(path):
    with sqlite3.connect(path) as db:
        return [line for line in db.iterdump() if not line.startswith((
            'INSERT INTO "einvoice_logs"', 'INSERT INTO "einvoice_dispatches"',
            'INSERT INTO "einvoice_connections"', 'INSERT INTO "sqlite_sequence"'))]


def test_mock_does_not_touch_sale_or_make_profile_live(shop):
    client, path = shop
    ids = seed_sale_data(path)
    enable(client)
    live = profile(client, "eHoaDon Online")
    settings = client.put(ROOT + "/selection", json=live).json()
    order = new_order(client, ids)
    assert client.post(f"/api/sales/orders/{order}/pay", json={
        "fund_account_id": ids["fund_account_id"], "request_einvoice": True,
        "invoice_buyer": {"name": "PRIVATE-BUYER"},
    }).status_code == 200
    before = business_data(path)
    run = check(client)
    created = create(client, run)
    assert create(client, run) == created
    assert created["phase"] == "CREATED" and created["provider_status"] == 1
    items = created["payload"]["eInvoiceItems"]
    assert [sum(i[k] for i in items) for k in ("amount", "vatAmount", "totalAmount")] == [145455, 14545, 160000]
    assert created["payload"]["serial"] == mock.SERIES[1] != created["certificate"]
    assert "PRIVATE-BUYER" not in str(created)
    assert client.get(url(run) + "/files/pdf").status_code == 409
    sent = advance(client, created, "send")
    assert (sent["phase"], sent["tax_result"]) == ("SENT", "UNKNOWN")
    done = advance(client, sent)
    assert (done["phase"], done["tax_result"], done["provider_status"]) == ("DONE", "ACCEPTED", 2)
    database.init_db()
    assert client.get(url(run)).json() == done
    assert client.get(ROOT + "/sandbox/runs").json()[0]["phase"] == "DONE"
    pdf = client.get(url(run) + "/files/pdf")
    assert pdf.content.startswith(b"%PDF") and pdf.headers["content-type"] == "application/pdf"
    assert "MOCK" in pdf.headers["content-disposition"] and pdf.headers["cache-control"] == "no-store"
    xml = ET.fromstring(client.get(url(run) + "/files/xml").content)
    assert xml.attrib["legalValue"] == "false" and xml.findtext("Notice") == mock.WATERMARK
    assert xml.findtext("Total") == "160000" and xml.findtext("InvoiceId") == done["test_external_id"]
    assert client.get(ROOT + "/settings").json() == settings
    assert client.get(ROOT + "/connections").json()[0]["adapter_code"] == "MANUAL"
    assert business_data(path) == before


@pytest.mark.parametrize("scenario", ["AUTH_ERROR", "INVALID_SERIAL"])
def test_mock_check_failure(shop, scenario):
    client, _ = shop
    assert client.post(ROOT + "/sandbox/check", json={"scenario": scenario}).status_code == 422
    assert client.get(ROOT + "/sandbox/runs").json() == []
    assert client.get(ROOT + "/connections").json() == []


@pytest.mark.parametrize("scenario", ["CREATE_TIMEOUT", "SEND_TIMEOUT", "TAX_REJECTED"])
def test_mock_recovery(shop, scenario):
    client, path = shop
    run = check(client, scenario)
    created = create(client, run)
    if scenario == "CREATE_TIMEOUT":
        assert created["phase"] == "CREATE_UNKNOWN" and created["test_external_id"] is None
        assert create(client, run) == created
        created = advance(client, created)
    sent = advance(client, created, "send")
    assert sent["phase"] == ("SEND_UNKNOWN" if scenario == "SEND_TIMEOUT" else "SENT")
    repeat = {"version": sent["version"], "confirm_id": created["test_external_id"]}
    assert client.post(url(run) + "/send", json=repeat).status_code == 409
    outcome = advance(client, sent)
    if scenario == "TAX_REJECTED":
        assert outcome["phase"] == "REVIEW" and outcome["tax_result"] == "REJECTED"
        assert client.get(url(run) + "/files/xml").status_code == 409
    else:
        assert outcome["phase"] == "DONE"
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT COUNT(*) FROM einvoice_dispatches").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM electronic_invoices").fetchone()[0] == 0
    assert client.get(ROOT + "/availability").json() == {"enabled": False}


def test_only_local_mock_profiles_and_fixtures(shop):
    client, path = shop
    live = profile(client, "A")
    manual = profile(client, "Mô phỏng", "SANDBOX")
    route = ROOT + "/sandbox/check"
    remote = RemoteClient(app, base_url="http://127.0.0.1", client=("192.168.1.20", 3000), headers={"X-OC11-Local": "1"})
    assert remote.post(route, json={"scenario": "OK"}).status_code == 403
    assert client.post(route, json={"scenario": "OK"}, headers={"Origin": "https://wrong.invalid"}).status_code == 403
    assert client.post(route, json={"scenario": "OK", "password": "forbidden"}).status_code == 422
    run = check(client)
    cid = run["connection_id"]
    assert client.put(ROOT + "/selection", json={"connection_id": cid, "revision": 1}).status_code == 409
    config = dict(client.get(ROOT + "/connections").json()[0])
    for key in ("id", "updated_at"):
        config.pop(key)
    assert client.put(f"{ROOT}/connections/{cid}", json=config).status_code == 409
    endpoint, body = create_args(run)
    for other in (live, manual):
        assert client.post(f"{ROOT}/connections/{other['connection_id']}/sandbox-runs", json=body).status_code == 409
    for key in ("invoice_id", "order_id", "invoiceCustomer", "baseUrl", "token"):
        assert client.post(endpoint, json={**body, key: "forbidden"}).status_code == 422
    assert client.post(endpoint, json={**body, "revision": 2}).status_code == 409
    assert client.post(endpoint, json={**body, "serial": "other"}).status_code == 422
    made = create(client, run)
    assert client.post(endpoint, json={**body, "buyer": "PERSON"}).status_code == 409
    for bad in (None, "", "wrong"):
        response = client.post(url(run) + "/send", json={"confirm_id": bad, "version": made["version"]})
        assert response.status_code in (409, 422)
    assert client.get(url(run)).json() == made
    with sqlite3.connect(path) as db:
        assert "forbidden" not in "".join(db.iterdump())
        db.execute("UPDATE einvoice_connections SET revision=revision+1 WHERE id=?", (cid,))
    assert client.get(url(run)).status_code == 404
    assert client.get(ROOT + "/sandbox/runs").json() == []


def test_one_send_under_contention(shop, monkeypatch):
    client, _ = shop
    run = check(client)
    endpoint, body = create_args(run)
    body["buyer"] = "PERSON"
    with ThreadPoolExecutor(2) as executor:
        first, second = executor.map(lambda _: client.post(endpoint, json=body).json(), range(2))
    assert first == second
    assert first["payload"]["invoiceCustomer"] == {"fullName": "Khách lẻ mẫu"}
    sent = []
    original = mock.send_to_tax_authority

    def record(payload, guid, scenario):
        sent.append(payload)
        return original(payload, guid, scenario)

    monkeypatch.setattr(mock, "send_to_tax_authority", record)
    send = {"version": first["version"], "confirm_id": first["test_external_id"]}
    with ThreadPoolExecutor(2) as executor:
        codes = list(executor.map(lambda _: client.post(url(run) + "/send", json=send).status_code, range(2)))
    assert sorted(codes) == [200, 409]
    assert sent == [{"invoiceIds": [first["test_external_id"]], "serial": mock.CERTIFICATE}]


def test_v1_profile_stays_manual(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    monkeypatch.setenv("OC11_DB_PATH", str(path))
    with sqlite3.connect(path) as db:
        db.executescript("""
            PRAGMA user_version=1;
            CREATE TABLE einvoice_connections (
              id INTEGER PRIMARY KEY, name TEXT, provider TEXT, company_tax_code TEXT,
              invoice_type TEXT, environment TEXT, invoice_series TEXT, template TEXT,
              revision INTEGER, updated_at TEXT);
            INSERT INTO einvoice_connections VALUES
              (1,'A','eHoaDon Online','123','CASH_REGISTER','SANDBOX','','',3,'old');
        """)
    database.init_db()
    database.init_db()
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT adapter_code, revision FROM einvoice_connections").fetchall() == [("MANUAL", 3)]
        assert db.execute("SELECT COUNT(*) FROM einvoice_dispatches").fetchone()[0] == 0
