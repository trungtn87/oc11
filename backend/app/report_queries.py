"""Shared read models for Manager reports. Date bounds match Dashboard."""

from datetime import date, timedelta

from fastapi import HTTPException

from .inventory import STOCK_SNAPSHOT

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
RECEIPTS = f"""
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
    WHERE is_void = 0
"""
PURCHASE_CTE = RECEIPTS + " AND business_day BETWEEN ? AND ?)"
OUTSTANDING_PURCHASES = RECEIPTS + """ AND payment_status='DEBT')
    SELECT COUNT(*) AS purchase_count,
           COALESCE(SUM(total_amount + goods_rounding_amount - paid),0) AS supplier_debt
    FROM receipts
"""

# One order can have multiple receiving accounts. Do not attribute its full
# value to the last account or multiply revenue by joining every receipt.
SALE_METHOD = """
CASE WHEN s.settlement_status='DEBT' THEN 'Ghi nợ'
     WHEN EXISTS (
         SELECT 1 FROM fund_transactions t
         WHERE t.source_type='SALE' AND t.source_id=CAST(s.id AS TEXT)
           AND t.direction='IN' AND t.is_void=0 AND t.fund_account_id<>s.fund_account_id
     ) THEN 'Nhiều quỹ'
     WHEN f.type='BANK' THEN 'Chuyển khoản' WHEN f.type='CASH' THEN 'Tiền mặt'
     ELSE 'Chưa rõ quỹ' END
"""

SALES = f"""
SELECT s.id,s.order_code code,s.order_time stamp,s.business_day day,
       COALESCE(rt.name, CASE WHEN s.order_type='TAKEAWAY' THEN 'Mang về' ELSE 'Tại quán' END) place,
       COALESCE(c.name,'Khách lẻ') customer, s.guest_count guests, s.total_amount revenue,
       {SALE_METHOD} method,
       COALESCE(s.actual_received_amount, CASE WHEN s.settlement_status='PAID' THEN s.total_amount ELSE 0 END) collected,
       CASE WHEN s.settlement_status='DEBT' THEN s.total_amount - COALESCE(s.actual_received_amount,0) ELSE 0 END debt,
       CASE WHEN s.settlement_status='DEBT' THEN 'Còn nợ' ELSE 'Đã thu' END status,
       f.name account,s.paid_at settled
FROM sales_orders s LEFT JOIN customers c ON c.id=s.customer_id
LEFT JOIN restaurant_tables rt ON rt.id=s.table_id
LEFT JOIN fund_accounts f ON f.id=s.fund_account_id
WHERE s.status='PAID' AND s.business_day BETWEEN :start AND :end
"""

LINES = """
SELECT s.id sale_id,s.order_code code,s.business_day day,
       l.id, l.menu_item_id, l.menu_item_option_id, l.item_name_snapshot ||
       CASE WHEN COALESCE(l.option_name_snapshot,'')='' THEN '' ELSE ' · '||l.option_name_snapshot END dish,
       COALESCE(g.name,'Khác') group_name,l.unit_name_snapshot unit,l.quantity qty,
       l.line_total + COALESCE((SELECT SUM(x.amount) FROM sales_order_item_surcharges x
                                 WHERE x.sales_order_item_id=l.id),0) revenue,
       l.cost_total_snapshot cost
FROM sales_orders s JOIN sales_order_items l ON l.sales_order_id=s.id
LEFT JOIN menu_items m ON m.id=l.menu_item_id LEFT JOIN menu_groups g ON g.id=m.menu_group_id
WHERE s.status='PAID' AND s.business_day BETWEEN :start AND :end
"""

DAILY_COST = f"""
SELECT day,COALESCE(ROUND(SUM(cost)),0) cost, COUNT(*)-COUNT(cost) missing,
       SUM(revenue) dish_revenue FROM ({LINES}) GROUP BY day
"""
ORDERS_WITHOUT_LINES = """
SELECT business_day day,COUNT(*) no_lines FROM sales_orders s
WHERE status='PAID' AND business_day BETWEEN :start AND :end
AND NOT EXISTS (SELECT 1 FROM sales_order_items i WHERE i.sales_order_id=s.id) GROUP BY day
"""

