"""Wall-clock timestamps shared by sales, inventory and daily reconciliation."""

import re
from datetime import date, datetime, timedelta, timezone

from .settings import load_settings

VIETNAM = timezone(timedelta(hours=7))


def vietnam_time(value: str | datetime) -> datetime:
    stamp = datetime.fromisoformat(value) if isinstance(value, str) else value
    if stamp.tzinfo is not None:
        stamp = stamp.astimezone(VIETNAM).replace(tzinfo=None)
    return stamp


def vietnam_now() -> str:
    return datetime.now(VIETNAM).replace(tzinfo=None).isoformat(timespec="microseconds")


CUTOFF_PATTERN = r"^(?:0[0-7]:[0-5][0-9]|08:00)$"


def business_day_cutoff() -> str:
    value = load_settings()["business_day_cutoff"]
    if not isinstance(value, str) or not re.fullmatch(CUTOFF_PATTERN, value):
        return "00:00"
    return value


def business_day(stamp: str | datetime, cutoff: str | None = None) -> date:
    local = vietnam_time(stamp)
    boundary = cutoff if cutoff is not None else business_day_cutoff()
    if local.strftime("%H:%M") < boundary:
        return local.date() - timedelta(days=1)
    return local.date()


def edited_day(stamp: str, original: str, stored_day: str) -> str:
    """Keep the original assignment when only the timestamp format changed."""
    if vietnam_time(stamp) == vietnam_time(original):
        return stored_day
    return business_day(stamp).isoformat()
