"""Wall-clock timestamps shared by sales, inventory and daily reconciliation."""

from datetime import datetime, timedelta, timezone

VIETNAM = timezone(timedelta(hours=7))


def vietnam_time(value: str | datetime) -> datetime:
    stamp = datetime.fromisoformat(value) if isinstance(value, str) else value
    if stamp.tzinfo is not None:
        stamp = stamp.astimezone(VIETNAM).replace(tzinfo=None)
    return stamp


def vietnam_now() -> str:
    return datetime.now(VIETNAM).replace(tzinfo=None).isoformat(timespec="microseconds")
