"""Temporary pause for OC11's local electronic-invoice workflow.

Re-enabling this workflow only permits local drafts and metadata changes; it
does not enable publication through MISA.
"""
from fastapi import HTTPException, status

EINVOICE_ENABLED = False
EINVOICE_PAUSED_MESSAGE = (
    "Chức năng HĐĐT đang tạm dừng. "
    "Không thể tạo yêu cầu hoặc thay đổi cấu hình HĐĐT."
)


def ensure_einvoice_enabled() -> None:
    if not EINVOICE_ENABLED:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=EINVOICE_PAUSED_MESSAGE,
        )
