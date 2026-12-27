import platform
import sqlite3
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel

from . import backup_restore
from .backup import backup_database, get_backup_status
from .diagnostics import diagnostics_zip
from .pos_reports import export_pos
from .settings import default_backup_folder
from .audited_settings import update_settings
from .sync_service import local_only

router = APIRouter(
    prefix="/api/backup", tags=["backup"], dependencies=[Depends(local_only)]
)


def _set_backup_folder(folder: Path, *, google_drive: bool) -> None:
    def apply(settings: dict) -> None:
        settings["backup_folder"] = str(folder)
        settings["backup_enabled"] = True
        settings["google_drive_configured"] = google_drive

    update_settings("backup", apply)


@router.get("/diagnostics", response_class=Response)
def download_diagnostics() -> Response:
    return Response(
        diagnostics_zip(), media_type="application/zip",
        headers={
            "Content-Disposition": 'attachment; filename="oc11-diagnostics.zip"',
            "Cache-Control": "no-store",
        },
    )


@router.get("/status")
def backup_status() -> dict:
    status = get_backup_status()
    try:
        status.update(backup_restore.restore_status())
    except (OSError, ValueError, KeyError, TypeError) as exc:
        status["restore_error"] = f"Không đọc được trạng thái khôi phục. {exc}"
    return status


@router.get("/files")
def backup_files() -> list[dict]:
    try:
        return backup_restore.list_backups()
    except OSError as exc:
        raise HTTPException(500, f"Không đọc được thư mục sao lưu. {exc}") from exc


class RestoreRequest(BaseModel):
    file: str
    confirm: Literal["KHOI PHUC"]


@router.post("/restore")
def restore_backup(body: RestoreRequest) -> dict:
    try:
        backup_restore.request_restore(body.file)
    except (ValueError, sqlite3.Error) as exc:
        raise HTTPException(400, f"Bản sao lưu không hợp lệ. {exc}") from exc
    except OSError as exc:
        raise HTTPException(500, f"Không thể tạo yêu cầu khôi phục. {exc}") from exc
    return {"message": "Đóng và mở lại OC11 để hoàn tất", "pending_restore": body.file}


@router.delete("/restore")
def cancel_restore() -> dict:
    try:
        backup_restore.cancel_restore()
    except OSError as exc:
        raise HTTPException(500, f"Không thể hủy yêu cầu khôi phục. {exc}") from exc
    return {"pending_restore": None}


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
