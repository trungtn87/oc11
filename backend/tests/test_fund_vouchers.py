import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest

from fastapi.testclient import TestClient

from backend.app import database, fund_transactions, settings
from backend.app.database import connect
from backend.app.main import app


def add_account(client, name, account_type, opening_amount):
    response = client.post(
        "/api/fund-accounts",
        json={"name": name, "type": account_type, "is_active": True},
    )
    assert response.status_code == 201, response.text
    account = response.json()
    opening = client.post(
        "/api/fund-transactions",
        json={
            "account_type": account_type,
            "fund_account_id": account["id"],
            "direction": "IN",
            "transaction_type": "OPENING_BALANCE",
            "transaction_time": "2026-10-01T08:00",
            "amount": opening_amount,
        },
    )
    assert opening.status_code == 201, opening.text
    return account, opening.json()["created_ids"][0]


def add_category(client, direction):
    response = client.post(
        "/api/fund-transaction-categories",
        json={"name": "Thu khác" if direction == "IN" else "Chi khác", "direction": direction},
    )
    assert response.status_code == 201, response.text
    return response.json()["id"]


def add_voucher(client, account, direction, category_id, amount, **kwargs):
    response = client.post(
        "/api/fund-transactions",
        json={
            "account_type": account["type"],
            "fund_account_id": account["id"],
            "direction": direction,
            "transaction_type": "NORMAL",
            "transaction_time": "2026-10-12T09:00",
            "category_id": category_id,
            "amount": amount,
            "description": "Phiếu tự nhập",
            **kwargs,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["created_ids"][0]


def balance(client, account_type, account_id):
    response = client.get(f"/api/fund-accounts?type={account_type}")
    assert response.status_code == 200
    return next(row["current_balance"] for row in response.json() if row["id"] == account_id)


def test_manual_voucher_update_move_account_and_void(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))

    with TestClient(app) as client:
        cash, _ = add_account(client, "Quỹ quán", "CASH", 1_000_000)
        bank, _ = add_account(client, "BIDV", "BANK", 500_000)
        category_id = add_category(client, "OUT")
        voucher_id = add_voucher(client, cash, "OUT", category_id, 100_000)
        assert balance(client, "CASH", cash["id"]) == 900_000

        payload = {
            "fund_account_id": cash["id"],
            "transaction_time": "2026-10-10T07:15",
            "category_id": category_id,
            "amount": 200_000,
            "description": "Đã chỉnh",
            "note": "Sửa nhầm tiền",
        }
        response = client.put(f"/api/fund-transactions/{voucher_id}", json=payload)
        assert response.status_code == 200, response.text
        assert balance(client, "CASH", cash["id"]) == 800_000

        payload["fund_account_id"] = bank["id"]
        moved = client.put(f"/api/fund-transactions/{voucher_id}", json=payload)
        assert moved.status_code == 200, moved.text
        assert balance(client, "CASH", cash["id"]) == 1_000_000
        assert balance(client, "BANK", bank["id"]) == 300_000

        ledger = client.get("/api/fund-transactions", params={"account_type": "BANK"})
        record = next(row for row in ledger.json()["items"] if row["id"] == voucher_id)
        assert record["amount"] == 200_000
        assert record["description"] == "Đã chỉnh"
        assert record["transaction_time"] == "2026-10-10T07:15"

        deleted = client.delete(f"/api/fund-transactions/{voucher_id}")
        assert deleted.status_code == 200
        assert balance(client, "BANK", bank["id"]) == 500_000
        assert not any(
            row["id"] == voucher_id
            for row in client.get("/api/fund-transactions", params={"account_type": "BANK"}).json()["items"]
        )
        assert client.delete(f"/api/fund-transactions/{voucher_id}").status_code == 409

    with sqlite3.connect(db_path) as connection:
        assert connection.execute(
            "SELECT is_void FROM fund_transactions WHERE id = ?", (voucher_id,)
        ).fetchone()[0] == 1


def test_linked_and_special_transactions_reject_mutations(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))

    with TestClient(app) as client:
        cash, opening_id = add_account(client, "Quỹ thu", "CASH", 1_000_000)
        other, _ = add_account(client, "Quỹ chi", "CASH", 100_000)
        category_id = add_category(client, "IN")
        linked_id = add_voucher(client, cash, "IN", category_id, 50_000)
        with connect() as db:
            db.execute(
                "UPDATE fund_transactions SET source_type='SALE', source_id='999' WHERE id=?",
                (linked_id,),
            )
        transfer = client.post(
            "/api/fund-transactions",
            json={
                "account_type": "CASH",
                "fund_account_id": cash["id"],
                "direction": "OUT",
                "transaction_type": "TRANSFER",
                "transaction_time": "2026-10-12T10:00",
                "related_fund_account_id": other["id"],
                "amount": 25_000,
            },
        )
        assert transfer.status_code == 201, transfer.text
        transfer_id = transfer.json()["created_ids"][0]

        edit = {
            "fund_account_id": cash["id"],
            "transaction_time": "2026-10-12T11:00",
            "category_id": category_id,
            "amount": 100_000,
        }
        for transaction_id in (opening_id, linked_id, transfer_id):
            assert client.put(
                f"/api/fund-transactions/{transaction_id}", json=edit
            ).status_code == 409
            assert client.delete(f"/api/fund-transactions/{transaction_id}").status_code == 409

        manual_id = add_voucher(client, cash, "IN", category_id, 10_000)
        # Reject a deletion that would create a negative current balance.
        cash_2, _ = add_account(client, "Quỹ ít tiền", "CASH", 10_000)
        cash_2_voucher = add_voucher(client, cash_2, "IN", category_id, 30_000)
        out_cat = add_category(client, "OUT")
        add_voucher(client, cash_2, "OUT", out_cat, 35_000)
        assert client.delete(f"/api/fund-transactions/{cash_2_voucher}").status_code == 409
        assert client.put(f"/api/fund-transactions/{manual_id}", json={
            **edit, "amount": 0,
        }).status_code == 422


