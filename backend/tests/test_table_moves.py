import sqlite3
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from backend.app.main import app
from backend.tests.test_pos import seed_menu


@pytest.fixture
def pos(tmp_path, monkeypatch):
    path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    with TestClient(app) as client:
        item = seed_menu(path)
        for zone, name, active in [
            ("Sân", "01", True), ("Lầu", "01", True), ("Lầu", "02", True),
            ("Lầu", "03", False)
        ]:
            if name == "01":
                area = client.post("/api/pos/areas", json={"name": zone}).json()
            table = client.post("/api/pos/tables", json={
                "name": name, "area_id": area["id"], "is_active": active
            })
            assert table.status_code == 201
        sale = {
            "order_type": "DINE_IN", "table_id": 1, "guest_count": 3, "note": "Ngoài sân",
            "surcharges": [{"name": "Phụ thu", "amount": 5000}],
            "items": [{"menu_item_id": item, "quantity": 2, "note": "Ít cay",
                       "surcharges": [{"name": "Thêm sốt", "amount": 10000}]}],
        }
        assert client.post("/api/sales/orders", json=sale).status_code == 201
        yield client, path, sale


def payload(source=1, target=2, version=0, **extras):
    return {"from_table_id": source, "to_table_id": target, "expected_version": version,
            "request_id": str(uuid4()), **extras}


move_url = "/api/sales/orders/1/move-table"
order_url = "/api/sales/orders/1"
history_url = "/api/sales/table-moves"
send_url = "/api/pos/orders/1/send-kitchen"


def snapshots(path):
    with sqlite3.connect(path) as db:
        return [db.execute(f"SELECT * FROM {name} ORDER BY id").fetchall()
                for name in ("inventory_movements", "fund_accounts", "sales_order_items",
                             "sales_order_surcharges", "kitchen_tickets")]


def test_move_and_undo_preserve_check_and_kitchen(pos, monkeypatch):
    client, path, _ = pos
    monkeypatch.setattr("backend.app.pos.print_text", lambda *_: (True, None))
    client.put("/api/pos/settings", json={"kitchen_printer_name": "Bếp", "cashier_printer_name": "Thu"})
    assert client.post(send_url).json()["print_status"] == "PRINTED"
    before = client.get(order_url).json()
    snapshot = snapshots(path)
    data = payload()
    result = client.post(move_url, json=data)
    assert result.status_code == 200, result.text
    after = result.json()["order"]
    assert after == {**before, "table_id": 2, "area_id": 2, "area_name": "Lầu",
                     "updated_at": after["updated_at"], "version": 1}
    assert snapshots(path) == snapshot
    assert client.post(send_url).json()["print_status"] == "NO_NEW_ITEMS"
    assert client.post(move_url, json=data).json() == result.json()
    assert client.post(move_url, json={**data, "to_table_id": 3}).status_code == 409
    assert len(client.get(history_url).json()) == 1
    assert [t["open_order_id"] for t in client.get("/api/pos/tables").json()] == [None, 1, None, None]
    undo = payload(2, 1, 1, undo_of=result.json()["move"]["id"])
    assert client.post(move_url, json={**undo, "to_table_id": 3}).status_code == 409
    assert client.post(move_url, json=undo).json()["order"]["table_id"] == 1
    assert len(client.get(history_url).json()) == 2
    assert snapshots(path) == snapshot


def test_stale_actions_and_reoccupied_source(pos):
    client, _, sale = pos
    assert client.post(move_url, json=payload()).status_code == 200
    assert client.put(order_url, json=sale).status_code == 409
    assert client.put(order_url, json={**sale, "expected_version": 0}).status_code == 409
    assert client.post(order_url + "/pay", json={"expected_version": 0}).status_code == 409
    assert client.post(order_url + "/void?expected_version=0").status_code == 409
    assert client.post(send_url, json={"expected_version": 0}).status_code == 409
    assert client.post("/api/sales/orders", json=sale).status_code == 201
    assert client.post(move_url, json=payload(2, 1, 1, undo_of=1)).status_code == 409
    assert client.get(order_url).json()["table_id"] == 2
    assert len(client.get(history_url).json()) == 1


def test_conflicts_do_not_mutate_orders(pos):
    client, path, sale = pos
    for data, status in [(payload(1, 1), 422), (payload(1, 4), 404), (payload(1, 99), 404),
                         (payload(3, 2), 409), (payload(version=5), 409)]:
        assert client.post(move_url, json=data).status_code == status
    with sqlite3.connect(path) as db:
        db.execute("UPDATE restaurant_areas SET is_active=0 WHERE id=2")
    assert client.post(move_url, json=payload()).status_code == 404
    assert client.put(order_url, json=sale).status_code == 200
    assert client.post(move_url, json=payload()).status_code == 409
    assert client.post(order_url + "/void").status_code == 200
    assert client.post(move_url, json=payload(version=2)).status_code == 409
    assert client.get(history_url).json() == []


def test_two_cashiers_cannot_claim_one_table(pos):
    client, _, sale = pos
    assert client.post("/api/sales/orders", json={**sale, "table_id": 3}).status_code == 201

    def send(order):
        url = f"/api/sales/orders/{order}/move-table"
        return client.post(url, json=payload(1 if order == 1 else 3)).status_code

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(send, [1, 2])) == [200, 409]
    assert len(client.get(history_url).json()) == 1


def test_partial_print_blocks_move(pos, monkeypatch):
    client, _, _ = pos
    client.put("/api/pos/settings", json={"kitchen_printer_name": "Bếp", "cashier_printer_name": "Thu"})
    monkeypatch.setattr("backend.app.pos.print_text", lambda name, _: (name == "Bếp", "Lỗi"))
    assert client.post(send_url).json()["print_status"] == "FAILED"
    assert client.post(move_url, json=payload()).status_code == 409
    monkeypatch.setattr("backend.app.pos.print_text", lambda *_: (True, None))
    assert client.post(send_url).json()["print_status"] == "PRINTED"
    assert client.post(move_url, json=payload()).status_code == 200


def test_paid_and_takeaway_cannot_move(pos):
    client, _, sale = pos
    account = client.get("/api/fund-accounts?type=CASH").json()[0]
    paid = client.post(order_url + "/pay", json={"fund_account_id": account["id"]})
    assert paid.status_code == 200
    assert client.post(move_url, json=payload(version=paid.json()["version"])).status_code == 409
    takeaway = client.post("/api/sales/orders", json={"items": sale["items"]}).json()
    url = f"/api/sales/orders/{takeaway['id']}/move-table"
    assert client.post(url, json=payload()).status_code == 409
    assert client.get(history_url).json() == []
