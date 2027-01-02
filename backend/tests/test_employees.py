import sqlite3
from datetime import datetime

import pytest
from fastapi.testclient import TestClient

from backend.app import employees
from backend.app.main import app


@pytest.fixture()
def clock(monkeypatch, tmp_path):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path))
    now = [datetime(2026, 10, 31, 8, 0)]
    monkeypatch.setattr(employees, "shop_now", lambda: now[0])
    return now


def create_staff(client, code="NV01", salary=9_000_000):
    response = client.post("/api/employees", json={
        "code": code, "name": "Nguyễn Minh An", "start_date": "2026-10-01",
        "monthly_salary": salary,
    })
    assert response.status_code == 201, response.text
    return response.json()


def clock_pos(client, action, work_date="2026-10-31"):
    response = client.post("/api/pos/attendance", json={
        "employee_id": "NV01", "work_date": work_date, "action": action,
    })
    assert response.status_code == 200, response.text
    return response.json()


def test_pos_partial_day_31_and_retry_use_actual_minutes(clock):
    with TestClient(app) as client:
        create_staff(client)
        full_day = client.put("/api/attendance/2026-10-30/NV01", json={
            "state": "PRESENT", "expected_revision": 0,
        })
        assert full_day.json()["paid_minutes"] == 480
        clock[0] = datetime(2026, 10, 31, 8, 30)
        started = clock_pos(client, "IN")
        assert started["clock_in"] == "2026-10-31T08:30"
        assert started["paid_minutes"] is None
        pos_row = client.get("/api/pos/attendance").json()["rows"][0]
        assert pos_row["next_action"] == "OUT"
        assert "monthly_salary" not in pos_row
        pending = client.get("/api/payroll?month=2026-10").json()["rows"][0]
        assert pending["pending_days"] == 1
        assert pending["amount"] == 300_000

        clock[0] = datetime(2026, 10, 31, 15, 30)
        assert clock_pos(client, "IN") == started
        finished = clock_pos(client, "OUT")
        assert finished["paid_minutes"] == 420
        assert clock_pos(client, "OUT") == finished
        assert client.get("/api/pos/attendance").json()["rows"][0]["next_action"] is None

        response = client.get("/api/payroll?month=2026-10").json()
        row = response["rows"][0]
        assert (row["minutes_days_1_to_30"], row["minutes_day_31"]) == (480, 420)
        assert row["pending_days"] == 0
        assert response["total_amount"] == 562_500


def test_shift_caps_time_and_preserves_overnight_clocking(clock):
    clock[0] = datetime(2026, 10, 31, 17, 30)
    with TestClient(app) as client:
        create_staff(client)
        assert client.put("/api/attendance/settings", json={"shift_start": "18:00"}).is_success
        assert clock_pos(client, "IN")["shift_start"] == "18:00"
        # Changing the default must not change a clock-in's scheduled window.
        assert client.put("/api/attendance/settings", json={"shift_start": "08:00"}).is_success
        clock[0] = datetime(2026, 11, 1, 2, 30)
        row = client.get("/api/pos/attendance").json()["rows"][0]
        assert row["work_date"] == "2026-10-31"
        assert row["next_action"] == "OUT"
        assert clock_pos(client, "OUT")["paid_minutes"] == 480
        assert client.get("/api/payroll?month=2026-10").json()["total_amount"] == 300_000
        assert client.get("/api/payroll?month=2026-11").json()["total_amount"] == 0


