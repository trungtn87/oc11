import { canonicalJson, randomHex, sha256Hex } from "./hash";
import { jsonResponse, readJsonBody } from "./http";
import { getValidTableColumns } from "./pos_sync";
import { trackD1Usage } from "./quota";
import { refreshStockCacheForItems } from "./stock_cache";
import { businessDayFromTimestamp, dayKeyYmd, vietnamNow } from "./time";
import { ApiError, type Env, type SyncDevice } from "./types";

const MAX_MONEY = Number.MAX_SAFE_INTEGER;
const RECENT_PAID_LIMIT = 30;

interface PosMiniItemInput {
  menu_item_id: number;
  menu_item_option_id?: number | null;
  quantity: number;
  note?: string | null;
}

interface PreparedOrderLine {
  menu_item_id: number;
  menu_item_option_id: number | null;
  item_name_snapshot: string;
  option_name_snapshot: string | null;
  unit_name_snapshot: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  unit_cost_snapshot: number | null;
  cost_total_snapshot: number | null;
  note: string | null;
  print_to_kitchen: number;
  stock_skipped: number;
}

interface OrderRow {
  id: number;
  order_code: string;
  order_time: string;
  business_day: string;
  status: string;
  order_type: string;
  table_id: number | null;
  guest_count: number | null;
  kitchen_sent_at: string | null;
  customer_id: number | null;
  fund_account_id: number | null;
  settlement_status: string;
  total_amount: number;
  discount_amount?: number | null;
  discount_reason?: string | null;
  actual_received_amount: number | null;
  received_difference: number | null;
  payment_reference_code: string | null;
  paid_at: string | null;
  note: string | null;
  void_reason: string | null;
  voided_at: string | null;
  stock_processed_at: string | null;
  version: number;
  sync_uid: string | null;
  row_version: number;
  created_at?: string | null;
  updated_at?: string | null;
}

function cleanText(v: unknown, maxLen = 500): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

function roundHalfUp(v: number): number {
  return Math.floor(v + 0.5);
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function parseClientSyncId(raw: unknown): string {
  const id = cleanText(raw, 80);
  if (!id || id.length < 4) {
    throw new ApiError(422, "Thiếu mã đồng bộ client_sync_id hợp lệ.");
  }
  return id;
}

function parseOrderType(raw: unknown, fallback = "DINE_IN"): "DINE_IN" | "TAKEAWAY" {
  const val = String(raw ?? fallback).trim().toUpperCase();
  if (val === "DINE_IN" || val === "TAKEAWAY") return val;
  throw new ApiError(422, "Loại đơn không hợp lệ (chỉ chấp nhận DINE_IN hoặc TAKEAWAY).");
}

function parseSettlementStatus(raw: unknown): "PAID" | "DEBT" {
  const val = String(raw ?? "").trim().toUpperCase();
  if (val === "PAID" || val === "DEBT") return val;
  throw new ApiError(422, "Trạng thái thanh toán không hợp lệ (chỉ chấp nhận PAID hoặc DEBT).");
}

function parseItemsInput(raw: unknown): PosMiniItemInput[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ApiError(422, "Đơn hàng phải có ít nhất 1 món.");
  }
  if (raw.length > 200) {
    throw new ApiError(422, "Số dòng món vượt giới hạn cho phép.");
  }
  return raw.map((entry) => {
    const row = (entry ?? {}) as Record<string, unknown>;
    const menuItemId = Number(row.menu_item_id);
    const optionRaw = row.menu_item_option_id;
    const optionId =
      optionRaw === null || optionRaw === undefined || optionRaw === ""
        ? null
        : Number(optionRaw);
    const quantity = Number(row.quantity);
    if (!Number.isInteger(menuItemId) || menuItemId <= 0) {
      throw new ApiError(422, "Mã món ăn không hợp lệ.");
    }
    if (optionId !== null && (!Number.isInteger(optionId) || optionId <= 0)) {
      throw new ApiError(422, "Tùy chọn món ăn không hợp lệ.");
    }
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 10000) {
      throw new ApiError(422, "Số lượng món không hợp lệ.");
    }
    return {
      menu_item_id: menuItemId,
      menu_item_option_id: optionId,
      quantity,
      note: cleanText(row.note, 250),
    };
  });
}

async function resolveAuthoritativeLines(
  db: D1Database,
  itemsInput: PosMiniItemInput[],
): Promise<{ lines: PreparedOrderLine[]; grossTotal: number }> {
  const menuItemIds = [...new Set(itemsInput.map((i) => i.menu_item_id))];
  const optionIds = [
    ...new Set(
      itemsInput
        .map((i) => i.menu_item_option_id)
        .filter((id): id is number => typeof id === "number" && id !== null),
    ),
  ];

  const menuPlaceholders = menuItemIds.map(() => "?").join(",");
  const menuQuery = db
    .prepare(
      `SELECT mi.id, mi.name, mi.base_price, mi.reference_cost, mi.is_active, u.name AS unit_name
       FROM menu_items mi
       JOIN units u ON u.id = mi.sale_unit_id
       WHERE mi.id IN (${menuPlaceholders})`,
    )
    .bind(...menuItemIds)
    .all<{
      id: number;
      name: string;
      base_price: number;
      reference_cost: number | null;
      is_active: number;
      unit_name: string;
    }>();

  const optionQuery =
    optionIds.length > 0
      ? db
          .prepare(
            `SELECT mio.id, mio.menu_item_id, mio.extra_price, mio.reference_cost, mio.is_active,
                    so.name AS option_name
             FROM menu_item_options mio
             JOIN service_options so ON so.id = mio.service_option_id
             WHERE mio.id IN (${optionIds.map(() => "?").join(",")})`,
          )
          .bind(...optionIds)
          .all<{
            id: number;
            menu_item_id: number;
            extra_price: number;
            reference_cost: number | null;
            is_active: number;
            option_name: string;
          }>()
      : Promise.resolve({ results: [] });

  const [menuRes, optionRes] = await Promise.all([menuQuery, optionQuery]);
  const menuMap = new Map((menuRes.results ?? []).map((r) => [Number(r.id), r]));
  const optMap = new Map((optionRes.results ?? []).map((r) => [Number(r.id), r]));

  const lines: PreparedOrderLine[] = [];
  let grossTotal = 0;

  for (const input of itemsInput) {
    const mi = menuMap.get(input.menu_item_id);
    if (!mi) {
      throw new ApiError(404, `Không tìm thấy món ăn #${input.menu_item_id}.`);
    }
    if (!mi.is_active) {
      throw new ApiError(409, `Món "${mi.name}" đang ngừng bán.`);
    }

    let extraPrice = 0;
    let optionName: string | null = null;
    let unitCost: number | null = mi.reference_cost === null || mi.reference_cost === undefined ? null : Number(mi.reference_cost);

    const optionId = input.menu_item_option_id ?? null;
    if (optionId !== null) {
      const opt = optMap.get(optionId);
      if (!opt || Number(opt.menu_item_id) !== input.menu_item_id) {
        throw new ApiError(422, `Tùy chọn #${optionId} không thuộc món "${mi.name}".`);
      }
      if (!opt.is_active) {
        throw new ApiError(409, `Tùy chọn "${opt.option_name}" của món "${mi.name}" đang ngừng bán.`);
      }
      extraPrice = Number(opt.extra_price ?? 0);
      optionName = String(opt.option_name);
      if (opt.reference_cost !== null && opt.reference_cost !== undefined) {
        unitCost = Number(opt.reference_cost);
      }
    }

    const unitPrice = Number(mi.base_price ?? 0) + extraPrice;
    const lineTotal = roundHalfUp(unitPrice * input.quantity);
    if (!Number.isFinite(lineTotal) || lineTotal < 0 || lineTotal > MAX_MONEY) {
      throw new ApiError(422, `Thành tiền của món "${mi.name}" vượt giới hạn.`);
    }
    grossTotal += lineTotal;

    const costTotal = unitCost !== null ? round6(unitCost * input.quantity) : null;
    lines.push({
      menu_item_id: Number(mi.id),
      menu_item_option_id: optionId,
      item_name_snapshot: String(mi.name),
      option_name_snapshot: optionName,
      unit_name_snapshot: String(mi.unit_name),
      quantity: input.quantity,
      unit_price: unitPrice,
      line_total: lineTotal,
      unit_cost_snapshot: unitCost,
      cost_total_snapshot: costTotal,
      note: input.note ?? null,
      print_to_kitchen: 0,
      stock_skipped: 0,
    });
  }

  return { lines, grossTotal };
}

