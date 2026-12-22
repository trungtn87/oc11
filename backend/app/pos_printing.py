"""Match acknowledged kitchen servings across edits and legacy snapshots."""
import json
from collections import defaultdict


def thermal_text(value: object) -> str:
    """Keep user text on one line and out of the printer command namespace."""
    return " ".join(str(value or "").split()).replace("__OC11_", "_ OC11_")


def legacy_identity(item: dict) -> str:
    return json.dumps([
        str(item.get("name") or "").strip(),
        str(item.get("option") or "").strip(),
    ], ensure_ascii=False)


def item_identity(item: dict) -> str:
    """Sales line IDs may change on edit. Only old tickets need name matching."""
    if item.get("menu_item_id") is None:
        return legacy_identity(item)
    return json.dumps([item["menu_item_id"], item.get("menu_item_option_id")])


def unsent_items(current: list[dict], printed_snapshots: list[dict]) -> list[dict]:
    """Subtract historically acknowledged kitchen quantities, including legacy tickets."""
    sent = defaultdict(float)
    for snapshot in printed_snapshots:
        for item in snapshot.get("items", []):
            sent[item_identity(item)] += float(item["quantity"])

    pending = []
    for item in current:
        remaining = float(item["quantity"])
        # Consume exact IDs first, then allocate old name-only quantities once.
        for key in (item_identity(item), legacy_identity(item)):
            already = min(remaining, sent[key])
            sent[key] -= already
            remaining -= already
        remaining = round(remaining, 6)
        if remaining > 0:
            pending.append({**item, "quantity": remaining})
    return pending
