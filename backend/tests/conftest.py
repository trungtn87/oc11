from functools import partial

import pytest
from fastapi.testclient import TestClient


@pytest.fixture(autouse=True)
def isolate_data(tmp_path, monkeypatch):
    data = tmp_path / "data"
    monkeypatch.setenv("OC11_DATA_DIR", str(data))
    monkeypatch.setenv("OC11_DB_PATH", str(data / "oc11.db"))
    monkeypatch.delenv("OC11_ANDROID_SYNC", raising=False)
    monkeypatch.delenv("OC11_ALLOWED_HOSTS", raising=False)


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
    if request.path.stem == "test_auth":
        return
    # Existing business tests operate as a signed-in manager. Exercise real
    # sessions separately, without bypassing source, role or loopback checks.
    from backend.app.auth import session_user
    from backend.app.main import app
    monkeypatch.setitem(app.dependency_overrides, session_user,
                        lambda: {"id": 1, "name": "Quản lý", "role": "MANAGER"})

    # Use the normal OC11 client for business tests. Tests that distinguish
    # phones, remote browsers or untrusted requests construct their own clients.
    if request.path.stem in {"test_android_sync", "test_core_hardening", "test_einvoice", "test_tax_ledger"}:
        return
    if getattr(request.module, "TestClient", None) is TestClient:
        monkeypatch.setattr(request.module, "TestClient", cashier_client)
