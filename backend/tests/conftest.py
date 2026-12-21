from functools import partial

import pytest
from fastapi.testclient import TestClient


@pytest.fixture(autouse=True)
def isolate_data(tmp_path, monkeypatch):
    data = tmp_path / "data"
    monkeypatch.setenv("OC11_DATA_DIR", str(data))
    monkeypatch.setenv("OC11_DB_PATH", str(data / "oc11.db"))
    monkeypatch.delenv("OC11_ANDROID_SYNC", raising=False)


@pytest.fixture
def cashier_client():
    return partial(
        TestClient,
        base_url="http://127.0.0.1:8000",
        client=("127.0.0.1", 50000),
        headers={"X-OC11-Local": "1"},
    )


@pytest.fixture(autouse=True)
def cashier_requests(request, monkeypatch, cashier_client):
    # Existing cashier tests use TestClient(app). Keep the raw client for
    # Android pairing and security tests that exercise untrusted requests.
    if request.path.stem in {
        "test_employees", "test_menu_kitchen_print", "test_payment_qr",
        "test_pos", "test_pos_kitchen_incremental", "test_pos_templates", "test_table_moves",
    }:
        monkeypatch.setattr(request.module, "TestClient", cashier_client)