DISHES = f"""
SELECT MIN(id) id,dish,group_name,unit,ROUND(SUM(qty),5) qty,SUM(revenue) revenue,
       COUNT(*)-COUNT(cost) missing,
       CASE WHEN COUNT(*)=COUNT(cost) THEN ROUND(SUM(cost)) END cost,
       CASE WHEN COUNT(*)=COUNT(cost) THEN SUM(revenue)-ROUND(SUM(cost)) END gross,
       CASE WHEN COUNT(*)=COUNT(cost) AND SUM(revenue)>0
            THEN 100.0*(SUM(revenue)-SUM(cost))/SUM(revenue) END grossRate
FROM ({LINES}) GROUP BY dish,group_name,unit
"""

PURCHASES = PURCHASE_CTE.replace("BETWEEN ? AND ?", "BETWEEN :start AND :end") + """
SELECT r.id,r.receipt_time stamp,r.business_day day,r.receipt_code code,
       r.supplier_id,s.name vendor,r.goods_total goods,r.shipping_fee shipping,
       r.total_amount purchases,r.paid,
       CASE WHEN r.payment_status='DEBT' THEN r.total_amount + r.goods_rounding_amount - r.paid ELSE 0 END due,
       CASE WHEN r.payment_status='DEBT' THEN 'Chưa trả' ELSE 'Đã trả' END status
FROM receipts r JOIN suppliers s ON s.id=r.supplier_id
"""

SUPPLIERS = f"""
SELECT supplier_id id,vendor,COUNT(*) receipts,SUM(goods) goods,SUM(shipping) shipping,
       SUM(purchases) purchases,SUM(paid) paid,SUM(due) due
FROM ({PURCHASES}) GROUP BY supplier_id,vendor
"""

# Classify by source first. A legacy combined voucher stays combined, even if
# its description happens to contain a shipping label.
FLOWS = f"""
SELECT t.id,COALESCE(t.reference_code,'#'||t.id) code,t.transaction_time stamp,
       t.business_day day,
       t.source_type raw_source_type,p.shipping_fee purchase_shipping_fee,
       CASE WHEN p.id IS NOT NULL THEN 'PURCHASE_RECEIPT' ELSE t.source_type END source_type,
       COALESCE(t.source_id,CAST(p.id AS TEXT)) source_id,t.source_component,
       CASE WHEN t.source_type='PURCHASE_RECEIPT_BATCH' THEN
           (SELECT group_concat(receipt_code, ', ') FROM purchase_receipts
            WHERE batch_payment_id=t.id
               OR (t.group_id IS NOT NULL AND batch_payment_id=(
                   SELECT g.id FROM fund_transactions g
                   WHERE g.group_id=t.group_id AND g.source_type='PURCHASE_RECEIPT_BATCH'
                     AND g.source_component='GOODS'
                   LIMIT 1
               )))
           ELSE COALESCE(s.order_code,p.receipt_code,'') END origin,
       f.id fund_id,f.name account,f.type fund_type,
       CASE WHEN t.direction='IN' THEN 'Thu' ELSE 'Chi' END flow,
       CASE WHEN t.direction='IN' THEN t.amount ELSE 0 END income,
       CASE WHEN t.direction='OUT' THEN t.amount ELSE 0 END expense,
       CASE WHEN t.direction='IN' THEN t.amount ELSE -t.amount END net,
       CASE WHEN t.source_type='SALE' AND (
                t.source_component='DEBT_COLLECTION'
                OR (t.source_component IS NULL AND date(s.order_time)<date(t.transaction_time))
            ) THEN 'Thu nợ bán hàng'
            WHEN t.source_type='SALE' THEN 'Bán hàng'
            WHEN t.source_type='PURCHASE_RECEIPT' AND t.source_component='SHIPPING' THEN 'Vận chuyển'
            WHEN t.source_type='PURCHASE_RECEIPT' AND t.source_component='GOODS' THEN 'Tiền hàng'
            WHEN t.source_type='PURCHASE_RECEIPT_BATCH' AND t.source_component='SHIPPING' THEN 'Vận chuyển (trả gộp)'
            WHEN t.source_type='PURCHASE_RECEIPT_BATCH' AND t.source_component='GOODS' THEN 'Tiền hàng (trả gộp)'
            WHEN t.source_type='PURCHASE_RECEIPT_BATCH' THEN 'Trả nợ gộp phiếu nhập'
            WHEN p.shipping_fee>0 THEN 'Chi gộp nhập hàng'
            WHEN p.id IS NOT NULL OR t.source_type='PURCHASE_RECEIPT' THEN 'Tiền hàng'
            ELSE COALESCE(c.name,'Chưa phân loại') END kind,
       COALESCE(t.description,t.note,'') description,t.note,
       COALESCE(t.category_id,0) category_id,
       CASE WHEN t.direction='OUT' AND COALESCE(t.source_type,'') NOT IN ('PURCHASE_RECEIPT','PURCHASE_RECEIPT_BATCH','SALE')
            AND COALESCE(c.name,'')!='Thanh toán nhà cung cấp'
            AND p.id IS NULL
            THEN 1 ELSE 0 END eligible
FROM fund_transactions t JOIN fund_accounts f ON f.id=t.fund_account_id
LEFT JOIN fund_transaction_categories c ON c.id=t.category_id
LEFT JOIN sales_orders s ON t.source_type='SALE' AND s.id=t.source_id
LEFT JOIN purchase_receipts p ON p.id=CASE
    WHEN t.source_type='PURCHASE_RECEIPT' THEN t.source_id
    WHEN t.direction='OUT' AND t.source_type IS NULL THEN
        (SELECT MAX(r.id) FROM purchase_receipts r
         WHERE r.payment_reference_code=NULLIF(t.reference_code,'') AND r.is_void=0
           AND t.id=({LEGACY_PURCHASE_PAYMENT_ID}))
    END
WHERE t.is_void=0 AND t.transaction_type='NORMAL' AND t.business_day BETWEEN :start AND :end
"""

