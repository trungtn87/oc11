from datetime import date, datetime

from fastapi import APIRouter, HTTPException

from .business_time import VIETNAM
from .database import connect
from .inventory import REORDER_DUE, STOCK_SNAPSHOT
from .report_queries import (
    DISHES, FLOWS, OUTSTANDING_PURCHASES, PURCHASE_CTE, bounds, operating_sql, selected,
    DAILY_COST, ORDERS_WITHOUT_LINES,
)

router = APIRouter(prefix="/api/dashboard", tags=["dashboard"])

PURCHASE_TOTALS = PURCHASE_CTE + """
SELECT COUNT(*) AS count, COALESCE(SUM(total_amount), 0) AS total,
       COALESCE(SUM(paid), 0) AS paid,
       COUNT(*) FILTER (WHERE payment_status = 'DEBT') AS debt_count,
       COALESCE(SUM(total_amount - paid) FILTER (WHERE payment_status = 'DEBT'), 0) AS debt
FROM receipts
"""

STOCK = f"""
WITH stock AS MATERIALIZED (
    {STOCK_SNAPSHOT}
    WHERE i.is_stock_tracked = 1
), totals AS (
    SELECT COUNT(*) FILTER (WHERE {REORDER_DUE}) AS reorder_count,
           COUNT(*) FILTER (WHERE is_active AND qty > 0) AS positive,
           COUNT(*) FILTER (WHERE is_active AND qty > 0 AND
               (unit_price IS NULL OR COALESCE(conversion_factor,0) <= 0)) AS unpriced,
           SUM(qty * (1.0 * unit_price / conversion_factor))
               FILTER (WHERE is_active AND qty > 0 AND conversion_factor > 0) AS active_value,
           COUNT(*) FILTER (WHERE is_active AND qty = 0) AS zero,
           COUNT(*) FILTER (WHERE is_active AND qty < 0) AS negative,
           COALESCE(SUM(ROUND(qty * (1.0 * unit_price / conversion_factor)))
                    FILTER (WHERE qty > 0 AND conversion_factor > 0), 0) AS estimated_value
    FROM stock
), alerts AS (
    SELECT id, name, qty / factor AS quantity, unit, unit_price
    FROM stock WHERE is_active AND qty <= 0
    ORDER BY quantity, name COLLATE NOCASE, id LIMIT 20
)
SELECT * FROM totals LEFT JOIN alerts ON TRUE
ORDER BY alerts.quantity, alerts.name COLLATE NOCASE, alerts.id
"""


@router.get("/summary")
def dashboard_summary(from_date: date, to_date: date, include_all_accounts: bool = False):
    if from_date > to_date:
        raise HTTPException(422, "Từ ngày không được lớn hơn đến ngày.")
    period = (from_date.isoformat(), to_date.isoformat())
    with connect() as db:
        db.execute("BEGIN")
        now = datetime.now(VIETNAM)
        sales = db.execute("""
            SELECT COUNT(*) AS count, COALESCE(SUM(total_amount), 0) AS revenue,
                COUNT(*) FILTER (WHERE settlement_status = 'DEBT') AS debt_count,
                COALESCE(SUM(total_amount - COALESCE(actual_received_amount, 0))
                         FILTER (WHERE settlement_status = 'DEBT'), 0) AS debt,
                COALESCE(SUM(COALESCE(actual_received_amount,
                         CASE WHEN settlement_status = 'PAID' THEN total_amount ELSE 0 END)), 0) AS collected
            FROM sales_orders WHERE status = 'PAID' AND business_day BETWEEN ? AND ?
        """, period).fetchone()
        purchases = db.execute(PURCHASE_TOTALS, period).fetchone()
        cash = db.execute("""
            SELECT COALESCE(SUM(amount) FILTER (WHERE direction = 'IN'), 0) AS income,
                   COALESCE(SUM(amount) FILTER (WHERE direction = 'OUT'), 0) AS expense
            FROM fund_transactions WHERE is_void = 0 AND transaction_type = 'NORMAL'
              AND business_day BETWEEN ? AND ?
        """, period).fetchone()
        funds = db.execute("SELECT COUNT(*) AS count, COALESCE(SUM(current_balance), 0) AS balance FROM fund_accounts").fetchone()
        accounts = db.execute("""
            SELECT id, name, type, bank_name, current_balance, is_active FROM fund_accounts
            ORDER BY is_default DESC, is_active DESC, name COLLATE NOCASE, id LIMIT ?
        """, (-1 if include_all_accounts else 20,)).fetchall()
        stock = db.execute(STOCK, {"as_of": now.replace(tzinfo=None).isoformat(timespec="microseconds")}).fetchall()
        receipts = db.execute("""
            SELECT r.id, r.receipt_code, r.receipt_time, s.name AS supplier_name, r.total_amount
            FROM purchase_receipts r JOIN suppliers s ON s.id = r.supplier_id
            WHERE r.is_void = 0 AND r.business_day BETWEEN ? AND ?
            ORDER BY julianday(r.receipt_time) DESC, r.id DESC LIMIT 6
        """, period).fetchall()
        transactions = db.execute("""
            SELECT t.id, t.transaction_time AS time, t.direction, t.reference_code,
                   COALESCE(NULLIF(t.description,''), c.name, a.name) AS description, t.amount
            FROM fund_transactions t JOIN fund_accounts a ON a.id = t.fund_account_id
            LEFT JOIN fund_transaction_categories c ON c.id = t.category_id
            WHERE t.transaction_type = 'NORMAL' AND t.is_void = 0
              AND t.business_day BETWEEN ? AND ?
            ORDER BY julianday(t.transaction_time) DESC, t.id DESC LIMIT 6
        """, period).fetchall()
    return {
        "from_date": from_date, "to_date": to_date, "as_of": now,
        "sales": dict(sales), "purchases": dict(purchases), "cash": dict(cash),
        "funds": dict(funds), "accounts": [dict(a, is_active=bool(a["is_active"])) for a in accounts],
        "reorder_count": stock[0]["reorder_count"],
        # Manager only values active items, and never displays a partial valuation.
        **({"active_stock": {
            "unpriced": stock[0]["unpriced"],
            "value": None if stock[0]["unpriced"] else (stock[0]["active_value"] or 0),
        }} if include_all_accounts else {}),
        "stock": {k: stock[0][k] for k in ("positive", "zero", "negative", "estimated_value")},
        "alerts": [{k: row[k] for k in ("id", "name", "quantity", "unit", "unit_price")}
                   for row in stock if row["id"] is not None],
        "recent_receipts": [dict(r) for r in receipts],
        "recent_transactions": [dict(t) for t in transactions],
    }


