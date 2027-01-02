import sqlite3
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from backend.app.main import app
from backend.tests.test_pos import seed_menu


def _seed_second_menu_item(path, name="Bia Tiger", price=27000):
    with sqlite3.connect(path) as db:
        db.row_factory = sqlite3.Row
        group_id = db.execute("SELECT id FROM menu_groups LIMIT 1").fetchone()["id"]
        unit_id = db.execute("SELECT id FROM units LIMIT 1").fetchone()["id"]
        cursor = db.execute(
            """INSERT INTO menu_items (menu_group_id, name, sale_unit_id, base_price, is_active, print_to_kitchen)
               VALUES (?, ?, ?, ?, 1, 1)""",
            (group_id, name, unit_id, price),
        )
        menu_id = int(cursor.lastrowid)
        item_row = db.execute("SELECT id FROM items LIMIT 1").fetchone()
        if item_row:
            db.execute(
                """INSERT INTO menu_item_ingredients (menu_item_id, item_id, unit_id, quantity)
                   VALUES (?, ?, ?, 1.0)""",
                (menu_id, item_row["id"], unit_id),
            )
        db.commit()
        return menu_id


@pytest.fixture
def pos(tmp_path, monkeypatch):
    path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    with TestClient(app) as client:
        item1 = seed_menu(path)
        item2 = _seed_second_menu_item(path, "Bia Tiger", 27000)
        for zone, name, active in [
            ("Tầng 1", "Bàn 1", True),
            ("Tầng 1", "Bàn 2", True),
            ("Tầng 1", "Bàn 3", True),
            ("Ship", "Đơn 1", True),
            ("Tầng 1", "Bàn Ẩn", False),
        ]:
            if name in ("Bàn 1", "Đơn 1"):
                area = client.post("/api/pos/areas", json={"name": zone}).json()
            table = client.post("/api/pos/tables", json={
                "name": name, "area_id": area["id"], "is_active": active,
            })
            assert table.status_code == 201
        sale = {
            "order_type": "DINE_IN",
            "table_id": 1,
            "guest_count": 4,
            "note": "Ngoài sân",
            "surcharges": [{"name": "Phụ thu bàn", "amount": 5000}],
            "items": [
                {
                    "menu_item_id": item1,
                    "quantity": 2,
                    "note": "Ít cay",
                    "surcharges": [{"name": "Thêm sốt", "amount": 10000}],
                },
                {
                    "menu_item_id": item2,
                    "quantity": 4,
                    "note": None,
                    "surcharges": [],
                },
            ],
        }
        res = client.post("/api/sales/orders", json=sale)
        assert res.status_code == 201, res.text
        yield client, path, res.json(), item1, item2


def split_payload(items, source=1, target=2, version=0, guest_count=2, **extras):
    return {
        "request_id": str(uuid4()),
        "expected_version": version,
        "from_table_id": source,
        "to_table_id": target,
        "guest_count": guest_count,
        "items": items,
        **extras,
    }


def net_stock_by_item(path):
    with sqlite3.connect(path) as db:
        rows = db.execute(
            """SELECT item_id, ROUND(SUM(quantity_delta), 6)
               FROM inventory_movements
               GROUP BY item_id
               ORDER BY item_id"""
        ).fetchall()
        return dict(rows)


