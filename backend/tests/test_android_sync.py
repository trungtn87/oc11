import hashlib
import json
import os
import sqlite3
import stat
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.app import sync_service
from backend.app.database import connect as connect_db
from backend.app.main import app
from backend.app.sync_service import Hub, phone_app
from backend.tests.test_purchase_receipts import (
    create_cash_account, create_funded_cash_account, create_item, create_supplier, receipt_payload,
)

TOKEN = "f" * 64
PAIR = "/api/sync/pair"
BASE = "/api/sync/"
HEADERS = {"Authorization": "Bearer " + TOKEN, "X-OC11-Run": "abcdef0123456789"}


@pytest.fixture
def services(monkeypatch, tmp_path, cashier_client):
    monkeypatch.setattr("backend.app.sync_service.addresses", lambda: ["192.168.1.12"])
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("OC11_ANDROID_SYNC", raising=False)
    with cashier_client(app, client=("192.168.1.42", 50000)) as pc:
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
    create_cash_account(pc)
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
    changed = mobile.get(BASE + "snapshot", headers={"If-None-Match": etag})
    assert changed.status_code == 200
    account, = changed.json()["fund_accounts"]
    assert set(account) == {"id", "name", "type", "current_balance", "is_active", "is_default"}
    assert account["is_active"] is True and isinstance(account["is_default"], bool)
    supplier, = changed.json()["suppliers"]
    assert set(supplier) == {"id", "name", "phone"}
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
    conflict = pc.post("/api/purchase-receipts", json=dict(doc, description="khác"))
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["code"] == "SYNC_ID_REUSED"
    assert conflict.json()["detail"]["server_code"] == results[0].json()["code"]
    assert hub.history[0]["received"] == 1
    assert doc["client_sync_id"] not in json.dumps(hub.history)
    with sqlite3.connect(tmp_path / "oc11.db") as db:
        assert db.execute("SELECT COUNT(*) FROM purchase_receipts").fetchone()[0] == 1
        assert db.execute("SELECT SUM(quantity_delta) FROM inventory_movements").fetchone()[0] == 3
        assert db.execute("SELECT current_balance FROM fund_accounts WHERE id=?", (fund["id"],)).fetchone()[0] == 970000
        db.execute("UPDATE purchase_receipts SET client_payload_hash=NULL")
    for response in (mobile.post(check, json=doc), pc.post("/api/purchase-receipts", json=doc)):
        assert response.status_code == 409
        assert response.json()["detail"]["code"] == "SYNC_ID_REUSED"
        assert response.json()["detail"]["server_code"] == results[0].json()["code"]


def test_stale_stocktake_and_replay(services):
    pc, hub, mobile = services
    connect(hub, mobile)
    item, _ = create_item(pc)
    line = dict(item_id=item["id"], expected_quantity=0, expected_revision=0, actual_quantity=3)
    body = dict(client_sync_id="test-stock-001", items=[line])
    path = BASE + "stocktake/"
    first = mobile.post(path+"send", json=body, headers={"X-OC11-Channel": "MANAGER"})
    assert first.status_code == 200
    assert mobile.post(path+"check", json=body).json() == first.json()
    assert mobile.post(path+"send", json=body).json() == first.json()
    stale = mobile.post(path+"send", json=dict(body, client_sync_id="test-stock-002"))
    assert stale.status_code == 409
    assert stale.json()["detail"]["items"][0]["item_id"] == item["id"]
    with connect_db() as db:
        row, = db.execute("SELECT * FROM audit_log WHERE action='STOCK_ADJUST'")
        assert row["request_id"] == first.headers["X-Request-ID"]
        assert row["channel"] == "ANDROID" and row["actor"] is None


@pytest.mark.parametrize("devices, history", [
    (b"{", b"["), (b"[]", b"{}"), (b"\xff", b"null"),
    (b'{"id":null}', b'[{}]'),
    (b'{"id":[]}', b'[{"device":"id","run":"run","ms":"bad"}]'),
])
def test_hub_quarantines_corrupt_state_and_recovers(tmp_path, caplog, devices, history):
    files = {"devices.json": devices, "history.json": history}
    for name, data in files.items():
        (tmp_path / name).write_bytes(data)
    hub = Hub(tmp_path)
    assert hub.devices == {} and hub.history == []
    for name, data in files.items():
        assert name in caplog.text
        assert not (tmp_path / name).exists()
        bad, = tmp_path.glob(name + ".*.bad")
        assert bad.read_bytes() == data
    hub.save("devices", {"id": "Phone"})
    hub.record("run", "id", "snapshot", 1, 200, None)
    restarted = Hub(tmp_path)
    assert restarted.devices == {"id": "Phone"}
    assert restarted.history == hub.history


def test_identity_publishes_complete_private_key_atomically(tmp_path, monkeypatch):
    key = tmp_path / "key.pem"
    replace = os.replace
    attempts = []

    def publish(src, dst):
        assert Path(dst) == key and not key.exists()
        tmp = Path(src)
        assert tmp.parent == tmp_path
        if os.name == "posix":
            assert stat.S_IMODE(tmp.stat().st_mode) == 0o600
        assert tmp.read_bytes().endswith(b"-----END PRIVATE KEY-----\n")
        attempts.append(tmp)
        if len(attempts) == 1:
            raise OSError("interrupted")
        replace(src, dst)

    monkeypatch.setattr(sync_service.os, "replace", publish)
    with pytest.raises(OSError, match="interrupted"):
        sync_service.identity(tmp_path)
    assert not key.exists() and not attempts[0].exists()
    pin = sync_service.identity(tmp_path)
    assert key.exists() and sync_service.identity(tmp_path) == pin
    assert len(attempts) == 2