@pytest.mark.parametrize("account_type", ["CASH", "BANK"])
@pytest.mark.parametrize("direction", ["IN", "OUT"])
def test_edit_balance_matches_ledger_and_retry(tmp_path, monkeypatch, account_type, direction):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    with TestClient(app) as client:
        account, _ = add_account(client, "Quỹ thử", account_type, 1_000_000)
        category = add_category(client, direction)
        voucher_id = add_voucher(client, account, direction, category, 100_000)
        payload = {
            "fund_account_id": account["id"],
            "transaction_time": "2026-10-12T09:00",
            "category_id": category,
            "amount": 250_000,
        }
        expected = 1_250_000 if direction == "IN" else 750_000
        for _ in range(2):
            response = client.put(f"/api/fund-transactions/{voucher_id}", json=payload)
            assert response.status_code == 200, response.text
            ledger = client.get("/api/fund-transactions", params={
                "account_type": account_type, "fund_account_id": account["id"],
            }).json()
            assert ledger["closing_balance"] == expected
            assert ledger["items"][-1]["running_balance"] == expected
            assert balance(client, account_type, account["id"]) == expected
            assert ledger["items"][-1]["can_edit"] is True
            assert ledger["items"][0]["can_edit"] is False


def test_rejected_move_rolls_back_both_balances(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    with TestClient(app) as client:
        cash, _ = add_account(client, "Tiền mặt", "CASH", 1_000_000)
        bank, _ = add_account(client, "Ngân hàng", "BANK", 50_000)
        category = add_category(client, "OUT")
        voucher_id = add_voucher(client, cash, "OUT", category, 100_000)
        response = client.put(f"/api/fund-transactions/{voucher_id}", json={
            "fund_account_id": bank["id"],
            "transaction_time": "2026-10-12T09:00",
            "category_id": category,
            "amount": 100_000,
        })
        assert response.status_code == 409
        assert balance(client, "CASH", cash["id"]) == 900_000
        assert balance(client, "BANK", bank["id"]) == 50_000
        ledger = client.get("/api/fund-transactions?account_type=CASH").json()
        assert ledger["closing_balance"] == 900_000
        assert ledger["items"][-1]["fund_account_id"] == cash["id"]


@pytest.fixture
def expense():
    with TestClient(app) as client:
        cash, _ = add_account(client, "Quỹ", "CASH", 100_000)
        yield client, {
            "fund_account_id": cash["id"],
            "account_type": "CASH",
            "direction": "OUT",
            "category_id": add_category(client, "OUT"),
            "amount": 80_000,
            "transaction_type": "NORMAL",
            "transaction_time": "2026-10-12T09:00",
        }


def test_concurrent_debits_only_one_can_spend_balance(expense):
    client, payload = expense
    start = Barrier(2, timeout=10)

    def spend():
        start.wait()
        return client.post("/api/fund-transactions", json=payload).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        requests = [pool.submit(spend) for _ in range(2)]
        assert sorted(r.result() for r in requests) == [201, 409]
    assert balance(client, "CASH", payload["fund_account_id"]) == 20_000
    ledger = client.get("/api/fund-transactions?account_type=CASH").json()
    assert [r["running_balance"] for r in ledger["items"]] == [100_000, 20_000]
    assert [r["reference_code"] for r in ledger["items"] if r["direction"] == "OUT"] == [
        "PC-20261012-001"
    ]


def test_debit_rechecks_balance_at_write_and_rolls_back(expense):
    client, payload = expense
    # Simulate a balance change between the initial check and the actual debit.
    with connect() as db:
        db.execute("""
            CREATE TRIGGER reduce_balance AFTER INSERT ON fund_transactions
            WHEN NEW.direction = 'OUT'
            BEGIN
                UPDATE fund_accounts SET current_balance = 0 WHERE id = NEW.fund_account_id;
            END
        """)
    assert client.post("/api/fund-transactions", json=payload).status_code == 409
    assert balance(client, "CASH", payload["fund_account_id"]) == 100_000
    with connect() as db:
        assert db.execute("SELECT COUNT(*) FROM fund_transactions WHERE direction='OUT'").fetchone()[0] == 0


def test_concurrent_references_after_gap(expense):
    client, payload = expense
    url = "/api/fund-transactions"
    payload["amount"] = 10_000
    first = client.post(url, json=payload).json()["created_ids"][0]
    with connect() as db:
        db.execute("UPDATE fund_transactions SET reference_code='PC-20261012-002' WHERE id=?", (first,))
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(lambda _: client.post(url, json=payload), range(2)))
    assert sorted(r.json()["reference_codes"][0] for r in responses) == [
        "PC-20261012-003", "PC-20261012-004"
    ]