async function computeInventoryDeltas(
  db: D1Database,
  lines: Array<{ menu_item_id: number; quantity: number }>,
  orderCode: string,
  movementTime: string,
): Promise<{
  deltas: Array<{
    item_id: number;
    movement_time: string;
    quantity_delta: number;
    source_type: "SALE";
    source_line_id: null;
    note: string;
  }>;
  affectedItemIds: number[];
}> {
  const ingCols = await getValidTableColumns(db, "menu_item_ingredients");
  if (ingCols.size === 0 || !ingCols.has("menu_item_id") || !ingCols.has("item_id") || !ingCols.has("quantity")) {
    return { deltas: [], affectedItemIds: [] };
  }

  const menuItemIds = [...new Set(lines.map((l) => l.menu_item_id).filter((id) => Number.isInteger(id) && id > 0))];
  if (menuItemIds.length === 0) {
    return { deltas: [], affectedItemIds: [] };
  }

  const itemCols = await getValidTableColumns(db, "items");
  const stockFilter = itemCols.has("is_stock_tracked") ? "AND i.is_stock_tracked = 1" : "";
  const hasUnitId = ingCols.has("unit_id");

  const placeholders = menuItemIds.map(() => "?").join(",");
  const ingRows = await db
    .prepare(
      hasUnitId
        ? `SELECT mii.menu_item_id, mii.item_id, mii.quantity,
                  COALESCE(c.quantity_in_smallest_unit, 1) AS factor
           FROM menu_item_ingredients mii
           JOIN items i ON i.id = mii.item_id
           LEFT JOIN item_unit_conversions c ON c.item_id = mii.item_id AND c.unit_id = mii.unit_id
           WHERE mii.menu_item_id IN (${placeholders}) ${stockFilter}`
        : `SELECT mii.menu_item_id, mii.item_id, mii.quantity, 1 AS factor
           FROM menu_item_ingredients mii
           JOIN items i ON i.id = mii.item_id
           WHERE mii.menu_item_id IN (${placeholders}) ${stockFilter}`,
    )
      .bind(...menuItemIds)
      .all<{ menu_item_id: number; item_id: number; quantity: number; factor: number }>();

  const ingByMenuItem = new Map<number, Array<{ item_id: number; qty_smallest: number }>>();
  for (const r of ingRows.results ?? []) {
    const mid = Number(r.menu_item_id);
    const list = ingByMenuItem.get(mid) ?? [];
    list.push({
      item_id: Number(r.item_id),
      qty_smallest: Number(r.quantity) * Number(r.factor || 1),
    });
    ingByMenuItem.set(mid, list);
  }

  const totalsByItem = new Map<number, number>();
  for (const line of lines) {
    const ings = ingByMenuItem.get(line.menu_item_id);
    if (!ings) continue;
    for (const ing of ings) {
      const consume = line.quantity * ing.qty_smallest;
      if (consume > 0) {
        totalsByItem.set(ing.item_id, (totalsByItem.get(ing.item_id) ?? 0) + consume);
      }
    }
  }

  const deltas: Array<{
    item_id: number;
    movement_time: string;
    quantity_delta: number;
    source_type: "SALE";
    source_line_id: null;
    note: string;
  }> = [];
  const affectedItemIds: number[] = [];

  for (const [itemId, totalConsume] of totalsByItem.entries()) {
    const qtyDelta = -round6(totalConsume);
    if (qtyDelta === 0) continue;
    affectedItemIds.push(itemId);
    deltas.push({
      item_id: itemId,
      movement_time: movementTime,
      quantity_delta: qtyDelta,
      source_type: "SALE",
      source_line_id: null,
      note: `Bán hàng ${orderCode}`,
    });
  }

  return { deltas, affectedItemIds };
}

async function nextMobileOrderCode(db: D1Database): Promise<string> {
  const row = await db
    .prepare(
      `SELECT COALESCE(MAX(CAST(substr(order_code, 3) AS INTEGER)), 0) + 1 AS next_num
       FROM sales_orders
       WHERE order_code LIKE 'MB%'`,
    )
    .first<{ next_num: number }>();
  const nextNum = Math.max(1, Number(row?.next_num ?? 1));
  return `MB${String(nextNum).padStart(6, "0")}`;
}

async function nextIncomeReferenceCode(db: D1Database, timestamp: string): Promise<string> {
  const dayKey = dayKeyYmd(timestamp);
  const prefix = `PT-MB-${dayKey}-`;
  const row = await db
    .prepare(
      `SELECT COALESCE(MAX(CAST(substr(reference_code, ?) AS INTEGER)), 0) + 1 AS next_num
       FROM fund_transactions
       WHERE direction = 'IN' AND reference_code LIKE ?`,
    )
    .bind(prefix.length + 1, `${prefix}%`)
    .first<{ next_num: number }>();
  return `${prefix}${String(row?.next_num ?? 1).padStart(3, "0")}`;
}

async function findExistingOrder(
  db: D1Database,
  ref: { order_id?: unknown; order_code?: unknown; sync_uid?: unknown },
): Promise<{ order: OrderRow | null; explicitLookup: boolean }> {
  const orderId = ref.order_id !== undefined && ref.order_id !== null && ref.order_id !== "" ? Number(ref.order_id) : null;
  const orderCode = cleanText(ref.order_code, 64);
  const syncUid = cleanText(ref.sync_uid, 128);

  if (orderId !== null) {
    if (!Number.isInteger(orderId) || orderId <= 0) {
      throw new ApiError(422, "order_id không hợp lệ.");
    }
    const row = await db.prepare("SELECT * FROM sales_orders WHERE id = ? LIMIT 1").bind(orderId).first<OrderRow>();
    return { order: row ?? null, explicitLookup: true };
  }
  if (orderCode) {
    const row = await db
      .prepare("SELECT * FROM sales_orders WHERE order_code = ? LIMIT 1")
      .bind(orderCode)
      .first<OrderRow>();
    return { order: row ?? null, explicitLookup: true };
  }
  if (syncUid) {
    const row = await db
      .prepare("SELECT * FROM sales_orders WHERE sync_uid = ? LIMIT 1")
      .bind(syncUid)
      .first<OrderRow>();
    return { order: row ?? null, explicitLookup: false };
  }
  return { order: null, explicitLookup: false };
}

