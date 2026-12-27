"""Portable diagnostics. Keep dependencies here suitable for OC11-POS.exe."""
import json
import logging
import os
import traceback
from contextvars import ContextVar
from datetime import datetime
from logging.handlers import RotatingFileHandler
from pathlib import Path

from .business_time import VIETNAM
from .settings import get_data_dir

SERVER_LOG = "oc11.log"
POS_LOG = "oc11-pos.log"
EVENT_FIELDS = ("method", "route", "status", "duration_ms", "version", "commit", "build_version", "schema_from", "schema_to")
MAX_BYTES = 5 * 1024 * 1024
BACKUPS = 4  # Five files including the active one.
request_id = ContextVar("request_id", default=None)
server_log = logging.getLogger("backend.app")
pos_log = logging.getLogger("oc11.pos")


def build_version() -> str:
    return os.getenv("OC11_BUILD_VERSION") or "dev"


class DiagnosticFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        # Never interpolate messages, arguments or exception text. Even Uvicorn
        # can pass preformatted exceptions or raw HTTP data in the message.
        data = {
            "time": datetime.fromtimestamp(record.created, VIETNAM).isoformat(timespec="milliseconds"),
            "level": record.levelname,
            "event": f"{record.name}.{record.funcName}",
        }
        if request_id.get():
            data["request_id"] = request_id.get()
        if record.name != "uvicorn.error" and hasattr(record, "event"):
            data["event"] = record.event
            for key in EVENT_FIELDS:
                if hasattr(record, key):
                    data[key] = getattr(record, key)
        if record.exc_info and record.exc_info[0]:
            # Source lines, full paths and locals may contain customer data.
            data["exception"] = record.exc_info[0].__name__
            data["Traceback"] = [
                f"{Path(frame.f_code.co_filename).name}:{line} in {frame.f_code.co_name}"
                for frame, line in traceback.walk_tb(record.exc_info[2])
            ]
        return json.dumps(data, ensure_ascii=False)


class DiagnosticHandler(RotatingFileHandler):
    def handleError(self, record):
        # Disk full, permissions changed or rollover locked by another process.
        # The default handler could also dump unfiltered data to stderr.
        pass


def configure_logging(*, pos: bool = False) -> None:
    loggers = (pos_log,) if pos else (server_log, logging.getLogger("uvicorn.error"))
    for logger in loggers:
        for old in logger.handlers[:]:
            if isinstance(old, DiagnosticHandler):
                logger.removeHandler(old)
                try:
                    old.close()
                except OSError:
                    pass
    try:
        folder = get_data_dir() / "logs"
        folder.mkdir(exist_ok=True)
        path = folder / (POS_LOG if pos else SERVER_LOG)
        if folder.is_symlink() or path.is_symlink() or (path.exists() and path.stat().st_nlink != 1):
            return
        handler = DiagnosticHandler(path, maxBytes=MAX_BYTES, backupCount=BACKUPS, encoding="utf-8")
    except OSError:
        return
    handler.setFormatter(DiagnosticFormatter())
    for logger in loggers:
        logger.setLevel(logging.WARNING if logger.name == "uvicorn.error" else logging.INFO)
        logger.addHandler(handler)
