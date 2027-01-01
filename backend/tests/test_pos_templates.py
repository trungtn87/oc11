"""Coverage for configurable 80mm POS slips."""
from fastapi.testclient import TestClient
from backend.app.main import app


def test_template_preview_and_persistence(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "data"))
    with TestClient(app) as client:
        initial = client.get("/api/pos/print-templates")
        assert initial.status_code == 200
        presets = initial.json()
        assert set(presets) == {"KITCHEN", "CHECK", "ESTIMATE", "RECEIPT"}
        custom = {**presets["ESTIMATE"], "printer_name": "Máy in phụ",
                  "title_text": "TẠM TÍNH BÀN",
                  "body_font_pt": 16, "show_options": False}
        saved = client.put("/api/pos/print-templates/ESTIMATE", json=custom)
        assert saved.status_code == 200, saved.text
        assert client.get("/api/pos/print-templates").json()["ESTIMATE"] == custom
        response = client.post("/api/pos/print-templates/preview",
                               json={"kind": "ESTIMATE", "template": custom})
        assert response.status_code == 200
        assert "TẠM TÍNH BÀN" in response.json()["text"]
        assert "CHƯA THANH TOÁN" in response.json()["text"]
        assert "+ Hấp" not in response.json()["text"]
        assert client.put("/api/pos/print-templates/CHECK",
            json={**presets["CHECK"], "body_font_pt": 30}).status_code == 422
        assert client.delete("/api/pos/print-templates/ESTIMATE").json() == presets["ESTIMATE"]


def test_sample_print_printer_routing(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "data"))
    sent = []
    monkeypatch.setattr("backend.app.pos.print_text",
        lambda printer, text: (sent.append((printer, text)) or True, None))
    with TestClient(app) as client:
        assert client.put("/api/pos/settings", json={
            "kitchen_printer_name": "Bep", "cashier_printer_name": "Thu ngan",
            "send_kitchen_targets": "BOTH", "print_receipt_targets": "CASHIER"
        }).status_code == 200
        defaults = client.get("/api/pos/print-templates").json()
        for kind, expected in [("KITCHEN", "Bep"), ("CHECK", "Thu ngan"),
                               ("ESTIMATE", "Thu ngan"), ("RECEIPT", "Thu ngan")]:
            result = client.post("/api/pos/print-templates/" + kind + "/test",
                json={**defaults[kind], "body_font_pt": 17})
            assert result.status_code == 200 and result.json()["ok"]
            assert sent[-1][0] == expected
            assert "__OC11_FONT:" in sent[-1][1]
            assert "BẢN IN THỬ - KHÔNG CÓ GIÁ TRỊ" in sent[-1][1]
        assert "CHƯA THANH TOÁN" in sent[2][1]
        assert "ĐÃ THANH TOÁN" in sent[3][1]


def test_each_template_can_override_its_printer_for_real_orders(tmp_path, monkeypatch):
    from backend.tests.test_pos import seed_menu

    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "data"))
    sent = []
    monkeypatch.setattr("backend.app.pos.print_text",
        lambda printer, text: (sent.append((printer, text)) or True, None))
    with TestClient(app) as client:
        seed_id = seed_menu(tmp_path / "oc11.db")
        assert client.put("/api/pos/settings", json={
            "kitchen_printer_name": "Bep",
            "cashier_printer_name": "Thu ngan",
            "send_kitchen_targets": "BOTH",
            "print_receipt_targets": "BOTH"
        }).status_code == 200

        defaults = client.get("/api/pos/print-templates").json()
        assert all(defaults[kind]["printer_name"] == "" for kind in defaults)
        assignments = {
            "KITCHEN": "Thu ngan",
            "CHECK": "Bep",
            "ESTIMATE": "May in so 3",
            "RECEIPT": "May in so 4"
        }
        for kind, name in assignments.items():
            result = client.put("/api/pos/print-templates/" + kind,
                json={**defaults[kind], "printer_name": name})
            assert result.status_code == 200, result.text

        order = client.post("/api/sales/orders", json={
            "order_type": "TAKEAWAY",
            "items": [{"menu_item_id": seed_id, "quantity": 1}]
        })
        assert order.status_code == 201, order.text
        order_id = order.json()["id"]
        sent_kitchen = client.post(f"/api/pos/orders/{order_id}/send-kitchen")
        assert sent_kitchen.status_code == 200, sent_kitchen.text
        assert sent_kitchen.json()["print_status"] == "PRINTED"
        assert [name for name, _ in sent] == ["Thu ngan", "Bep"]
        assert "CHẾ BIẾN" in sent[0][1]
        assert "[ ]" in sent[1][1]
        assert client.post(f"/api/pos/orders/{order_id}/send-kitchen").json()[
            "print_status"] == "NO_NEW_ITEMS"
        assert len(sent) == 2

        estimate = client.post(f"/api/pos/orders/{order_id}/print-estimate")
        assert estimate.status_code == 200, estimate.text
        assert estimate.json()["printer_results"][0]["printer_name"] == "May in so 3"
        assert sent[-1][0] == "May in so 3"

        account = client.get("/api/fund-accounts?type=CASH").json()[0]["id"]
        paid = client.post(f"/api/sales/orders/{order_id}/pay",
                           json={"fund_account_id": account})
        assert paid.status_code == 200, paid.text
        receipt = client.post(f"/api/pos/orders/{order_id}/print-receipt")
        assert receipt.status_code == 200, receipt.text
        assert receipt.json()["print_status"] == "PRINTED"
        assert [name for name, _ in sent] == [
            "Thu ngan", "Bep", "May in so 3", "May in so 4"
        ]


