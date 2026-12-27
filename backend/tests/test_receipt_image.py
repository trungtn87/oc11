from io import BytesIO

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from backend.app import receipt_image
from backend.app.database import connect
from backend.app.main import app
from backend.app.sales import get_order
from backend.tests.test_pos import seed_menu

URL = "/api/sales/orders/1"
PNG = URL + "/receipt.png"
NAME = "OC11-BH000001.png"


@pytest.fixture
def client(tmp_path, monkeypatch):
    db = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    with TestClient(app) as client:
        item = seed_menu(db)
        with connect() as conn:
            conn.execute("INSERT INTO fund_accounts(name,type,current_balance) VALUES('HDK','BANK',0)")
        created = client.post(
            "/api/sales/orders",
            json={
                "note": "Nội bộ đơn",
                "items": [
                    {
                        "menu_item_id": item,
                        "quantity": 2,
                        "note": "Riêng bếp",
                        "surcharges": [{"name": "Thêm bơ", "amount": 10000}],
                    }
                ],
                "surcharges": [{"name": "Khăn", "amount": 4000}],
            },
        )
        assert created.status_code == 201
        yield client


def charge(client):
    result = client.post(
        URL + "/pay",
        json={"fund_account_id": 2, "payment_method": "BANK", "actual_received_amount": 175000},
    )
    assert result.status_code == 200, result.text
    return result.json()


def test_auto_png_download_edit_and_void(client, tmp_path, monkeypatch):
    file = tmp_path / "hoa-don" / NAME
    assert client.get(PNG).status_code == 409 and not file.exists()
    assert charge(client)["receipt_image_saved"] is True
    original = file.read_bytes()
    with Image.open(BytesIO(original)) as png:
        assert png.format == "PNG" and png.width == 960
        png.verify()
    # Physical printer failure and repeat downloads cannot charge or change the sale.
    monkeypatch.setattr("backend.app.pos.print_text", lambda *_: (False, "Hết giấy"))
    client.post("/api/pos/orders/1/print-receipt")
    for _ in range(2):
        result = client.get(PNG)
        assert result.content == original
        assert result.headers["content-type"] == "image/png"
        assert "no-store" in result.headers["cache-control"]
        assert NAME in result.headers["content-disposition"]
    with connect() as db:
        assert (
            db.execute("SELECT COUNT(*) FROM fund_transactions WHERE source_type='SALE'").fetchone()[0]
            == 1
        )
        assert db.execute("SELECT current_balance FROM fund_accounts WHERE id=2").fetchone()[0] == 175000
    assert client.post(URL + "/pay", json={"fund_account_id": 2}).status_code == 409
    edited = client.put(
        URL,
        json={
            "items": [{"menu_item_id": 1, "quantity": 1}],
            "settlement_target": "PAID",
            "fund_account_id": 1,
            "actual_received_amount": 80000,
        },
    )
    assert edited.status_code == 200 and edited.json()["receipt_image_saved"]
    assert file.read_bytes() != original and file.read_bytes() == client.get(PNG).content
    assert list(file.parent.iterdir()) == [file]
    assert client.post(URL + "/void").status_code == 200
    assert not file.exists() and client.get(PNG).status_code == 409


def test_debt_image_only_after_collection(client, tmp_path):
    customer = client.post(
        "/api/pos/customers", json={"name": "Khách thử", "phone": "0900000000"}
    ).json()
    debt = client.post(URL + "/pay", json={"payment_method": "DEBT", "customer_id": customer["id"]})
    assert debt.status_code == 200 and debt.json()["receipt_image_saved"] is None
    assert not (tmp_path / "hoa-don" / NAME).exists()
    assert client.get(PNG).status_code == 409
    partial = client.post(URL + "/pay", json={"fund_account_id": 2, "actual_received_amount": 100000})
    assert partial.json()["receipt_image_saved"] is None
    assert client.get(PNG).status_code == 409 and not (tmp_path / "hoa-don" / NAME).exists()
    final = client.post(URL + "/pay", json={"fund_account_id": 2}).json()
    assert final["receipt_image_saved"] is True and len(final["payments"]) == 2
    assert (tmp_path / "hoa-don" / NAME).exists()
    converted = client.put(
        URL,
        json={
            "items": [{"menu_item_id": 1, "quantity": 1}],
            "customer_id": customer["id"],
            "settlement_target": "DEBT",
        },
    )
    assert converted.status_code == 200, converted.text
    assert not (tmp_path / "hoa-don" / NAME).exists() and client.get(PNG).status_code == 409


def test_no_write_access_still_allows_download_and_old_orders(client, tmp_path):
    (tmp_path / "hoa-don").write_text("not a directory")
    assert charge(client)["receipt_image_saved"] is False
    assert client.get(PNG).content.startswith(b"\x89PNG")
    assert client.get(URL).json()["settlement_status"] == "PAID"
    assert client.get("/api/sales/orders/999/receipt.png").status_code == 404


def test_renderer_error_never_rolls_back_payment(client, monkeypatch):
    def fail(*args):
        raise OSError("No fonts")

    monkeypatch.setattr(receipt_image, "render", fail)
    assert charge(client)["receipt_image_saved"] is False
    assert client.get(PNG).status_code == 500
    assert client.get(URL).json()["actual_received_amount"] == 175000


def test_template_amounts_privacy_and_wrapping(client, monkeypatch):
    charge(client)
    order = get_order(1)
    text = []
    draw = receipt_image.ImageDraw.ImageDraw
    real_text = draw.text

    def spy(self, xy, value, *args, **kw):
        text.append(value)
        box = self.textbbox(xy, value, font=kw["font"], anchor=kw["anchor"])
        assert 0 <= box[0] < box[2] <= self._image.width
        assert 0 <= box[1] < box[3] <= self._image.height
        return real_text(self, xy, value, *args, **kw)

    monkeypatch.setattr(draw, "text", spy)
    monkeypatch.setattr(
        receipt_image,
        "load_settings",
        lambda: {
            "print_templates": {
                "RECEIPT": {
                    "shop_name": "Quán Ốc 11",
                    "show_phone": True,
                    "shop_phone": "0123456789",
                    "show_notes": True,
                    "show_address": True,
                    "shop_address": "Đường " + "À" * 140,
                    "footer_text": "Hẹn gặp lại!",
                }
            }
        },
    )
    order.items[0].item_name_snapshot = "Ốc xào tỏi " + "ế" * 100
    receipt_image.render(order)
    content = " ".join(text)
    for value in [
        "Quán Ốc 11",
        "0123456789",
        "Chuyển khoản",
        "Thêm bơ",
        "170.000",
        "4.000 đ",
        "174.000 đ",
        "175.000 đ",
        "Hẹn gặp lại!",
        "ĐÃ THANH TOÁN",
    ]:
        assert value in content
    for private in ["Nội bộ đơn", "Riêng bếp", "HDK", "Giá vốn"]:
        assert private not in content
