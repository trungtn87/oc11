"""Read item changes without joining volatile sale line IDs or current menu prices."""
import json
from datetime import datetime, timedelta

from .pos_printing import item_identity


def item_changes(before, after):
    groups = {}
    for side, items in (("before", before), ("after", after)):
        for item in items:
            key = item_identity(item)
            groups.setdefault(key, {"before": [], "after": []})[side].append(item)
    changes = []
    for group in groups.values():
        if group["before"] == group["after"]:
            continue
        item = (group["before"] or group["after"])[0]
        changes.append({
            "name": item["name"], "option": item.get("option"),
            **{side: round(sum(i["quantity"] for i in items), 6) for side, items in group.items()},
        })
    return changes


def revision(row):
    snapshot = json.loads(row["snapshot_json"] or "{}")
    stamp = row["created_at"]
    # Old rows use SQLite CURRENT_TIMESTAMP (UTC) and have no item history.
    if "items_before" not in snapshot:
        stamp = (datetime.fromisoformat(stamp) + timedelta(hours=7)).isoformat()
    return {
        "id": row["id"], "order_id": row["sales_order_id"], "order_code": row["order_code"],
        "action": row["action"], "reason": row["reason"], "created_at": stamp,
        "business_day": snapshot.get("business_day"),
        "after_kitchen": snapshot.get("after_kitchen"),
        "changes": item_changes(snapshot.get("items_before", []), snapshot.get("items_after", [])),
    }


REVISIONS = """
SELECT r.*, s.order_code FROM sales_order_revisions r
JOIN sales_orders s ON s.id = r.sales_order_id
"""


def order_history(db, order_id):
    return [
        revision(row) for row in db.execute(
            REVISIONS + " WHERE r.sales_order_id=? ORDER BY r.created_at DESC,r.id DESC", (order_id,)
        )
    ]


def kitchen_reductions(db, start, end):
    # Include early hours on the following calendar day. Use the business
    # day stored at edit time so future cutoff changes cannot move an event.
    entries = db.execute(
        REVISIONS + """ WHERE r.created_at >= ? AND r.created_at < date(?, '+2 days')
                        ORDER BY r.created_at DESC,r.id DESC""", (start, end)
    )
    for row in entries:
        event = revision(row)
        if not event["after_kitchen"] or not start <= (event["business_day"] or "") <= end:
            continue
        changes = [change for change in event["changes"] if change["before"] > change["after"]]
        if changes:
            yield {**event, "changes": changes}