FUNDS = f"""
SELECT fund_id id,account,CASE WHEN fund_type='CASH' THEN 'Tiền mặt' ELSE 'Ngân hàng' END fund,
       COUNT(*) vouchers,SUM(income) income,SUM(expense) expense,SUM(net) net
FROM ({FLOWS}) GROUP BY fund_id
"""

STOCK = f"""
WITH stock AS ({STOCK_SNAPSHOT} WHERE i.is_stock_tracked=1),
changes AS (
    SELECT item_id,
        SUM(CASE WHEN source_type IN ('PURCHASE_RECEIPT','PURCHASE_RECEIPT_VOID') THEN quantity_delta ELSE 0 END) incoming,
        SUM(CASE WHEN source_type IN ('SALE','SALE_VOID') THEN -quantity_delta ELSE 0 END) outgoing,
        SUM(quantity_delta) delta
    FROM inventory_movements WHERE movement_time>=:start AND movement_time<=:as_of GROUP BY item_id
)
SELECT s.id,s.name item,s.unit,s.factor,s.is_active,
       ROUND((s.qty-COALESCE(c.delta,0))/s.factor,6) opening,
       ROUND(COALESCE(c.incoming,0)/s.factor,6) incoming,
       ROUND(COALESCE(c.outgoing,0)/s.factor,6) outgoing,
       ROUND(COALESCE(c.delta-c.incoming+c.outgoing,0)/s.factor,6) adjustment,
       ROUND(s.qty/s.factor,6) closing,
       CASE WHEN s.qty<=0 THEN 0 WHEN s.conversion_factor>0 THEN ROUND(s.qty*(1.0*s.unit_price/s.conversion_factor)) END valuation,
       CASE WHEN ROUND(s.qty,8)<0 THEN 'Âm kho' WHEN ROUND(s.qty,8)=0 THEN 'Hết hàng' ELSE 'Còn hàng' END status
FROM stock s LEFT JOIN changes c ON c.item_id=s.id
WHERE s.is_active OR ROUND(s.qty,8)!=0 OR c.item_id IS NOT NULL
"""

