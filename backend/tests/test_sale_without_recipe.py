import pytest

from backend.app import database, settings
from backend.app.database import connect
from backend.app.main import app
from backend.tests.test_reports import report, table
from backend.tests.test_sales import ORDERS, seed_sale_data

SETTINGS = "/api/settings/recipes"
MISSING = SETTINGS + "/missing"
FLAG = "allow_sale_without_recipe"


@pytest.fixture
def sale(cashier_client):
    database.init_db()
    client = cashier_client(app)
    ids = seed_sale_data(database.get_db_path())
    with connect() as db:
        new_id = db.execute("""
            INSERT INTO menu_items(name, menu_group_id, sale_unit_id, base_price)
            SELECT 'Ốc hương', menu_group_id, sale_unit_id, 100000 FROM menu_items
        """).lastrowid
    yield (client, {"menu_item_id": new_id, "quantity": 2.5},
           {"menu_item_id": ids["menu_item_id"], "quantity": 1},
           {"fund_account_id": ids["fund_account_id"]})


def enable(client, value=True):
    result = client.put(SETTINGS, json={FLAG: value})
    assert result.status_code == 200 and result.json() == {FLAG: value}


def amounts():
    with connect() as db:
        return [row[0] for row in db.execute("""
            SELECT quantity_delta FROM inventory_movements
            WHERE source_type IN ('SALE', 'SALE_VOID') ORDER BY id
        """)]


def add_recipe(line):
    with connect() as db:
        db.execute("""
            INSERT INTO menu_item_ingredients(menu_item_id, item_id, unit_id, quantity)
            SELECT ?, item_id, unit_id, 1 FROM menu_item_ingredients LIMIT 1
        """, (line["menu_item_id"],))


def test_local_setting_is_opt_in_and_default_error_names_dish(sale, cashier_client):
    client, empty, regular, _ = sale
    assert client.get(SETTINGS).json() == {FLAG: False}
    remote = cashier_client(app, client=("192.168.1.42", 50000))
    assert remote.get(MISSING).status_code == 403
    assert remote.put(SETTINGS, json={FLAG: True}).status_code == 403
    assert client.put(SETTINGS, json={FLAG: "true"}).status_code == 422
    result = client.post(ORDERS, json={"items": [regular, empty]})
    assert result.status_code == 409
    assert result.json()["detail"] == 'Món "Ốc hương" chưa có nguyên liệu trừ kho.'
    assert client.get(ORDERS).json() == [] and amounts() == []
    settings.update_settings(lambda s: s.update(max_received_shortfall=2500))
    enable(client)
    assert settings.load_settings()["max_received_shortfall"] == 2500
    assert client.get(SETTINGS).json() == {FLAG: True}
    assert client.post("/api/inventory/consumption/preview", json=empty).status_code == 409


def test_recipe_added_after_open_does_not_post_stock_at_payment_or_reopen(sale):
    client, empty, _, payment = sale
    enable(client)
    body = {"items": [empty]}
    order = client.post(ORDERS, json=body).json()
    assert not order["stock_deducted"]
    assert order["total_amount"] == 250000
    assert order["items"][0]["unit_cost_snapshot"] is None
    assert order["items"][0]["cost_total_snapshot"] is None
    url = f"{ORDERS}/{order['id']}"
    assert client.get(MISSING).json()[0]["sold_quantity"] == 0
    add_recipe(empty)
    enable(client, False)
    database.init_db()
    assert client.get(MISSING).json() == []
    paid = client.post(url + "/pay", json=payment).json()
    assert paid["status"] == "PAID" and not paid["stock_deducted"]
    day = paid["business_day"]
    totals = report(client, "profit", day, day)
    assert totals["profit"] is None and totals["margin"] is None
    assert table(client, "missing", day, day)["items"][0]["sale_id"] == order["id"]
    reopened = client.put(url, json={
        **body, "settlement_target": "OPEN", "allow_reopen_paid": True,
        "expected_version": paid["version"],
    })
    assert reopened.json()["status"] == "OPEN"
    assert client.post(url + "/pay", json=payment).status_code == 200
    assert client.post(url + "/void?reason=test").status_code == 200
    assert amounts() == []


def test_mixed_order_edits_reverse_only_posted_lines(sale, monkeypatch):
    client, empty, regular, payment = sale
    monkeypatch.setattr("backend.app.menu.latest_item_cost", lambda *_: {"price": 80000})
    enable(client)
    order = client.post(ORDERS, json={"items": [empty, regular]}).json()
    url = f"{ORDERS}/{order['id']}"
    assert order["stock_deducted"] and amounts() == [-0.5]
    assert [row["cost_total_snapshot"] for row in order["items"]] == [None, 40000]
    add_recipe(empty)
    updated = client.put(url, json={"items": [empty, {**regular, "quantity": 2}]}).json()
    assert updated["items"][0]["cost_total_snapshot"] is None
    assert amounts() == [-0.5, 0.5, -1]
    assert client.post(url + "/pay", json=payment).status_code == 200
    assert amounts() == [-0.5, 0.5, -1]
    assert client.post(url + "/void?reason=test").status_code == 200
    assert amounts() == [-0.5, 0.5, -1, 1]