function attachItemsToOrders(
  orders: Array<Record<string, unknown>>,
  itemRows: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const itemsByOrder = new Map<number, Array<Record<string, unknown>>>();
  for (const row of itemRows) {
    const oid = Number(row.sales_order_id);
    const list = itemsByOrder.get(oid) ?? [];
    list.push({
      id: Number(row.id),
      sales_order_id: oid,
      menu_item_id: row.menu_item_id === null ? null : Number(row.menu_item_id),
      menu_item_option_id: row.menu_item_option_id === null ? null : Number(row.menu_item_option_id),
      item_name_snapshot: String(row.item_name_snapshot ?? ""),
      option_name_snapshot: row.option_name_snapshot ? String(row.option_name_snapshot) : null,
      unit_name_snapshot: String(row.unit_name_snapshot ?? ""),
      quantity: Number(row.quantity ?? 0),
      unit_price: Number(row.unit_price ?? 0),
      line_total: Number(row.line_total ?? 0),
      unit_cost_snapshot: row.unit_cost_snapshot === null || row.unit_cost_snapshot === undefined ? null : Number(row.unit_cost_snapshot),
      cost_total_snapshot: row.cost_total_snapshot === null || row.cost_total_snapshot === undefined ? null : Number(row.cost_total_snapshot),
      note: row.note ? String(row.note) : null,
      print_to_kitchen: Number(row.print_to_kitchen ?? 0),
      stock_skipped: Number(row.stock_skipped ?? 0),
    });
    itemsByOrder.set(oid, list);
  }
  return orders.map((o) => formatOrder(o, itemsByOrder.get(Number(o.id)) ?? []));
}

function formatOrder(o: Record<string, unknown>, items: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    id: Number(o.id),
    order_code: String(o.order_code),
    order_time: String(o.order_time),
    business_day: String(o.business_day ?? businessDayFromTimestamp(String(o.order_time ?? ""))),
    status: String(o.status),
    order_type: String(o.order_type ?? "DINE_IN"),
    table_id: o.table_id === null || o.table_id === undefined ? null : Number(o.table_id),
    guest_count: o.guest_count === null || o.guest_count === undefined ? 0 : Number(o.guest_count),
    customer_id: o.customer_id === null || o.customer_id === undefined ? null : Number(o.customer_id),
    fund_account_id: o.fund_account_id === null || o.fund_account_id === undefined ? null : Number(o.fund_account_id),
    settlement_status: String(o.settlement_status ?? (o.status === "PAID" ? "PAID" : "DEBT")),
    total_amount: Number(o.total_amount ?? 0),
    discount_amount: Number(o.discount_amount ?? 0),
    discount_reason: o.discount_reason ? String(o.discount_reason) : null,
    actual_received_amount:
      o.actual_received_amount === null || o.actual_received_amount === undefined
        ? null
        : Number(o.actual_received_amount),
    received_difference: Number(o.received_difference ?? 0),
    payment_reference_code: o.payment_reference_code ? String(o.payment_reference_code) : null,
    paid_at: o.paid_at ? String(o.paid_at) : null,
    note: o.note ? String(o.note) : null,
    void_reason: o.void_reason ? String(o.void_reason) : null,
    voided_at: o.voided_at ? String(o.voided_at) : null,
    stock_processed_at: o.stock_processed_at ? String(o.stock_processed_at) : null,
    version: Number(o.version ?? 0),
    sync_uid: o.sync_uid ? String(o.sync_uid) : null,
    items,
  };
}

async function fetchFullOrder(db: D1Database, orderCode: string): Promise<Record<string, unknown>> {
  const [orderRes, itemsRes] = await db.batch([
    db.prepare("SELECT * FROM sales_orders WHERE order_code = ? LIMIT 1").bind(orderCode),
    db
      .prepare(
        `SELECT * FROM sales_order_items
         WHERE sales_order_id = (SELECT id FROM sales_orders WHERE order_code = ? LIMIT 1)
         ORDER BY id ASC`,
      )
      .bind(orderCode),
  ]);
  const orderRow = ((orderRes.results ?? [])[0] ?? null) as Record<string, unknown> | null;
  if (!orderRow) {
    throw new ApiError(500, "Không đọc lại được đơn hàng vừa lưu.");
  }
  const items = ((itemsRes.results ?? []) as Array<Record<string, unknown>>).map((row) => ({
    id: Number(row.id),
    sales_order_id: Number(row.sales_order_id),
    menu_item_id: row.menu_item_id === null ? null : Number(row.menu_item_id),
    menu_item_option_id: row.menu_item_option_id === null ? null : Number(row.menu_item_option_id),
    item_name_snapshot: String(row.item_name_snapshot ?? ""),
    option_name_snapshot: row.option_name_snapshot ? String(row.option_name_snapshot) : null,
    unit_name_snapshot: String(row.unit_name_snapshot ?? ""),
    quantity: Number(row.quantity ?? 0),
    unit_price: Number(row.unit_price ?? 0),
    line_total: Number(row.line_total ?? 0),
    unit_cost_snapshot: row.unit_cost_snapshot === null || row.unit_cost_snapshot === undefined ? null : Number(row.unit_cost_snapshot),
    cost_total_snapshot: row.cost_total_snapshot === null || row.cost_total_snapshot === undefined ? null : Number(row.cost_total_snapshot),
    note: row.note ? String(row.note) : null,
    print_to_kitchen: Number(row.print_to_kitchen ?? 0),
    stock_skipped: Number(row.stock_skipped ?? 0),
  }));
  return formatOrder(orderRow, items);
}

async function checkIdempotency(
  db: D1Database,
  clientSyncId: string,
  digest: string,
): Promise<{ duplicate: true; order: Record<string, unknown> | null; server_seq: number } | null> {
  const prev = await db
    .prepare("SELECT payload_hash, server_seq, result_json FROM sync_applied_ops WHERE client_sync_id = ? LIMIT 1")
    .bind(clientSyncId)
    .first<{ payload_hash: string; server_seq: number; result_json: string }>();

  if (!prev) return null;
  if (prev.payload_hash !== digest) {
    throw new ApiError(409, {
      code: "SYNC_ID_REUSED",
      message: "Mã đồng bộ client_sync_id đã được dùng cho một nội dung khác.",
    });
  }
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(prev.result_json) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  const orderCode = parsed.order_code ? String(parsed.order_code) : null;
  const order = orderCode ? await fetchFullOrder(db, orderCode).catch(() => null) : null;
  return { duplicate: true, order, server_seq: Number(prev.server_seq ?? 0) };
}

async function validateActiveTable(
  db: D1Database,
  tableId: number,
  excludeOrderId?: number,
): Promise<void> {
  const table = await db
    .prepare("SELECT id, name, is_active FROM restaurant_tables WHERE id = ? LIMIT 1")
    .bind(tableId)
    .first<{ id: number; name: string; is_active: number }>();
  if (!table) {
    throw new ApiError(404, `Không tìm thấy bàn #${tableId}.`);
  }
  if (!table.is_active) {
    throw new ApiError(409, `Bàn "${table.name}" đang ngừng sử dụng.`);
  }
  const busy = await db
    .prepare(
      excludeOrderId
        ? "SELECT order_code FROM sales_orders WHERE status = 'OPEN' AND table_id = ? AND id != ? LIMIT 1"
        : "SELECT order_code FROM sales_orders WHERE status = 'OPEN' AND table_id = ? LIMIT 1",
    )
    .bind(...(excludeOrderId ? [tableId, excludeOrderId] : [tableId]))
    .first<{ order_code: string }>();
  if (busy) {
    throw new ApiError(409, `Bàn "${table.name}" đang có đơn mở (${busy.order_code}).`);
  }
}