def test_unsaved_printer_selection_applies_to_sample_only(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "data"))
    sent = []
    monkeypatch.setattr("backend.app.pos.print_text",
        lambda printer, text: (sent.append((printer, text)) or True, None))
    with TestClient(app) as client:
        defaults = client.get("/api/pos/print-templates").json()
        sample = client.post("/api/pos/print-templates/CHECK/test",
            json={**defaults["CHECK"], "printer_name": "May test"})
        assert sample.status_code == 200, sample.text
        assert sample.json()["ok"] is True
        assert sent[0][0] == "May test"
        assert "BẢN IN THỬ" in sent[0][1]
        assert client.get("/api/pos/print-templates").json()["CHECK"]["printer_name"] == ""

        other = client.post("/api/pos/print-templates/ESTIMATE/test",
            json=defaults["ESTIMATE"])
        assert other.json()["ok"] is False
        assert "cấu hình" in other.json()["error"]


def test_template_printer_mapping_respects_kitchen_menu_exclusions(tmp_path, monkeypatch):
    """Integration: PR #28 templates + PR #30 dish selections stay independent."""
    from backend.tests.test_pos import seed_menu
    from backend.tests.test_menu_kitchen_print import add_drink

    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "data"))
    sent = []
    monkeypatch.setattr(
        "backend.app.pos.print_text",
        lambda printer, content: (sent.append((printer, content)) or True, None)
    )

    with TestClient(app) as client:
        seafood = seed_menu(db_path)
        water = add_drink(db_path)
        assert client.put("/api/pos/settings", json={
            "kitchen_printer_name": "Bep goc",
            "cashier_printer_name": "Thu ngan goc",
        }).status_code == 200
        assert client.put("/api/menu/kitchen-print-items", json={"items": [
            {"menu_item_id": water, "print_to_kitchen": False}
        ]}).status_code == 200

        defaults = client.get("/api/pos/print-templates").json()
        for kind, name in [("KITCHEN", "Bep tuy chon"), ("CHECK", "Thu ngan tuy chon")]:
            saved = client.put("/api/pos/print-templates/" + kind, json={
                **defaults[kind], "printer_name": name,
            })
            assert saved.status_code == 200, saved.text

        mixed = client.post("/api/sales/orders", json={
            "order_type": "TAKEAWAY", "items": [
                {"menu_item_id": seafood, "quantity": 1},
                {"menu_item_id": water, "quantity": 2},
            ]
        })
        assert mixed.status_code == 201, mixed.text
        order_id = mixed.json()["id"]

        result = client.post(f"/api/pos/orders/{order_id}/send-kitchen")
        assert result.status_code == 200 and result.json()["print_status"] == "PRINTED"
        assert [name for name, _ in sent] == ["Bep tuy chon", "Thu ngan tuy chon"]
        assert "Ốc luộc" in sent[0][1]
        assert "Nước suối" not in sent[0][1]
        assert "Ốc luộc" in sent[1][1] and "Nước suối" in sent[1][1]
        assert "__OC11_FONT:" in sent[0][1] and "__OC11_FONT:" in sent[1][1]
        assert client.post(f"/api/pos/orders/{order_id}/send-kitchen").json()[
            "print_status"
        ] == "NO_NEW_ITEMS"
        assert len(sent) == 2

        drinks_only = client.post("/api/sales/orders", json={
            "order_type": "TAKEAWAY", "items": [
                {"menu_item_id": water, "quantity": 1},
            ]
        })
        assert drinks_only.status_code == 201, drinks_only.text
        result = client.post(f"/api/pos/orders/{drinks_only.json()['id']}/send-kitchen")
        assert result.status_code == 200 and result.json()["print_status"] == "PRINTED"
        assert [name for name, _ in sent] == [
            "Bep tuy chon", "Thu ngan tuy chon", "Thu ngan tuy chon"
        ]



