"""Run from the checkout being measured. Only creates temporary databases."""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import statistics
import sys
import tempfile
from time import perf_counter
from unittest.mock import patch

sys.path.insert(0, str(Path.cwd()))
from fastapi.testclient import TestClient
from backend.app.database import connect, init_db
from backend.app.main import app

DAY = "2025-01-05"
RANGE = f"from_date={DAY}&to_date={DAY}"
MANAGER = ["/sales/orders", "/purchase-receipts", "/fund-transactions?account_type=CASH",
           "/fund-transactions?account_type=BANK", "/inventory/stock", "/fund-accounts"]
POS = ["/sales/orders?" + RANGE, "/purchase-receipts", "/inventory/stock?tracking=TRACKED", "/fund-accounts"]
SUMMARY = ["/dashboard/summary?" + RANGE]


def seed(count):
    init_db()
    with connect() as db:
        db.execute("INSERT INTO suppliers(name) VALUES ('Benchmark')")
        db.execute("INSERT INTO units(name) VALUES ('kg')")
        db.execute("INSERT INTO item_groups(name) VALUES ('Benchmark')")
        db.execute("INSERT INTO fund_accounts(name,type) VALUES ('Cash','CASH')")
        db.executemany("INSERT INTO items(name,item_group_id,default_unit_id,smallest_unit_id) VALUES (?,1,1,1)",
                       [(f"Item {i}",) for i in range(40)])
        for i in range(1, count + 1):
            day = f"2025-01-{(i % 10) + 1:02}T12:00:00"
            db.execute("""INSERT INTO sales_orders(order_code,order_time,status,settlement_status,total_amount)
                          VALUES (?,?,'PAID','PAID',100)""", (f"S{i}", day))
            db.execute("""INSERT INTO sales_order_items(sales_order_id,item_name_snapshot,unit_name_snapshot,
                          quantity,unit_price,line_total) VALUES (?,'Item','kg',1,100,100)""", (i,))
            db.execute("""INSERT INTO inventory_movements(item_id,movement_time,quantity_delta,source_type,source_id)
                          VALUES (?,?,-1,'SALE',?)""", (1 + i % 40, day, str(i)))
            db.execute("""INSERT INTO fund_transactions(fund_account_id,transaction_time,transaction_type,
                          direction,amount,source_type,source_id) VALUES (1,?,'NORMAL','IN',100,'SALE',?)""",
                       (day, str(i)))
            if i % 5 == 4:
                receipt = db.execute("""INSERT INTO purchase_receipts(receipt_code,supplier_id,receipt_time,
                    goods_total,total_amount,payment_status) VALUES (?,1,?,500,500,'DEBT')""", (f"P{i}", day))
                db.execute("""INSERT INTO purchase_receipt_items(purchase_receipt_id,item_id,unit_id,quantity,
                    conversion_factor,quantity_in_smallest_unit,unit_price,line_total) VALUES (?,?,1,5,1,5,100,500)""",
                           (receipt.lastrowid, 1 + i % 40))
                db.execute("""INSERT INTO inventory_movements(item_id,movement_time,quantity_delta,source_type,source_id)
                              VALUES (?,?,5,'PURCHASE_RECEIPT',?)""", (1 + i % 40, day, str(receipt.lastrowid)))
        db.execute("UPDATE fund_accounts SET current_balance=?", (100 * count,))


def measure(client, url, repeat, plans):
    times = []
    for _ in range(repeat):
        start = perf_counter()
        response = client.get("/api" + url)
        response.raise_for_status()
        times.append((perf_counter() - start) * 1000)
    queries = []
    original = sqlite3.connect

    def traced(*args, **kwargs):
        db = original(*args, **kwargs)
        db.set_trace_callback(lambda sql: queries.append(sql) if sql.lstrip().upper().startswith(("SELECT", "WITH")) else None)
        return db

    with patch.object(sqlite3, "connect", traced):
        client.get("/api" + url).raise_for_status()
    if plans:
        import re
        seen = set()
        with connect() as db:
            for sql in queries:
                pattern = re.sub(r"'[^']*'|\b\d+\b", "?", sql)
                if pattern not in seen:
                    print(sql.strip(), [r["detail"] for r in db.execute("EXPLAIN QUERY PLAN " + sql)], file=sys.stderr)
                    seen.add(pattern)
    return {"ms": round(statistics.median(times), 2), "bytes": len(response.content), "queries": len(queries)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--legacy", action="store_true")
    parser.add_argument("--plans", action="store_true")
    parser.add_argument("--sizes", nargs="+", type=int, default=[100, 1000, 5000])
    parser.add_argument("--repeat", type=int, default=3)
    args = parser.parse_args()
    for size in args.sizes:
        with tempfile.TemporaryDirectory() as temp:
            os.environ["OC11_DB_PATH"] = str(Path(temp) / "bench.db")
            seed(size)
            client = TestClient(app, base_url="http://127.0.0.1:8000", headers={"X-OC11-Local": "1"})
            groups = {"manager": MANAGER, "pos": POS} if args.legacy else {"summary": SUMMARY}
            results = {url: measure(client, url, args.repeat, args.plans)
                       for url in dict.fromkeys(url for urls in groups.values() for url in urls)}
            print(json.dumps({"size": size, "apis": results, "totals": {
                key: {m: round(sum(results[url][m] for url in urls), 2) for m in ("ms", "bytes", "queries")}
                for key, urls in groups.items()}}), flush=True)