def test_reject_forged_sources_and_oversized_money(expense):
    client, payload = expense
    url = "/api/fund-transactions"
    for invalid in [
        {"source_type": "SALE"},
        {"source_type": "OTHER"},
        {"source_id": "1"},
        {"transaction_type": "BALANCE_ADJUSTMENT", "actual_balance": 1, "source_id": "1"},
        {"transaction_type": "BALANCE_ADJUSTMENT", "actual_balance": 2**63, "direction": "IN"},
        {"amount": 2**63},
    ]:
        assert client.post(url, json={**payload, **invalid}).status_code == 422
    voucher = client.post(url, json=payload).json()["created_ids"][0]
    assert client.put(f"{url}/{voucher}", json={**payload, "amount": 2**63}).status_code == 422
    assert balance(client, "CASH", payload["fund_account_id"]) == 20_000


VOUCHERS = "/api/fund-transactions"


@pytest.mark.parametrize("direction", ["IN", "OUT"])
def test_simultaneous_transfer_retries_share_both_vouchers_and_one_audit(expense, direction, monkeypatch):
    client, payload = expense
    bank, _ = add_account(client, "Ngân hàng", "BANK", 100_000)
    cash_id = payload["fund_account_id"]
    transfer = {**payload, "client_sync_id": str(uuid4()), "direction": direction,
                "transaction_type": "TRANSFER", "related_fund_account_id": bank["id"], "amount": 30_000}
    backups = []
    monkeypatch.setattr(fund_transactions, "request_backup", lambda reason: backups.append(reason))
    start = Barrier(2, timeout=10)

    def send():
        start.wait()
        return client.post(VOUCHERS, json=transfer)

    with ThreadPoolExecutor(max_workers=2) as pool:
        attempts = [pool.submit(send) for _ in range(2)]
        responses = [task.result() for task in attempts]
    assert all(response.status_code == 201 for response in responses)
    first, replay = sorted((r.json() for r in responses), key=lambda r: r.get("replayed", False))
    assert replay == {**first, "replayed": True}
    assert len(first["created_ids"]) == len(first["reference_codes"]) == 2
    cash_balance = 70_000 if direction == "OUT" else 130_000
    assert balance(client, "CASH", cash_id) == cash_balance
    assert balance(client, "BANK", bank["id"]) == 200_000 - cash_balance
    with connect() as db:
        linked = db.execute(
            "SELECT id, group_id FROM fund_transactions WHERE transaction_type='TRANSFER' ORDER BY id"
        ).fetchall()
        assert [row["id"] for row in linked] == first["created_ids"]
        assert linked[0]["group_id"] == linked[1]["group_id"]
        assert db.execute("SELECT COUNT(*) FROM audit_log WHERE action='VOUCHER_CREATE'").fetchone()[0] == 3
    assert backups == ["fund-transaction-created"]


