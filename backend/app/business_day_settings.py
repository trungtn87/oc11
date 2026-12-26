"""Business date for all clients and cutoff configuration on the cashier PC."""

from contextlib import closing
from datetime import datetime

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from .business_time import CUTOFF_PATTERN, VIETNAM, business_day, business_day_cutoff
from .database import connect
from .settings import update_settings
from .sync_service import local_only

router = APIRouter(prefix="/api/settings", tags=["settings"])


class BusinessDaySettings(BaseModel):
    business_day_cutoff: str = Field(pattern=CUTOFF_PATTERN)


@router.get("/business-day")
def get_business_day():
    cutoff = business_day_cutoff()
    now = datetime.now(VIETNAM)
    return {
        "business_day_cutoff": cutoff,
        "business_day": business_day(now, cutoff),
        "calendar_day": now.date(),
        "now": now,
    }


@router.put("/business-day", dependencies=[Depends(local_only)])
def set_business_day(form: BusinessDaySettings):
    # Serialize cutoff changes with document writes and closed-day checks.
    with closing(connect()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        update_settings(lambda settings: settings.update(business_day_cutoff=form.business_day_cutoff))
        return get_business_day()
