"""Regression coverage for incremental 80 mm kitchen/check slips."""
import json
import sqlite3

import pytest
from fastapi.testclient import TestClient

from backend.app.main import app
from backend.tests.test_pos import seed_menu


def test_only_added_quantity_is_sent_and_receives_checklist(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "settings"))
    printed = []
    monkeypatch.setattr(
        "backend.app.pos.print_text",
        lambda name, text: (printed.append((name, text)) or True, None),
    )
    with TestClient(app) as client:
        item_id = seed_menu(tmp_path / "oc11.db")
        config = client.put("/api/pos/settings", json={
            "kitchen_printer_name": "Bep",
            "cashier_printer_name": "Thu ngan",
            "send_kitchen_targets": "KITCHEN",  # legacy setting must not suppress checking
            "print_receipt_targets": "CASHIER",
        })
        assert config.status_code == 200, config.text
        assert config.json()["send_kitchen_targets"] == "BOTH"
        create_payload = {
            "order_type": "TAKEAWAY",
            "items": [{"menu_item_id": item_id, "quantity": 1, "note": "It cay"}],
        }
        created = client.post("/api/sales/orders", json=create_payload)
        assert created.status_code == 201, created.text
        order_id = created.json()["id"]
        first = client.post(
            f"/api/pos/orders/{order_id}/send-kitchen",
            json={"temporary_note": "Ra cung luc"},
        )
        assert first.status_code == 200, first.text
        assert first.json()["print_status"] == "PRINTED"
        assert len(printed) == 2
        assert printed[0][0] == "Bep" and "CHẾ BIẾN" in printed[0][1]
        assert printed[1][0] == "Thu ngan" and "[ ]" in printed[1][1]
        assert "Ra cung luc" in printed[0][1]
        assert "Ra cung luc" in printed[1][1]

        nothing = client.post(f"/api/pos/orders/{order_id}/send-kitchen")
        assert nothing.status_code == 200
        assert nothing.json()["print_status"] == "NO_NEW_ITEMS"
        assert len(printed) == 2

        # Editing a note does not represent an added serving.
        note_only = client.put(f"/api/sales/orders/{order_id}", json={
            **create_payload,
            "payment_status": "DEBT",
            "items": [{"menu_item_id": item_id, "quantity": 1, "note": "Khong hanh"}],
        })
        assert note_only.status_code == 200, note_only.text
        assert client.post(f"/api/pos/orders/{order_id}/send-kitchen").json()[
            "print_status"
        ] == "NO_NEW_ITEMS"
        assert len(printed) == 2

        changed = client.put(f"/api/sales/orders/{order_id}", json={
            **create_payload,
            "payment_status": "DEBT",
            "items": [{"menu_item_id": item_id, "quantity": 3, "note": "It cay"}],
        })
        assert changed.status_code == 200, changed.text
        second = client.post(f"/api/pos/orders/{order_id}/send-kitchen")
        assert second.status_code == 200, second.text
        assert second.json()["print_status"] == "PRINTED"
        assert len(printed) == 4
        assert "It cay" in printed[2][1]

    with sqlite3.connect(tmp_path / "oc11.db") as db:
        tickets = db.execute(
            "SELECT payload_json, kitchen_print_ok, check_print_ok "
            "FROM kitchen_tickets WHERE sales_order_id = ? ORDER BY id",
            (order_id,),
        ).fetchall()
        assert len(tickets) == 2
        assert [json.loads(t[0])["items"][0]["quantity"] for t in tickets] == [1, 2]
        assert all(t[1:] == (1, 1) for t in tickets)
        assert all("Ra cung luc" not in t[0] for t in tickets)


def test_failed_destination_only_is_retried_no_duplicate_kitchen(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "settings"))
    calls = []
    failing = {"cashier": True}

    def fake_print(printer, text):
        calls.append((printer, text))
        if printer == "Cashier" and failing["cashier"]:
            return False, "Het giay"
        return True, None

    monkeypatch.setattr("backend.app.pos.print_text", fake_print)
    with TestClient(app) as client:
        item_id = seed_menu(tmp_path / "oc11.db")
        client.put("/api/pos/settings", json={
            "kitchen_printer_name": "Kitchen",
            "cashier_printer_name": "Cashier",
        })
        order = client.post("/api/sales/orders", json={
            "order_type": "TAKEAWAY",
            "items": [{"menu_item_id": item_id, "quantity": 1}],
        }).json()
        url = f"/api/pos/orders/{order['id']}/send-kitchen"
        first = client.post(url)
        assert first.status_code == 200 and first.json()["print_status"] == "FAILED"
        assert [x[0] for x in calls] == ["Kitchen", "Cashier"]
        failing["cashier"] = False
        retry = client.post(url)
        assert retry.status_code == 200 and retry.json()["print_status"] == "PRINTED"
        assert retry.json()["ticket_id"] == first.json()["ticket_id"]
        assert [x[0] for x in calls] == ["Kitchen", "Cashier", "Cashier"]
        assert client.post(url).json()["print_status"] == "NO_NEW_ITEMS"
        assert len(calls) == 3
        assert all("Lần gửi: 1 - MÓN MỚI" in text for _, text in calls)