def test_failed_hub_start_is_logged(monkeypatch, caplog):
    def fail(folder):
        raise OSError("cannot load identity")

    monkeypatch.setenv("OC11_ANDROID_SYNC", "1")
    monkeypatch.setattr(sync_service, "Hub", fail)
    sync_service.start()
    assert sync_service.active is None
    assert any(record.exc_info and "Android sync" in record.message for record in caplog.records)


def test_closed_day_purchase_can_retry_once_after_reopening(services, tmp_path):
    pc, hub, mobile = services
    connect(hub, mobile)
    supplier = create_supplier(pc)
    item, unit = create_item(pc)
    fund = create_cash_account(pc)
    doc = receipt_payload(
        supplier["id"], item["id"], unit["id"], quantity=3, unit_price=10000,
        payment_status="PAID", payment={"account_type": "CASH", "fund_account_id": fund["id"]},
    )
    doc["client_sync_id"] = "test-purchase-reopen"
    day = doc["receipt_time"][:10]
    url = "/api/reports/closing"
    data = pc.get(url, params={"day": day}).json()
    counts = {a["id"]: a["closing"] for a in data["accounts"]}
    saved = pc.post(url, json=dict(day=day, token=data["token"], counts=counts)).json()["id"]
    send = BASE + "purchase/send"
    check = BASE + "purchase/check"
    refused = mobile.post(send, json=doc)
    assert refused.status_code == 409 and refused.json()["detail"]["code"] == "DAY_CLOSED"
    assert not mobile.post(check, json=doc).json()["received"]
    with sqlite3.connect(tmp_path / "oc11.db") as db:
        assert db.execute("SELECT COUNT(*) FROM purchase_receipts").fetchone()[0] == 0
        assert db.execute("SELECT current_balance FROM fund_accounts WHERE id=?", (fund["id"],)).fetchone()[0] == 1000000
    assert pc.post(url + "/reopen", json={
        "day": day, "reconciliation_id": saved, "reason": "Nhận phiếu từ điện thoại",
    }).status_code == 201
    received = mobile.post(send, json=doc)
    assert received.status_code == 200 and received.json()["received"]
    assert mobile.post(send, json=doc).json() == mobile.post(check, json=doc).json() == received.json()
    with sqlite3.connect(tmp_path / "oc11.db") as db:
        assert db.execute("SELECT COUNT(*) FROM purchase_receipts").fetchone()[0] == 1
        assert db.execute("SELECT SUM(quantity_delta) FROM inventory_movements").fetchone()[0] == 3
        assert db.execute("SELECT current_balance FROM fund_accounts WHERE id=?", (fund["id"],)).fetchone()[0] == 970000


def test_reorder_settings_leave_android_catalog_unchanged(services):
    pc, hub, mobile = services
    connect(hub, mobile)
    item, _ = create_item(pc)
    original = mobile.get(BASE + "snapshot")
    assert pc.put(f"/api/items/{item['id']}", json={
        **item, "min_stock_quantity": 2, "target_stock_quantity": 5,
    }).is_success
    updated = mobile.get(BASE + "snapshot")
    assert updated.status_code == 200
    assert updated.content == original.content
    assert "min_stock_quantity" not in updated.json()["items"][0]
    assert mobile.get(BASE + "snapshot", headers={"If-None-Match": original.headers["etag"]}).status_code == 304


def test_market_transfer_sync_and_replay(services, tmp_path):
    pc, hub, mobile = services
    connect(hub, mobile)
    shop = create_funded_cash_account(pc, name="Quán")
    market = create_funded_cash_account(pc, name="Đi chợ")
    doc = {
        "client_sync_id": "11111111-2222-3333-4444-555555555555",
        "from_fund_account_id": shop["id"],
        "to_fund_account_id": market["id"],
        "amount": 250000,
        "transaction_time": "2026-12-30T15:15:00",
        "description": "Chuyển tiền đi chợ từ Android",
        "note": "Ứng chợ chiều",
    }
    check = BASE + "transfer/check"
    send = BASE + "transfer/send"
    assert not mobile.post(check, json=doc).json()["received"]
    first = mobile.post(send, json=doc)
    assert first.status_code == 200 and first.json()["received"]
    assert mobile.post(check, json=doc).json() == first.json()
    assert mobile.post(send, json=doc).json() == first.json()
    conflict = mobile.post(send, json=dict(doc, amount=300000))
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["code"] == "SYNC_ID_REUSED"
    with sqlite3.connect(tmp_path / "oc11.db") as db:
        assert db.execute("SELECT current_balance FROM fund_accounts WHERE id=?", (shop["id"],)).fetchone()[0] == 750000
        assert db.execute("SELECT current_balance FROM fund_accounts WHERE id=?", (market["id"],)).fetchone()[0] == 1250000
        assert db.execute("SELECT COUNT(*) FROM fund_transactions WHERE transaction_type='TRANSFER'").fetchone()[0] == 2
