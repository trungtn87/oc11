from datetime import date, datetime

from fastapi import APIRouter, HTTPException

from .business_time import VIETNAM
from .database import connect
from .inventory import REORDER_DUE, STOCK_SNAPSHOT

router = APIRouter(prefix="/api/dashboard", tags=["dashboard"])

# Resolve a receipt r to at most one legacy payment. Use the same rule when
# classifying expenses so a reused code cannot hide other operating vouchers.
LEGACY_PURCHASE_PAYMENT_ID = """
    SELECT t.id FROM fund_transactions t
    WHERE t.reference_code = NULLIF(r.payment_reference_code, '')
      AND t.source_type IS NULL
      AND t.direction = 'OUT' AND t.is_void = 0 AND t.transaction_type = 'NORMAL'
      AND r.batch_payment_id IS NULL
      AND NOT EXISTS (
          SELECT 1 FROM fund_transactions linked
          WHERE linked.source_type = 'PURCHASE_RECEIPT'
            AND linked.source_id = CAST(r.id AS TEXT) AND linked.direction = 'OUT'
            AND linked.is_void = 0
            AND COALESCE(linked.source_component, 'GOODS') = 'GOODS')
    ORDER BY t.id DESC LIMIT 1
"""

# A settled header already includes shipping. Older headers (including later
# debt payments) may have only the outgoing money entries or a reference code.
PURCHASE_CTE = f"""
WITH receipts AS MATERIALIZED (
    SELECT r.*,
        CASE WHEN payment_status = 'PAID' AND actual_paid_amount IS NOT NULL
             THEN actual_paid_amount
             ELSE COALESCE((
                 SELECT SUM(amount) FROM (
                     SELECT t.id, t.amount FROM fund_transactions t
                     WHERE t.source_type = 'PURCHASE_RECEIPT'
                       AND t.source_id = CAST(r.id AS TEXT) AND t.direction = 'OUT' AND t.is_void = 0
                     UNION
                     SELECT id, amount FROM fund_transactions
                     WHERE id = ({LEGACY_PURCHASE_PAYMENT_ID})
                 )
             ), CASE WHEN payment_status = 'PAID' THEN total_amount ELSE 0 END)
        END AS paid
    FROM purchase_receipts r
    WHERE is_void = 0 AND business_day BETWEEN ? AND ?
)
"""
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
        "stock": {k: stock[0][k] for k in ("positive", "zero", "negative", "estimated_value")},
        "alerts": [{k: row[k] for k in ("id", "name", "quantity", "unit", "unit_price")}
                   for row in stock if row["id"] is not None],
        "recent_receipts": [dict(r) for r in receipts],
        "recent_transactions": [dict(t) for t in transactions],
    }


@router.get("/insights")
def dashboard_insights(from_date: date, to_date: date):
    """Bound the lazy Manager detail payload independently of order pagination."""
    if from_date > to_date:
        raise HTTPException(422, "Từ ngày không được lớn hơn đến ngày.")
    period = (from_date.isoformat(), to_date.isoformat())
    with connect() as db:
        db.execute("BEGIN")
        # Outstanding documents are current balances, independent of the period.
        outstanding = db.execute("""
            SELECT COUNT(*) FILTER (WHERE status='OPEN') AS open_count,
                   COUNT(*) FILTER (WHERE status='PAID') AS debt_count,
                   COALESCE(SUM(total_amount - COALESCE(actual_received_amount,0))
                       FILTER (WHERE status='PAID'),0) AS customer_debt
            FROM sales_orders WHERE status='OPEN' OR (status='PAID' AND settlement_status='DEBT')
        """).fetchone()
        purchases = db.execute("""
            SELECT COUNT(*) AS purchase_count, COALESCE(SUM(total_amount),0) AS supplier_debt
            FROM purchase_receipts WHERE payment_status='DEBT' AND is_void=0
        """).fetchone()
        # Payment day may differ from sale day, especially for debt collections.
        received = db.execute("""
            SELECT COALESCE(SUM(t.amount) FILTER (WHERE a.type='CASH'),0) AS cash,
                   COALESCE(SUM(t.amount) FILTER (WHERE a.type='BANK'),0) AS bank
            FROM fund_transactions t JOIN fund_accounts a ON a.id=t.fund_account_id
            WHERE t.is_void=0 AND t.transaction_type='NORMAL' AND t.direction='IN'
              AND t.source_type='SALE' AND t.business_day BETWEEN ? AND ?
        """, period).fetchone()
        daily = db.execute("""
            SELECT business_day AS date, SUM(total_amount) AS amount,
                   MAX(SUM(total_amount)) OVER () AS peak
            FROM sales_orders WHERE status='PAID' AND business_day BETWEEN ? AND ?
            GROUP BY business_day ORDER BY business_day DESC LIMIT 14
        """, period).fetchall()
        # Keep orders without lines in the result so missing costs stay unknown.
        dishes = db.execute("""
            WITH lines AS (
                SELECT COALESCE(CAST(l.menu_item_id AS TEXT),l.item_name_snapshot) AS dish,
                       l.item_name_snapshot AS name, l.quantity, l.cost_total_snapshot AS cost,
                       l.line_total + COALESCE((SELECT SUM(amount) FROM sales_order_item_surcharges
                                               WHERE sales_order_item_id=l.id),0) AS amount,
                       s.order_time, s.id AS order_id, l.id AS line_id
                FROM sales_orders s LEFT JOIN sales_order_items l ON l.sales_order_id=s.id
                WHERE s.status='PAID' AND s.business_day BETWEEN ? AND ?
            ), ranked AS (
                SELECT *, ROW_NUMBER() OVER (
                    PARTITION BY dish ORDER BY order_time DESC, order_id DESC, line_id
                ) AS position FROM lines
            )
            SELECT dish AS key, MAX(name) FILTER (WHERE position=1) AS name,
                   SUM(quantity) AS quantity, SUM(amount) AS amount,
                   CASE WHEN COUNT(cost)=COUNT(*) THEN SUM(cost) END AS cost
            FROM ranked GROUP BY dish
            ORDER BY MAX(order_time) FILTER (WHERE position=1) DESC,
                     MAX(order_id) FILTER (WHERE position=1) DESC,
                     MAX(line_id) FILTER (WHERE position=1)
        """, period).fetchall()
    cost = None
    if dishes and all(row["cost"] is not None for row in dishes):
        cost = sum(row["cost"] for row in dishes)
    items = [dict(row) for row in dishes if row["key"] is not None]
    return {
        **dict(outstanding), **dict(purchases), **dict(received),
        "cost": cost, "trend": [dict(row) for row in reversed(daily)],
        "top_items": sorted(items, key=lambda item: -item["quantity"])[:5],
        "performance": sorted(items, key=lambda item: -item["amount"])[:5],
    }