def test_attendance_month_summary_counts_states_and_minutes(clock):
    with TestClient(app) as client:
        create_staff(client, code="NV01")
        create_staff(client, code="NV02")
        # Day 29: NV01 present (480m), NV02 absent.
        assert client.put("/api/attendance/2026-10-29/NV01", json={
            "state": "PRESENT", "expected_revision": 0,
        }).status_code == 200
        assert client.put("/api/attendance/2026-10-29/NV02", json={
            "state": "ABSENT", "expected_revision": 0,
        }).status_code == 200
        # Day 31: NV01 clocked in only (pending).
        clock[0] = datetime(2026, 10, 31, 8, 30)
        clock_pos(client, "IN", work_date="2026-10-31")

        bad = client.get("/api/attendance/month?month=2026-13")
        assert bad.status_code == 422

        res = client.get("/api/attendance/month?month=2026-10")
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["month"] == "2026-10"
        assert len(body["days"]) == 31
        by_date = {d["date"]: d for d in body["days"]}

        d29 = by_date["2026-10-29"]
        assert d29["total_staff"] == 2
        assert d29["present_count"] == 1
        assert d29["pending_count"] == 0
        assert d29["absent_count"] == 1
        assert d29["unrecorded_count"] == 0
        assert d29["total_minutes"] == 480

        d30 = by_date["2026-10-30"]
        assert d30["total_staff"] == 2
        assert d30["present_count"] == 0
        assert d30["unrecorded_count"] == 2

        d31 = by_date["2026-10-31"]
        assert d31["present_count"] == 1
        assert d31["pending_count"] == 1
        assert d31["unrecorded_count"] == 1
        assert d31["total_minutes"] == 0


def test_manager_edit_requires_current_revision_and_cannot_be_overwritten_by_pos(clock):
    with TestClient(app) as client:
        create_staff(client)
        started = clock_pos(client, "IN")
        url = "/api/attendance/2026-10-31/NV01"
        stale = client.put(url, json={"state": "ABSENT", "expected_revision": 0})
        assert stale.status_code == 409
        missing = client.put(url, json={"state": "PRESENT", "expected_revision": started["revision"]})
        assert missing.status_code == 422
        fixed = client.put(url, json={
            "state": "PRESENT", "expected_revision": started["revision"],
            "clock_in": "2026-10-31T09:30", "clock_out": "2026-10-31T16:30",
        })
        assert fixed.json()["paid_minutes"] == 390
        assert client.get("/api/attendance?work_date=2026-10-31").json()["rows"][0]["source"] == "WEB"
        denied = client.post("/api/pos/attendance", json={
            "employee_id": "NV01", "work_date": "2026-10-31", "action": "OUT",
        })
        assert denied.status_code == 409


def test_employee_migration_salary_history_and_archive(clock, tmp_path):
    with sqlite3.connect(tmp_path / "oc11.db") as db:
        db.execute(
            "CREATE TABLE employees (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
            "phone TEXT, is_active INTEGER NOT NULL DEFAULT 1, note TEXT)"
        )
        db.execute("INSERT INTO employees (id, name, phone) VALUES ('legacy1', 'Nhân viên cũ', '0900')")

    with TestClient(app) as client:
        legacy = client.get("/api/employees").json()[0]
        assert legacy["id"] == "legacy1" and legacy["monthly_salary"] is None
        create_staff(client)
        client.put("/api/attendance/2026-10-31/NV01", json={"state": "PRESENT", "expected_revision": 0})
        changed = client.put("/api/employees/NV01", json={"name": "Minh An", "monthly_salary": 12_000_000}).json()
        assert changed["monthly_salary"] == 9_000_000
        assert changed["upcoming_month"] == "2026-11-01"
        assert changed["upcoming_salary"] == 12_000_000

        clock[0] = datetime(2026, 11, 1, 17)
        client.put("/api/attendance/2026-11-01/NV01", json={"state": "PRESENT", "expected_revision": 0})
        assert client.get("/api/payroll?month=2026-10").json()["total_amount"] == 300_000
        assert client.get("/api/payroll?month=2026-11").json()["total_amount"] == 400_000
        assert client.post("/api/employees/NV01/stop").is_success

        clock[0] = datetime(2026, 11, 2, 8)
        assert {row["employee_id"] for row in client.get("/api/pos/attendance").json()["rows"]} == {"legacy1"}
        assert client.get("/api/payroll?month=2026-11").json()["total_amount"] == 400_000
        with sqlite3.connect(tmp_path / "oc11.db") as db:
            assert db.execute("SELECT phone FROM employees WHERE id = 'legacy1'").fetchone() == ("0900",)


def pos_day_entry(employee_id, clock_in=None, clock_out=None, revision=0):
    return {
        "employee_id": employee_id,
        "expected_revision": revision,
        "clock_in": clock_in,
        "clock_out": clock_out,
    }


