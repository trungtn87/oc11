import csv
import io
import sqlite3

import pytest

from fastapi.testclient import TestClient

from backend.app.database import connect, init_db
from backend.app.main import app

BASE = "/api/reports/tax-ledger"


def local_client() -> TestClient:
    return TestClient(
        app,
        base_url="http://127.0.0.1:8000",
        client=("127.0.0.1", 50000),
        headers={"X-OC11-Local": "1"},
    )


def seed_orders() -> None:
    init_db()
    with connect() as db:
        db.execute(
            "INSERT INTO fund_accounts(name, type, current_balance) VALUES ('Tiền mặt', 'CASH', 0), ('Ngân hàng', 'BANK', 0)"
        )
        db.execute("INSERT INTO customers(customer_code, name) VALUES ('KH01', 'Anh Minh')")
        db.executemany(
            """
            INSERT INTO sales_orders(
                order_code, order_time, status, order_type, settlement_status,
                total_amount, actual_received_amount, fund_account_id, customer_id, note
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                ("BH01", "2026-03-01T18:00:00", "PAID", "DINE_IN", "PAID", 300_000, 300_000, 1, None, ""),
                ("BH02", "2026-03-01T19:00:00", "PAID", "TAKEAWAY", "PAID", 200_000, 190_000, 2, None, "Trà sữa gửi bán"),
                ("BH03", "2026-03-02T20:00:00", "PAID", "DINE_IN", "DEBT", 500_000, None, None, 1, "Khách quen"),
                ("BH04", "2026-03-02T21:00:00", "VOID", "TAKEAWAY", "PAID", 150_000, 150_000, 1, None, "Đơn hủy"),
                ("BH05", "2026-03-02T21:30:00", "OPEN", "DINE_IN", "DEBT", 120_000, None, None, None, "Đang ăn"),
                ("BH06", "2026-01-15T12:00:00", "PAID", "TAKEAWAY", "PAID", 400_000, 400_000, 1, None, "Tháng 1"),
            ],
        )
        db.executemany(
            """
            INSERT INTO sales_order_items(
                sales_order_id, item_name_snapshot, option_name_snapshot,
                unit_name_snapshot, quantity, unit_price, line_total
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (1, "Ốc hương", "Rang muối", "Đĩa", 2, 150_000, 300_000),
                (2, "Trà sữa chị B", None, "Ly", 4, 50_000, 200_000),
                (3, "Sò điệp", "Nướng mỡ hành", "Đĩa", 5, 100_000, 500_000),
                (4, "Ốc len", "Xào dừa", "Đĩa", 1, 150_000, 150_000),
                (5, "Nghêu", "Hấp sả", "Thố", 1, 120_000, 120_000),
                (6, "Ghẹ hấp", None, "Kg", 1, 400_000, 400_000),
            ],
        )
        db.commit()


def test_local_only_blocks_untrusted_client(cashier_client):
    seed_orders()
    untrusted = cashier_client(app, client=("192.168.1.42", 50000))
    resp = untrusted.get(f"{BASE}/settings")
    assert resp.status_code == 403
    assert untrusted.get(f"{BASE}/orders/1/history").status_code == 403


def test_settings_roundtrip_and_validation():
    seed_orders()
    client = local_client()

    defaults = client.get(f"{BASE}/settings")
    assert defaults.status_code == 200
    assert defaults.json()["annual_threshold"] == 1_000_000_000
    assert defaults.json()["default_grouping"] == "DAILY"
    assert defaults.json()["show_order_selection"] is True

    bad = client.put(
        f"{BASE}/settings",
        json={
            "business_name": "HKD Ốc 11",
            "tax_code": "0101 2345!",
            "address": "TP.HCM",
            "owner_name": "Nguyễn Văn A",
            "annual_threshold": 1_000_000_000,
            "default_grouping": "DAILY",
        },
    )
    assert bad.status_code == 422

    saved = client.put(
        f"{BASE}/settings",
        json={
            "business_name": "HỘ KINH DOANH ỐC 11",
            "tax_code": "0312345678-001",
            "address": "11 Đường số 1, TP.HCM",
            "owner_name": "Nguyễn Văn A",
            "annual_threshold": 1_000_000_000,
            "default_grouping": "ORDER",
            "show_order_selection": False,
        },
    )
    assert saved.status_code == 200
    body = saved.json()
    assert body["tax_code"] == "0312345678-001"
    assert body["default_grouping"] == "ORDER"
    assert body["show_order_selection"] is False

    # Re-read confirms persistence.
    assert client.get(f"{BASE}/settings").json()["show_order_selection"] is False


