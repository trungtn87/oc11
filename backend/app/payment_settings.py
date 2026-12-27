from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field, StrictInt

from .settings import load_settings
from .audited_settings import update_settings
from .sync_service import local_only

router = APIRouter(prefix="/api/settings", tags=["settings"], dependencies=[Depends(local_only)])


class PaymentSettings(BaseModel):
    max_received_shortfall: StrictInt | None = Field(ge=0, le=2**53 - 1)


@router.get("/payments")
def get_payment_settings() -> PaymentSettings:
    return PaymentSettings(max_received_shortfall=load_settings()["max_received_shortfall"])


@router.put("/payments")
def set_payment_settings(form: PaymentSettings) -> PaymentSettings:
    update_settings("payments", lambda settings: settings.update(form.model_dump()))
    return form