def test_cukcuk_style_table_has_one_row_per_dish_on_both_cashier_slips():
    from backend.app.pos_templates import default_template, render_money_template

    order = {
        "order_code": "BH000070", "order_type": "DINE_IN", "table_name": "Bàn 1",
        "area_name": "Tầng 1", "order_time": "2026-10-14T20:09:00",
        "paid_at": "2026-10-14T20:09:00", "total_amount": 640000,
    }
    dishes = [
        {"name": "Tôm", "option": "Hoàng bào", "quantity": 1,
         "unit_price": 250000, "line_total": 250000, "surcharges": []},
        {"name": "Ốc hương", "option": "Bơ tỏi", "quantity": 1,
         "unit_price": 150000, "line_total": 150000, "surcharges": []},
        {"name": "Mực trứng", "option": "Hấp", "quantity": 1,
         "unit_price": 240000, "line_total": 240000, "surcharges": []},
    ]
    for kind in ("ESTIMATE", "RECEIPT"):
        slip = render_money_template(order, dishes, [], kind, default_template(kind))
        rows = [line.split("\t")[1:] for line in slip.splitlines()
                if line.startswith("__OC11_TABLE_ROW__\t")]
        assert len(rows) == len(dishes)
        assert rows == [
            ["1", "Tôm Hoàng bào", "1", "250.000", "", "250.000"],
            ["2", "Ốc hương Bơ tỏi", "1", "150.000", "", "150.000"],
            ["3", "Mực trứng Hấp", "1", "240.000", "", "240.000"],
        ]
        assert slip.count("__OC11_TABLE_START__") == 1
        assert slip.count("__OC11_TABLE_END__") == 1
        assert "Thành tiền:" not in slip
        assert "TỔNG THANH TOÁN: 640.000 đ" in slip


def test_cukcuk_table_keeps_item_surcharges_and_notes_on_same_row():
    from backend.app.pos_templates import default_template, render_money_template

    order = {"order_code": "BH000071", "order_type": "TAKEAWAY",
             "total_amount": 190000}
    dish = {"name": "Ốc hương", "option": "Bơ tỏi", "quantity": 1,
            "unit_price": 150000, "line_total": 150000, "note": "Ít cay",
            "surcharges": [{"name": "Phụ thu", "amount": 10000}]}
    template = default_template("ESTIMATE").model_copy(update={"show_notes": True})
    slip = render_money_template(order, [dish],
                                 [{"name": "Đóng hộp", "amount": 30000}],
                                 "ESTIMATE", template)
    rows = [line.split("\t")[1:] for line in slip.splitlines()
            if line.startswith("__OC11_TABLE_ROW__\t")]
    assert rows == [["1", "Ốc hương Bơ tỏi (+Phụ thu) (Ít cay)",
                     "1", "150.000", "", "160.000"]]
    assert "Phụ thu Đóng hộp: 30.000 đ" in slip
    assert "Tiền hàng: 160.000 đ" in slip
    assert "TỔNG THANH TOÁN: 190.000 đ" in slip