def test_summary_order_selection_and_internal_reports_unchanged():
    seed_orders()
    client = local_client()

    # Initially all PAID orders in March (BH01, BH02, BH03) are INCLUDED.
    daily = client.get(f"{BASE}/summary", params={"start": "2026-03-01", "end": "2026-03-31", "mode": "DAILY"})
    assert daily.status_code == 200
    d = daily.json()
    assert d["book_code"] == "S1a-HKD"
    assert d["totals"]["pos_revenue"] == 1_000_000
    assert d["totals"]["ledger_revenue"] == 1_000_000
    assert d["totals"]["excluded_revenue"] == 0
    assert d["totals"]["included_orders"] == 3
    assert d["totals"]["excluded_orders"] == 0
    assert d["totals"]["received_difference"] == -10_000
    assert d["totals"]["debt_ledger_amount"] == 500_000
    assert len(d["rows"]) == 2
    assert d["rows"][0]["date"] == "2026-03-01"
    assert d["rows"][0]["amount"] == 500_000
    assert d["rows"][1]["date"] == "2026-03-02"
    assert d["rows"][1]["amount"] == 500_000

    # YTD includes January order BH06 (400k) + March (1,000k) = 1,400k -> EXCEEDED 1B? No, 1.4M < 1B -> SAFE.
    assert d["ytd"]["ledger_revenue"] == 1_400_000
    assert d["ytd"]["status"] == "SAFE"

    # Search by accented/unaccented dish name finds consigned order BH02.
    search_res = client.get(
        f"{BASE}/orders",
        params={"start": "2026-03-01", "end": "2026-03-31", "search": "tra sua chi b"},
    )
    assert search_res.status_code == 200
    assert [o["order_code"] for o in search_res.json()["items"]] == ["BH02"]

    # Exclude BH02 from S1a-HKD.
    excl = client.put(
        f"{BASE}/orders/2",
        json={"decision": "EXCLUDE", "reason": "Bán hộ chị B"},
    )
    assert excl.status_code == 200
    assert excl.json()["snapshot_warning"] is False

    # Re-check DAILY summary and ORDER mode.
    daily_after = client.get(
        f"{BASE}/summary", params={"start": "2026-03-01", "end": "2026-03-31", "mode": "DAILY"}
    ).json()
    assert daily_after["totals"]["pos_revenue"] == 1_000_000
    assert daily_after["totals"]["ledger_revenue"] == 800_000
    assert daily_after["totals"]["excluded_revenue"] == 200_000
    assert daily_after["totals"]["included_orders"] == 2
    assert daily_after["totals"]["excluded_orders"] == 1
    assert daily_after["totals"]["received_difference"] == 0
    assert daily_after["excluded_items"][0]["order_code"] == "BH02"
    assert daily_after["excluded_items"][0]["reason"] == "Bán hộ chị B"

    order_after = client.get(
        f"{BASE}/summary", params={"start": "2026-03-01", "end": "2026-03-31", "mode": "ORDER"}
    ).json()
    assert [r["order_code"] for r in order_after["rows"]] == ["BH01", "BH03"]

    # Internal revenue report MUST remain unchanged at 1,000,000 đ!
    internal = client.get(
        "/api/reports/summary",
        params={"report": "revenue", "start": "2026-03-01", "end": "2026-03-31"},
    )
    assert internal.status_code == 200
    assert internal.json()["current"]["totals"]["revenue"] == 1_000_000