@pytest.mark.parametrize("direction", ["IN", "OUT"])
def test_voucher_retry_conflict_new_intent_and_void(expense, direction):
    client, payload = expense
    if direction == "IN":
        payload.update(direction=direction, category_id=add_category(client, direction))
    payload.update(client_sync_id=str(uuid4()), amount=20_000)
    first = client.post(VOUCHERS, json=payload).json()
    for change in [{"amount": 30_000}, {"description": "Khác"}, {"transaction_time": "2026-10-13T11:00"}]:
        conflict = client.post(VOUCHERS, json={**payload, **change})
        assert conflict.status_code == 409
        assert first["reference_codes"][0] in conflict.text
    assert client.post(VOUCHERS, json=payload).json() == {**first, "replayed": True}
    second = client.post(VOUCHERS, json={**payload, "client_sync_id": str(uuid4())}).json()
    assert second["created_ids"] != first["created_ids"]
    assert balance(client, "CASH", payload["fund_account_id"]) == (140_000 if direction == "IN" else 60_000)
    assert client.delete(f"{VOUCHERS}/{first['created_ids'][0]}").status_code == 200
    # A late replay must not recreate a voucher voided after its first save.
    assert client.post(VOUCHERS, json=payload).json() == {**first, "replayed": True}
    assert balance(client, "CASH", payload["fund_account_id"]) == (120_000 if direction == "IN" else 80_000)