export async function handlePosMiniBootstrap(
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const nowVn = vietnamNow();
  const bizDay = businessDayFromTimestamp(nowVn);
  const storeName = env.STORE_NAME ?? "Quán Ốc 11";

  const [
    areasRes,
    tablesRes,
    menuGroupsRes,
    menuItemsRes,
    menuOptsRes,
    fundsRes,
    openOrdersRes,
    recentPaidRes,
    itemsRes,
  ] = await env.DB.batch([
    env.DB.prepare(
      "SELECT id, name, display_order FROM restaurant_areas WHERE is_active = 1 ORDER BY display_order ASC, id ASC",
    ),
    env.DB.prepare(
      "SELECT id, area_id, name, seats, display_order FROM restaurant_tables WHERE is_active = 1 ORDER BY area_id ASC, display_order ASC, id ASC",
    ),
    env.DB.prepare(
      "SELECT id, name, display_order FROM menu_groups WHERE is_active = 1 ORDER BY display_order ASC, id ASC",
    ),
    env.DB.prepare(
      `SELECT mi.id, mi.name, mi.menu_group_id, mi.sale_unit_id, u.name AS unit_name,
              mi.base_price, mi.display_order, mi.note
       FROM menu_items mi
       JOIN units u ON u.id = mi.sale_unit_id
       WHERE mi.is_active = 1
       ORDER BY mi.display_order ASC, mi.name COLLATE NOCASE, mi.id ASC`,
    ),
    env.DB.prepare(
      `SELECT mio.id, mio.menu_item_id, mio.service_option_id, so.name AS option_name,
              mio.extra_price, mio.display_order
       FROM menu_item_options mio
       JOIN service_options so ON so.id = mio.service_option_id
       WHERE mio.is_active = 1
       ORDER BY mio.menu_item_id ASC, mio.display_order ASC, mio.id ASC`,
    ),
    env.DB.prepare(
      `SELECT id, name, type, current_balance, is_default
       FROM fund_accounts
       WHERE is_active = 1
       ORDER BY is_default DESC, type ASC, id ASC`,
    ),
    env.DB.prepare(
      "SELECT * FROM sales_orders WHERE status = 'OPEN' ORDER BY order_time DESC, id DESC",
    ),
    env.DB.prepare(
      `SELECT * FROM sales_orders
       WHERE status = 'PAID' AND business_day = ?
       ORDER BY paid_at DESC, id DESC
       LIMIT ?`,
    ).bind(bizDay, RECENT_PAID_LIMIT),
    env.DB.prepare(
      `SELECT * FROM sales_order_items
       WHERE sales_order_id IN (
         SELECT id FROM sales_orders WHERE status = 'OPEN'
         UNION
         SELECT id FROM (
           SELECT id FROM sales_orders
           WHERE status = 'PAID' AND business_day = ?
           ORDER BY paid_at DESC, id DESC
           LIMIT ?
         )
       )
       ORDER BY sales_order_id ASC, id ASC`,
    ).bind(bizDay, RECENT_PAID_LIMIT),
  ]);

  const itemRows = (itemsRes.results ?? []) as Array<Record<string, unknown>>;
  const openOrders = attachItemsToOrders((openOrdersRes.results ?? []) as Array<Record<string, unknown>>, itemRows);
  const recentPaidOrders = attachItemsToOrders((recentPaidRes.results ?? []) as Array<Record<string, unknown>>, itemRows);

  const areas = ((areasRes.results ?? []) as Array<Record<string, unknown>>).map((r) => ({
    id: Number(r.id),
    name: String(r.name),
    display_order: Number(r.display_order ?? 0),
  }));
  const tables = ((tablesRes.results ?? []) as Array<Record<string, unknown>>).map((r) => ({
    id: Number(r.id),
    area_id: Number(r.area_id),
    name: String(r.name),
    seats: Number(r.seats ?? 0),
    display_order: Number(r.display_order ?? 0),
  }));
  const menuGroups = ((menuGroupsRes.results ?? []) as Array<Record<string, unknown>>).map((r) => ({
    id: Number(r.id),
    name: String(r.name),
    display_order: Number(r.display_order ?? 0),
  }));
  const menuItems = ((menuItemsRes.results ?? []) as Array<Record<string, unknown>>).map((r) => ({
    id: Number(r.id),
    name: String(r.name),
    menu_group_id: Number(r.menu_group_id),
    sale_unit_id: Number(r.sale_unit_id),
    unit_name: String(r.unit_name),
    base_price: Number(r.base_price ?? 0),
    display_order: Number(r.display_order ?? 0),
    note: r.note ? String(r.note) : null,
  }));
  const menuItemOptions = ((menuOptsRes.results ?? []) as Array<Record<string, unknown>>).map((r) => ({
    id: Number(r.id),
    menu_item_id: Number(r.menu_item_id),
    service_option_id: Number(r.service_option_id),
    option_name: String(r.option_name),
    extra_price: Number(r.extra_price ?? 0),
    display_order: Number(r.display_order ?? 0),
  }));
  const fundAccounts = ((fundsRes.results ?? []) as Array<Record<string, unknown>>).map((r) => ({
    id: Number(r.id),
    name: String(r.name),
    type: String(r.type),
    current_balance: Number(r.current_balance ?? 0),
    is_default: Number(r.is_default ?? 0) === 1,
  }));

  trackD1Usage(env.DB, ctx ?? null, {
    workerRequests: 1,
    rowsRead:
      areas.length +
      tables.length +
      menuGroups.length +
      menuItems.length +
      menuItemOptions.length +
      fundAccounts.length +
      openOrders.length +
      recentPaidOrders.length +
      itemRows.length,
  });

  return jsonResponse({
    store_name: storeName,
    business_day: bizDay,
    areas,
    tables,
    menu_groups: menuGroups,
    menu_items: menuItems,
    menu_item_options: menuItemOptions,
    fund_accounts: fundAccounts,
    open_orders: openOrders,
    recent_paid_orders: recentPaidOrders,
  });
}

export async function handlePosMiniOrders(
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const nowVn = vietnamNow();
  const bizDay = businessDayFromTimestamp(nowVn);

  const [openOrdersRes, recentPaidRes, itemsRes] = await env.DB.batch([
    env.DB.prepare(
      "SELECT * FROM sales_orders WHERE status = 'OPEN' ORDER BY order_time DESC, id DESC",
    ),
    env.DB.prepare(
      `SELECT * FROM sales_orders
       WHERE status = 'PAID' AND business_day = ?
       ORDER BY paid_at DESC, id DESC
       LIMIT ?`,
    ).bind(bizDay, RECENT_PAID_LIMIT),
    env.DB.prepare(
      `SELECT * FROM sales_order_items
       WHERE sales_order_id IN (
         SELECT id FROM sales_orders WHERE status = 'OPEN'
         UNION
         SELECT id FROM (
           SELECT id FROM sales_orders
           WHERE status = 'PAID' AND business_day = ?
           ORDER BY paid_at DESC, id DESC
           LIMIT ?
         )
       )
       ORDER BY sales_order_id ASC, id ASC`,
    ).bind(bizDay, RECENT_PAID_LIMIT),
  ]);

  const itemRows = (itemsRes.results ?? []) as Array<Record<string, unknown>>;
  const openOrders = attachItemsToOrders((openOrdersRes.results ?? []) as Array<Record<string, unknown>>, itemRows);
  const recentPaidOrders = attachItemsToOrders((recentPaidRes.results ?? []) as Array<Record<string, unknown>>, itemRows);

  trackD1Usage(env.DB, ctx ?? null, {
    workerRequests: 1,
    rowsRead: openOrders.length + recentPaidOrders.length + itemRows.length,
  });

  return jsonResponse({
    business_day: bizDay,
    open_orders: openOrders,
    recent_paid_orders: recentPaidOrders,
  });
}

