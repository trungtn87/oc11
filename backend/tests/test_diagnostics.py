import json
import logging
import os
from datetime import datetime, timedelta
from io import BytesIO
from unittest.mock import Mock, patch
from zipfile import ZipFile

import pytest
from fastapi import APIRouter, FastAPI, Response

import pos_launcher
from backend.app import backup, database, logging_setup, pos, request_logging, settings
from backend.app.main import app
from backend.app.version import COMMIT, VERSION

URL = "/api/backup/diagnostics"
SECRETS = ("Nguyễn Thị An", "0912345678", "token-private", "99900011122", "PAIR-473276")


@pytest.fixture
def logs():
    loggers = [logging_setup.server_log, logging_setup.pos_log, logging.getLogger("uvicorn.error")]
    levels = [logger.level for logger in loggers]
    logging_setup.configure_logging()
    yield settings.get_data_dir() / "logs"
    for logger, level in zip(loggers, levels):
        logger.setLevel(level)
        for handler in logger.handlers[:]:
            if isinstance(handler, logging_setup.DiagnosticHandler):
                logger.removeHandler(handler)
                handler.close()


def records(logs):
    return [json.loads(line) for line in (logs / "oc11.log").read_text("utf-8").splitlines()]


def test_exception_traceback_and_bundle_are_private(logs, cashier_client, monkeypatch):
    api = FastAPI()
    router = APIRouter(prefix="/api/customers")

    @router.post("/{phone}")
    def fail(phone: str):
        raise ValueError("Nguyễn Thị An " + phone + " " + " ".join(SECRETS))

    api.include_router(router)
    request_logging.install_request_logging(api)
    response = cashier_client(api, raise_server_exceptions=False).post(
        f"/api/customers/{SECRETS[1]}?token={SECRETS[2]}",
        headers={"X-Request-ID": SECRETS[4], "Authorization": "Bearer " + SECRETS[2]},
        json={"name": SECRETS[0], "account": SECRETS[3]},
    )
    assert response.status_code == 500
    identifier = response.headers["X-Request-ID"]
    assert identifier in response.json()["detail"] and identifier != SECRETS[4]
    assert "ValueError" not in response.text
    event, = records(logs)
    assert event["request_id"] == identifier and event["method"] == "POST"
    assert event["route"] == "/api/customers/{phone}" and event["status"] == 500
    assert event["duration_ms"] >= 0 and event["exception"] == "ValueError"
    assert "test_diagnostics.py" in event["Traceback"][-1]
    assert datetime.fromisoformat(event["time"]).utcoffset() == timedelta(hours=7)

    logging.getLogger("uvicorn.error").error(
        "Invalid HTTP request %s", SECRETS, extra={"event": SECRETS[4], "route": SECRETS[1]},
    )
    monkeypatch.setenv("OC11_BUILD_VERSION", "123456")
    monkeypatch.setattr(pos_launcher, "ensure_server", lambda: False)
    pos_launcher.main()
    database.init_db()
    settings.update_settings(lambda config: config.update(tax_ledger_owner_name=SECRETS[0]))
    monkeypatch.setattr(backup.worker, "_error", " ".join(SECRETS))
    (logs / "other.log").write_text(SECRETS[2])
    windows_log = (logs / "oc11.log").read_text("utf-8").replace("\n", "\r\n")
    (logs / "oc11.log.1").write_bytes(windows_log.encode())
    unrelated = {"time": "now", "level": "error", "event": "error", "message": SECRETS[0]}
    (logs / "oc11.log.2").write_text(SECRETS[3] + "\n" + json.dumps(unrelated, ensure_ascii=False) + "\n", "utf-8")
    (logs / "oc11.log.3").hardlink_to(settings.get_settings_path())
    download = cashier_client(app).get(URL)
    assert download.status_code == 200 and download.headers["content-type"] == "application/zip"
    assert download.headers["cache-control"] == "no-store"
    with ZipFile(BytesIO(download.content)) as archive:
        assert set(archive.namelist()) == {
            "diagnostics.json", "logs/oc11.log", "logs/oc11-pos.log", "logs/oc11.log.1", "logs/oc11.log.2",
        }
        info = json.loads(archive.read("diagnostics.json"))
        assert info["build_version"] == "123456"
        assert (info["version"], info["commit"]) == (VERSION, COMMIT)
        assert info["database"] == {"quick_check": "ok", "size_bytes": database.get_db_path().stat().st_size}
        assert info["backup"]["has_error"] and "folder" not in info["backup"]
        assert "pos_startup" in archive.read("logs/oc11-pos.log").decode()
        assert "pos_startup" not in archive.read("logs/oc11.log").decode()
        assert "uvicorn.error" in archive.read("logs/oc11.log").decode()
        assert identifier in archive.read("logs/oc11.log.1").decode()
        text = "".join(archive.read(name).decode() for name in archive.namelist())
    for value in SECRETS:
        assert value not in text + response.text + (logs / "oc11.log").read_text("utf-8")