def test_split_sent_items_does_not_print_or_reduce(pos, monkeypatch):
    client, path, order, item1, item2 = pos
    printed = []
    monkeypatch.setattr(
        "backend.app.pos.print_text",
        lambda name, text: (printed.append((name, text)) or True, None),
    )
    client.put("/api/pos/settings", json={"kitchen_printer_name": "Bếp", "cashier_printer_name": "Thu"})

    # Send initial order to kitchen (2 slips: kitchen + check).
    sent = client.post(f"/api/pos/orders/{order['id']}/send-kitchen")
    assert sent.json()["print_status"] == "PRINTED"
    assert len(printed) == 2
    stock_before = net_stock_by_item(path)
    orig_item1_price = order["items"][0]["unit_price"]

    # Change menu price after ordering to confirm split preserves original snapshot price.
    with sqlite3.connect(path) as db:
        db.execute("UPDATE menu_items SET base_price = ? WHERE id = ?", (orig_item1_price + 50000, item1))
        db.commit()

    # Spy on enqueue_sale_order to confirm both source and new orders are enqueued in-tx.
    enqueued_ids = []
    orig_enqueue = __import__("backend.app.table_splits", fromlist=["enqueue_sale_order"]).enqueue_sale_order
    monkeypatch.setattr(
        "backend.app.table_splits.enqueue_sale_order",
        lambda db, oid: (enqueued_ids.append(oid), orig_enqueue(db, oid))[1],
    )

    # Split 1/2 of item1 and 2/4 of item2 to empty table 2.
    body = split_payload([
        {"sales_order_item_id": order["items"][0]["id"], "quantity": 1},
        {"sales_order_item_id": order["items"][1]["id"], "quantity": 2},
    ])
    res = client.post(f"/api/sales/orders/{order['id']}/split-table", json=body)
    assert res.status_code == 200, res.text
    # Zero printer calls during split!
    assert len(printed) == 2

    data = res.json()
    src = data["source_order"]
    new = data["new_order"]
    assert src["version"] == 1
    assert src["table_id"] == 1
    assert new["table_id"] == 2
    assert new["guest_count"] == 2
    assert new["items"][0]["unit_price"] == orig_item1_price
    assert new["total_amount"] == orig_item1_price + 2 * 27000
    # Partial split keeps line surcharge and order surcharge on source order.
    assert src["items"][0]["surcharges"][0]["name"] == "Thêm sốt"
    assert new["items"][0]["surcharges"] == []
    assert src["surcharges"][0]["name"] == "Phụ thu bàn"
    assert new["surcharges"] == []
    # Exact total money conservation.
    assert src["total_amount"] + new["total_amount"] == order["total_amount"]
    # Exact stock conservation.
    assert net_stock_by_item(path) == stock_before

    # New order send-kitchen returns NO_NEW_ITEMS (already sent silently).
    assert client.post(f"/api/pos/orders/{new['id']}/send-kitchen").json()["print_status"] == "NO_NEW_ITEMS"
    assert len(printed) == 2

    # Source order send-kitchen returns NO_NEW_ITEMS and triggers NO reduction slip.
    assert client.post(f"/api/pos/orders/{src['id']}/send-kitchen").json()["print_status"] == "NO_NEW_ITEMS"
    assert len(printed) == 2

    # Editing source order without reducing remaining items prints NO reduction slip.
    upd_src = client.put(f"/api/sales/orders/{src['id']}", json={
        "order_type": "DINE_IN",
        "table_id": 1,
        "expected_version": src["version"],
        "guest_count": 2,
        "surcharges": [{"name": "Phụ thu bàn", "amount": 5000}],
        "items": [
            {"menu_item_id": item1, "quantity": 1, "note": "Ít cay hơn",
             "surcharges": [{"name": "Thêm sốt", "amount": 10000}]},
            {"menu_item_id": item2, "quantity": 2},
        ],
    })
    assert upd_src.status_code == 200, upd_src.text
    assert len(printed) == 2

    # Adding a brand-new dish to the new order prints ONLY the newly added dish.
    upd_new = client.put(f"/api/sales/orders/{new['id']}", json={
        "order_type": "DINE_IN",
        "table_id": 2,
        "expected_version": new["version"],
        "items": [
            {"menu_item_id": item1, "quantity": 1},
            {"menu_item_id": item2, "quantity": 3},
        ],
    })
    assert upd_new.status_code == 200, upd_new.text
    sent_new = client.post(f"/api/pos/orders/{new['id']}/send-kitchen")
    assert sent_new.json()["print_status"] == "PRINTED"
    assert len(printed) == 4
    kitchen_slip = printed[2][1]
    assert "Bia Tiger" in kitchen_slip
    assert "Bia Tiger x 1" in kitchen_slip
    assert order["items"][0]["item_name_snapshot"] not in kitchen_slip

    # History & cloud sync outbox enqueue called for both orders.
    hist = client.get("/api/sales/table-splits").json()
    assert len(hist) == 1
    assert hist[0]["new_order_code"] == new["order_code"]
    assert set(enqueued_ids) == {src["id"], new["id"]}