def test_pos_saves_entire_day_once_and_calculates_each_persons_hours(clock):
    with TestClient(app) as client:
        for code in ("NV01", "NV02", "NV03"):
            create_staff(client, code=code)
        assert client.put("/api/attendance/settings", json={"shift_start": "09:30"}).is_success
        day = client.get("/api/pos/attendance/day").json()
        assert day["work_date"] == "2026-10-31"
        assert all(row["editable"] and row["shift_start"] == "09:30" for row in day["rows"])

        payload = {
            "work_date": day["work_date"],
            "shift_start": day["shift_start"],
            "entries": [
                pos_day_entry("NV01", "2026-10-31T10:30", "2026-10-31T17:30"),
                pos_day_entry("NV02", "2026-10-31T09:30", "2026-10-31T17:30"),
                pos_day_entry("NV03"),
            ],
        }
        saved = client.put("/api/pos/attendance/day", json=payload)
        assert saved.is_success, saved.text
        rows = {row["employee_id"]: row for row in saved.json()["rows"]}
        assert rows["NV01"]["state"] == "PRESENT" and rows["NV01"]["paid_minutes"] == 420
        assert rows["NV02"]["state"] == "PRESENT" and rows["NV02"]["paid_minutes"] == 480
        assert rows["NV03"]["state"] == "ABSENT" and rows["NV03"]["paid_minutes"] == 0
        assert all(row["source"] == "POS" and row["revision"] == 1 for row in rows.values())
        assert client.put("/api/pos/attendance/day", json=payload).json() == saved.json()
        assert client.get("/api/payroll?month=2026-10").json()["total_amount"] == 562_500


def test_pos_batch_is_atomic_and_preserves_web_edits(clock):
    with TestClient(app) as client:
        create_staff(client, code="NV01")
        create_staff(client, code="NV02")
        payload = {
            "work_date": "2026-10-31",
            "shift_start": "08:00",
            "entries": [
                pos_day_entry("NV01"),
                pos_day_entry("NV02", "2026-10-31T09:00", "2026-10-31T08:00"),
            ],
        }
        assert client.put("/api/pos/attendance/day", json=payload).status_code == 422
        assert all(row["revision"] == 0 for row in client.get("/api/pos/attendance/day").json()["rows"])
        web = client.put("/api/attendance/2026-10-31/NV02", json={
            "state": "PRESENT", "expected_revision": 0,
        })
        assert web.is_success
        assert client.put("/api/pos/attendance/day", json=payload).status_code == 409

        payload["entries"] = payload["entries"][:1]
        saved = client.put("/api/pos/attendance/day", json=payload).json()
        rows = {row["employee_id"]: row for row in saved["rows"]}
        assert rows["NV01"]["state"] == "ABSENT"
        assert not rows["NV02"]["editable"]
        assert rows["NV02"]["source"] == "WEB" and rows["NV02"]["paid_minutes"] == 480


def test_payroll_counts_unrecorded_days_as_full_from_2027(clock):
    clock[0] = datetime(2027, 1, 3, 9, 0)
    with TestClient(app) as client:
        create_staff(client)  # joined 2026-10-01
        # The POS day screen starts ticked, so saving it cannot record everyone as absent.
        assert client.get("/api/pos/attendance/day").json()["default_present"] is True
        old = client.get("/api/payroll?month=2026-12").json()["rows"][0]
        assert old["total_minutes"] == 0

        saved = client.put("/api/attendance/2027-01-02", json={"entries": [
            {"employee_id": "NV01", "state": "ABSENT", "expected_revision": 0},
        ]})
        assert saved.is_success, saved.text
        row = client.get("/api/payroll?month=2027-01").json()["rows"][0]
        assert [day["work_date"] for day in row["days"]] == ["2027-01-01", "2027-01-02", "2027-01-03"]
        assert (row["total_minutes"], row["amount"]) == (960, 600_000)

        # Back to UNRECORDED means a normal full day again.
        client.put("/api/attendance/2027-01-02", json={"entries": [
            {"employee_id": "NV01", "state": "UNRECORDED", "expected_revision": 1},
        ]})
        assert client.get("/api/payroll?month=2027-01").json()["total_amount"] == 900_000