export async function handlePosMiniSaveOrder(
  request: Request,
  env: Env,
  device: SyncDevice,
  ctx?: ExecutionContext,
): Promise<{ response: Response; receivedCount: number }> {
  const body = await readJsonBody<{
    client_sync_id?: unknown;
    order_id?: unknown;
    order_code?: unknown;
    sync_uid?: unknown;
    order_type?: unknown;
    table_id?: unknown;
    note?: unknown;
    items?: unknown;
  }>(request, 256_000);

  const clientSyncId = parseClientSyncId(body.client_sync_id);
  const digest = await sha256Hex(canonicalJson(body));
  const dup = await checkIdempotency(env.DB, clientSyncId, digest);
  if (dup) {
    return {
      response: jsonResponse({ ok: true, duplicate: true, order: dup.order, server_seq: dup.server_seq }),
      receivedCount: 0,
    };
  }

  const itemsInput = parseItemsInput(body.items);
  const { order: existing, explicitLookup } = await findExistingOrder(env.DB, body);
  if (explicitLookup && !existing) {
    throw new ApiError(404, "Không tìm thấy đơn hàng để cập nhật.");
  }
  if (existing && existing.status !== "OPEN") {
    throw new ApiError(409, `Đơn ${existing.order_code} không ở trạng thái OPEN nên không thể chỉnh sửa.`);
  }

  const orderType = parseOrderType(body.order_type, existing?.order_type ?? "DINE_IN");
  const tableIdRaw = body.table_id !== undefined ? body.table_id : existing?.table_id;
  const tableId =
    orderType === "TAKEAWAY" || tableIdRaw === null || tableIdRaw === undefined || tableIdRaw === ""
      ? null
      : Number(tableIdRaw);
  if (tableId !== null && (!Number.isInteger(tableId) || tableId <= 0)) {
    throw new ApiError(422, "table_id không hợp lệ.");
  }

  const [{ lines, grossTotal }, orderCols] = await Promise.all([
    resolveAuthoritativeLines(env.DB, itemsInput),
    getValidTableColumns(env.DB, "sales_orders"),
    tableId !== null ? validateActiveTable(env.DB, tableId, existing?.id) : Promise.resolve(),
  ]);

  const nowVn = vietnamNow();
  const bizDay = existing ? String(existing.business_day || businessDayFromTimestamp(existing.order_time)) : businessDayFromTimestamp(nowVn);
  const orderTime = existing ? existing.order_time : nowVn;
  const orderCode = existing ? existing.order_code : await nextMobileOrderCode(env.DB);
  const syncUid = existing?.sync_uid || cleanText(body.sync_uid, 128) || `mobile-order-${randomHex(16)}`;
  const note = body.note !== undefined ? cleanText(body.note, 500) : (existing?.note ?? null);
  const nextVersion = existing ? Number(existing.version ?? 0) + 1 : 1;
  const hasDiscountCols = orderCols.has("discount_amount") && orderCols.has("discount_reason");
  const existingDiscount = hasDiscountCols ? Math.max(0, Number(existing?.discount_amount ?? 0)) : 0;
  const totalAmount = Math.max(0, grossTotal - Math.min(existingDiscount, grossTotal));

  const orderIdExpr = "(SELECT id FROM sales_orders WHERE order_code = ?)";
  const stmts: D1PreparedStatement[] = [];

  if (existing) {
    stmts.push(
      env.DB.prepare(
        `UPDATE sales_orders SET
          order_type = ?, table_id = ?, note = ?, total_amount = ?,
          version = ?, sync_uid = ?,
          row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'OPEN'`,
      ).bind(orderType, tableId, note, totalAmount, nextVersion, syncUid, existing.id),
    );
    stmts.push(
      env.DB.prepare("DELETE FROM sales_order_items WHERE sales_order_id = ?").bind(existing.id),
    );
  } else {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO sales_orders (
          order_code, order_time, business_day, status, order_type, table_id,
          guest_count, settlement_status, total_amount, received_difference,
          note, version, sync_uid,${hasDiscountCols ? " discount_amount, discount_reason," : ""}
          row_version, created_at, updated_at
        ) VALUES (?, ?, ?, 'OPEN', ?, ?, 0, 'DEBT', ?, 0, ?, ?, ?,${
          hasDiscountCols ? " 0, NULL," : ""
        } 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      ).bind(orderCode, orderTime, bizDay, orderType, tableId, totalAmount, note, nextVersion, syncUid),
    );
  }

  for (const line of lines) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO sales_order_items (
          sales_order_id, menu_item_id, menu_item_option_id,
          item_name_snapshot, option_name_snapshot, unit_name_snapshot,
          quantity, unit_price, line_total, unit_cost_snapshot,
          cost_total_snapshot, note, print_to_kitchen, stock_skipped
        ) VALUES (${existing ? "?" : orderIdExpr}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
      ).bind(
        existing ? existing.id : orderCode,
        line.menu_item_id,
        line.menu_item_option_id,
        line.item_name_snapshot,
        line.option_name_snapshot,
        line.unit_name_snapshot,
        line.quantity,
        line.unit_price,
        line.line_total,
        line.unit_cost_snapshot,
        line.cost_total_snapshot,
        line.note,
      ),
    );
  }

  const oplogPayload = {
    order_code: orderCode,
    order_time: orderTime,
    business_day: bizDay,
    status: "OPEN",
    order_type: orderType,
    table_id: tableId,
    guest_count: existing?.guest_count ?? 0,
    customer_id: existing?.customer_id ?? null,
    fund_account_id: null,
    settlement_status: "DEBT",
    total_amount: totalAmount,
    discount_amount: hasDiscountCols ? Math.min(existingDiscount, grossTotal) : 0,
    discount_reason: hasDiscountCols ? (existing?.discount_reason ?? null) : null,
    actual_received_amount: null,
    received_difference: 0,
    payment_reference_code: null,
    paid_at: null,
    note,
    void_reason: null,
    voided_at: null,
    stock_processed_at: null,
    version: nextVersion,
    sync_uid: syncUid,
    source_device_id: device.device_id,
    items: lines,
    fund_transactions: [],
    inventory_deltas: [],
  };

  stmts.push(
    env.DB.prepare(
      `INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json)
       VALUES (?, ?, 'SALES_ORDER', 'MOBILE_POS_ORDER_UPSERT', ?, ?)`,
    ).bind(clientSyncId, device.device_id, syncUid, JSON.stringify(oplogPayload)),
    env.DB.prepare(
      `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
       VALUES (?, ?, 'MOBILE_POS_ORDER_UPSERT', ?, (SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?), ?)`,
    ).bind(
      clientSyncId,
      device.device_id,
      digest,
      clientSyncId,
      JSON.stringify({ status: "APPLIED", order_code: orderCode }),
    ),
  );

  await env.DB.batch(stmts);
  const [order, seqRow] = await Promise.all([
    fetchFullOrder(env.DB, orderCode),
    env.DB.prepare("SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?")
      .bind(clientSyncId)
      .first<{ server_seq: number }>(),
  ]);

  trackD1Usage(env.DB, ctx ?? null, {
    workerRequests: 1,
    rowsRead: itemsInput.length * 2 + 6,
    rowsWritten: 4 + lines.length * 2,
  });

  return {
    response: jsonResponse({ ok: true, order, server_seq: Number(seqRow?.server_seq ?? 0) }),
    receivedCount: 1,
  };
}