def test_retry_after_failed_validation_and_rollback_uses_same_id(expense):
    client, payload = expense
    payload["client_sync_id"] = str(uuid4())
    assert client.post(VOUCHERS, json={**payload, "amount": 150_000}).status_code == 409
    with connect() as db:
        db.execute("""CREATE TRIGGER reject_voucher AFTER INSERT ON fund_transaction_requests
                      BEGIN SELECT RAISE(ABORT, 'test rollback'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="test rollback"):
        client.post(VOUCHERS, json=payload)
    with connect() as db:
        db.execute("DROP TRIGGER reject_voucher")
        assert db.execute("SELECT COUNT(*) FROM fund_transaction_requests").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM fund_transactions").fetchone()[0] == 1
        assert db.execute("SELECT COUNT(*) FROM audit_log WHERE action='VOUCHER_CREATE'").fetchone()[0] == 1
    assert balance(client, "CASH", payload["fund_account_id"]) == 100_000
    assert client.post(VOUCHERS, json=payload).status_code == 201
    assert balance(client, "CASH", payload["fund_account_id"]) == 20_000


def test_opening_and_adjustment_retries_do_not_reset_later_balance(expense):
    client, payload = expense
    account_id = client.post("/api/fund-accounts", json={"name": "Quỹ phụ", "type": "CASH"}).json()["id"]
    opening = {**payload, "fund_account_id": account_id, "transaction_type": "OPENING_BALANCE",
               "direction": "IN", "client_sync_id": str(uuid4())}
    adjustment = {**opening, "transaction_type": "BALANCE_ADJUSTMENT", "expected_balance": 80_000,
                  "actual_balance": 90_000,
                  "amount": None, "client_sync_id": str(uuid4())}
    saved = [client.post(VOUCHERS, json=row).json() for row in (opening, adjustment)]
    assert client.post(VOUCHERS, json={**payload, "fund_account_id": account_id}).status_code == 201
    for row, original in zip((opening, adjustment), saved):
        assert client.post(VOUCHERS, json=row).json() == {**original, "replayed": True}
    assert balance(client, "CASH", account_id) == 10_000


def adjustment_for(account, expected, actual):
    return {
        "client_sync_id": str(uuid4()), "account_type": account["type"], "fund_account_id": account["id"],
        "transaction_type": "BALANCE_ADJUSTMENT", "transaction_time": "2026-10-12T09:00",
        "direction": "OUT" if expected > actual else "IN",
        "expected_balance": expected, "actual_balance": actual,
    }


@pytest.mark.parametrize("account_type, change, actual", [
    ("CASH", "IN", 90_000),   # Expense would silently jump from 10,000 to 40,000.
    ("BANK", "OUT", 110_000),  # Income would silently jump from 10,000 to 40,000.
    ("CASH", "IN", 130_000),   # The new balance matches the old count.
    ("BANK", "OUT", 90_000),   # The direction has flipped.
])
def test_adjustment_requires_recount_after_intervening_payment(expense, account_type, change, actual, monkeypatch):
    client, data = expense
    account, _ = add_account(client, "Quỹ kiểm kê", account_type, 100_000)
    payload = adjustment_for(account, 100_000, actual)
    category_id = add_category(client, "IN") if change == "IN" else data["category_id"]
    add_voucher(client, account, change, category_id, 30_000)
    current = 130_000 if change == "IN" else 70_000
    backups = []
    monkeypatch.setattr(fund_transactions, "request_backup", lambda reason: backups.append(reason))
    conflict = client.post(VOUCHERS, json=payload)
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["code"] == "FUND_BALANCE_CHANGED"
    assert conflict.json()["detail"]["current_balance"] == current
    assert balance(client, account_type, account["id"]) == current
    assert backups == []
    with connect() as db:
        assert db.execute("SELECT COUNT(*) FROM fund_transaction_requests").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM fund_transactions").fetchone()[0] == 3
        assert db.execute("SELECT COUNT(*) FROM audit_log WHERE action='VOUCHER_CREATE'").fetchone()[0] == 3
    recount = current + (actual - 100_000)
    revised = {**payload, "expected_balance": current, "actual_balance": recount}
    saved = client.post(VOUCHERS, json=revised)
    assert saved.status_code == 201
    assert client.post(VOUCHERS, json=revised).json() == {**saved.json(), "replayed": True}
    assert balance(client, account_type, account["id"]) == recount
    assert backups == ["fund-transaction-created"]


def test_two_counts_of_one_fund_cannot_overwrite_each_other(expense):
    client, data = expense
    cash = {"id": data["fund_account_id"], "type": "CASH"}
    start = Barrier(2, timeout=10)

    def submit(actual):
        payload = adjustment_for(cash, 100_000, actual)
        start.wait()
        return client.post(VOUCHERS, json=payload).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        statuses = list(pool.map(submit, (80_000, 90_000)))
    assert sorted(statuses) == [201, 409]
    assert balance(client, "CASH", cash["id"]) == (80_000 if statuses[0] == 201 else 90_000)


def test_zero_balance_is_checked_and_stale_override_rolls_back(expense):
    client, data = expense
    bank = client.post("/api/fund-accounts", json={"name": "BIDV", "type": "BANK"}).json()
    count = adjustment_for(bank, 0, 10_000)
    assert client.post(VOUCHERS, json=data).status_code == 201  # Another fund is independent.
    assert client.post(VOUCHERS, json=count).status_code == 201
    with connect() as db:
        db.execute("""INSERT INTO daily_reconciliations(business_day, recorded_at, snapshot, counts, note)
                      VALUES ('2026-10-12', CURRENT_TIMESTAMP, '{}', '{}', '')""")
    stale = {**adjustment_for(bank, 0, 50_000), "allow_closed_day": True, "closed_day_reason": "Kiểm lại"}
    response = client.post(VOUCHERS, json=stale)
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "FUND_BALANCE_CHANGED"
    with connect() as db:
        assert db.execute("SELECT COUNT(*) FROM closed_day_overrides").fetchone()[0] == 0
    assert balance(client, "BANK", bank["id"]) == 10_000


@pytest.mark.parametrize("expected", [-1, 2**63, True, 12.5])
def test_reject_invalid_count_baseline(expense, expected):
    client, data = expense
    cash = {"id": data["fund_account_id"], "type": "CASH"}
    payload = adjustment_for(cash, 100_000, 90_000)
    assert client.post(VOUCHERS, json={**payload, "expected_balance": expected}).status_code == 422
    assert balance(client, "CASH", cash["id"]) == 100_000


def test_v12_upgrade_preserves_vouchers_and_retries_after_restart(tmp_path):
    folder = tmp_path / "backup"
    settings.update_settings(lambda data: data.update(backup_folder=str(folder)))
    database.init_db()
    with connect() as db:
        db.execute("DROP TABLE fund_transaction_requests")
        db.execute("PRAGMA user_version=12")
        db.execute("INSERT INTO fund_accounts(name, type, current_balance) VALUES ('Quỹ cũ','CASH',100000)")
        db.execute("""INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,
                      direction,amount,reference_code) VALUES(1,'2026-10-01','OPENING_BALANCE','IN',100000,'OLD')""")
    payload = dict(client_sync_id=str(uuid4()), account_type="CASH", fund_account_id=1,
                   transaction_type="BALANCE_ADJUSTMENT", direction="OUT",
                   transaction_time="2026-10-12T09:00", actual_balance=90_000)
    with TestClient(app) as client:
        first = client.post(VOUCHERS, json=payload).json()
        assert first["created_ids"] == [2]
        with connect() as db:
            # A retry sent by the previous Web build must still match its stored hash from #116.
            stored = db.execute("SELECT payload_hash FROM fund_transaction_requests").fetchone()
            assert stored["payload_hash"] == "bb8a30d6073a9fe47734c30324a6ceca93e9662c0af2696c3777071abed202c1"
    with TestClient(app) as client:
        assert client.post(VOUCHERS, json=payload).json() == {**first, "replayed": True}
        assert balance(client, "CASH", 1) == 90_000
        assert client.get(VOUCHERS + "?account_type=CASH").json()["items"][0]["reference_code"] == "OLD"
    snapshot, = folder.glob(f"oc11_before-upgrade_v12-v{database.SCHEMA_VERSION}_*.db")
    with sqlite3.connect(snapshot) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 12
        assert db.execute("SELECT reference_code FROM fund_transactions").fetchall() == [("OLD",)]
