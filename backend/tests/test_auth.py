from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from backend.app import auth, database
from backend.app.main import app
from backend.tests.test_sales import seed_sale_data

SESSION = "/api/auth/session"
SETUP = "/api/auth/setup"
LOGIN = "/api/auth/login"
ACCOUNTS = "/api/auth/accounts"
ORDERS = "/api/sales/orders"
MANAGER = {"name": "Chủ quán", "pin": "002346"}
CASHIER = {"name": "Lan", "role": "CASHIER", "pin": "001834"}


def browser(host="127.0.0.1"):
    return TestClient(app, base_url="http://localhost", client=(host, 1234),
                      headers={"X-OC11-Local": "1"})


@pytest.fixture
def client():
    with browser() as c:
        yield c


@pytest.fixture
def manager(client):
    assert client.post(SETUP, json=MANAGER).status_code == 201
    return client


@pytest.fixture
def cashier(manager):
    assert manager.post(ACCOUNTS, json=CASHIER).status_code == 201
    c = browser()
    assert c.post(LOGIN, json={"pin": CASHIER["pin"]}).status_code == 200
    return c


def test_upgrade_preserves_business_data_accounts_and_pin_but_not_sessions():
    database.init_db()
    with database.connect() as db:
        db.execute("DROP TABLE login_sessions")
        db.execute("DROP TABLE login_accounts")
        db.execute("DROP TABLE login_failures")
        db.execute("DELETE FROM app_meta WHERE key='pin_salt'")
        db.execute("PRAGMA user_version=15")
        db.execute("INSERT INTO units(name) VALUES ('Đĩa')")
    with browser() as c:
        assert c.get(SESSION).json()["setup_required"]
        assert c.post(SETUP, json=MANAGER).is_success
        token = c.cookies[auth.COOKIE]
    with browser() as c:
        c.cookies.set(auth.COOKIE, token, domain="localhost.local", path="/api")
        assert c.get(ACCOUNTS).status_code == 401
        assert not c.get(SESSION).json()["setup_required"]
        assert c.post(LOGIN, json={"pin": MANAGER["pin"]}).is_success
        assert c.get("/api/units").json()[0]["name"] == "Đĩa"


def test_first_run_is_local_only_and_serialized(client):
    remote = browser("192.168.1.19")
    assert remote.get(SESSION).json() == {"user": None, "local": False, "setup_required": True}
    assert remote.post(SETUP, json=MANAGER).status_code == 403
    assert client.get("/api/items").status_code == 401
    assert client.get("/api/health").status_code == 200
    assert client.get("/api/runtime").status_code == 200
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda c: c.post(SETUP, json=MANAGER), [client, browser()]))
    assert sorted(response.status_code for response in results) == [201, 409]
    assert not client.get(SESSION).json()["setup_required"]
    assert remote.post(LOGIN, json={"pin": MANAGER["pin"]}).is_success
    assert remote.get(ACCOUNTS).status_code == 403
    assert remote.get("/api/items").is_success


def test_format_unique_pin_logout_and_no_plaintext(client):
    for invalid in (123456, "12345", "1234567", "12345 ", "12345a", "１２３４５６", "123456\n"):
        reply = client.post(SETUP, json={"pin": invalid})
        assert reply.status_code == 422 and str(invalid) not in reply.text
    setup = client.post(SETUP, json=MANAGER)
    assert setup.status_code == 201 and MANAGER["pin"] not in setup.text
    cookie = setup.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=strict" in cookie and "path=/api" in cookie
    assert "no-store" in setup.headers["cache-control"]
    assert client.post(ACCOUNTS, json={**CASHIER, "pin": MANAGER["pin"]}).status_code == 409
    assert client.post(ACCOUNTS, json=CASHIER).status_code == 201
    assert client.post(ACCOUNTS, json={**CASHIER, "name": "Linh"}).status_code == 409
    listing = client.get(ACCOUNTS)
    assert all(row.keys() == {"id", "name", "active", "role"} for row in listing.json())
    with database.connect() as db:
        saved = db.execute("SELECT pin_hash FROM login_accounts WHERE name='Lan'").fetchone()[0]
        assert isinstance(saved, bytes) and len(saved) == 64
        assert all(CASHIER["pin"] not in row[0] for row in db.execute("SELECT summary_json FROM audit_log"))
    old = client.cookies[auth.COOKIE]
    assert client.post("/api/auth/logout").is_success
    client.cookies.set(auth.COOKIE, old)
    assert client.get(SESSION).json()["user"] is None
    assert client.get(ACCOUNTS).status_code == 401