def test_split_unsent_and_mixed_items_preserve_exact_state(pos, monkeypatch):
    client, _, order, item1, item2 = pos
    printed = []
    monkeypatch.setattr(
        "backend.app.pos.print_text",
        lambda name, text: (printed.append((name, text)) or True, None),
    )
    client.put("/api/pos/settings", json={"kitchen_printer_name": "Bếp", "cashier_printer_name": "Thu"})

    # Send initial order (item1 qty=2, item2 qty=4).
    assert client.post(f"/api/pos/orders/{order['id']}/send-kitchen").json()["print_status"] == "PRINTED"
    # Add 2 more of item2 (so item2 qty=6: 4 sent, 2 unsent).
    upd = client.put(f"/api/sales/orders/{order['id']}", json={
        "order_type": "DINE_IN",
        "table_id": 1,
        "expected_version": 0,
        "items": [
            {"menu_item_id": item1, "quantity": 2, "surcharges": [{"name": "Thêm sốt", "amount": 10000}]},
            {"menu_item_id": item2, "quantity": 6},
        ],
    })
    assert upd.status_code == 200
    latest = upd.json()

    # Split FULL line item1 (2/2 sent) and 5 of item2 (4 sent + 1 unsent transferred).
    res = client.post(
        f"/api/sales/orders/{order['id']}/split-table",
        json=split_payload([
            {"sales_order_item_id": latest["items"][0]["id"], "quantity": 2},
            {"sales_order_item_id": latest["items"][1]["id"], "quantity": 5},
        ], version=latest["version"]),
    )
    assert res.status_code == 200, res.text
    assert len(printed) == 2
    new_order = res.json()["new_order"]
    src_order = res.json()["source_order"]

    # Full line move carries line surcharge to new order!
    assert new_order["items"][0]["surcharges"][0]["name"] == "Thêm sốt"
    # Kitchen status conservation: new has 2 item1 + 4 item2 sent (1 item2 unsent); source has 0 item2 sent (1 unsent).
    new_ks = client.get(f"/api/pos/orders/{new_order['id']}/kitchen-status").json()
    src_ks = client.get(f"/api/pos/orders/{src_order['id']}/kitchen-status").json()
    new_sent = {e["name"]: e["quantity"] for e in new_ks["sent_items"]}
    assert new_sent[new_order["items"][0]["item_name_snapshot"]] == 2
    assert new_sent["Bia Tiger"] == 4
    assert src_ks["sent_items"] == []


def test_split_unsent_only_stays_unsent(pos):
    client, _, order, _, _ = pos
    res = client.post(
        f"/api/sales/orders/{order['id']}/split-table",
        json=split_payload([{"sales_order_item_id": order["items"][1]["id"], "quantity": 2}]),
    )
    assert res.status_code == 200, res.text
    new_id = res.json()["new_order"]["id"]
    assert res.json()["new_order"]["kitchen_sent_at"] is None
    assert client.get(f"/api/pos/orders/{new_id}/kitchen-status").json()["sent_items"] == []


def test_split_idempotency_and_concurrency(pos):
    client, _, order, _, _ = pos
    # Same request_id returns exact same result; conflicting payload returns 409.
    req = split_payload([{"sales_order_item_id": order["items"][1]["id"], "quantity": 1}], target=2)
    r1 = client.post(f"/api/sales/orders/{order['id']}/split-table", json=req)
    assert r1.status_code == 200
    r2 = client.post(f"/api/sales/orders/{order['id']}/split-table", json=req)
    assert r2.status_code == 200
    assert r2.json() == r1.json()
    assert client.post(
        f"/api/sales/orders/{order['id']}/split-table",
        json={**req, "to_table_id": 3},
    ).status_code == 409

    # Two concurrent splits from different occupied tables to the same empty table 3.
    other = client.post("/api/sales/orders", json={
        "order_type": "DINE_IN",
        "table_id": 4,
        "items": [
            {"menu_item_id": order["items"][0]["menu_item_id"], "quantity": 1},
            {"menu_item_id": order["items"][1]["menu_item_id"], "quantity": 1},
        ],
    }).json()
    src1 = r1.json()["source_order"]

    def run_split(args):
        oid, item_id, from_t, ver = args
        return client.post(
            f"/api/sales/orders/{oid}/split-table",
            json=split_payload([{"sales_order_item_id": item_id, "quantity": 1}], source=from_t, target=3, version=ver),
        ).status_code

    with ThreadPoolExecutor(2) as pool:
        statuses = sorted(pool.map(run_split, [
            (src1["id"], src1["items"][1]["id"], 1, src1["version"]),
            (other["id"], other["items"][1]["id"], 4, other["version"]),
        ]))
    assert statuses == [200, 409]