def test_attendance_day_batch_is_atomic(clock):
    with TestClient(app) as client:
        create_staff(client, code="NV01")
        create_staff(client, code="NV02")
        response = client.put("/api/attendance/2026-10-30", json={"entries": [
            {"employee_id": "NV01", "state": "ABSENT", "expected_revision": 0},
            {"employee_id": "NV02", "state": "ABSENT", "expected_revision": 5},
        ]})
        assert response.status_code == 409
        rows = client.get("/api/attendance?work_date=2026-10-30").json()["rows"]
        assert [row["state"] for row in rows] == ["UNRECORDED", "UNRECORDED"]


def test_salary_advance_leaves_the_fund_and_reduces_remaining_pay(clock):
    with TestClient(app) as client:
        create_staff(client)
        client.put("/api/attendance/2026-10-30/NV01", json={"state": "PRESENT", "expected_revision": 0})
        fund = client.post("/api/fund-accounts", json={"name": "Két quầy", "type": "CASH"}).json()
        voucher = {
            "account_type": "CASH", "fund_account_id": fund["id"], "direction": "IN",
            "transaction_type": "OPENING_BALANCE", "amount": 1_000_000,
            "transaction_time": "2026-10-01T08:00",
        }
        assert client.post("/api/fund-transactions", json=voucher).status_code == 201
        advance = {**voucher, "direction": "OUT", "transaction_type": "NORMAL", "amount": 200_000,
                   "transaction_time": "2026-10-30T10:00", "employee_id": "NV01"}
        created = client.post("/api/fund-transactions", json=advance)
        assert created.status_code == 201, created.text
        # Too much for the fund: nothing is recorded.
        assert client.post("/api/fund-transactions", json={**advance, "amount": 5_000_000}).status_code == 409
        assert client.post("/api/fund-transactions", json={**advance, "employee_id": "NOPE"}).status_code == 404

        row = client.get("/api/payroll?month=2026-10").json()["rows"][0]
        assert (row["amount"], row["advance_total"], row["remaining"]) == (300_000, 200_000, 100_000)
        assert row["advances"][0]["fund_name"] == "Két quầy"
        balance = lambda: client.get("/api/fund-accounts").json()[0]["current_balance"]
        assert balance() == 800_000

        # Cancelling uses the normal voucher delete and puts the money back.
        assert client.delete(f"/api/fund-transactions/{created.json()['created_ids'][0]}").is_success
        assert client.get("/api/payroll?month=2026-10").json()["rows"][0]["advance_total"] == 0
        assert balance() == 1_000_000


