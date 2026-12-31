import json
import logging
import os
import sys
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from threading import RLock

logger = logging.getLogger(__name__)
_settings_lock = RLock()


def get_data_dir() -> Path:
    configured = os.getenv("OC11_DATA_DIR")
    if configured:
        path = Path(configured)
    elif getattr(sys, "frozen", False):
        root = Path(
            os.getenv("OC11_PORTABLE_ROOT", str(Path(sys.executable).resolve().parent))
        )
        path = root / "data"
    else:
        path = Path(__file__).resolve().parents[1] / "data"

    path.mkdir(parents=True, exist_ok=True)
    return path


def get_settings_path() -> Path:
    return get_data_dir() / "settings.json"


def default_backup_folder() -> Path:
    return get_data_dir() / "backups"


def default_settings() -> dict:
    return {
        "backup_enabled": True,
        "business_day_cutoff": "00:00",
        "max_received_shortfall": None,
        "allow_sale_without_recipe": False,
        "backup_folder": str(default_backup_folder()),
        "google_drive_configured": False,
        "kitchen_printer_name": "",
        "print_reduce_ticket": True,
        "tax_ledger_business_name": "HỘ KINH DOANH ỐC 11",
        "tax_ledger_tax_code": "",
        "tax_ledger_address": "",
        "tax_ledger_owner_name": "",
        "tax_ledger_annual_threshold": 3_000_000_000,
        "tax_ledger_industry_name": "Dịch vụ ăn uống",
        "tax_ledger_vat_rate": 3.0,
        "tax_ledger_pit_rate": 1.5,
        "tax_ledger_grouping": "DAILY",
        "tax_ledger_show_order_selection": True,
    }


def load_settings() -> dict:
    with _settings_lock:
        path = get_settings_path()
        settings = default_settings()
        try:
            saved = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(saved, dict):
                raise ValueError("Expected a JSON object")
        except FileNotFoundError:
            return save_settings(settings)
        except ValueError as exc:
            bad = path.with_suffix(f".json.{datetime.now():%Y%m%d-%H%M%S-%f}.bad")
            logger.warning("Invalid settings in %s (%s), moving to %s", path, exc, bad)
            path.rename(bad)
            return save_settings(settings)

        settings.update(saved)
        return settings


def save_settings(settings: dict) -> dict:
    with _settings_lock:
        path = get_settings_path()
        temp = path.with_suffix(".tmp")
        temp.write_text(
            json.dumps(settings, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        os.replace(temp, path)

    return settings


def update_settings(mutator: Callable[[dict], None]) -> dict:
    """Apply an in-place change without losing concurrent settings updates."""
    with _settings_lock:
        settings = load_settings()
        mutator(settings)
        return save_settings(settings)
