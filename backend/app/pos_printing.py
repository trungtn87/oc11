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


def _match_items(current: list[dict], printed_snapshots: list[dict]):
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
            already = min(remaining, max(0, sent[key]))
            sent[key] -= already
            remaining -= already
        remaining = round(remaining, 6)
        if remaining > 0:
            pending.append({**item, "quantity": remaining})
    return pending, sent


def unsent_items(current: list[dict], printed_snapshots: list[dict]) -> list[dict]:
    return _match_items(current, printed_snapshots)[0]


def group_kitchen_items(items: list[dict]) -> list[dict]:
    """Merge identical servings for printed kitchen, check, and reduction slips."""
    groups: dict[tuple, dict] = {}
    for item in items:
        option_id = (
            item.get("menu_item_option_id")
            if "menu_item_option_id" in item
            else item.get("option_id")
        )
        extras = tuple(sorted(
            thermal_text(extra) for extra in (item.get("surcharges") or [])
        ))
        key = (
            item.get("menu_item_id"),
            option_id,
            thermal_text(item.get("name")),
            thermal_text(item.get("option")),
            thermal_text(item.get("unit")),
            thermal_text(item.get("note")),
            extras,
            bool(item.get("print_to_kitchen", True)),
        )
        if key not in groups:
            groups[key] = {**item, "quantity": 0.0}
        groups[key]["quantity"] = round(groups[key]["quantity"] + float(item["quantity"]), 6)
    return list(groups.values())


def reduced_items(current: list[dict], printed_snapshots: list[dict]) -> list[dict]:
    """Return positive excess servings, keeping the original (possibly legacy) identity."""
    _, surplus = _match_items(current, printed_snapshots)
    # Allocate from the newest servings first, preserving the original print
    # flag and dish text even if the line has since disappeared from the menu.
    removed = []
    cancelled = defaultdict(float)
    for snapshot in reversed(printed_snapshots):
        for item in reversed(snapshot.get("items", [])):
            key = item_identity(item)
            quantity = float(item["quantity"])
            if quantity < 0:
                cancelled[key] -= quantity
                continue
            used = min(cancelled[key], quantity)
            cancelled[key] -= used
            amount = round(min(quantity - used, surplus[key]), 6)
            if amount > 0:
                removed.append({**item, "quantity": amount})
                surplus[key] -= amount
    return list(reversed(removed))


def reduction_slip(
    order, items: list[dict], sent_at: str, *, check: bool, is_new_table: bool = False,
) -> str:
    table_name = order["table_name"]
    if is_new_table and table_name:
        table_name = f"{table_name} (mới)"
    place = " / ".join(v for v in (order["area_name"], table_name) if v)
    lines = [
        "ỐC 11 - GIẢM MÓN", "KIỂM ĐỒ" if check else "BẾP", "=" * 32,
        f"Mã đơn: {order['order_code']}", f"Bàn: {place or 'Mang về'}",
        f"Giờ: {sent_at[:19].replace('T', ' ')}", "-" * 32,
    ]
    for item in group_kitchen_items(items):
        qty = f'{abs(item["quantity"]):.6f}'.rstrip("0").rstrip(".")
        lines.append(("[ ] " if check else "") + f"{qty} x {item['name']}")
        if item.get("option"):
            lines.append(f"  + {item['option']}")
    lines.extend(["-" * 32, "NGỪNG CHẾ BIẾN PHẦN GIẢM", "", "", ""])
    return "\r\n".join(thermal_text(line) for line in lines)