def test_pos_day_state_sync_salary_preview_and_today_advances(clock):
    clock[0] = datetime(2027, 1, 2, 10, 0)
    with TestClient(app) as client:
        create_staff(client, code="NV01", salary=9_000_000)
        create_staff(client, code="NV02", salary=6_000_000)
        # Web edits NV02 -> locked on POS, while NV01 stays editable.
        assert client.put("/api/attendance/2027-01-02/NV02", json={
            "state": "ABSENT", "expected_revision": 0,
        }).is_success

        day = client.get("/api/pos/attendance/day").json()
        assert day["default_from"] == "2027-01-01"
        assert day["default_present"] is True
        by_id = {row["employee_id"]: row for row in day["rows"]}
        assert by_id["NV01"]["monthly_salary"] == 9_000_000
        assert by_id["NV01"]["editable"] is True
        assert by_id["NV02"]["monthly_salary"] == 6_000_000
        assert by_id["NV02"]["editable"] is False
        assert by_id["NV02"]["source"] == "WEB"

        # Save NV01 late 30m via explicit Web-compatible state.
        saved = client.put("/api/pos/attendance/day", json={
            "work_date": day["work_date"],
            "shift_start": day["shift_start"],
            "entries": [{
                "employee_id": "NV01",
                "expected_revision": 0,
                "state": "PRESENT",
                "clock_in": "2027-01-02T08:30",
                "clock_out": "2027-01-02T16:00",
            }],
        })
        assert saved.is_success, saved.text
        nv01 = {row["employee_id"]: row for row in saved.json()["rows"]}["NV01"]
        assert nv01["state"] == "PRESENT" and nv01["paid_minutes"] == 450 and nv01["source"] == "POS"

        # Reset NV01 back to full shift (UNRECORDED matches Web PR #187).
        reset = client.put("/api/pos/attendance/day", json={
            "work_date": day["work_date"],
            "shift_start": day["shift_start"],
            "entries": [{
                "employee_id": "NV01",
                "expected_revision": nv01["revision"],
                "state": "UNRECORDED",
                "clock_in": None,
                "clock_out": None,
            }],
        })
        assert reset.is_success, reset.text
        nv01_reset = {row["employee_id"]: row for row in reset.json()["rows"]}["NV01"]
        assert nv01_reset["state"] == "UNRECORDED" and nv01_reset["clock_in"] is None
        assert client.get("/api/payroll?month=2027-01").json()["rows"][0]["total_minutes"] == 960

        # Today-only salary advances via POS endpoints.
        fund = client.post("/api/fund-accounts", json={"name": "Két quầy", "type": "CASH"}).json()
        assert client.post("/api/fund-transactions", json={
            "account_type": "CASH", "fund_account_id": fund["id"], "direction": "IN",
            "transaction_type": "OPENING_BALANCE", "amount": 2_000_000,
            "transaction_time": "2027-01-01T08:00",
        }).status_code == 201
        # Yesterday's advance must NOT appear in today's POS list and must NOT be voidable from POS.
        yesterday_adv = client.post("/api/fund-transactions", json={
            "account_type": "CASH", "fund_account_id": fund["id"], "direction": "OUT",
            "transaction_type": "NORMAL", "amount": 300_000,
            "transaction_time": "2027-01-01T11:00", "employee_id": "NV01",
        }).json()["created_ids"][0]
        # Normal non-advance expense must NOT be voidable from POS either.
        cat = client.post("/api/fund-transaction-categories", json={"name": "Điện nước", "direction": "OUT"}).json()
        expense_id = client.post("/api/fund-transactions", json={
            "account_type": "CASH", "fund_account_id": fund["id"], "direction": "OUT",
            "transaction_type": "NORMAL", "category_id": cat["id"], "amount": 100_000,
            "transaction_time": "2027-01-02T09:00",
        }).json()["created_ids"][0]

        today_adv = client.post("/api/pos/salary-advances", json={
            "client_sync_id": "11111111-1111-4111-8111-111111111111",
            "employee_id": "NV01",
            "fund_account_id": fund["id"],
            "amount": 500_000,
            "note": "Ứng giữa ca",
        })
        assert today_adv.status_code == 201, today_adv.text
        adv_id = today_adv.json()["created_ids"][0]
        # Idempotent replay
        replay = client.post("/api/pos/salary-advances", json={
            "client_sync_id": "11111111-1111-4111-8111-111111111111",
            "employee_id": "NV01",
            "fund_account_id": fund["id"],
            "amount": 500_000,
            "note": "Ứng giữa ca",
        })
        assert replay.status_code == 201 and replay.json()["replayed"] is True

        listing = client.get("/api/pos/salary-advances/today").json()
        assert listing["work_date"] == "2027-01-02"
        assert listing["total_amount"] == 500_000
        assert [item["id"] for item in listing["advances"]] == [adv_id]
        assert listing["accounts"][0]["current_balance"] == 1_100_000
        assert all("monthly_salary" not in emp for emp in listing["employees"])

        assert client.delete(f"/api/pos/salary-advances/{yesterday_adv}").status_code == 403
        assert client.delete(f"/api/pos/salary-advances/{expense_id}").status_code == 403
        assert client.delete(f"/api/pos/salary-advances/{adv_id}").is_success
        assert client.get("/api/pos/salary-advances/today").json()["advances"] == []
        assert client.get("/api/fund-accounts").json()[0]["current_balance"] == 1_600_000
