import json
from xml.etree import ElementTree

from fastapi.testclient import TestClient

from backend.app import database, matbao_client as mb, pos_templates, receipt_image, sales, sandbox_orders, settings
from backend.app.main import app
from backend.app.sandbox_orders import Line
from backend.tests.test_sales import seed_sale_data


def test_order_discount_flow_receipts_and_sync():
    with TestClient(app) as client:
        ids = seed_sale_data(database.get_db_path())
        with database.connect() as db:
            db.execute(
                "INSERT OR REPLACE INTO app_meta(key, value) VALUES "
                "('cloud_sync_enabled', '1'), "
                "('cloud_sync_url', 'https://oc11-sync-api.test.workers.dev'), "
                "('cloud_sync_token', ?)",
                ("a" * 64,),
            )
            db.commit()
        created = client.post(
            "/api/sales/orders",
            json={
                "order_time": "2026-10-06T18:00:00",
                "items": [{"menu_item_id": ids["menu_item_id"], "quantity": 2}],
            },
        )
        assert created.status_code == 201
        order = created.json()
        assert order["subtotal_amount"] == 300_000
        assert order["discount_amount"] == 0
        assert order["total_amount"] == 300_000

        # Reject discount > gross
        too_big = client.patch(
            f"/api/sales/orders/{order['id']}/discount",
            json={"expected_version": order["version"], "discount_amount": 300_001},
        )
        assert too_big.status_code == 422

        # Apply MISA-style amount discount (rounding)
        patched = client.patch(
            f"/api/sales/orders/{order['id']}/discount",
            json={
                "expected_version": order["version"],
                "discount_amount": 4_000,
                "discount_reason": "  Làm tròn  ",
            },
        )
        assert patched.status_code == 200
        disc = patched.json()
        assert disc["subtotal_amount"] == 300_000
        assert disc["discount_amount"] == 4_000
        assert disc["discount_reason"] == "Làm tròn"
        assert disc["total_amount"] == 296_000
        assert disc["version"] == order["version"] + 1

        # Cloud sync outbox captures discount_amount and discount_reason
        with database.connect() as db:
            outbox = db.execute(
                "SELECT payload_json FROM sync_outbox WHERE op_type = 'SALE_ORDER_SYNC' ORDER BY id DESC LIMIT 1"
            ).fetchone()
            payload = json.loads(outbox["payload_json"])
            assert payload["discount_amount"] == 4_000
            assert payload["discount_reason"] == "Làm tròn"
            assert payload["total_amount"] == 296_000

        # Thermal receipt renders discount line
        tpl = pos_templates.get_templates(settings.load_settings())["RECEIPT"]
        rendered = pos_templates.render_money_template(
            disc,
            [{
                "name": "Ốc hương", "option": None, "unit": "Đĩa",
                "quantity": 2, "unit_price": 150_000, "line_total": 300_000,
                "surcharges": [], "note": None,
            }],
            [],
            "RECEIPT",
            tpl,
        )
        assert "Giảm giá (Làm tròn): -4.000 đ" in rendered
        assert "TỔNG THANH TOÁN: 296.000 đ" in rendered

        # Pay exact net amount -> received_difference == 0
        paid = client.post(
            f"/api/sales/orders/{order['id']}/pay",
            json={
                "payment_method": "CASH",
                "expected_version": disc["version"],
                "expected_total_amount": 296_000,
                "fund_account_id": ids["fund_account_id"],
                "actual_received_amount": 296_000,
            },
        )
        assert paid.status_code == 200
        paid_order = paid.json()
        assert paid_order["total_amount"] == 296_000
        assert paid_order["discount_amount"] == 4_000
        assert paid_order["received_difference"] is None

        # Cannot change discount after order is paid
        after_pay = client.patch(
            f"/api/sales/orders/{order['id']}/discount",
            json={"expected_version": paid_order["version"], "discount_amount": 0},
        )
        assert after_pay.status_code == 409

        # PNG receipt renders cleanly with discount
        png = receipt_image.render(sales.SaleOrderOutput(**paid_order))
        assert png.startswith(b"\x89PNG")

        # sandbox_orders.paid_sale preserves discount and validates gross - discount == total
        with database.connect() as db:
            sale = sandbox_orders.paid_sale(
                db, sandbox_orders.OrderSelection(order_id=order["id"], order_version=paid_order["version"])
            )
            assert sale.total == 296_000
            assert sale.discount == 4_000
            assert sale.discount_reason == "Làm tròn"


def test_order_discount_clear_resets_reason():
    with TestClient(app) as client:
        ids = seed_sale_data(database.get_db_path())
        order = client.post(
            "/api/sales/orders",
            json={"items": [{"menu_item_id": ids["menu_item_id"], "quantity": 1}]},
        ).json()
        applied = client.patch(
            f"/api/sales/orders/{order['id']}/discount",
            json={"expected_version": order["version"], "discount_amount": 5_000, "discount_reason": "Khách quen"},
        ).json()
        assert applied["total_amount"] == 145_000 and applied["discount_reason"] == "Khách quen"
        cleared = client.patch(
            f"/api/sales/orders/{order['id']}/discount",
            json={"expected_version": applied["version"], "discount_amount": 0, "discount_reason": "ignored"},
        ).json()
        assert cleared["total_amount"] == 150_000
        assert cleared["discount_amount"] == 0
        assert cleared["discount_reason"] is None


def test_matbao_discount_payload_and_xml_verification():
    body = mb.payload(
        "OC11CKTEST",
        "2026-12-30",
        "CK",
        [Line("Sò huyết · Cháy tỏi", "Đĩa", 1, 150_000, 150_000)],
        discount=4_000,
        discount_reason="Làm tròn",
    )
    assert body["TTCKTMai"] == 4_000
    assert body["TgThTien"] == 146_000
    assert body["TgTTTBSo"] == 146_000
    assert len(body["DSHHDVu"]) == 2
    assert body["DSHHDVu"][1]["TChat"] == 3
    assert body["DSHHDVu"][1]["THHDVu"] == "Chiết khấu thương mại · Làm tròn"
    assert body["DSHHDVu"][1]["ThTien"] == 4_000

    # Matches actual XML returned by Mắt Bão DEMO (TChat=3 omits DVTinh, SLuong, DGia)
    xml = ElementTree.fromstring(
        """<HDon><DLHDon><NDHDon><DSHHDVu>
          <HHDVu><TChat>1</TChat><STT>1</STT><THHDVu>Sò huyết · Cháy tỏi</THHDVu>
            <DVTinh>Đĩa</DVTinh><SLuong>1</SLuong><DGia>150000</DGia><ThTien>150000</ThTien></HHDVu>
          <HHDVu><TChat>3</TChat><STT>2</STT><THHDVu>Chiết khấu thương mại · Làm tròn</THHDVu>
            <ThTien>4000</ThTien></HHDVu>
        </DSHHDVu></NDHDon></DLHDon></HDon>"""
    )
    mb.verify_lines(xml, body["DSHHDVu"])
