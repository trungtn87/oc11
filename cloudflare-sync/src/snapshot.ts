import { canonicalJson, sha256Hex } from "./hash";
import { getStoreId } from "./http";
import { ensureStockCachePopulated } from "./stock_cache";

const MAX_MONEY_JS_SAFE = Number.MAX_SAFE_INTEGER;

/**
 * Build the exact 6-group Android catalog snapshot matching backend/app/sync_data.py.
 * Uses `item_stock_cache` (zero secondary indexes) instead of scanning all 15,000+
 * `inventory_movements` and `purchase_receipt_items` rows on every pull.
 */
export async function handleSnapshot(request: Request, db: D1Database): Promise<Response> {
  const storeId = await getStoreId(db);
  await ensureStockCachePopulated(db);

  const [itemsRes, convRes, groupsRes, invRes, lastPurchaseRes, activeConvRes, fundsRes, suppRes] =
    await db.batch([
      db.prepare(`
        SELECT i.id, i.name, i.item_group_id, g.name AS item_group_name,
               i.default_unit_id, du.name AS default_unit_name,
               i.smallest_unit_id, su.name AS smallest_unit_name,
               i.note, i.is_active, i.is_stock_tracked
        FROM items AS i
        JOIN item_groups AS g ON g.id = i.item_group_id
        JOIN units AS du ON du.id = i.default_unit_id
        JOIN units AS su ON su.id = i.smallest_unit_id
        ORDER BY i.is_active DESC, i.name ASC
      `),
      db.prepare(`
        SELECT c.id, c.item_id, c.unit_id, u.name AS unit_name,
               c.quantity_in_smallest_unit, c.is_active
        FROM item_unit_conversions AS c
        JOIN units AS u ON u.id = c.unit_id
        ORDER BY c.item_id ASC, c.is_active DESC, c.id ASC
      `),
      db.prepare(`
        SELECT id, name, note, is_active
        FROM item_groups
        ORDER BY is_active DESC, name ASC
      `),
      db.prepare(`
        SELECT i.id AS item_id, i.name AS item_name, i.item_group_id, g.name AS item_group_name,
               i.smallest_unit_id, su.name AS smallest_unit_name,
               CASE WHEN dc.quantity_in_smallest_unit > 0 THEN du.name ELSE su.name END AS default_unit_name,
               CASE WHEN dc.quantity_in_smallest_unit > 0 THEN dc.quantity_in_smallest_unit ELSE 1 END
                 AS default_unit_conversion_factor,
               COALESCE(sc.stock_quantity, 0) AS stock_quantity,
               i.is_active, i.is_stock_tracked,
               COALESCE(sc.stock_revision, 0) AS stock_revision,
               sc.last_purchase_time,
               sc.last_purchase_receipt_code,
               sc.last_purchase_unit_id,
               sc.last_purchase_unit_name,
               sc.last_purchase_unit_price,
               CASE WHEN sc.last_purchase_conversion_factor > 0 THEN sc.last_purchase_conversion_factor END
                 AS last_purchase_conversion_factor,
               CASE WHEN sc.last_purchase_conversion_factor > 0
                    THEN 1.0 * sc.last_purchase_unit_price / sc.last_purchase_conversion_factor END
                 AS last_purchase_price_per_smallest_unit,
               sc.last_reconciled_at,
               sc.last_reconciled_quantity
        FROM items i
        JOIN item_groups g ON g.id = i.item_group_id
        JOIN units du ON du.id = i.default_unit_id
        JOIN units su ON su.id = i.smallest_unit_id
        LEFT JOIN item_unit_conversions dc ON dc.item_id = i.id AND dc.unit_id = i.default_unit_id
        LEFT JOIN item_stock_cache sc ON sc.item_id = i.id
      `),
      db.prepare(`
        SELECT i.id, i.default_unit_id,
               sc.last_purchase_unit_id AS unit_id,
               sc.last_purchase_unit_price AS unit_price,
               sc.last_purchase_conversion_factor AS conversion_factor,
               sc.last_purchase_time AS receipt_time,
               sc.last_purchase_receipt_code AS receipt_code
        FROM items i
        LEFT JOIN item_stock_cache sc ON sc.item_id = i.id
        ORDER BY i.id
      `),
      db.prepare(`
        SELECT c.item_id, c.unit_id, u.name AS unit_name, c.quantity_in_smallest_unit AS factor
        FROM item_unit_conversions c
        JOIN units u ON u.id = c.unit_id
        WHERE c.is_active = 1
        ORDER BY c.id
      `),
      db.prepare(`
        SELECT id, name, type, current_balance, is_active, is_default
        FROM fund_accounts
        ORDER BY is_default DESC, is_active DESC, name COLLATE NOCASE, id
      `),
      db.prepare(`
        SELECT id, name, phone
        FROM suppliers
        ORDER BY name COLLATE NOCASE, id
      `),
    ]);

  const convByItem = new Map<number, Array<Record<string, unknown>>>();
  for (const row of (convRes.results ?? []) as Array<Record<string, unknown>>) {
    const itemId = Number(row.item_id);
    const list = convByItem.get(itemId) ?? [];
    list.push({
      id: Number(row.id),
      item_id: itemId,
      unit_id: Number(row.unit_id),
      unit_name: row.unit_name,
      quantity_in_smallest_unit: Number(row.quantity_in_smallest_unit),
      is_active: Boolean(row.is_active),
    });
    convByItem.set(itemId, list);
  }

  const items = ((itemsRes.results ?? []) as Array<Record<string, unknown>>).map((row) => ({
    id: Number(row.id),
    name: row.name,
    item_group_id: Number(row.item_group_id),
    item_group_name: row.item_group_name,
    default_unit_id: Number(row.default_unit_id),
    default_unit_name: row.default_unit_name,
    smallest_unit_id: Number(row.smallest_unit_id),
    smallest_unit_name: row.smallest_unit_name,
    note: row.note ?? null,
    is_active: Boolean(row.is_active),
    is_stock_tracked: Boolean(row.is_stock_tracked),
    conversions: convByItem.get(Number(row.id)) ?? [],
  }));

  const item_groups = ((groupsRes.results ?? []) as Array<Record<string, unknown>>).map((row) => ({
    id: Number(row.id),
    name: row.name,
    note: row.note ?? null,
    is_active: Boolean(row.is_active),
  }));

  const inventory = ((invRes.results ?? []) as Array<Record<string, unknown>>)
    .map((row) => ({
      item_id: Number(row.item_id),
      item_name: String(row.item_name),
      item_group_id: Number(row.item_group_id),
      item_group_name: row.item_group_name,
      smallest_unit_id: Number(row.smallest_unit_id),
      smallest_unit_name: row.smallest_unit_name,
      default_unit_name: row.default_unit_name,
      default_unit_conversion_factor: Number(row.default_unit_conversion_factor),
      stock_quantity: Number(row.stock_quantity),
      is_active: Boolean(row.is_active),
      is_stock_tracked: Boolean(row.is_stock_tracked),
      stock_revision: Number(row.stock_revision),
      last_purchase_time: row.last_purchase_time ?? null,
      last_purchase_receipt_code: row.last_purchase_receipt_code ?? null,
      last_purchase_unit_id: row.last_purchase_unit_id === null ? null : Number(row.last_purchase_unit_id),
      last_purchase_unit_name: row.last_purchase_unit_name ?? null,
      last_purchase_unit_price: row.last_purchase_unit_price === null ? null : Number(row.last_purchase_unit_price),
      last_purchase_conversion_factor:
        row.last_purchase_conversion_factor === null ? null : Number(row.last_purchase_conversion_factor),
      last_purchase_price_per_smallest_unit:
        row.last_purchase_price_per_smallest_unit === null
          ? null
          : Number(row.last_purchase_price_per_smallest_unit),
      last_reconciled_at: row.last_reconciled_at ?? null,
      last_reconciled_quantity:
        row.last_reconciled_quantity === null ? null : Number(row.last_reconciled_quantity),
    }))
    .sort((a, b) => {
      if (a.stock_quantity !== b.stock_quantity) return a.stock_quantity - b.stock_quantity;
      const cmp = a.item_name.toLowerCase().localeCompare(b.item_name.toLowerCase());
      return cmp !== 0 ? cmp : a.item_id - b.item_id;
    });

  const activeConvsByItem = new Map<number, Array<{ unit_id: number; unit_name: string; factor: number }>>();
  for (const row of (activeConvRes.results ?? []) as Array<Record<string, unknown>>) {
    const itemId = Number(row.item_id);
    const list = activeConvsByItem.get(itemId) ?? [];
    list.push({
      unit_id: Number(row.unit_id),
      unit_name: String(row.unit_name),
      factor: Number(row.factor),
    });
    activeConvsByItem.set(itemId, list);
  }

  const purchase_defaults = ((lastPurchaseRes.results ?? []) as Array<Record<string, unknown>>).map(
    (item) => {
      const suggestions: Array<{ unit_id: number; unit_name: string; suggested_unit_price: number }> = [];
      const lastFactor = item.conversion_factor === null ? NaN : Number(item.conversion_factor);
      if (Number.isFinite(lastFactor) && lastFactor > 0) {
        const lastUnitId = Number(item.unit_id);
        const lastUnitPrice = Number(item.unit_price);
        const perSmallest = lastUnitPrice / lastFactor;
        for (const u of activeConvsByItem.get(Number(item.id)) ?? []) {
          let price: number;
          if (u.unit_id === lastUnitId) {
            price = Math.trunc(lastUnitPrice);
          } else {
            const estimate = perSmallest * u.factor;
            if (!Number.isFinite(estimate) || estimate < 0 || estimate > MAX_MONEY_JS_SAFE) continue;
            price = Math.floor(estimate + 0.5);
          }
          suggestions.push({
            unit_id: u.unit_id,
            unit_name: u.unit_name,
            suggested_unit_price: price,
          });
        }
      }
      return {
        item_id: Number(item.id),
        default_unit_id: Number(item.default_unit_id),
        last_purchase_time: item.receipt_time ?? null,
        last_purchase_receipt_code: item.receipt_code ?? null,
        last_purchase_unit_id: item.unit_id === null ? null : Number(item.unit_id),
        last_purchase_unit_price: item.unit_price === null ? null : Number(item.unit_price),
        unit_prices: suggestions,
      };
    },
  );

  const fund_accounts = ((fundsRes.results ?? []) as Array<Record<string, unknown>>).map((row) => ({
    id: Number(row.id),
    name: row.name,
    type: row.type,
    current_balance: Number(row.current_balance ?? 0),
    is_active: Boolean(row.is_active),
    is_default: Boolean(row.is_default),
  }));

  const suppliers = ((suppRes.results ?? []) as Array<Record<string, unknown>>).map((row) => ({
    id: Number(row.id),
    name: row.name,
    phone: row.phone ?? null,
  }));

  const data = {
    items,
    item_groups,
    inventory,
    purchase_defaults,
    fund_accounts,
    suppliers,
  };

  const body = canonicalJson(data, { ensureAscii: false });
  const etag = `"${await sha256Hex(body)}"`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    ETag: etag,
    "Cache-Control": "private, no-store",
    "X-OC11-PC": storeId,
  };

  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers });
}