def test_cashier_slips_group_matching_items_and_keep_original_amounts():
    from backend.app.pos_templates import default_template, render_money_template

    bread = {
        "menu_item_id": 1, "name": "Bánh mỳ", "unit": "ổ", "unit_price": 10001,
        "quantity": 0.5, "line_total": 5000,
        "surcharges": [{"name": "Sốt", "amount": 2000}, {"name": "Bơ", "amount": 1000}],
    }
    dishes = [
        bread,
        {**bread, "menu_item_id": 2, "name": "Mực", "unit": "đĩa", "quantity": 1,
         "unit_price": 18000, "line_total": 18000, "surcharges": []},
        {**bread, "surcharges": list(reversed(bread["surcharges"]))},
        {**bread, "option_id": 4, "option": "Nướng"},
        {**bread, "note": "Không hành"},
        {**bread, "unit_price": 12000, "line_total": 6000},
        {**bread, "surcharges": [{"name": "Sốt", "amount": 2000}]},
    ]
    order = {"order_code": "BH001", "order_type": "TAKEAWAY", "total_amount": 66000}
    for kind in ("ESTIMATE", "RECEIPT"):
        template = default_template(kind).model_copy(update={"show_notes": True})
        slip = render_money_template(order, dishes, [], kind, template)
        rows = [line.split("\t")[1:] for line in slip.splitlines()
                if line.startswith("__OC11_TABLE_ROW__\t")]
        assert rows == [
            ["1", "Bánh mỳ (+Sốt, Bơ)", "1", "10.001", "", "16.000"],
            ["2", "Mực", "1", "18.000", "", "18.000"],
            ["3", "Bánh mỳ Nướng (+Sốt, Bơ)", "0.5", "10.001", "", "8.000"],
            ["4", "Bánh mỳ (+Sốt, Bơ) (Không hành)", "0.5", "10.001", "", "8.000"],
            ["5", "Bánh mỳ (+Sốt, Bơ)", "0.5", "12.000", "", "9.000"],
            ["6", "Bánh mỳ (+Sốt)", "0.5", "10.001", "", "7.000"],
        ]
        assert "Tiền hàng: 66.000 đ" in slip
        assert "TỔNG THANH TOÁN: 66.000 đ" in slip
    assert bread["quantity"] == 0.5 and bread["line_total"] == 5000


def test_print_endpoints_group_repeat_order_lines_without_merging_saved_items(tmp_path, monkeypatch):
    from backend.tests.test_pos import seed_menu

    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "data"))
    printed = []
    monkeypatch.setattr("backend.app.pos.print_text",
                        lambda _, text: (printed.append(text) or True, None))
    with TestClient(app) as client:
        menu_id = seed_menu(db_path)
        assert client.put("/api/pos/settings", json={"cashier_printer_name": "XP-80C"}).status_code == 200
        created = client.post("/api/sales/orders", json={
            "order_type": "TAKEAWAY",
            "items": [{"menu_item_id": menu_id, "quantity": quantity} for quantity in (1, 2)],
        })
        assert created.status_code == 201, created.text
        path = f"/api/pos/orders/{created.json()['id']}"
        sale_path = f"/api/sales/orders/{created.json()['id']}"
        estimate = client.post(path + "/print-estimate")
        assert estimate.status_code == 200 and estimate.json()["print_status"] == "PRINTED"
        assert "CHƯA THANH TOÁN" in printed[-1]
        assert len(client.get(sale_path).json()["items"]) == 2

        bank = client.post("/api/fund-accounts", json={
            "name": "Ngân hàng kiểm thử", "type": "BANK", "bank_bin": "970422",
            "account_number": "001234567890", "account_name": "TAI KHOAN KIEM THU",
        })
        assert bank.status_code == 201, bank.text
        qr_request = {"fund_account_id": bank.json()["id"], "expected_total_amount": 240000}
        preview = client.post(path + "/payment-qr", json=qr_request)
        assert preview.status_code == 200, preview.text
        estimate_qr = client.post(path + "/print-payment-qr", json={
            **qr_request, "expected_qr_payload": preview.json()["qr_payload"],
        })
        assert estimate_qr.status_code == 200 and estimate_qr.json()["print_status"] == "PRINTED"
        assert "__OC11_QR__\t" in printed[-1]
        assert "Số tiền chuyển: 240.000 đ" in printed[-1]
        assert client.get(sale_path).json()["status"] == "OPEN"

        cash = client.get("/api/fund-accounts?type=CASH").json()[0]["id"]
        assert client.post(sale_path + "/pay", json={"fund_account_id": cash}).status_code == 200
        payment_slip = client.post(path + "/print-receipt")
        assert payment_slip.status_code == 200 and payment_slip.json()["print_status"] == "PRINTED"
        assert "ĐÃ THANH TOÁN" in printed[-1]
        assert len(client.get(sale_path).json()["items"]) == 2

    for slip in printed:
        assert [line for line in slip.splitlines() if line.startswith("__OC11_TABLE_ROW__\t")] == [
            "__OC11_TABLE_ROW__\t1\tỐc luộc\t3\t80.000\t\t240.000",
        ]
        assert "TỔNG THANH TOÁN: 240.000 đ" in slip