VIEWS = {
    "orders": (SALES, "stamp DESC,id DESC"),
    "differences": (
        """SELECT s.id, s.order_code code, COALESCE(s.paid_at, s.order_time) stamp,
                  s.total_amount revenue, s.actual_received_amount collected,
                  COALESCE(s.received_difference, s.actual_received_amount - s.total_amount) difference,
                  f.name account
           FROM sales_orders s LEFT JOIN fund_accounts f ON f.id=s.fund_account_id
           WHERE s.status='PAID' AND s.settlement_status='PAID'
             AND s.business_day BETWEEN :start AND :end
             AND s.actual_received_amount <> s.total_amount""",
        "stamp DESC,id DESC",
    ),
    "dishes": (DISHES, "revenue DESC,id"),
    "missing": (
        f"""SELECT id,sale_id,code,day,dish,group_name,unit,qty,revenue
                    FROM ({LINES}) WHERE cost IS NULL
                    UNION ALL
                    SELECT -id,id,code,day,'Đơn không có dòng món','—','—',NULL,revenue
                    FROM ({SALES}) s WHERE NOT EXISTS
                    (SELECT 1 FROM sales_order_items i WHERE i.sales_order_id=s.id)""",
        "day DESC,id",
    ),
    "receipts": (PURCHASES, "stamp DESC,id DESC"),
    "suppliers": (SUPPLIERS, "purchases DESC,id"),
    "stock": (STOCK, "closing,id"),
    "alerts": (f"SELECT * FROM ({STOCK}) WHERE closing<=0 OR valuation IS NULL", "closing,id"),
    "flows": (FLOWS, "stamp DESC,id DESC"),
    "funds": (FUNDS, "account,id"),
}


def bounds(start: date, end: date):
    return {
        "start": start.isoformat(),
        "end": end.isoformat(),
        "as_of": end.isoformat() + "T23:59:59.999999",
    }


def rows(db, sql, args):
    return [dict(r) for r in db.execute(sql, args)]


def category_choices(db):
    return rows(
        db,
        """
        SELECT id, name FROM fund_transaction_categories
        WHERE direction='OUT' AND name!='Thanh toán nhà cung cấp' ORDER BY name
    """,
        (),
    )


def selected(value):
    if value is None:
        return None
    if value == "":
        return []
    try:
        keys = sorted({int(k) for k in value.split(",")})
        if len(keys) > 500 or min(keys) < 1:
            raise ValueError
        return keys
    except ValueError:
        raise HTTPException(422, "Danh sách loại chi không hợp lệ.")


def operating_sql(args, categories):
    if categories is None:
        return "eligible=1 AND category_id>0"
    if not categories:
        return "0"  # An empty selection excludes every eligible expense.
    names = []
    for i, key in enumerate(categories):
        name = f"cat{i}"
        args[name] = key
        names.append(":" + name)
    return "eligible=1 AND category_id IN (" + ",".join(names) + ")"


