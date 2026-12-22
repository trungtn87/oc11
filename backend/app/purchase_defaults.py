"""Last purchase prices for offline Android ordering.

Keep this separate from inventory stock snapshots: purchasing defaults may
still be useful for an item whose stock is zero or tracking is disabled.
"""
from collections import defaultdict
from math import isfinite

from fastapi import APIRouter
from pydantic import BaseModel

from .business_time import vietnam_now
from .database import connect

router = APIRouter(prefix="/api/items", tags=["items"])


class PurchaseUnitDefault(BaseModel):
    unit_id: int
    unit_name: str
    suggested_unit_price: int


class ItemPurchaseDefault(BaseModel):
    item_id: int
    default_unit_id: int
    last_purchase_time: str | None
    last_purchase_receipt_code: str | None
    last_purchase_unit_id: int | None
    last_purchase_unit_price: int | None
    unit_prices: list[PurchaseUnitDefault]


@router.get("/purchase-defaults", response_model=list[ItemPurchaseDefault])
def list_item_purchase_defaults() -> list[ItemPurchaseDefault]:
    with connect() as connection:
        connection.execute("BEGIN")
        return read_item_purchase_defaults(connection)


def read_item_purchase_defaults(connection, as_of=None):
    """Read-only bulk snapshot. Prices in VND for each currently active unit."""
    now = as_of or vietnam_now()
    rows = connection.execute(
        """
        WITH ranked AS (
            SELECT pri.item_id, pri.unit_id, pri.unit_price, pri.conversion_factor,
                   r.receipt_time, r.receipt_code,
                   ROW_NUMBER() OVER (
                       PARTITION BY pri.item_id ORDER BY r.receipt_time DESC, pri.id DESC
                   ) AS rn
            FROM purchase_receipt_items pri
            JOIN purchase_receipts r ON r.id = pri.purchase_receipt_id
            WHERE r.is_void = 0 AND r.receipt_time <= ?
        )
        SELECT i.id, i.default_unit_id, p.unit_id, p.unit_price, p.conversion_factor,
               p.receipt_time, p.receipt_code
        FROM items i LEFT JOIN ranked p ON p.item_id = i.id AND p.rn = 1
        ORDER BY i.id
        """,
        (now,),
    )
    conversions = defaultdict(list)
    for unit in connection.execute(
        """
        SELECT c.item_id, c.unit_id, u.name AS unit_name, c.quantity_in_smallest_unit AS factor
        FROM item_unit_conversions c JOIN units u ON u.id = c.unit_id
        WHERE c.is_active = 1 ORDER BY c.id
        """
    ):
        conversions[unit["item_id"]].append(unit)

    result: list[ItemPurchaseDefault] = []
    for item in rows:
        suggestions: list[PurchaseUnitDefault] = []
        if item["conversion_factor"] is not None:
            last_factor = float(item["conversion_factor"])
            if last_factor > 0 and isfinite(last_factor):
                per_smallest = float(item["unit_price"]) / last_factor
                for unit in conversions[item["id"]]:
                    if unit["unit_id"] == item["unit_id"]:
                        price = int(item["unit_price"])
                    else:
                        estimate = per_smallest * float(unit["factor"])
                        if not isfinite(estimate) or estimate < 0 or estimate > 9_223_372_036_854_775_807:
                            continue
                        # Prices are integer VND; rounding halfway up.
                        price = int(estimate + 0.5)
                    suggestions.append(
                        PurchaseUnitDefault(
                            unit_id=unit["unit_id"],
                            unit_name=unit["unit_name"],
                            suggested_unit_price=price,
                        )
                    )

        result.append(
            ItemPurchaseDefault(
                item_id=item["id"],
                default_unit_id=item["default_unit_id"],
                last_purchase_time=item["receipt_time"],
                last_purchase_receipt_code=item["receipt_code"],
                last_purchase_unit_id=item["unit_id"],
                last_purchase_unit_price=item["unit_price"],
                unit_prices=suggestions,
            )
        )
    return result