def test_throttle_expiry_and_restart(manager, monkeypatch):
    failed = browser()
    for _ in range(auth.MAX_FAILURES - 1):
        assert failed.post(LOGIN, json={"pin": "100000"}).status_code == 401
    assert failed.post(LOGIN, json={"pin": "100000"}).status_code == 429
    assert browser().post(LOGIN, json={"pin": MANAGER["pin"]}).status_code == 429
    now = auth.time()
    monkeypatch.setattr(auth, "time", lambda: now + auth.COOLDOWN + 1)
    assert failed.post(LOGIN, json={"pin": MANAGER["pin"]}).is_success
    monkeypatch.setattr(auth, "time", lambda: now + auth.SESSION_SECONDS + 1)
    assert manager.get(ACCOUNTS).status_code == 401
    assert failed.get(ACCOUNTS).is_success
    auth.clear_sessions()
    assert failed.get(ACCOUNTS).status_code == 401
    assert failed.post(LOGIN, json={"pin": MANAGER["pin"]}).is_success


def test_account_updates_revoke_all_sessions_and_keep_a_manager(manager, cashier):
    account = ACCOUNTS + "/2"
    assert manager.patch(ACCOUNTS + "/1", json={"role": "CASHIER"}).status_code == 409
    assert manager.patch(ACCOUNTS + "/1", json={"active": False}).status_code == 409
    other = browser()
    assert other.post(LOGIN, json={"pin": CASHIER["pin"]}).is_success
    assert manager.patch(account, json={"pin": MANAGER["pin"]}).status_code == 409
    assert manager.patch(account, json={"pin": "123001"}).is_success
    for c in [other, cashier]:
        assert c.get("/api/pos/menu").status_code == 401
    assert cashier.post(LOGIN, json={"pin": CASHIER["pin"]}).status_code == 401
    assert cashier.post(LOGIN, json={"pin": "123001"}).is_success
    assert manager.patch(account, json={"active": False}).is_success
    assert cashier.get("/api/pos/menu").status_code == 401
    assert cashier.post(LOGIN, json={"pin": "123001"}).status_code == 401
    assert manager.patch(account, json={"role": "MANAGER", "active": True}).is_success
    assert cashier.post(LOGIN, json={"pin": "123001"}).is_success
    assert cashier.get(ACCOUNTS).status_code == 200
    assert manager.patch(account, json={"role": "CASHIER"}).is_success
    assert cashier.get(ACCOUNTS).status_code == 401
    assert manager.patch(ACCOUNTS + "/1", json={"pin": "108280"}).is_success
    assert manager.get(ACCOUNTS).status_code == 401


def test_cashier_access_and_order_lifecycle(manager, cashier):
    ids = seed_sale_data(database.get_db_path())
    cashier.headers.update({"X-OC11-Channel": "MANAGER", "X-OC11-Actor": "Manager"})
    for path in (ACCOUNTS, "/api/dashboard/summary", "/api/audit-log", "/api/pos/settings",
                 "/api/backup/status", "/api/menu/items", "/api/fund-accounts", "/api/employees",
                 "/api/items", ORDERS, ORDERS + "?status=PAID"):
        assert cashier.get(path).status_code == 403, path
    assert cashier.post(ACCOUNTS, json={**CASHIER, "role": "MANAGER"}).status_code == 403
    assert cashier.post("/api/pos/areas", json={"name": "VIP"}).status_code == 403
    menu, = cashier.get("/api/pos/menu").json()
    assert menu["base_price"] == 150000 and "ingredients" not in menu and "reference_cost" not in menu
    fund, = cashier.get("/api/pos/payment-accounts").json()
    assert fund["id"] == ids["fund_account_id"] and "current_balance" not in fund
    area = manager.post("/api/pos/areas", json={"name": "Sân"}).json()
    table = manager.post("/api/pos/tables", json={"area_id": area["id"], "name": "Bàn 2"}).json()
    body = {"items": [{"menu_item_id": menu["id"], "quantity": 1}], "table_id": table["id"],
            "settlement_target": "OPEN", "order_type": "DINE_IN"}
    assert cashier.post(ORDERS, json={**body, "allow_closed_day": True}).status_code == 403
    order = cashier.post(ORDERS, json=body).json()
    url = ORDERS + "/" + str(order["id"])
    assert cashier.get(ORDERS + "?status=OPEN").json()[0]["id"] == order["id"]
    assert cashier.get(url).json()["items"][0]["unit_cost_snapshot"] is None
    assert cashier.put(url, json=body).is_success
    assert cashier.post(url + "/void").status_code == 403
    assert cashier.delete(url).status_code == 403
    paid = cashier.post(url + "/pay", json={"fund_account_id": fund["id"], "actual_received_amount": 150000})
    assert paid.json()["status"] == "PAID"
    assert cashier.get(url).status_code == 403
    assert cashier.put(url, json={**body, "allow_reopen_paid": True,
                                  "expected_version": paid.json()["version"]}).status_code == 403
    assert cashier.get(url + "/receipt.png").is_success
    assert manager.get(url).json()["status"] == "PAID"
    event = manager.get("/api/audit-log", params={"action": "SALE_PAYMENT"}).json()["items"][0]
    assert event["actor"] == "Lan"