@pytest.mark.parametrize("cashier_fails", [True, False])
def test_failed_kitchen_does_not_consume_a_number(tmp_path, monkeypatch, cashier_fails):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "settings"))
    printed = []
    offline = {"Kitchen", "Cashier"} if cashier_fails else {"Kitchen"}

    def fake_print(name, text):
        if name in offline:
            return False, "Offline"
        printed.append((name, text))
        return True, None

    monkeypatch.setattr("backend.app.pos.print_text", fake_print)
    with TestClient(app) as client:
        item = seed_menu(tmp_path / "oc11.db")
        client.put("/api/pos/settings", json={
            "kitchen_printer_name": "Kitchen", "cashier_printer_name": "Cashier",
        })
        sale = {"order_type": "TAKEAWAY", "items": [{"menu_item_id": item, "quantity": 1}]}
        order_id = client.post("/api/sales/orders", json=sale).json()["id"]
        url = f"/api/pos/orders/{order_id}/send-kitchen"
        assert client.post(url).json()["print_status"] == "FAILED"
        if not cashier_fails:
            assert printed[0][0] == "Cashier" and "Lần gửi:" not in printed[0][1]
        offline.clear()
        assert client.post(url).json()["print_status"] == "PRINTED"
        assert sorted(name for name, _ in printed) == ["Cashier", "Kitchen"]
        assert "Lần gửi: 1 - MÓN MỚI" in dict(printed)["Kitchen"]

        sale["items"][0]["quantity"] = 2
        edited = client.put(f"/api/sales/orders/{order_id}", json=sale)
        assert edited.status_code == 200, edited.text
        assert client.post(url).json()["print_status"] == "PRINTED"
        assert [name for name, _ in printed[2:]] == ["Kitchen", "Cashier"]
        assert all("Lần gửi: 2 - MÓN MỚI" in text for _, text in printed[2:])


def test_kitchen_status_tracks_separate_order_rows_and_only_new_servings(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "settings"))
    printed = []
    monkeypatch.setattr(
        "backend.app.pos.print_text",
        lambda name, text: (printed.append((name, text)) or True, None),
    )
    with TestClient(app) as client:
        item_id = seed_menu(tmp_path / "oc11.db")
        client.put("/api/pos/settings", json={
            "kitchen_printer_name": "Kitchen",
            "cashier_printer_name": "Cashier",
        })
        base = {"order_type": "TAKEAWAY", "items": [
            {"menu_item_id": item_id, "quantity": 1},
        ]}
        created = client.post("/api/sales/orders", json=base)
        assert created.status_code == 201, created.text
        order_id = created.json()["id"]
        status_url = f"/api/pos/orders/{order_id}/kitchen-status"
        send_url = f"/api/pos/orders/{order_id}/send-kitchen"

        initial = client.get(status_url)
        assert initial.status_code == 200
        assert initial.json() == {"sent_items": [], "retry_pending": False}

        first = client.post(send_url)
        assert first.json()["print_status"] == "PRINTED"
        after_first = client.get(status_url).json()
        assert len(after_first["sent_items"]) == 1
        assert after_first["sent_items"][0]["quantity"] == 1
        assert after_first["retry_pending"] is False

        # A second identical tap stays a separate database row.
        edited = client.put(f"/api/sales/orders/{order_id}", json={
            **base, "settlement_target": "OPEN",
            "items": [
                {"menu_item_id": item_id, "quantity": 1},
                {"menu_item_id": item_id, "quantity": 1},
            ],
        })
        assert edited.status_code == 200, edited.text
        assert len(edited.json()["items"]) == 2
        assert client.get(status_url).json()["sent_items"][0]["quantity"] == 1

        second = client.post(send_url)
        assert second.json()["print_status"] == "PRINTED"
        assert len(printed) == 4
        assert client.get(status_url).json()["sent_items"][0]["quantity"] == 2
        assert client.post(send_url).json()["print_status"] == "NO_NEW_ITEMS"
        assert len(printed) == 4


def test_kitchen_status_reports_partial_print_retry(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "settings"))
    printer_failed = {"cashier": True}

    def print_once(name, text):
        return (False, "Offline") if name == "Cashier" and printer_failed["cashier"] else (True, None)

    monkeypatch.setattr("backend.app.pos.print_text", print_once)
    with TestClient(app) as client:
        item_id = seed_menu(tmp_path / "oc11.db")
        client.put("/api/pos/settings", json={
            "kitchen_printer_name": "Kitchen", "cashier_printer_name": "Cashier",
        })
        created = client.post("/api/sales/orders", json={
            "order_type": "TAKEAWAY",
            "items": [{"menu_item_id": item_id, "quantity": 1}],
        }).json()
        order_id = created["id"]
        client.post(f"/api/pos/orders/{order_id}/send-kitchen")
        status_url = f"/api/pos/orders/{order_id}/kitchen-status"
        pending = client.get(status_url)
        assert pending.status_code == 200
        assert pending.json()["retry_pending"] is True
        printer_failed["cashier"] = False
        assert client.post(f"/api/pos/orders/{order_id}/send-kitchen").json()["print_status"] == "PRINTED"
        assert client.get(status_url).json()["retry_pending"] is False
