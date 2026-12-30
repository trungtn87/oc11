/**
 * Materialized per-item stock cache (`item_stock_cache`, zero secondary indexes).
 * Avoids scanning all 15,000+ `inventory_movements` rows on every Android snapshot,
 * Manager dashboard load, or stocktake check.
 */

export async function refreshStockCacheForItems(
  db: D1Database,
  itemIds: ReadonlyArray<number>,
): Promise<number> {
  const unique = [...new Set(itemIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (unique.length === 0) return 0;

  const stmts = unique.map((itemId) =>
    db
      .prepare(
        `INSERT OR REPLACE INTO item_stock_cache (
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
        LEFT JOIN stock_adjustments sa ON sa.id = sai.stock_adjustment_id
        WHERE i.id = ?`,
      )
      .bind(itemId),
  );

  await db.batch(stmts);
  return unique.length;
}

export async function ensureStockCachePopulated(db: D1Database): Promise<boolean> {
  try {
    const counts = await db.batch([
      db.prepare("SELECT COUNT(*) AS cnt FROM item_stock_cache"),
      db.prepare("SELECT COUNT(*) AS cnt FROM items"),
    ]);
    const cacheCount = Number(((counts[0]?.results ?? [])[0] as { cnt?: number } | undefined)?.cnt ?? 0);
    const itemCount = Number(((counts[1]?.results ?? [])[0] as { cnt?: number } | undefined)?.cnt ?? 0);
    if (cacheCount > 0 || itemCount === 0) return false;

    await db
      .prepare(
        `INSERT OR REPLACE INTO item_stock_cache (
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
        LEFT JOIN stock_adjustments sa ON sa.id = sai.stock_adjustment_id`,
      )
      .run();
    return true;
  } catch {
    return false;
  }
}