def test_removing_last_recipe_keeps_cost_unknown_and_avoids_second_reversal(sale, monkeypatch):
    client, _, regular, payment = sale
    monkeypatch.setattr("backend.app.menu.latest_item_cost", lambda *_: {"price": 80000})
    order = client.post(ORDERS, json={"items": [regular]}).json()
    url = f"{ORDERS}/{order['id']}"
    with connect() as db:
        db.execute("DELETE FROM menu_item_ingredients")
    enable(client)
    edited = client.put(url, json={"items": [{**regular, "quantity": 2}]}).json()
    assert not edited["stock_deducted"]
    assert edited["items"][0]["unit_cost_snapshot"] is None
    assert edited["items"][0]["cost_total_snapshot"] is None
    enable(client, False)
    assert client.post(url + "/pay", json=payment).status_code == 200
    assert client.post(url + "/void?reason=test").status_code == 200
    assert amounts() == [-0.5, 0.5]


@pytest.mark.parametrize("change, status", [
    ("DELETE FROM item_unit_conversions", 422),
    ("UPDATE item_unit_conversions SET is_active=0", 409),
    ("UPDATE items SET is_active=0", 409),
])
def test_broken_ingredients_never_count_as_empty(sale, change, status):
    client, empty, regular, _ = sale
    enable(client)
    with connect() as db:
        db.execute(change)
    assert [row["menu_item_id"] for row in client.get(MISSING).json()] == [empty["menu_item_id"]]
    result = client.post(ORDERS, json={"items": [empty, regular]})
    assert result.status_code == status
    assert client.get(ORDERS).json() == [] and amounts() == []


def test_list_counts_closed_quantities_by_active_preparation(sale):
    client, empty, _, payment = sale
    with connect() as db:
        db.execute("INSERT INTO service_options(name) VALUES ('Nướng'), ('Hấp'), ('Xào')")
        db.execute("""INSERT INTO menu_item_options(menu_item_id, service_option_id, is_active)
                      SELECT ?, id, name != 'Xào' FROM service_options ORDER BY id""", (empty["menu_item_id"],))
        db.execute("""INSERT INTO menu_item_components(menu_item_option_id, component_type, item_id, unit_id, quantity)
                      SELECT 2, 'ITEM', item_id, unit_id, 1 FROM menu_item_ingredients""")
    blank = {**empty, "menu_item_option_id": 1}
    response = client.post(ORDERS, json={"items": [blank]})
    assert response.status_code == 409 and "Ốc hương" in response.json()["detail"]
    enable(client)
    order = client.post(ORDERS, json={"items": [blank, {**empty, "menu_item_option_id": 2}]}).json()
    assert amounts() == [-2.5]
    url = f"{ORDERS}/{order['id']}"
    assert client.post(url + "/pay", json=payment).status_code == 200
    row, = client.get(MISSING).json()
    assert (row["name"], row["option_name"], row["sold_quantity"]) == ("Ốc hương", "Nướng", 2.5)
    assert client.post(url + "/void?reason=test").status_code == 200
    assert client.get(MISSING).json()[0]["sold_quantity"] == 0
    with connect() as db:
        db.execute("UPDATE menu_items SET is_active=0")
    assert client.get(MISSING).json() == []


def test_upgrade_preserves_legacy_postings_and_is_repeatable(sale):
    client, _, regular, payment = sale
    order = client.post(ORDERS, json={"items": [regular]}).json()
    with connect() as db:
        db.execute("ALTER TABLE sales_orders DROP COLUMN stock_processed_at")
        db.execute("ALTER TABLE sales_order_items DROP COLUMN stock_skipped")
        db.execute("PRAGMA user_version=9")
        db.execute("DELETE FROM menu_item_ingredients")
    database.init_db()
    database.init_db()
    paid = client.post(f"{ORDERS}/{order['id']}/pay", json=payment).json()
    assert paid["status"] == "PAID" and paid["stock_deducted"]
    assert paid["total_amount"] == order["total_amount"] and amounts() == [-0.5]


def test_existing_skipped_line_can_close_but_increase_requires_current_permission(sale):
    client, empty, _, _ = sale
    enable(client)
    customer = client.post("/api/pos/customers", json={"name": "Khách thử"}).json()
    body = {"items": [empty], "customer_id": customer["id"]}
    order = client.post(ORDERS, json=body).json()
    url = f"{ORDERS}/{order['id']}"
    enable(client, False)
    assert client.put(url, json={**body, "note": "Ít cay"}).status_code == 200
    assert client.put(url, json={**body, "items": [{**empty, "quantity": 3}]}).status_code == 409
    assert client.post(url + "/pay", json={"payment_method": "DEBT"}).status_code == 200
    assert client.get(MISSING).json()[0]["sold_quantity"] == 2.5
    assert amounts() == []