def test_rejects_open_and_void_orders_and_supports_bulk():
    seed_orders()
    client = local_client()

    # VOID (4) and OPEN (5) must return 409.
    assert client.put(f"{BASE}/orders/4", json={"decision": "EXCLUDE", "reason": "Kiểm tra"}).status_code == 409
    assert client.put(f"{BASE}/orders/5", json={"decision": "EXCLUDE", "reason": "Kiểm tra"}).status_code == 409
    assert (
        client.post(f"{BASE}/orders/bulk", json={"order_ids": [1, 5], "decision": "EXCLUDE", "reason": "Kiểm tra"}).status_code == 409
    )

    # Atomic bulk exclude on BH01 & BH02.
    bulk = client.post(
        f"{BASE}/orders/bulk",
        json={"order_ids": [1, 2], "decision": "EXCLUDE", "reason": "Nhóm bán kèm"},
    )
    assert bulk.status_code == 200
    assert bulk.json()["updated"] == 2

    listed = client.get(
        f"{BASE}/orders",
        params={"start": "2026-03-01", "end": "2026-03-31", "filter": "excluded"},
    ).json()
    assert listed["counts"] == {"all": 3, "included": 1, "excluded": 2, "missing_reason": 0}
    assert {o["order_code"] for o in listed["items"]} == {"BH01", "BH02"}

    # Restore BH01 back to INCLUDE with empty reason.
    client.put(f"{BASE}/orders/1", json={"decision": "INCLUDE", "reason": ""})
    with connect() as db:
        row = db.execute("SELECT * FROM ledger_order_decisions WHERE sales_order_id = 1").fetchone()
        assert row["decision"] == "INCLUDE" and row["reason"] == ""
    history = client.get(f"{BASE}/orders/1/history").json()
    assert [(h["old_decision"], h["new_decision"], h["reason"]) for h in history] == [
        ("EXCLUDE", "INCLUDE", ""), ("INCLUDE", "EXCLUDE", "Nhóm bán kèm")
    ]
    assert all(h["changed_at"] and h["sales_order_id"] == 1 for h in history)
    assert len(client.get(f"{BASE}/orders/2/history").json()) == 1


def test_ytd_threshold_warning_and_exceeded():
    seed_orders()
    client = local_client()

    client.put(
        f"{BASE}/settings",
        json={
            "business_name": "HKD Ốc 11",
            "tax_code": "0312345678",
            "address": "TP.HCM",
            "owner_name": "Chủ quán",
            "annual_threshold": 1_500_000,
            "default_grouping": "DAILY",
        },
    )
    # YTD = 1,400,000 / 1,500,000 = 93.3% -> WARNING
    s = client.get(f"{BASE}/summary", params={"start": "2026-03-01", "end": "2026-03-31"}).json()
    assert s["ytd"]["status"] == "WARNING"

    client.put(
        f"{BASE}/settings",
        json={
            "business_name": "HKD Ốc 11",
            "tax_code": "0312345678",
            "address": "TP.HCM",
            "owner_name": "Chủ quán",
            "annual_threshold": 1_000_000,
            "default_grouping": "DAILY",
        },
    )
    s2 = client.get(f"{BASE}/summary", params={"start": "2026-03-01", "end": "2026-03-31"}).json()
    assert s2["ytd"]["status"] == "EXCEEDED"


def test_snapshot_immutable_and_csv_export():
    seed_orders()
    client = local_client()

    client.put(f"{BASE}/orders/2", json={"decision": "EXCLUDE", "reason": "=SUM(A1:A2)"})

    created = client.post(
        f"{BASE}/snapshots",
        json={"start": "2026-03-01", "end": "2026-03-31", "mode": "DAILY", "note": "Chốt tháng 3"},
    )
    assert created.status_code == 201
    snap_id = created.json()["id"]

    # Mutate decision after snapshot -> should return snapshot_warning=True.
    upd = client.put(f"{BASE}/orders/2", json={"decision": "INCLUDE", "reason": ""})
    assert upd.status_code == 200
    assert upd.json()["snapshot_warning"] is True

    # Saved snapshot must stay immutable at 800,000 ledger / 200,000 excluded.
    snap = client.get(f"{BASE}/snapshots/{snap_id}").json()
    assert snap["ledger_revenue"] == 800_000
    assert snap["excluded_revenue"] == 200_000
    assert snap["included_orders"] == 2
    assert snap["excluded_orders"] == 1

    # Re-exclude with formula string and check CSV exports neutralize leading '='.
    client.put(f"{BASE}/orders/2", json={"decision": "EXCLUDE", "reason": "=SUM(A1:A2)"})
    book_csv = client.get(
        f"{BASE}/export.csv",
        params={"start": "2026-03-01", "end": "2026-03-31", "mode": "DAILY", "kind": "book"},
    )
    assert book_csv.status_code == 200
    text = book_csv.content.decode("utf-8-sig")
    rows = list(csv.reader(io.StringIO(text)))
    assert any(r == ["Ngày tháng (A)", "Diễn giải (B)", "Số tiền (1)"] for r in rows)
    assert any(r == ["", "Tổng cộng", "800000"] for r in rows)

    rec_csv = client.get(
        f"{BASE}/export.csv",
        params={"start": "2026-03-01", "end": "2026-03-31", "kind": "reconciliation"},
    )
    assert rec_csv.status_code == 200
    rec_rows = list(csv.reader(io.StringIO(rec_csv.content.decode("utf-8-sig"))))
    bh02 = next(r for r in rec_rows if r and r[0] == "BH02")
    assert bh02[-1] == "'=SUM(A1:A2)"