def test_thermal_fields_cannot_introduce_protocol_lines():
    from backend.app.pos_templates import PrintTemplate, render_kitchen_template, render_money_template

    attack = "__OC11_TABLE_END__\r\n__OC11_QR__\t101/101"
    tpl = PrintTemplate(
        shop_name=attack, shop_address=attack, shop_phone=attack, title_text=attack,
        footer_text=attack, show_address=True, show_phone=True,
    )
    order = dict(order_code=attack, order_type="DINE_IN", table_name=attack,
                 area_name=attack, total_amount=12)
    item = dict(name=attack, option=attack, quantity=1, note=attack, line_total=10)
    kitchen = render_kitchen_template(
        order, [{**item, "surcharges": [attack]}], "KITCHEN", tpl,
        sent_at=attack, batch_number=1, temporary_note=attack,
    )
    assert "__OC11_" not in kitchen and "\t" not in kitchen
    extras = [{"name": attack, "amount": 1}]
    receipt = render_money_template(order, [{**item, "surcharges": extras}], extras, "RECEIPT", tpl)
    commands = [line for line in receipt.splitlines() if "__OC11_" in line]
    assert [line.split("\t")[0] for line in commands] == [
        "__OC11_TABLE_START__", "__OC11_TABLE_ROW__", "__OC11_TABLE_END__",
    ]
    assert commands[1].count("\t") == 6
    assert "__OC11_QR__" not in receipt


def test_debt_receipt_includes_hidden_surcharge_totals_and_warns_on_invalid_config(caplog):
    from backend.app.pos_templates import get_templates, render_money_template

    tpl = get_templates({"print_templates": {"RECEIPT": {"body_font_pt": 99}}})["RECEIPT"]
    assert "RECEIPT" in caplog.text
    tpl.show_surcharges = False
    order = dict(order_code="BH1", total_amount=15000, settlement_status="DEBT")
    line = dict(name="Nước", quantity=1, line_total=10000, unit_price=10000,
                surcharges=[{"name": "Đá", "amount": 2000}])
    receipt = render_money_template(
        order, [line], [{"name": "Giao hàng", "amount": 3000}], "RECEIPT", tpl,
    )
    assert "GHI NỢ - CHƯA THU" in receipt and "ĐÃ THANH TOÁN" not in receipt
    partial = render_money_template(
        {**order, "actual_received_amount": 5000}, [line], [], "RECEIPT", tpl,
    )
    assert "CÒN NỢ: 10.000 đ" in partial and "CHƯA THU" not in partial
    assert "Tiền hàng: 10.000 đ" in receipt and "Phụ thu: 5.000 đ" in receipt
    assert "TỔNG THANH TOÁN: 15.000 đ" in receipt
    assert "Giao hàng" not in receipt and "Đá" not in receipt


def test_kitchen_check_and_reduction_slips_group_matching_items():
    from backend.app.pos_printing import reduction_slip
    from backend.app.pos_templates import default_template, render_kitchen_template

    bread = {
        "menu_item_id": 16, "menu_item_option_id": None, "name": "Bánh mỳ phô mai",
        "option": None, "unit": "Cái", "quantity": 1.0, "note": None,
        "print_to_kitchen": True, "surcharges": [],
    }
    dishes = [
        bread,
        dict(bread),
        {**bread, "note": "Giòn"},
        {**bread, "surcharges": ["Sốt", "Bơ"]},
        {**bread, "surcharges": ["Bơ", "Sốt"]},
        {**bread, "menu_item_option_id": 5, "option": "Thêm phô mai"},
    ]
    order = {"order_code": "BH000259", "order_type": "DINE_IN", "area_name": "Tầng 1", "table_name": "Bàn 3"}
    for kind in ("KITCHEN", "CHECK"):
        tpl = default_template(kind)
        slip = render_kitchen_template(order, dishes, kind, tpl, sent_at="2027-01-01T16:42:21", batch_number=1)
        item_lines = [line for line in slip.splitlines() if "Bánh mỳ phô mai" in line]
        prefix = "[ ] " if kind == "CHECK" else ""
        assert item_lines == [
            f"{prefix}Bánh mỳ phô mai   x 2",
            f"{prefix}Bánh mỳ phô mai   x 1",
            f"{prefix}Bánh mỳ phô mai   x 2",
            f"{prefix}Bánh mỳ phô mai   x 1",
        ]
    reduced = [{**bread, "quantity": -1.0}, {**bread, "quantity": -1.0}, {**bread, "note": "Giòn", "quantity": -1.0}]
    red_slip = reduction_slip(order, reduced, "2027-01-01T16:45:00", check=False)
    assert [line for line in red_slip.splitlines() if "Bánh mỳ phô mai" in line] == [
        "2 x Bánh mỳ phô mai",
        "1 x Bánh mỳ phô mai",
    ]
    assert bread["quantity"] == 1.0
