import platform
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException

from .backup import backup_database, get_backup_status
from .pos_reports import export_pos
from .settings import default_backup_folder, update_settings
from .sync_service import local_only

router = APIRouter(
    prefix="/api/backup", tags=["backup"], dependencies=[Depends(local_only)]
)


def _set_backup_folder(folder: Path, *, google_drive: bool) -> None:
    def apply(settings: dict) -> None:
        settings["backup_folder"] = str(folder)
        settings["backup_enabled"] = True
        settings["google_drive_configured"] = google_drive

    update_settings(apply)


@router.get("/status")
def backup_status() -> dict:
    return get_backup_status()


@router.post("/pos-reports")
def save_pos_reports(check_yesterday: bool = False) -> dict:
    return export_pos(check_yesterday=check_yesterday)


@router.post("/run")
def run_backup() -> dict:
    return backup_database(reason="manual")


@router.post("/select-folder")
def select_backup_folder() -> dict:
    if platform.system() != "Windows":
        raise HTTPException(
            status_code=501,
            detail="Chọn thư mục trực tiếp chỉ hỗ trợ trên Windows.",
        )

    try:
        import tkinter as tk
        from tkinter import filedialog
    except ImportError as exc:
        raise HTTPException(
            status_code=500,
            detail="Windows hiện không hỗ trợ hộp thoại chọn thư mục.",
        ) from exc

    root = tk.Tk()
    root.withdraw()
    root.attributes("-topmost", True)

    selected = filedialog.askdirectory(
        title="Chọn thư mục Google Drive để sao lưu OC11"
    )
    root.destroy()

    if not selected:
        return get_backup_status()

    folder = Path(selected).resolve() / "OC11_Backup"
    _set_backup_folder(folder, google_drive=True)
    return backup_database(reason="folder-selected")


@router.post("/use-local-folder")
def use_local_backup_folder() -> dict:
    _set_backup_folder(default_backup_folder(), google_drive=False)
    return backup_database(reason="local-folder")