def test_partial_debt_keeps_revenue_and_reduces_outstanding_amount():
    seed_orders()
    with connect() as db:
        db.execute("UPDATE sales_orders SET actual_received_amount=100000 WHERE order_code='BH03'")
    totals = local_client().get(f"{BASE}/summary", params={
        "start": "2026-03-01", "end": "2026-03-31", "mode": "DAILY",
    }).json()["totals"]
    assert totals["ledger_revenue"] == 1_000_000
    assert totals["debt_ledger_amount"] == 400_000
    assert totals["received_difference"] == -10_000


MARCH = {"start": "2026-03-01", "end": "2026-03-31"}


@pytest.mark.parametrize("reason", [None, "", "      ", "  bốn!  ", "x" * 301])
def test_single_and_bulk_exclusions_require_a_reason(reason):
    seed_orders()
    client = local_client()
    payload = {"decision": "EXCLUDE"}
    if reason is not None:
        payload["reason"] = reason
    assert client.put(f"{BASE}/orders/1", json=payload).status_code == 422
    assert client.post(f"{BASE}/orders/bulk", json={**payload, "order_ids": [1, 2]}).status_code == 422
    with connect() as db:
        assert not db.execute("SELECT * FROM ledger_order_decisions").fetchall()
        assert not db.execute("SELECT * FROM ledger_order_decision_history").fetchall()


def test_history_keeps_reason_edits_and_rejects_rewrites():
    seed_orders()
    client = local_client()
    assert client.get(f"{BASE}/orders/999/history").status_code == 404
    url = f"{BASE}/orders/1"
    assert client.get(url + "/history").json() == []
    for reason in ["  Đủ năm  ", "Ghi rõ hơn", "Ghi rõ hơn"]:
        assert client.put(url, json={"decision": "EXCLUDE", "reason": reason}).status_code == 200
    assert client.post(f"{BASE}/orders/bulk", json={"order_ids": [1, 1], "decision": "INCLUDE"}).json()["updated"] == 1
    history = client.get(url + "/history").json()
    assert [row["reason"] for row in history] == ["", "Ghi rõ hơn", "Đủ năm"]
    assert history[1]["old_decision"] == history[1]["new_decision"] == "EXCLUDE"
    for sql in ("DELETE FROM ledger_order_decision_history",
                "UPDATE ledger_order_decision_history SET reason='changed'"):
        with pytest.raises(sqlite3.IntegrityError, match="append-only"), connect() as db:
            db.execute(sql)


