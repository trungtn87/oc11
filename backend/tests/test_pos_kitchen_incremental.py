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


def test_kitchen_identity_survives_rename_and_separates_identical_names():
    from backend.app.pos_printing import unsent_items

    original = dict(menu_item_id=1, menu_item_option_id=2, name="Ốc", option="Hấp", quantity=1)
    renamed = {**original, "name": "Ốc hương", "option": "Hấp sả"}
    other = {**original, "menu_item_id": 3}
    variant = {**original, "menu_item_option_id": 4}
    assert unsent_items([renamed, other, variant], [{"items": [original]}]) == [other, variant]
    legacy = dict(name="Ốc", option="Hấp", quantity=1)
    assert unsent_items([original, other, variant], [{"items": [legacy, original]}]) == [variant]


def test_other_orders_can_print_during_blocked_send_and_db_is_closed(monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event, local

    from backend.app import pos
    from backend.app.database import connect, get_db_path

    started, release = Event(), Event()
    thread = local()
    printed = []

    def track_connection():
        thread.connection = connect()
        return thread.connection

    def print_slip(printer, content):
        with pytest.raises(sqlite3.ProgrammingError):
            thread.connection.execute("SELECT 1")
        printed.append(content)
        if len(printed) == 1:
            started.set()
            assert release.wait(timeout=10)
        return True, None

    with TestClient(app) as client:
        menu_id = seed_menu(get_db_path())
        client.put("/api/pos/settings", json={
            "kitchen_printer_name": "Bếp", "cashier_printer_name": "Thu ngân",
        })
        payload = {"order_type": "TAKEAWAY", "items": [{"menu_item_id": menu_id, "quantity": 1}]}
        first, second = [client.post("/api/sales/orders", json=payload).json()["id"] for _ in range(2)]
        monkeypatch.setattr(pos, "connect", track_connection)
        monkeypatch.setattr(pos, "print_text", print_slip)
        with ThreadPoolExecutor(max_workers=3) as pool:
            blocked = pool.submit(pos.send_order_to_kitchen, first)
            try:
                assert started.wait(timeout=5)
                duplicate = pool.submit(pos.send_order_to_kitchen, first)
                other = pool.submit(pos.send_order_to_kitchen, second)
                assert other.result(timeout=5).print_status == "PRINTED"
                assert not duplicate.done()
            finally:
                release.set()
            assert blocked.result().print_status == "PRINTED"
            assert duplicate.result().print_status == "NO_NEW_ITEMS"

        sent = client.get(f"/api/pos/orders/{first}/kitchen-status").json()["sent_items"][0]
        assert sent["menu_item_id"] == menu_id and sent["menu_item_option_id"] is None
        void = client.post(f"/api/sales/orders/{first}/void", params={
            "reason": "Đổi món\r\n__OC11_QR__\t101\n__OC11_TABLE_START__",
        })
        assert void.status_code == 200
        assert client.post(f"/api/pos/orders/{first}/print-cancel").status_code == 200
        assert "Đổi món" in printed[-1] and "__OC11_" not in printed[-1]


@pytest.fixture
def kitchen(monkeypatch):
    from backend.app.database import get_db_path
    from backend.tests.test_menu_kitchen_print import add_drink

    calls, offline = [], set()

    def printer(name, content):
        calls.append((name, content))
        return (False, "Hết giấy") if name in offline else (True, None)

    monkeypatch.setattr("backend.app.pos.print_text", printer)
    with TestClient(app) as client:
        item = seed_menu(get_db_path())
        drink = add_drink(get_db_path())
        assert client.put("/api/menu/kitchen-print-items", json={"items": [
            {"menu_item_id": drink, "print_to_kitchen": False},
        ]}).status_code == 200
        settings = client.put("/api/pos/settings", json={
            "kitchen_printer_name": "Bếp", "cashier_printer_name": "Kiểm",
        }).json()
        assert settings["print_reduce_ticket"] is True

        def body(qty, drinks=0):
            return {"items": [
                {"menu_item_id": key, "quantity": amount}
                for key, amount in [(item, qty), (drink, drinks)] if amount
            ]}
        yield client, body, calls, offline


ORDER = "/api/sales/orders/1"
SEND = "/api/pos/orders/1/send-kitchen"
STATUS = "/api/pos/orders/1/kitchen-status"


def test_partial_reduction_then_increase_preserves_batch_number(kitchen):
    from backend.app.database import connect

    client, body, calls, _ = kitchen
    assert client.post("/api/sales/orders", json=body(6)).status_code == 201
    assert client.put(ORDER, json=body(5)).status_code == 200
    assert calls == []
    assert client.post(SEND).json()["print_status"] == "PRINTED"
    first_sent = client.get(ORDER).json()["kitchen_sent_at"]
    assert client.put(ORDER, json=body(1)).status_code == 200
    assert len(calls) == 4
    for printer, text in calls[2:]:
        assert "GIẢM MÓN" in text and "4 x Ốc luộc" in text
        assert "BH000001" in text and "Mang về" in text and "Giờ:" in text
        assert "Lần gửi" not in text
    assert client.get(ORDER).json()["kitchen_sent_at"] == first_sent
    assert client.get(STATUS).json()["sent_items"][0]["quantity"] == 1
    assert client.post(SEND).json()["print_status"] == "NO_NEW_ITEMS"
    assert client.put(ORDER, json=body(3)).status_code == 200
    assert client.post(SEND).json()["print_status"] == "PRINTED"
    assert len(calls) == 6
    assert all("Lần gửi: 2" in text and "x 2" in text for _, text in calls[-2:])
    with connect() as db:
        rows = db.execute("SELECT ticket_type,payload_json FROM kitchen_tickets ORDER BY id")
        assert [(t, json.loads(p)["items"][0]["quantity"]) for t, p in rows] == [
            ("SEND", 5), ("REDUCE", -4), ("SEND", 2),
        ]


def test_removed_dish_and_check_only_reduction_route_separately(kitchen):
    client, body, calls, _ = kitchen
    client.post("/api/sales/orders", json=body(2, 3))
    client.post(SEND)
    client.put(ORDER, json=body(0, 2))
    assert [name for name, _ in calls[2:]] == ["Bếp", "Kiểm"]
    assert "2 x Ốc luộc" in calls[2][1] and "Nước suối" not in calls[2][1]
    assert "2 x Ốc luộc" in calls[3][1] and "1 x Nước suối" in calls[3][1]
    client.put(ORDER, json=body(0, 1))
    assert len(calls) == 5 and calls[-1][0] == "Kiểm" and "1 x Nước suối" in calls[-1][1]
    sent, = client.get(STATUS).json()["sent_items"]
    assert sent["name"] == "Nước suối" and sent["quantity"] == 1
    assert client.post(ORDER + "/void").status_code == 200
    assert len(calls) == 5
    assert client.post("/api/pos/orders/1/print-cancel").json()["print_status"] == "PRINTED"
    assert len(calls) == 6 and "HỦY TOÀN BỘ" in calls[-1][1]


@pytest.mark.parametrize("failed,via_save", [("Kiểm", True), ("Bếp", False)])
def test_reduction_retries_only_failed_destination(kitchen, failed, via_save):
    from backend.app.database import connect
    from backend.app.pos import pending_kitchen_ticket

    client, body, calls, offline = kitchen
    client.post("/api/sales/orders", json=body(5))
    client.post(SEND)
    offline.add(failed)
    assert client.put(ORDER, json=body(1)).status_code == 200
    assert client.get(ORDER).json()["items"][0]["quantity"] == 1
    status = client.get(STATUS).json()
    assert status["retry_pending"] and status["sent_items"][0]["quantity"] == 5
    with connect() as db:
        assert pending_kitchen_ticket(db, 1) is None
    offline.clear()
    if via_save:
        assert client.put(ORDER, json=body(1)).status_code == 200
    else:
        assert client.post(SEND).json()["print_status"] == "PRINTED"
    assert client.post(SEND).json()["print_status"] == "NO_NEW_ITEMS"
    assert client.get(STATUS).json()["retry_pending"] is False
    assert client.get(STATUS).json()["sent_items"][0]["quantity"] == 1
    assert [name for name, _ in calls[2:]] == ["Bếp", "Kiểm", failed]
    assert all("4 x Ốc luộc" in text for _, text in calls[2:])


def test_both_printers_failed_recompute_before_sending_new_servings(kitchen):
    client, body, calls, offline = kitchen
    client.post("/api/sales/orders", json=body(5))
    client.post(SEND)
    offline.update(["Kiểm", "Bếp"])
    client.put(ORDER, json=body(1))
    client.put(ORDER, json=body(2, 1))
    assert client.post(SEND).json()["print_status"] == "FAILED"
    assert client.get(STATUS).json()["retry_pending"]
    calls.clear()
    offline.clear()
    assert client.post(SEND).json()["print_status"] == "PRINTED"
    assert len(calls) == 3
    assert all("3 x Ốc luộc" in text for _, text in calls[:2])
    assert "Nước suối" in calls[-1][1] and "GIẢM MÓN" not in calls[-1][1]
    assert client.post(SEND).json()["print_status"] == "NO_NEW_ITEMS"


def test_reduction_can_be_disabled_without_resetting_printers(kitchen):
    client, body, calls, _ = kitchen
    client.post("/api/sales/orders", json=body(5))
    client.post(SEND)
    cfg = client.put("/api/pos/settings", json={"print_reduce_ticket": False}).json()
    assert cfg["kitchen_printer_name"] == "Bếp" and cfg["cashier_printer_name"] == "Kiểm"
    client.put(ORDER, json=body(1))
    assert client.post(SEND).json()["print_status"] == "NO_NEW_ITEMS"
    assert not client.get(STATUS).json()["retry_pending"]
    assert len(calls) == 2
    assert not client.put("/api/pos/settings", json={"kitchen_printer_name": "Bếp"}).json()["print_reduce_ticket"]


def test_legacy_name_only_ticket_migrates_twice_and_can_be_reduced(kitchen):
    from backend.app.database import connect, init_db

    client, body, calls, _ = kitchen
    client.post("/api/sales/orders", json=body(3))
    with connect() as db:
        db.execute("ALTER TABLE kitchen_tickets DROP COLUMN ticket_type")
        db.execute("PRAGMA user_version=6")
        db.execute("""INSERT INTO kitchen_tickets (sales_order_id,sent_at,print_status,payload_json)
            VALUES (1,CURRENT_TIMESTAMP,'PRINTED',?)""", (json.dumps({
                "items": [{"name": "Ốc luộc", "quantity": 5}],
            }),))
        db.execute("UPDATE sales_orders SET kitchen_sent_at=CURRENT_TIMESTAMP")
    init_db()
    init_db()
    assert client.put(ORDER, json=body(1)).status_code == 200
    assert len(calls) == 2 and all("4 x Ốc luộc" in text for _, text in calls)
    client.put(ORDER, json=body(3))
    client.post(SEND)
    assert all("x 2" in text for _, text in calls[2:])
    with connect() as db:
        assert [r[0] for r in db.execute("SELECT ticket_type FROM kitchen_tickets ORDER BY id")] == [
            "SEND", "REDUCE", "SEND",
        ]


def test_two_saves_and_a_send_serialize_the_reduction(kitchen, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    client, body, calls, _ = kitchen
    client.post("/api/sales/orders", json=body(5))
    client.post(SEND)
    started, release = Event(), Event()

    def slow_print(name, text):
        calls.append((name, text))
        if name == "Bếp":
            started.set()
            assert release.wait(10)
        return True, None

    monkeypatch.setattr("backend.app.pos.print_text", slow_print)
    with ThreadPoolExecutor(max_workers=3) as pool:
        save = pool.submit(client.put, ORDER, json=body(1))
        try:
            assert started.wait(5)
            assert client.get(ORDER).json()["items"][0]["quantity"] == 1
            again = pool.submit(client.put, ORDER, json=body(1))
            send = pool.submit(client.post, SEND)
        finally:
            release.set()
        assert save.result().status_code == again.result().status_code == 200
        assert send.result().json()["print_status"] == "NO_NEW_ITEMS"
    assert len(calls) == 4 and all("4 x Ốc luộc" in text for _, text in calls[2:])


def test_reductions_match_options_and_legacy_quantities_once():
    from backend.app.pos_printing import reduced_items, reduction_slip

    item = {"menu_item_id": 1, "menu_item_option_id": 1, "name": "Ốc", "option": "Hấp", "quantity": 3}
    legacy = {"name": "Ốc", "option": "Hấp", "quantity": 1}
    other = {**item, "menu_item_option_id": 2, "quantity": 2, "option": "Xào\r\n__OC11_QR__"}
    removed = reduced_items([{**item, "quantity": 4}], [{"items": [legacy, item, other]}])
    assert removed == [other]
    slip = reduction_slip({"order_code": "BH", "area_name": "A", "table_name": "1"},
                          removed, "2026-10-08T15:13:10", check=False)
    assert "A / 1" in slip and "__OC11_" not in slip and "15:13:10" in slip


def test_checker_failure_on_initial_send_does_not_block_kitchen_reduction(kitchen):
    client, body, calls, offline = kitchen
    client.post("/api/sales/orders", json=body(5))
    offline.add("Kiểm")
    assert client.post(SEND).json()["print_status"] == "FAILED"
    assert client.put(ORDER, json=body(1)).status_code == 200
    assert [name for name, _ in calls] == ["Bếp", "Kiểm", "Kiểm", "Bếp"]
    assert "4 x Ốc luộc" in calls[-1][1]
    offline.clear()
    assert client.post(SEND).json()["print_status"] == "PRINTED"
    assert [name for name, _ in calls[4:]] == ["Kiểm", "Kiểm"]
    assert "Lần gửi: 1" in calls[-2][1] and "GIẢM MÓN" in calls[-1][1]
    assert client.post(SEND).json()["print_status"] == "NO_NEW_ITEMS"


def test_check_only_failure_recomputes_after_a_further_edit(kitchen):
    client, body, calls, offline = kitchen
    client.post("/api/sales/orders", json=body(0, 5))
    client.post(SEND)
    offline.add("Kiểm")
    client.put(ORDER, json=body(0, 1))
    assert client.get(STATUS).json()["retry_pending"]
    offline.clear()
    client.put(ORDER, json=body(0, 3))
    assert [name for name, _ in calls] == ["Kiểm"] * 3
    assert "2 x Nước suối" in calls[-1][1]
    assert client.post(SEND).json()["print_status"] == "NO_NEW_ITEMS"
