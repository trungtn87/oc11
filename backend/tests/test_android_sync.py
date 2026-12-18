import hashlib
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from backend.app.main import app
from backend.app.sync_service import Hub, phone_app
from backend.tests.test_purchase_receipts import (
    create_cash_account, create_item, create_supplier, receipt_payload,
)

TOKEN = "f" * 64
PAIR = "/api/sync/pair"
BASE = "/api/sync/"
HEADERS = {"Authorization": "Bearer " + TOKEN, "X-OC11-Run": "abcdef0123456789"}


@pytest.fixture
def services(monkeypatch, tmp_path):
    monkeypatch.setattr("backend.app.sync_service.addresses", lambda: ["192.168.1.12"])
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("OC11_ANDROID_SYNC", raising=False)
    with TestClient(app) as pc:
        hub = Hub(tmp_path / "sync")
        with TestClient(phone_app(hub)) as mobile:
            yield pc, hub, mobile


def connect(hub, mobile):
    qr = hub.command("new")["qr"]
    body = dict(ticket=qr["ticket"], model="Android", token=TOKEN)
    assert mobile.post(PAIR, json=body).json() == {"approved": False}
    assert mobile.post(PAIR, json=dict(body, token="a"*64)).status_code == 403
    mobile.headers.update(HEADERS)
    assert mobile.get(BASE + "snapshot").status_code == 401
    key = hub.command("status")["pending"]["id"]
    hub.command("approve", key)
    assert mobile.post(PAIR, json=body).json() == {"approved": True}
    return key


def test_pairing_and_restart(services):
    pc, hub, mobile = services
    assert pc.post("/api/android/new", headers={"X-OC11-Local": "1"}).status_code == 403
    assert pc.get(BASE + "snapshot").status_code == 404
    assert mobile.get("/api/items", headers=HEADERS).status_code == 401
    ticket = hub.command("new")["qr"]["ticket"]
    hub.until = 0
    assert mobile.post(PAIR, json=dict(ticket=ticket, model="Android", token=TOKEN)).status_code == 410
    key = connect(hub, mobile)
    restarted = Hub(hub.folder)
    assert restarted.pin == hub.pin
    with TestClient(phone_app(restarted), headers=HEADERS) as client:
        assert client.get(BASE + "identity").json() == {"pc": hub.pc}
        assert client.get("/api/items").status_code == 404
        restarted.command("revoke", key)
        assert client.get(BASE + "snapshot").status_code == 401


def test_snapshot_and_history(services):
    pc, hub, mobile = services
    connect(hub, mobile)
    create_item(pc)
    snapshot = mobile.get(BASE + "snapshot")
    assert snapshot.status_code == 200
    assert set(snapshot.json()) == {"items", "item_groups", "inventory", "suppliers",
                                    "purchase_defaults", "fund_accounts"}
    assert snapshot.json()["inventory"] == pc.get("/api/inventory/stock").json()
    etag = snapshot.headers["etag"]
    assert etag == '"' + hashlib.sha256(snapshot.content).hexdigest() + '"'
    for i in range(21):
        r = mobile.get(BASE + "snapshot", headers={"If-None-Match": etag, "X-OC11-Run": f"{i:016x}"})
        assert r.status_code == 304 and not r.content
    create_supplier(pc)
    assert mobile.get(BASE + "snapshot", headers={"If-None-Match": etag}).status_code == 200
    assert len(hub.history) == 20
    assert TOKEN not in json.dumps(hub.history)


def test_lost_ack_and_concurrent_retry(services, tmp_path):
    pc, hub, mobile = services
    connect(hub, mobile)
    supplier = create_supplier(pc)
    item, unit = create_item(pc)
    fund = create_cash_account(pc)
    doc = receipt_payload(supplier["id"], item["id"], unit["id"], quantity=3, unit_price=10000,
                          payment_status="PAID", payment={"account_type": "CASH", "fund_account_id": fund["id"]})
    doc["client_sync_id"] = "test-purchase-0001"
    check = BASE + "purchase/check"
    send = BASE + "purchase/send"
    assert not mobile.post(check, json=doc).json()["received"]
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: mobile.post(send, json=doc), range(4)))
    assert all(r.status_code == 200 for r in results)
    assert len({r.json()["code"] for r in results}) == 1
    assert mobile.post(check, json=doc).json() == results[0].json()
    assert mobile.post(send, json=dict(doc, description="khác")).status_code == 409
    assert pc.post("/api/purchase-receipts", json=dict(doc, description="khác")).status_code == 409
    assert hub.history[0]["received"] == 1
    assert doc["client_sync_id"] not in json.dumps(hub.history)
    with sqlite3.connect(tmp_path / "oc11.db") as db:
        assert db.execute("SELECT COUNT(*) FROM purchase_receipts").fetchone()[0] == 1
        assert db.execute("SELECT SUM(quantity_delta) FROM inventory_movements").fetchone()[0] == 3
        assert db.execute("SELECT current_balance FROM fund_accounts WHERE id=?", (fund["id"],)).fetchone()[0] == 970000
        db.execute("UPDATE purchase_receipts SET client_payload_hash=NULL")
    assert mobile.post(check, json=doc).status_code == 409


def test_stale_stocktake_and_replay(services):
    pc, hub, mobile = services
    connect(hub, mobile)
    item, _ = create_item(pc)
    line = dict(item_id=item["id"], expected_quantity=0, expected_revision=0, actual_quantity=3)
    body = dict(client_sync_id="test-stock-001", items=[line])
    path = BASE + "stocktake/"
    first = mobile.post(path+"send", json=body)
    assert first.status_code == 200
    assert mobile.post(path+"check", json=body).json() == first.json()
    assert mobile.post(path+"send", json=body).json() == first.json()
    stale = mobile.post(path+"send", json=dict(body, client_sync_id="test-stock-002"))
    assert stale.status_code == 409
    assert stale.json()["detail"]["items"][0]["item_id"] == item["id"]


def test_dhcp_change_replaces_cached_service_without_repairing(services, monkeypatch):
    _, hub, mobile = services
    device = connect(hub, mobile)
    changes = iter([["192.168.1.12"], [], ["192.168.1.78"]])
    ips = next(changes)
    events = []

    class Publisher:
        def __init__(self, interfaces, ip_version):
            assert interfaces == ips

        def register_service(self, info, allow_name_change):
            assert info.port == 8443
            assert info.parsed_addresses() == ips
            assert info.properties[b"ipv4"] == ips[0].encode()
            events.append(info)

        def close(self):
            events.append(None)

    def advance(timeout):
        nonlocal ips
        assert hub.command("status")["ips"] == ips
        assert hub.mdns == bool(ips)
        try:
            ips = next(changes)
        except StopIteration:
            hub.stop.set()

    monkeypatch.setattr("backend.app.sync_service.addresses", lambda: ips)
    monkeypatch.setattr("backend.app.sync_service.Zeroconf", Publisher)
    monkeypatch.setattr(hub.stop, "wait", advance)
    hub.advertise()
    old, closed, new, stopped = events
    assert closed is stopped is None
    assert old.server != new.server
    assert old.name == f"OC11-{hub.pc}-192-168-1-12._oc11._tcp.local."
    assert new.name == f"OC11-{hub.pc}-192-168-1-78._oc11._tcp.local."
    assert device in hub.devices
    assert mobile.get(BASE + "identity").json() == {"pc": hub.pc}