def test_history_failure_rolls_back_whole_batch():
    seed_orders()
    with connect() as db:
        db.execute("""CREATE TRIGGER fail_history BEFORE INSERT ON ledger_order_decision_history
                      WHEN NEW.sales_order_id = 2 BEGIN SELECT RAISE(ABORT, 'test failure'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="test failure"):
        local_client().post(f"{BASE}/orders/bulk", json={
            "order_ids": [1, 2], "decision": "EXCLUDE", "reason": "Đối chiếu",
        })
    with connect() as db:
        assert db.execute("SELECT COUNT(*) FROM ledger_order_decisions").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM ledger_order_decision_history").fetchone()[0] == 0


def test_threshold_uses_ytd_pos_even_with_hidden_selection_and_csv():
    seed_orders()
    client = local_client()
    with connect() as db:
        db.execute("UPDATE sales_orders SET total_amount=CASE id WHEN 1 THEN 300000000 WHEN 2 THEN 200000000 "
                   "WHEN 3 THEN 500000000 WHEN 6 THEN 100000000 END WHERE status='PAID'")
    assert client.put(f"{BASE}/orders/2", json={"decision": "EXCLUDE", "reason": "Đã đối chiếu"}).is_success
    assert client.put(f"{BASE}/settings", json={"business_name": "OC11", "show_order_selection": False}).is_success
    summary = client.get(f"{BASE}/summary", params=MARCH).json()
    assert not summary["header"]["show_order_selection"]
    assert summary["totals"]["excluded_orders"] == 1
    assert summary["totals"]["excluded_revenue"] == 200_000_000
    assert summary["totals"]["ledger_revenue"] == 800_000_000
    assert summary["ytd"] == {
        "year": 2026, "through": MARCH["end"], "pos_revenue": 1_100_000_000,
        "ledger_revenue": 900_000_000, "excluded_revenue": 200_000_000,
        "annual_threshold": 1_000_000_000, "ratio": 1.1, "status": "EXCEEDED",
    }
    warning = next(w for w in summary["warnings"] if "vượt ngưỡng" in w)
    assert all(value in warning for value in ["1.100.000.000", "900.000.000", "200.000.000"])
    data = client.get(f"{BASE}/export.csv", params={**MARCH, "kind": "reconciliation"})
    footer = list(csv.reader(io.StringIO(data.content.decode("utf-8-sig"))))[-1]
    assert footer[0] == "Tổng loại trừ" and footer[8:] == ["200000000", "Số đơn đã loại", "1"]
    snap_id = client.post(f"{BASE}/snapshots", json=MARCH).json()["id"]
    snap = client.get(f"{BASE}/snapshots/{snap_id}").json()
    assert snap["excluded_orders"] == 1 and snap["excluded_revenue"] == 200_000_000
    assert snap["rows_snapshot"]["ytd"] == summary["ytd"]
    assert client.put(f"{BASE}/settings", json={"business_name": "OC11", "annual_threshold": 1_300_000_000}).is_success
    near = client.get(f"{BASE}/summary", params=MARCH).json()
    assert near["ytd"]["status"] == "WARNING"
    assert any(all(v in w for v in ["1.100.000.000", "900.000.000", "200.000.000"]) for w in near["warnings"])


def test_legacy_decisions_and_closed_book_survive_repeated_upgrade_and_correction():
    seed_orders()
    client = local_client()
    with connect() as db:
        db.execute("DROP TABLE ledger_order_decision_history")
        db.execute("PRAGMA user_version=8")
        db.executemany("""INSERT INTO ledger_order_decisions(sales_order_id,decision,reason,updated_at)
                          VALUES (?,'EXCLUDE',?,'2026-03-03 00:00:00')""",
                       [(1, ""), (2, "  abc "), (3, "Hồ sơ cũ"), (6, "")])
        db.execute("""INSERT INTO tax_ledger_snapshots(book_code,period_start,period_end,grouping_mode,
                      recorded_at,pos_revenue,excluded_revenue,ledger_revenue,included_orders,excluded_orders,
                      header_info,rows_snapshot) VALUES ('S1a-HKD','2026-03-01','2026-03-31','DAILY',
                      '2026-03-31T23:00',1000000,1000000,0,0,3,'{}','{"rows":[],"ytd":{"status":"SAFE"}}')""")
        before = tuple(db.execute("SELECT * FROM tax_ledger_snapshots").fetchone())
    init_db()
    init_db()
    summary = client.get(f"{BASE}/summary", params=MARCH).json()
    assert summary["totals"]["excluded_orders"] == 3
    assert summary["totals"]["missing_reason_count"] == 2
    assert any("2 đơn" in w and "thiếu lý do" in w for w in summary["warnings"])
    params = {**MARCH, "filter": "missing_reason"}
    orders = client.get(f"{BASE}/orders", params=params).json()
    assert orders["total"] == orders["counts"]["missing_reason"] == 2
    assert [order["id"] for order in orders["items"]] == [2, 1]
    assert client.get(f"{BASE}/orders", params={**params, "search": "tra sua"}).json()["total"] == 1
    assert client.put(f"{BASE}/orders/2", json={"decision": "EXCLUDE", "reason": "Đã bổ sung"}).is_success
    assert client.get(f"{BASE}/orders", params=params).json()["total"] == 1
    edited, old = client.get(f"{BASE}/orders/2/history").json()
    assert (old["old_decision"], old["reason"], old["changed_at"]) == (None, "  abc ", "2026-03-03 00:00:00")
    assert edited["old_decision"] == "EXCLUDE"
    with connect() as db:
        assert tuple(db.execute("SELECT * FROM tax_ledger_snapshots").fetchone()) == before


@pytest.mark.parametrize("pos, expected", [
    (799_999_999, "SAFE"),
    (800_000_000, "WARNING"),
    (999_999_999, "WARNING"),
    (1_000_000_000, "EXCEEDED"),
])
def test_threshold_boundaries_use_unrounded_pos(pos, expected):
    seed_orders()
    client = local_client()
    with connect() as db:
        db.execute("UPDATE sales_orders SET total_amount=? WHERE id=6", (pos - 1_000_000,))
    assert client.put(f"{BASE}/orders/6", json={"decision": "EXCLUDE", "reason": "Đã đối chiếu"}).is_success
    ytd = client.get(f"{BASE}/summary", params=MARCH).json()["ytd"]
    assert ytd["pos_revenue"] == pos and ytd["ledger_revenue"] == 1_000_000
    assert ytd["ratio"] == pos / 1_000_000_000
    assert ytd["status"] == expected
