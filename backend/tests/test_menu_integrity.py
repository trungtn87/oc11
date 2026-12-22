import pytest
from fastapi.testclient import TestClient

from backend.app import cost_recipes, menu
from backend.app.database import connect
from backend.app.items import read_items
from backend.app.main import app
from backend.app.purchase_defaults import read_item_purchase_defaults
from backend.tests.test_inventory import create_purchase, setup_inventory_master


@pytest.fixture
def catalog():
    with TestClient(app) as client:
        _, case, can, item, supplier = setup_inventory_master(client)
        group = client.post("/api/menu/groups", json={"name": "Đồ uống"}).json()
        dish = {"name": "Bia", "menu_group_id": group["id"], "sale_unit_id": can["id"]}
        line = {"item_id": item["id"], "unit_id": case["id"], "quantity": 1}
        yield client, item, supplier, dish, line


@pytest.mark.parametrize("source", ["recipe", "ingredient", "component"])
def test_protect_active_references_and_keep_broken_legacy_rows_readable(catalog, source):
    client, item, supplier, dish, line = catalog
    if source == "ingredient":
        dish["ingredients"] = [line]
    else:
        service = {"name": "Lạnh"}
        if source == "recipe":
            service["recipe"] = {
                "output_unit_id": line["unit_id"], "output_quantity": 1, "items": [line],
            }
        option = client.post("/api/cost/service-options", json=service).json()
        component = (
            {"component_type": "RECIPE", "recipe_id": option["recipe"]["id"], "quantity": 1}
            if source == "recipe" else {"component_type": "ITEM", **line}
        )
        dish["options"] = [{"service_option_id": option["id"], "components": [component]}]

    created = client.post("/api/menu/items", json=dish)
    assert created.status_code == 201, created.text
    url = f"/api/items/{item['id']}"
    assert client.put(url, json={**item, "is_active": False}).status_code == 409
    assert client.put(url, json={**item, "conversions": []}).status_code == 409
    assert client.put(url, json={
        **item, "default_unit_id": item["smallest_unit_id"], "conversions": [],
    }).status_code == 409
    assert client.put(url, json={
        **item, "default_unit_id": item["smallest_unit_id"],
        "conversions": [{"unit_id": line["unit_id"], "quantity_in_smallest_unit": 24, "is_active": False}],
    }).status_code == 409
    # There are no purchases or stock movements yet.
    assert client.put(url, json={
        **item, "smallest_unit_id": line["unit_id"], "conversions": [],
    }).status_code == 409

    for day, price in [(1, 10000), (2, 12000)]:
        create_purchase(client, supplier_id=supplier["id"], **line,
                        receipt_time=f"2026-01-0{day}T09:00", unit_price=price)
    saved = client.get("/api/menu/items").json()[0]
    assert saved["cost_complete"] and saved["has_open_alert"]
    if source != "ingredient":
        assert saved["options"][0]["has_open_alert"]

    with connect() as db:
        if source == "component":
            db.execute("UPDATE items SET is_active = 0")
        else:
            db.execute("DELETE FROM item_unit_conversions WHERE unit_id = ?", (line["unit_id"],))

    broken = client.get("/api/menu/items").json()[0]
    assert not broken["cost_complete"]
    assert broken["has_open_alert"]
    if source == "recipe":
        recipe = client.get("/api/cost/service-options").json()[0]["recipe"]
        assert not recipe["cost_complete"]
        assert recipe["items"][0]["conversion_factor"] is None
    assert client.post(f"/api/menu/items/{saved['id']}/accept-current-cost").status_code == 409
    assert client.get("/api/menu/items").json()[0] == broken


def test_reordering_preserves_references_and_reads_do_not_write(catalog, monkeypatch):
    client, item, supplier, dish, line = catalog
    second = client.post("/api/items", json={**item, "name": "Nước"}).json()
    lines = [line, {**line, "item_id": second["id"]}]
    for ingredient in lines:
        create_purchase(client, supplier_id=supplier["id"], **ingredient,
                        receipt_time="2026-01-01T09:00", unit_price=10000)
    service = {"name": "Lạnh", "recipe": {
        "output_unit_id": line["unit_id"], "output_quantity": 1, "items": lines,
    }}
    option = client.post("/api/cost/service-options", json=service).json()
    components = [{"component_type": "ITEM", **entry} for entry in lines]
    dish.update(ingredients=lines, options=[{"service_option_id": option["id"], "components": components}])
    original = client.post("/api/menu/items", json=dish).json()
    create_purchase(client, supplier_id=supplier["id"], **line,
                    receipt_time="2026-01-02T09:00", unit_price=13000)
    lines.reverse()
    components.reverse()
    edited = client.put(f"/api/cost/service-options/{option['id']}", json=service).json()["recipe"]
    assert edited["reference_unit_cost"] == option["recipe"]["reference_unit_cost"]
    assert edited["has_open_alert"]
    updated = client.put(f"/api/menu/items/{original['id']}", json=dish).json()
    assert updated["has_open_alert"]
    assert updated["reference_cost"] == original["reference_cost"]
    assert updated["options"][0]["reference_cost"] == original["options"][0]["reference_cost"]

    def read_only():
        db = connect()
        db.execute("PRAGMA query_only=ON")
        return db

    for module in (menu, cost_recipes):
        monkeypatch.setattr(module, "connect", read_only)
    for url in ("/api/menu/items", "/api/menu/alerts", "/api/cost/service-options", "/api/cost/alerts"):
        assert client.get(url).status_code == 200


def test_catalog_queries_do_not_scale_with_item_count(catalog):
    client, item, *_ = catalog
    for number in range(5):
        assert client.post("/api/items", json={**item, "name": f"Bia {number}"}).status_code == 201
    with connect() as db:
        for read in (read_items, read_item_purchase_defaults):
            queries = []
            db.set_trace_callback(queries.append)
            assert len(read(db)) == 6
            assert len(queries) == 2
