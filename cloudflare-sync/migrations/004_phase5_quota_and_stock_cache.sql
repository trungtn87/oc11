-- Migration 004: Phase 5 Quota-Aware Sync & Stock Cache (v19 -> v20)
-- All new tables intentionally have ZERO secondary indexes to minimize D1 rows_written.

CREATE TABLE IF NOT EXISTS item_stock_cache (
    item_id INTEGER PRIMARY KEY,
    stock_quantity REAL NOT NULL DEFAULT 0,
    stock_revision INTEGER NOT NULL DEFAULT 0,
    last_purchase_time TEXT,
    last_purchase_receipt_code TEXT,
    last_purchase_unit_id INTEGER,
    last_purchase_unit_name TEXT,
    last_purchase_unit_price INTEGER,
    last_purchase_conversion_factor REAL,
    last_reconciled_at TEXT,
    last_reconciled_quantity REAL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS d1_quota_daily (
    utc_day TEXT PRIMARY KEY,
    rows_read_est INTEGER NOT NULL DEFAULT 0,
    rows_written_est INTEGER NOT NULL DEFAULT 0,
    worker_requests INTEGER NOT NULL DEFAULT 0,
    push_ops INTEGER NOT NULL DEFAULT 0,
    skipped_unchanged INTEGER NOT NULL DEFAULT 0,
    deferred_ops INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sync_order_hashes (
    order_code TEXT PRIMARY KEY,
    items_hash TEXT NOT NULL DEFAULT '',
    moves_hash TEXT NOT NULL DEFAULT '',
    surcharges_hash TEXT NOT NULL DEFAULT '',
    funds_hash TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT OR REPLACE INTO item_stock_cache (
    item_id,
    stock_quantity,
    stock_revision,
    last_purchase_time,
    last_purchase_receipt_code,
    last_purchase_unit_id,
    last_purchase_unit_name,
    last_purchase_unit_price,
    last_purchase_conversion_factor,
    last_reconciled_at,
    last_reconciled_quantity,
    updated_at
)
SELECT
    i.id,
    ROUND(COALESCE((SELECT SUM(m.quantity_delta) FROM inventory_movements m WHERE m.item_id = i.id), 0), 6),
    COALESCE((SELECT MAX(m.id) FROM inventory_movements m WHERE m.item_id = i.id), 0),
    pr.receipt_time,
    pr.receipt_code,
    pri.unit_id,
    pu.name,
    pri.unit_price,
    CASE WHEN pri.conversion_factor > 0 THEN pri.conversion_factor END,
    sa.adjustment_time,
    sai.actual_quantity,
    CURRENT_TIMESTAMP
FROM items i
LEFT JOIN purchase_receipt_items pri ON pri.id = (
    SELECT line.id
    FROM purchase_receipt_items line
    JOIN purchase_receipts r ON r.id = line.purchase_receipt_id
    WHERE line.item_id = i.id AND r.is_void = 0
    ORDER BY r.receipt_time DESC, line.id DESC
    LIMIT 1
)
LEFT JOIN purchase_receipts pr ON pr.id = pri.purchase_receipt_id
LEFT JOIN units pu ON pu.id = pri.unit_id
LEFT JOIN stock_adjustment_items sai ON sai.id = (
    SELECT sline.id
    FROM stock_adjustment_items sline
    JOIN stock_adjustments adj ON adj.id = sline.stock_adjustment_id
    WHERE sline.item_id = i.id
    ORDER BY adj.adjustment_time DESC, sline.id DESC
    LIMIT 1
)
LEFT JOIN stock_adjustments sa ON sa.id = sai.stock_adjustment_id;

INSERT OR REPLACE INTO app_meta (key, value) VALUES ('cloud_schema_version', '20');