@router.get("/insights")
def dashboard_insights(from_date: date, to_date: date, categories: str | None = None):
    """Manager-only aggregates, with the same cost and expense policy as Reports."""
    if from_date > to_date:
        raise HTTPException(422, "Từ ngày không được lớn hơn đến ngày.")
    args = bounds(from_date, to_date)
    policy = operating_sql(args, selected(categories))
    with connect() as db:
        db.execute("BEGIN")
        # All outstanding documents, regardless of the selected sales period.
        outstanding = db.execute("""
            SELECT COUNT(*) FILTER (WHERE status='OPEN') AS open_count,
                   COUNT(*) FILTER (WHERE status='PAID') AS debt_count,
                   COALESCE(SUM(total_amount - COALESCE(actual_received_amount,0))
                       FILTER (WHERE status='PAID'),0) AS customer_debt
            FROM sales_orders WHERE status='OPEN' OR (status='PAID' AND settlement_status='DEBT')
        """).fetchone()
        purchases = db.execute(OUTSTANDING_PURCHASES).fetchone()
        flows = db.execute(f"""
            SELECT COALESCE(SUM(income) FILTER (WHERE raw_source_type='SALE' AND fund_type='CASH'),0) cash,
                   COALESCE(SUM(income) FILTER (WHERE raw_source_type='SALE' AND fund_type='BANK'),0) bank,
                   COALESCE(SUM(income) FILTER (WHERE raw_source_type='SALE' AND kind='Thu nợ bán hàng'),0) collections,
                   COALESCE(SUM(expense) FILTER (WHERE {policy}),0) operating,
                   COALESCE(SUM(expense) FILTER (WHERE eligible=1 AND category_id=0),0) unclassified,
                   COALESCE(SUM(expense) FILTER (WHERE eligible=1 AND NOT ({policy})),0) excluded
            FROM ({FLOWS})
        """, args).fetchone()
        # Each transfer produces an OUT and an IN. Neither belongs in NORMAL flows.
        transfer = db.execute("""
            SELECT COALESCE(SUM(amount),0) FROM fund_transactions
            WHERE transaction_type='TRANSFER' AND direction='OUT' AND is_void=0
              AND business_day BETWEEN :start AND :end
        """, args).fetchone()[0]
        daily = db.execute("""
            SELECT business_day AS date, SUM(total_amount) AS amount,
                   MAX(SUM(total_amount)) OVER () AS peak,
                   SUM(SUM(total_amount)) OVER () AS revenue
            FROM sales_orders WHERE status='PAID' AND business_day BETWEEN :start AND :end
            GROUP BY business_day ORDER BY business_day DESC LIMIT 366
        """, args).fetchall()
        costs = db.execute(f"""
            SELECT SUM(cost) cost, COALESCE(SUM(missing),0) missing,
                   (SELECT COALESCE(SUM(no_lines),0) FROM ({ORDERS_WITHOUT_LINES})) no_lines
            FROM ({DAILY_COST})
        """, args).fetchone()
        dishes = db.execute(f"""
            WITH ranked AS (
                SELECT *, ROW_NUMBER() OVER (ORDER BY qty DESC,id) by_qty,
                       ROW_NUMBER() OVER (ORDER BY revenue DESC,id) by_revenue
                FROM ({DISHES})
            )
            SELECT * FROM ranked WHERE by_qty<=5 OR by_revenue<=5
        """, args).fetchall()

    def ranking(column):
        return [
            dict(key=str(row["id"]), name=row["dish"], unit=row["unit"],
                 quantity=row["qty"], amount=row["revenue"], cost=row["cost"])
            for row in sorted(dishes, key=lambda row: row[column])[:5]
        ]

    # Never subtract costs from a different snapshot of the orders.
    revenue = daily[0]["revenue"] if daily else 0
    cost = None if costs["missing"] or costs["no_lines"] else costs["cost"]
    gross = revenue - cost if cost is not None else None
    return {
        **dict(outstanding), **dict(purchases), **dict(flows), "transfer": transfer,
        "revenue": revenue, "cost": cost, "gross": gross,
        "missing": costs["missing"], "no_lines": costs["no_lines"],
        "profit": gross - flows["operating"] if gross is not None and not flows["unclassified"] else None,
        "trend": [dict(date=row["date"], amount=row["amount"], peak=row["peak"]) for row in reversed(daily)],
        "top_items": ranking("by_qty"), "performance": ranking("by_revenue"),
    }