def test_slow_and_5xx_only_and_request_id_on_all_responses(logs, cashier_client, monkeypatch):
    api = FastAPI()
    request_logging.install_request_logging(api)

    @api.get("/item/{status}")
    def code(status: int):
        return Response(status_code=status)

    client = cashier_client(api)
    monkeypatch.setattr(request_logging, "monotonic", Mock(side_effect=[0, 2, 0, 2.01, 0, 1, 0, 3]))
    responses = [client.get(url) for url in ("/item/200", "/item/201", "/item/503", "/token-private")]
    assert len({r.headers["X-Request-ID"] for r in responses}) == 4
    slow, error, missing = records(logs)
    assert slow["status"] == 201 and slow["duration_ms"] == 2010
    assert error["status"] == 503 and error["request_id"] == responses[2].headers["X-Request-ID"]
    assert missing["route"] == "<unmatched>" and missing["status"] == 404


def test_bundle_local_only_and_missing_db_not_created(cashier_client):
    assert cashier_client(app, client=("192.168.1.42", 50000)).get(URL).status_code == 403
    assert cashier_client(app).get(URL, headers={"X-OC11-Local": "0"}).status_code == 403
    with ZipFile(BytesIO(cashier_client(app).get(URL).content)) as archive:
        assert archive.namelist() == ["diagnostics.json"]
        assert json.loads(archive.read("diagnostics.json"))["database"]["quick_check"] == "unavailable"
    assert not database.get_db_path().exists()


def test_rolling_limit_and_disk_errors_are_nonfatal(logs, cashier_client, monkeypatch):
    logging_setup.configure_logging()
    handler, = [h for h in logging_setup.server_log.handlers if isinstance(h, logging_setup.DiagnosticHandler)]
    assert handler.maxBytes == 5 * 1024 * 1024 and handler.backupCount == 4
    handler.maxBytes = 180
    for _ in range(20):
        logging_setup.server_log.warning("test")
    assert len(list(logs.glob("oc11.log*"))) == 5
    monkeypatch.setattr(handler, "doRollover", Mock(side_effect=PermissionError()))
    logging_setup.server_log.error("disk full")
    assert handler.doRollover.called
    with patch.object(logging_setup.DiagnosticHandler, "_open", side_effect=PermissionError()):
        logging_setup.configure_logging()
        with cashier_client(app) as client:
            assert client.get("/api/health").json() == {"status": "ok"}


def test_startup_schema_print_and_backup_errors(logs, monkeypatch, cashier_client):
    with patch.dict(os.environ):
        import launcher

        monkeypatch.setenv("OC11_NO_BROWSER", "1")
        monkeypatch.setattr(launcher, "register_windows_startup", Mock())
        monkeypatch.setattr(launcher, "handle_existing_instance", Mock(return_value=False))
        run = Mock()
        monkeypatch.setattr(launcher.uvicorn, "run", run)
        launcher.main()
        assert run.call_args.kwargs["log_config"] is None and not run.call_args.kwargs["access_log"]
        startup = records(logs)[0]
        assert startup["build_version"] == launcher.build_version()
        assert (startup["version"], startup["commit"]) == (VERSION, COMMIT)
    database.init_db()
    with database.connect() as db:
        db.execute("PRAGMA user_version = 1")
    with cashier_client(app):
        assert not pos.print_text("", SECRETS[0])[0]
        monkeypatch.setattr(backup, "_copy_database", Mock(side_effect=OSError(SECRETS[2])))
        backup.BackupWorker().run_now("test")
    events = {item["event"] for item in records(logs)}
    assert {"schema_upgrade", "schema_ready", "printer_missing", "backup_failed"} <= events
    for value in SECRETS:
        assert value not in (logs / "oc11.log").read_text("utf-8")
