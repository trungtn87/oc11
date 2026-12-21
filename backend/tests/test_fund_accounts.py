import sqlite3

import pytest
from fastapi.testclient import TestClient

from backend.app.database import init_db
from backend.app.main import app


def create_account(
    client: TestClient,
    *,
    name: str,
    account_type: str,
    is_default: bool = False,
    is_active: bool = True,
):
    response = client.post(
        "/api/fund-accounts",
        json={
            "name": name,
            "type": account_type,
            "bank_name": "MB" if account_type == "BANK" else None,
            "account_number": "123" if account_type == "BANK" else None,
            "account_name": "OC11" if account_type == "BANK" else None,
            "note": None,
            "is_active": is_active,
            "is_default": is_default,
        },
    )
    return response


def test_first_active_account_becomes_default_and_can_switch(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))

    with TestClient(app) as client:
        first = create_account(
            client,
            name="Quỹ quán",
            account_type="CASH",
        )
        assert first.status_code == 201
        assert first.json()["is_default"] is True

        second = create_account(
            client,
            name="Quỹ đi chợ",
            account_type="CASH",
        )
        assert second.status_code == 201
        assert second.json()["is_default"] is False

        payload = second.json()
        payload.pop("id")
        payload.pop("current_balance")
        payload.pop("can_delete")
        payload["is_default"] = True

        updated = client.put(
            f"/api/fund-accounts/{second.json()['id']}",
            json=payload,
        )
        assert updated.status_code == 200
        assert updated.json()["is_default"] is True

        rows = client.get("/api/fund-accounts", params={"type": "CASH"})
        assert rows.status_code == 200
        values = rows.json()
        defaults = [row for row in values if row["is_default"]]
        assert len(defaults) == 1
        assert defaults[0]["id"] == second.json()["id"]


def test_cash_and_bank_have_independent_defaults(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))

    with TestClient(app) as client:
        cash = create_account(
            client,
            name="Quỹ quán",
            account_type="CASH",
        )
        bank = create_account(
            client,
            name="MB Bank quán",
            account_type="BANK",
        )

        assert cash.status_code == 201
        assert bank.status_code == 201
        assert cash.json()["is_default"] is True
        assert bank.json()["is_default"] is True


def test_default_account_cannot_be_inactive(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))

    with TestClient(app) as client:
        response = create_account(
            client,
            name="Quỹ lỗi",
            account_type="CASH",
            is_default=True,
            is_active=False,
        )
        assert response.status_code == 422


def bank_payload(**changes):
    return {
        "name": "Tài khoản nhận tiền",
        "type": "BANK",
        "bank_name": "Tên nhập trước khi chọn ngân hàng",
        "bank_bin": "970422",
        "account_number": "00123456789",
        "account_name": "OC11 TEST",
        **changes,
    }


def test_bank_bin_round_trip_and_legacy_client_edits(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "data"))
    with TestClient(app) as client:
        created = client.post("/api/fund-accounts", json=bank_payload())
        assert created.status_code == 201
        account = created.json()
        assert account["bank_bin"] == "970422"
        assert account["bank_name"] == "MBBank"
        assert account["account_number"] == "00123456789"
        assert client.get("/api/fund-accounts?type=BANK").json()[0] == account

        # A pre-QR installed client can still change the account's label.
        legacy = bank_payload(name="Đổi tên quỹ", bank_name="MBBank")
        legacy.pop("bank_bin")
        updated = client.put(f"/api/fund-accounts/{account['id']}", json=legacy)
        assert updated.status_code == 200
        assert updated.json()["bank_bin"] == "970422"

        # Changing the bank in that old client must not leave MB's routing BIN.
        legacy["bank_name"] = "ACB"
        updated = client.put(f"/api/fund-accounts/{account['id']}", json=legacy)
        assert updated.status_code == 200
        assert updated.json()["bank_bin"] is None
        assert updated.json()["bank_name"] == "ACB"

        configured = client.put(
            f"/api/fund-accounts/{account['id']}",
            json=bank_payload(bank_bin="970416"),
        )
        assert configured.status_code == 200
        assert configured.json()["bank_name"] == "ACB"
        assert configured.json()["bank_bin"] == "970416"
        assert configured.json()["current_balance"] == 0


@pytest.mark.parametrize("bank_bin", ["97042", "9704222", "abcdef", "９７０４２２", "970422\n"])
def test_reject_invalid_bank_bin(tmp_path, monkeypatch, bank_bin):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "data"))
    with TestClient(app) as client:
        response = client.post("/api/fund-accounts", json=bank_payload(bank_bin=bank_bin))
        assert response.status_code == 422
        assert client.get("/api/fund-accounts").json() == []


def test_bank_catalogue_is_offline_and_uses_unique_bin(tmp_path, monkeypatch):
    monkeypatch.setenv("OC11_DB_PATH", str(tmp_path / "oc11.db"))
    monkeypatch.setenv("OC11_DATA_DIR", str(tmp_path / "data"))
    with TestClient(app) as client:
        banks = client.get("/api/fund-accounts/banks").json()
        by_bin = {bank["bin"]: bank for bank in banks}
        assert len(by_bin) == len(banks)
        assert by_bin["970422"]["short_name"] == "MBBank"
        assert by_bin["970416"]["short_name"] == "ACB"
        # A receiving bank is not filtered by its sender app's QR support.
        assert by_bin["970406"]["short_name"] == "Vikki"
        assert by_bin["971022"]["short_name"] == "BaoKim"


def test_bank_bin_migration_keeps_existing_account_data(tmp_path, monkeypatch):
    db_path = tmp_path / "oc11.db"
    monkeypatch.setenv("OC11_DB_PATH", str(db_path))
    init_db()
    with sqlite3.connect(db_path) as connection:
        # Simulate the exact previous schema: no bank_bin field.
        connection.execute("ALTER TABLE fund_accounts DROP COLUMN bank_bin")
        connection.execute(
            """INSERT INTO fund_accounts
               (name, type, bank_name, account_number, account_name,
                current_balance, is_active, is_default)
               VALUES ('Quỹ cũ', 'BANK', 'MB', '000123456789', 'OC11', 123456, 1, 1)"""
        )

    init_db()
    init_db()  # Startup migration remains idempotent.
    with sqlite3.connect(db_path) as connection:
        saved = connection.execute(
            "SELECT bank_name, bank_bin, account_number, account_name, current_balance, is_default "
            "FROM fund_accounts WHERE name = 'Quỹ cũ'"
        ).fetchone()
        assert saved == ("MB", None, "000123456789", "OC11", 123456, 1)


@pytest.mark.parametrize("echo_default", [False, True])
def test_cross_type_name_conflict_and_default_replacement(echo_default):
    with TestClient(app) as client:
        cash = create_account(client, name="Quỹ chính", account_type="CASH").json()
        create_account(client, name="Quỹ cũ", account_type="CASH", is_active=False)
        other = create_account(client, name="Quỹ phụ", account_type="CASH").json()
        bank = create_account(client, name="MB", account_type="BANK").json()
        assert create_account(client, name=cash["name"], account_type="BANK").status_code == 409
        url = f"/api/fund-accounts/{cash['id']}"
        assert client.put(url, json={"type": "CASH", "name": " mb "}).status_code == 409

        result = client.put(url, json={**cash, "type": "BANK", "is_default": echo_default})
        assert result.status_code == 200, result.text
        assert result.json()["is_default"] is False
        accounts = client.get("/api/fund-accounts").json()
        assert {a["id"] for a in accounts if a["is_default"]} == {other["id"], bank["id"]}