export async function handlePosMiniPayOrder(
  request: Request,
  env: Env,
  device: SyncDevice,
  ctx?: ExecutionContext,
): Promise<{ response: Response; receivedCount: number }> {
  const body = await readJsonBody<{
    client_sync_id?: unknown;
    order_id?: unknown;
    order_code?: unknown;
    sync_uid?: unknown;
    order_type?: unknown;
    table_id?: unknown;
    note?: unknown;
    items?: unknown;
    settlement_status?: unknown;
    fund_account_id?: unknown;
    discount_amount?: unknown;
    discount_reason?: unknown;
    actual_received_amount?: unknown;
  }>(request, 256_000);

  const clientSyncId = parseClientSyncId(body.client_sync_id);
  const digest = await sha256Hex(canonicalJson(body));
  const dup = await checkIdempotency(env.DB, clientSyncId, digest);
  if (dup) {
    return {
      response: jsonResponse({ ok: true, duplicate: true, order: dup.order, server_seq: dup.server_seq }),
      receivedCount: 0,
    };
  }

  const settlementStatus = parseSettlementStatus(body.settlement_status);
  const { order: existing, explicitLookup } = await findExistingOrder(env.DB, body);
  if (explicitLookup && !existing) {
    throw new ApiError(404, "Không tìm thấy đơn hàng để thanh toán.");
  }
  if (existing && existing.status !== "OPEN") {
    throw new ApiError(409, `Đơn ${existing.order_code} không ở trạng thái OPEN nên không thể thanh toán.`);
  }

  const hasNewItems = body.items !== undefined && body.items !== null;
  if (!existing && !hasNewItems) {
    throw new ApiError(422, "Cần cung cấp danh sách món (items) khi tạo và thanh toán đơn mới.");
  }

  const orderType = parseOrderType(body.order_type, existing?.order_type ?? "DINE_IN");
  const tableIdRaw = body.table_id !== undefined ? body.table_id : existing?.table_id;
  const tableId =
    orderType === "TAKEAWAY" || tableIdRaw === null || tableIdRaw === undefined || tableIdRaw === ""
      ? null
      : Number(tableIdRaw);
  if (tableId !== null && (!Number.isInteger(tableId) || tableId <= 0)) {
    throw new ApiError(422, "table_id không hợp lệ.");
  }

  let linesToPersist: PreparedOrderLine[] | null = null;
  let allLinesForOplog: PreparedOrderLine[] = [];
  let grossTotal = 0;

  const orderCols = await getValidTableColumns(env.DB, "sales_orders");
  const hasDiscountCols = orderCols.has("discount_amount") && orderCols.has("discount_reason");

  if (tableId !== null) {
    await validateActiveTable(env.DB, tableId, existing?.id);
  }

  if (hasNewItems) {
    const itemsInput = parseItemsInput(body.items);
    const resolved = await resolveAuthoritativeLines(env.DB, itemsInput);
    linesToPersist = resolved.lines;
    allLinesForOplog = resolved.lines;
    grossTotal = resolved.grossTotal;
  } else if (existing) {
    const existingItemsRes = await env.DB.prepare(
      "SELECT * FROM sales_order_items WHERE sales_order_id = ? ORDER BY id ASC",
    )
      .bind(existing.id)
      .all<Record<string, unknown>>();
    const existingItems = existingItemsRes.results ?? [];
    if (existingItems.length === 0) {
      throw new ApiError(422, `Đơn ${existing.order_code} chưa có món để thanh toán.`);
    }
    allLinesForOplog = existingItems.map((row) => ({
      menu_item_id: Number(row.menu_item_id),
      menu_item_option_id: row.menu_item_option_id === null ? null : Number(row.menu_item_option_id),
      item_name_snapshot: String(row.item_name_snapshot ?? ""),
      option_name_snapshot: row.option_name_snapshot ? String(row.option_name_snapshot) : null,
      unit_name_snapshot: String(row.unit_name_snapshot ?? ""),
      quantity: Number(row.quantity ?? 0),
      unit_price: Number(row.unit_price ?? 0),
      line_total: Number(row.line_total ?? 0),
      unit_cost_snapshot: row.unit_cost_snapshot === null || row.unit_cost_snapshot === undefined ? null : Number(row.unit_cost_snapshot),
      cost_total_snapshot: row.cost_total_snapshot === null || row.cost_total_snapshot === undefined ? null : Number(row.cost_total_snapshot),
      note: row.note ? String(row.note) : null,
      print_to_kitchen: Number(row.print_to_kitchen ?? 0),
      stock_skipped: Number(row.stock_skipped ?? 0),
    }));
    grossTotal = allLinesForOplog.reduce((sum, l) => sum + l.line_total, 0);
  }

  const discountAmount =
    body.discount_amount !== undefined && body.discount_amount !== null
      ? Number(body.discount_amount)
      : hasDiscountCols
        ? Math.max(0, Number(existing?.discount_amount ?? 0))
        : 0;
  if (!Number.isInteger(discountAmount) || discountAmount < 0 || discountAmount > grossTotal) {
    throw new ApiError(422, "Giảm giá (discount_amount) phải là số nguyên từ 0 đến tổng tiền món.");
  }
  const discountReason =
    body.discount_reason !== undefined
      ? cleanText(body.discount_reason, 250)
      : hasDiscountCols
        ? (existing?.discount_reason ?? null)
        : null;
  const netTotal = grossTotal - discountAmount;

  let fundAccountId: number | null = null;
  let fundAccountBalanceBefore = 0;
  let actualReceivedAmount: number | null = null;
  let receivedDifference = 0;
  let paymentRefCode: string | null = null;
  let saleCategoryId: number | null = null;

  const nowVn = vietnamNow();
  const bizDay = existing ? String(existing.business_day || businessDayFromTimestamp(existing.order_time)) : businessDayFromTimestamp(nowVn);
  const orderTime = existing ? existing.order_time : nowVn;
  const orderCode = existing ? existing.order_code : await nextMobileOrderCode(env.DB);
  const syncUid = existing?.sync_uid || cleanText(body.sync_uid, 128) || `mobile-order-${randomHex(16)}`;
  const note = body.note !== undefined ? cleanText(body.note, 500) : (existing?.note ?? null);
  const nextVersion = existing ? Number(existing.version ?? 0) + 1 : 1;

  if (settlementStatus === "PAID") {
    const rawFundId = Number(body.fund_account_id);
    if (!Number.isInteger(rawFundId) || rawFundId <= 0) {
      throw new ApiError(422, "Thanh toán ngay cần chọn quỹ/tài khoản (fund_account_id) hợp lệ.");
    }
    const [acc, cat, refCode] = await Promise.all([
      env.DB.prepare("SELECT id, name, current_balance, is_active FROM fund_accounts WHERE id = ? LIMIT 1")
        .bind(rawFundId)
        .first<{ id: number; name: string; current_balance: number; is_active: number }>(),
      env.DB.prepare(
        "SELECT id FROM fund_transaction_categories WHERE name = ? COLLATE NOCASE AND direction = 'IN' LIMIT 1",
      )
        .bind("Bán hàng")
        .first<{ id: number }>(),
      nextIncomeReferenceCode(env.DB, nowVn),
    ]);
    if (!acc) {
      throw new ApiError(404, `Không tìm thấy quỹ/tài khoản #${rawFundId}.`);
    }
    if (!acc.is_active) {
      throw new ApiError(409, `Quỹ/tài khoản "${acc.name}" đang ngừng sử dụng.`);
    }
    fundAccountId = acc.id;
    fundAccountBalanceBefore = Number(acc.current_balance ?? 0);
    saleCategoryId = cat?.id ?? null;
    paymentRefCode = refCode;

    if (body.actual_received_amount !== undefined && body.actual_received_amount !== null) {
      const customReceived = Number(body.actual_received_amount);
      if (!Number.isInteger(customReceived) || customReceived < 0 || customReceived > MAX_MONEY) {
        throw new ApiError(422, "Số tiền thực thu (actual_received_amount) không hợp lệ.");
      }
      actualReceivedAmount = customReceived;
    } else {
      actualReceivedAmount = netTotal;
    }
    receivedDifference = actualReceivedAmount - netTotal;
  }

  const { deltas: inventoryDeltas, affectedItemIds } = await computeInventoryDeltas(
    env.DB,
    allLinesForOplog,
    orderCode,
    nowVn,
  );

  const orderIdExpr = "(SELECT id FROM sales_orders WHERE order_code = ?)";
  const stmts: D1PreparedStatement[] = [];

  if (existing) {
    stmts.push(
      env.DB.prepare(
        `UPDATE sales_orders SET
          status = 'PAID', order_type = ?, table_id = ?, note = ?,
          fund_account_id = ?, settlement_status = ?,
          total_amount = ?, actual_received_amount = ?, received_difference = ?,
          payment_reference_code = ?, paid_at = ?, stock_processed_at = ?,
          version = ?, sync_uid = ?,${
            hasDiscountCols ? "\n          discount_amount = ?, discount_reason = ?," : ""
          }
          row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status = 'OPEN'`,
      ).bind(
        orderType,
        tableId,
        note,
        fundAccountId,
        settlementStatus,
        netTotal,
        actualReceivedAmount,
        receivedDifference,
        paymentRefCode,
        nowVn,
        nowVn,
        nextVersion,
        syncUid,
        ...(hasDiscountCols ? [discountAmount, discountReason] : []),
        existing.id,
      ),
    );
  } else {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO sales_orders (
          order_code, order_time, business_day, status, order_type, table_id,
          guest_count, fund_account_id, settlement_status, total_amount,
          actual_received_amount, received_difference, payment_reference_code,
          paid_at, stock_processed_at, note, version, sync_uid,${
            hasDiscountCols ? " discount_amount, discount_reason," : ""
          }
          row_version, created_at, updated_at
        ) VALUES (?, ?, ?, 'PAID', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,${
          hasDiscountCols ? " ?, ?," : ""
        } 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      ).bind(
        orderCode,
        orderTime,
        bizDay,
        orderType,
        tableId,
        fundAccountId,
        settlementStatus,
        netTotal,
        actualReceivedAmount,
        receivedDifference,
        paymentRefCode,
        nowVn,
        nowVn,
        note,
        nextVersion,
        syncUid,
        ...(hasDiscountCols ? [discountAmount, discountReason] : []),
      ),
    );
  }

  if (linesToPersist) {
    if (existing) {
      stmts.push(
        env.DB.prepare("DELETE FROM sales_order_items WHERE sales_order_id = ?").bind(existing.id),
      );
    }
    for (const line of linesToPersist) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO sales_order_items (
            sales_order_id, menu_item_id, menu_item_option_id,
            item_name_snapshot, option_name_snapshot, unit_name_snapshot,
            quantity, unit_price, line_total, unit_cost_snapshot,
            cost_total_snapshot, note, print_to_kitchen, stock_skipped
          ) VALUES (${existing ? "?" : orderIdExpr}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
        ).bind(
          existing ? existing.id : orderCode,
          line.menu_item_id,
          line.menu_item_option_id,
          line.item_name_snapshot,
          line.option_name_snapshot,
          line.unit_name_snapshot,
          line.quantity,
          line.unit_price,
          line.line_total,
          line.unit_cost_snapshot,
          line.cost_total_snapshot,
          line.note,
        ),
      );
    }
  }

  // Record inventory deductions
  for (const d of inventoryDeltas) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO inventory_movements (
          item_id, movement_time, quantity_delta, source_type, source_id, source_line_id, note, created_at
        ) VALUES (?, ?, ?, 'SALE', ${existing ? "?" : `CAST(${orderIdExpr} AS TEXT)`}, NULL, ?, CURRENT_TIMESTAMP)`,
      ).bind(d.item_id, d.movement_time, d.quantity_delta, existing ? String(existing.id) : orderCode, d.note),
    );
  }

  // Record fund transaction if PAID
  const oplogFundTxs: Array<Record<string, unknown>> = [];
  if (settlementStatus === "PAID" && fundAccountId !== null && actualReceivedAmount !== null) {
    const ftSyncUid = `sale-ft-${orderCode}-${paymentRefCode}`;
    const ftDesc = `Thu tiền đơn ${orderCode}`;
    const fundBalanceAfter = fundAccountBalanceBefore + actualReceivedAmount;

    if (actualReceivedAmount > 0) {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO fund_transactions (
            fund_account_id, transaction_time, business_day, transaction_type,
            category_id, direction, amount, source_type, source_id,
            source_component, reference_code, description, is_void,
            sync_uid, row_version, created_at
          ) VALUES (
            ?, ?, ?, 'NORMAL', ?, 'IN', ?, 'SALE',
            ${existing ? "?" : `CAST(${orderIdExpr} AS TEXT)`},
            NULL, ?, ?, 0, ?, 1, CURRENT_TIMESTAMP
          )`,
        ).bind(
          fundAccountId,
          nowVn,
          bizDay,
          saleCategoryId,
          actualReceivedAmount,
          existing ? String(existing.id) : orderCode,
          paymentRefCode,
          ftDesc,
          ftSyncUid,
        ),
      );
      stmts.push(
        env.DB.prepare(
          "UPDATE fund_accounts SET current_balance = current_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        ).bind(actualReceivedAmount, fundAccountId),
      );
      oplogFundTxs.push({
        fund_account_id: fundAccountId,
        transaction_time: nowVn,
        business_day: bizDay,
        transaction_type: "NORMAL",
        category_id: saleCategoryId,
        direction: "IN",
        amount: actualReceivedAmount,
        source_type: "SALE",
        source_component: null,
        reference_code: paymentRefCode,
        description: ftDesc,
        is_void: 0,
        sync_uid: ftSyncUid,
        fund_balance_after: fundBalanceAfter,
      });
    }
  }

  const oplogPayload = {
    order_code: orderCode,
    order_time: orderTime,
    business_day: bizDay,
    status: "PAID",
    order_type: orderType,
    table_id: tableId,
    guest_count: existing?.guest_count ?? 0,
    customer_id: existing?.customer_id ?? null,
    fund_account_id: fundAccountId,
    settlement_status: settlementStatus,
    total_amount: netTotal,
    discount_amount: discountAmount,
    discount_reason: discountReason,
    actual_received_amount: actualReceivedAmount,
    received_difference: receivedDifference,
    payment_reference_code: paymentRefCode,
    paid_at: nowVn,
    note,
    void_reason: null,
    voided_at: null,
    stock_processed_at: nowVn,
    version: nextVersion,
    sync_uid: syncUid,
    source_device_id: device.device_id,
    items: allLinesForOplog,
    fund_transactions: oplogFundTxs,
    inventory_deltas: inventoryDeltas,
  };

  stmts.push(
    env.DB.prepare(
      `INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json)
       VALUES (?, ?, 'SALES_ORDER', 'MOBILE_POS_ORDER_UPSERT', ?, ?)`,
    ).bind(clientSyncId, device.device_id, syncUid, JSON.stringify(oplogPayload)),
    env.DB.prepare(
      `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
       VALUES (?, ?, 'MOBILE_POS_ORDER_UPSERT', ?, (SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?), ?)`,
    ).bind(
      clientSyncId,
      device.device_id,
      digest,
      clientSyncId,
      JSON.stringify({ status: "APPLIED", order_code: orderCode }),
    ),
  );

  await env.DB.batch(stmts);
  if (affectedItemIds.length > 0) {
    await refreshStockCacheForItems(env.DB, affectedItemIds).catch(() => {});
  }

  const [order, seqRow] = await Promise.all([
    fetchFullOrder(env.DB, orderCode),
    env.DB.prepare("SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?")
      .bind(clientSyncId)
      .first<{ server_seq: number }>(),
  ]);

  trackD1Usage(env.DB, ctx ?? null, {
    workerRequests: 1,
    rowsRead: allLinesForOplog.length * 2 + 10,
    rowsWritten: 6 + (linesToPersist?.length ?? 0) * 2 + inventoryDeltas.length * 2 + oplogFundTxs.length * 3,
  });

  return {
    response: jsonResponse({ ok: true, order, server_seq: Number(seqRow?.server_seq ?? 0) }),
    receivedCount: 1,
  };
}