def period(db, report, start, end, categories=None):
    args = bounds(start, end)
    daily = {}
    fields = set()
    parts = []
    policy = operating_sql(args, categories)

    def add(sql):
        cursor = db.execute(sql, args)
        fields.update(c[0] for c in cursor.description if c[0] != "day")
        for record in cursor:
            daily.setdefault(record["day"], {}).update(dict(record))

    if report in ("revenue", "profit", "closing"):
        add(f"""SELECT day,COUNT(*) orders,SUM(revenue) revenue,SUM(collected) collected,
            SUM(debt) debt,SUM(guests) guests,SUM(collected+debt-revenue) difference
            FROM ({SALES}) GROUP BY day""")
    if report == "revenue":
        parts = rows(
            db,
            f"SELECT method label,SUM(revenue) amount FROM ({SALES}) GROUP BY method ORDER BY amount DESC",
            args,
        )
    if report in ("purchases", "profit", "closing"):
        add(f"""SELECT day,COUNT(*) receipts,SUM(goods) goods,SUM(shipping) shipping,
            SUM(purchases) purchases,SUM(paid) paid,SUM(due) due
            FROM ({PURCHASES}) GROUP BY day""")
    if report in ("cash", "profit", "closing"):
        add(f"""SELECT day,SUM(income) income,SUM(expense) expense,SUM(net) net,
            SUM(CASE WHEN {policy} THEN expense ELSE 0 END) operating,
            SUM(CASE WHEN eligible=1 AND category_id=0 THEN expense ELSE 0 END) unclassified,
            SUM(CASE WHEN eligible=1 AND NOT ({policy}) THEN expense ELSE 0 END) excluded
            FROM ({FLOWS}) GROUP BY day""")
    if report == "cash":
        parts = rows(
            db,
            f"""SELECT kind label,SUM(expense) amount FROM ({FLOWS})
            WHERE expense>0 GROUP BY kind ORDER BY amount DESC,kind""",
            args,
        )
    if report == "profit":
        add(DAILY_COST)
        add(ORDERS_WITHOUT_LINES)
    if report == "stock":
        add(f"""WITH tracked AS ({STOCK})
            SELECT date(m.movement_time) day,
                ROUND(SUM(CASE WHEN m.source_type IN ('PURCHASE_RECEIPT','PURCHASE_RECEIPT_VOID')
                       THEN m.quantity_delta/t.factor ELSE 0 END),5) incoming,
                ROUND(SUM(CASE WHEN m.source_type IN ('SALE','SALE_VOID')
                       THEN -m.quantity_delta/t.factor ELSE 0 END),5) outgoing
            FROM inventory_movements m JOIN tracked t ON t.id=m.item_id
            WHERE lower(trim(t.unit))='kg' AND m.movement_time>=:start AND m.movement_time<=:as_of
            GROUP BY day""")
    zero = dict.fromkeys(fields, 0)
    series = []
    for i in range((end - start).days + 1):
        day = (start + timedelta(days=i)).isoformat()
        series.append({**zero, "day": day, **daily.get(day, {})})
    totals = {k: sum(r[k] for r in series) for k in fields}
    hours = []
    if report == "revenue":
        hours = rows(
            db,
            f"""SELECT CAST(strftime('%H',stamp) AS INTEGER) hour,
            SUM(revenue) revenue,COUNT(*) orders FROM ({SALES}) GROUP BY hour""",
            args,
        )
    if report == "stock":
        summary = db.execute(
            f"""SELECT COALESCE(SUM(valuation),0) valuation,
            COUNT(*) FILTER (WHERE valuation IS NULL) unpriced,
            COUNT(*) FILTER (WHERE is_active AND closing>0) positive,
            COUNT(*) FILTER (WHERE is_active AND closing=0) empty,
            COUNT(*) FILTER (WHERE is_active AND closing<0) negative,
            COUNT(*) FILTER (WHERE NOT is_active) inactive
            FROM ({STOCK})""",
            args,
        ).fetchone()
        totals.update(dict(summary))
        parts = [
            {"label": label, "amount": totals[key]}
            for label, key in [("Còn hàng", "positive"), ("Hết hàng", "empty"), ("Âm kho", "negative")]
        ]
    if report == "purchases":
        parts = [
            {"label": "Đã trả", "amount": totals["paid"]},
            {"label": "Còn nợ", "amount": totals["due"]},
        ]
    if report == "profit":
        for r in [*series, totals]:
            r["surcharge"] = r["revenue"] - r["dish_revenue"]
            if r["missing"] or r["no_lines"]:
                r["cost"] = r["gross"] = r["profit"] = r["margin"] = None
            else:
                r["gross"] = r["revenue"] - r["cost"]
                # Recipe cost snapshots already include allocated purchase freight.
                r["profit"] = r["gross"] - r["operating"]
                r["margin"] = 100 * r["profit"] / r["revenue"] if r["revenue"] else None
        parts = [
            {"label": label, "amount": totals[key]}
            for label, key in [
                ("Giá vốn món", "cost"),
                ("Vận hành", "operating"),
            ]
        ]
    return {"totals": totals, "days": series, "parts": parts, "hours": hours}