def test_split_validation_guards_and_cashier_pin(pos, monkeypatch):
    client, _, order, item1, _ = pos
    # Same table -> 422
    assert client.post(
        f"/api/sales/orders/{order['id']}/split-table",
        json=split_payload([{"sales_order_item_id": order["items"][1]["id"], "quantity": 1}], target=1),
    ).status_code == 422
    # 100% split -> 422
    assert client.post(
        f"/api/sales/orders/{order['id']}/split-table",
        json=split_payload([
            {"sales_order_item_id": order["items"][0]["id"], "quantity": 2},
            {"sales_order_item_id": order["items"][1]["id"], "quantity": 4},
        ]),
    ).status_code == 422
    # Inactive table -> 404
    assert client.post(
        f"/api/sales/orders/{order['id']}/split-table",
        json=split_payload([{"sales_order_item_id": order["items"][1]["id"], "quantity": 1}], target=5),
    ).status_code == 404
    # Stale version -> 409
    assert client.post(
        f"/api/sales/orders/{order['id']}/split-table",
        json=split_payload([{"sales_order_item_id": order["items"][1]["id"], "quantity": 1}], version=99),
    ).status_code == 409
    # Quantity exceeding line -> 422
    assert client.post(
        f"/api/sales/orders/{order['id']}/split-table",
        json=split_payload([{"sales_order_item_id": order["items"][1]["id"], "quantity": 99}]),
    ).status_code == 422
    # Discount > remaining subtotal -> 422
    disc = client.patch(
        f"/api/sales/orders/{order['id']}/discount",
        json={"expected_version": 0, "discount_amount": order["total_amount"] - 10000, "discount_reason": "Test"},
    )
    assert disc.status_code == 200
    assert client.post(
        f"/api/sales/orders/{order['id']}/split-table",
        json=split_payload([{"sales_order_item_id": order["items"][0]["id"], "quantity": 2}], version=disc.json()["version"]),
    ).status_code == 422
    client.patch(
        f"/api/sales/orders/{order['id']}/discount",
        json={"expected_version": disc.json()["version"], "discount_amount": 0, "discount_reason": None},
    )

    # Partial kitchen print blocks split.
    client.put("/api/pos/settings", json={"kitchen_printer_name": "Bếp", "cashier_printer_name": "Thu"})
    monkeypatch.setattr("backend.app.pos.print_text", lambda name, _: (name == "Bếp", "Lỗi"))
    assert client.post(f"/api/pos/orders/{order['id']}/send-kitchen").json()["print_status"] == "FAILED"
    latest = client.get(f"/api/sales/orders/{order['id']}").json()
    assert client.post(
        f"/api/sales/orders/{order['id']}/split-table",
        json=split_payload([{"sales_order_item_id": latest["items"][1]["id"], "quantity": 1}], version=latest["version"]),
    ).status_code == 409
    monkeypatch.setattr("backend.app.pos.print_text", lambda *_: (True, None))
    assert client.post(f"/api/pos/orders/{order['id']}/send-kitchen").json()["print_status"] == "PRINTED"

    # Paid and takeaway cannot split.
    takeaway = client.post("/api/sales/orders", json={"items": [{"menu_item_id": item1, "quantity": 2}]}).json()
    assert client.post(
        f"/api/sales/orders/{takeaway['id']}/split-table",
        json=split_payload([{"sales_order_item_id": takeaway["items"][0]["id"], "quantity": 1}]),
    ).status_code == 409

    # Cashier role is allowed to split and read split history.
    assert client.post("/api/auth/setup", json={"name": "Chủ quán", "pin": "111111"}).status_code == 201
    assert client.post("/api/auth/accounts", json={"name": "Thu ngân", "role": "CASHIER", "pin": "222222"}).status_code == 201
    client.post("/api/auth/logout")
    assert client.post("/api/auth/login", json={"pin": "222222"}).status_code == 200
    latest = client.get(f"/api/sales/orders/{order['id']}").json()
    ok = client.post(
        f"/api/sales/orders/{order['id']}/split-table",
        json=split_payload([{"sales_order_item_id": latest["items"][1]["id"], "quantity": 1}], version=latest["version"]),
    )
    assert ok.status_code == 200, ok.text
    assert len(client.get("/api/sales/table-splits").json()) == 1