export async function handlePosMiniVoidOrder(
  request: Request,
  env: Env,
  device: SyncDevice,
  ctx?: ExecutionContext,
): Promise<{ response: Response; receivedCount: number }> {
  const body = await readJsonBody<{
    client_sync_id?: unknown;
    order_id?: unknown;
    order_code?: unknown;
    sync_uid?: unknown;
    void_reason?: unknown;
  }>(request, 16_384);

  const clientSyncId = parseClientSyncId(body.client_sync_id);
  const digest = await sha256Hex(canonicalJson(body));
  const dup = await checkIdempotency(env.DB, clientSyncId, digest);
  if (dup) {
    return {
      response: jsonResponse({ ok: true, duplicate: true, order: dup.order, server_seq: dup.server_seq }),
      receivedCount: 0,
    };
  }

  const { order: existing } = await findExistingOrder(env.DB, body);
  if (!existing) {
    throw new ApiError(404, "Không tìm thấy đơn hàng để hủy.");
  }
  if (existing.status !== "OPEN") {
    throw new ApiError(409, `Đơn ${existing.order_code} không ở trạng thái OPEN nên không thể hủy.`);
  }

  const nowVn = vietnamNow();
  const voidReason = cleanText(body.void_reason, 250) ?? "Hủy từ POS Mini";
  const nextVersion = Number(existing.version ?? 0) + 1;
  const syncUid = existing.sync_uid || `mobile-order-${randomHex(16)}`;

  const existingItemsRes = await env.DB.prepare(
    "SELECT * FROM sales_order_items WHERE sales_order_id = ? ORDER BY id ASC",
  )
    .bind(existing.id)
    .all<Record<string, unknown>>();
  const items = (existingItemsRes.results ?? []).map((row) => ({
    menu_item_id: row.menu_item_id === null ? null : Number(row.menu_item_id),
    menu_item_option_id: row.menu_item_option_id === null ? null : Number(row.menu_item_option_id),
    item_name_snapshot: String(row.item_name_snapshot ?? ""),
    option_name_snapshot: row.option_name_snapshot ? String(row.option_name_snapshot) : null,
    unit_name_snapshot: String(row.unit_name_snapshot ?? ""),
    quantity: Number(row.quantity ?? 0),
    unit_price: Number(row.unit_price ?? 0),
    line_total: Number(row.line_total ?? 0),
    unit_cost_snapshot: row.unit_cost_snapshot === null || row.unit_cost_snapshot === undefined ? null : Number(row.unit_cost_snapshot),
    cost_total_snapshot: row.cost_total_snapshot === null || row.cost_total_snapshot === undefined ? null : Number(row.cost_total_snapshot),
    note: row.note ? String(row.note) : null,
    print_to_kitchen: Number(row.print_to_kitchen ?? 0),
    stock_skipped: Number(row.stock_skipped ?? 0),
  }));

  const oplogPayload = {
    order_code: existing.order_code,
    order_time: existing.order_time,
    business_day: existing.business_day || businessDayFromTimestamp(existing.order_time),
    status: "VOID",
    order_type: existing.order_type,
    table_id: existing.table_id,
    guest_count: existing.guest_count ?? 0,
    customer_id: existing.customer_id ?? null,
    fund_account_id: null,
    settlement_status: existing.settlement_status,
    total_amount: Number(existing.total_amount ?? 0),
    discount_amount: Number(existing.discount_amount ?? 0),
    discount_reason: existing.discount_reason ?? null,
    actual_received_amount: null,
    received_difference: 0,
    payment_reference_code: null,
    paid_at: null,
    note: existing.note ?? null,
    void_reason: voidReason,
    voided_at: nowVn,
    stock_processed_at: null,
    version: nextVersion,
    sync_uid: syncUid,
    source_device_id: device.device_id,
    items,
    fund_transactions: [],
    inventory_deltas: [],
  };

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE sales_orders SET
        status = 'VOID', void_reason = ?, voided_at = ?,
        version = ?, sync_uid = ?,
        row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'OPEN'`,
    ).bind(voidReason, nowVn, nextVersion, syncUid, existing.id),
    env.DB.prepare(
      `INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json)
       VALUES (?, ?, 'SALES_ORDER', 'MOBILE_POS_ORDER_UPSERT', ?, ?)`,
    ).bind(clientSyncId, device.device_id, syncUid, JSON.stringify(oplogPayload)),
    env.DB.prepare(
      `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
       VALUES (?, ?, 'MOBILE_POS_ORDER_UPSERT', ?, (SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?), ?)`,
    ).bind(
      clientSyncId,
      device.device_id,
      digest,
      clientSyncId,
      JSON.stringify({ status: "APPLIED", order_code: existing.order_code }),
    ),
  ]);

  const [order, seqRow] = await Promise.all([
    fetchFullOrder(env.DB, existing.order_code),
    env.DB.prepare("SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?")
      .bind(clientSyncId)
      .first<{ server_seq: number }>(),
  ]);

  trackD1Usage(env.DB, ctx ?? null, {
    workerRequests: 1,
    rowsRead: items.length + 4,
    rowsWritten: 4,
  });

  return {
    response: jsonResponse({ ok: true, order, server_seq: Number(seqRow?.server_seq ?? 0) }),
    receivedCount: 1,
  };
}
