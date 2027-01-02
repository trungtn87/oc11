import { buildDeviceStatus, runAdminDeviceAction } from "./admin";
import { randomHex, sha256Hex } from "./hash";
import { getStoreId, jsonResponse, readJsonBody } from "./http";
import { getBackupStatusMeta } from "./pos_sync";
import { getQuotaStatus } from "./quota";
import { ensureStockCachePopulated } from "./stock_cache";
import { vietnamNow } from "./time";
import { ApiError, type CloudManagerUser, type Env } from "./types";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function vnFold(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .trim();
}

function addDays(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

function parseDateRange(url: URL, defaultDays = 7): { from: string; to: string; asOf: string } {
  const today = vietnamNow().slice(0, 10);
  const to = (url.searchParams.get("to") ?? today).trim();
  const from = (url.searchParams.get("from") ?? addDays(to, -(defaultDays - 1))).trim();
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
    throw new ApiError(422, "Ngày lọc phải có định dạng YYYY-MM-DD.");
  }
  if (from > to) {
    throw new ApiError(422, "Từ ngày không được lớn hơn đến ngày.");
  }
  const spanDays =
    Math.round(
      (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000,
    ) + 1;
  if (spanDays > 366) {
    throw new ApiError(422, "Khoảng thời gian tối đa 366 ngày.");
  }
  return { from, to, asOf: `${to}T23:59:59.999999` };
}

// Legacy purchase voucher resolution matching backend/app/report_queries.py
const LEGACY_PURCHASE_PAYMENT_ID = `
  SELECT t.id FROM fund_transactions t
  WHERE t.reference_code = NULLIF(r.payment_reference_code, '')
    AND t.source_type IS NULL
    AND t.direction = 'OUT' AND t.is_void = 0 AND t.transaction_type = 'NORMAL'
    AND r.batch_payment_id IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM fund_transactions linked
      WHERE linked.source_type = 'PURCHASE_RECEIPT'
        AND linked.source_id = CAST(r.id AS TEXT)
        AND linked.direction = 'OUT'
        AND linked.is_void = 0
        AND COALESCE(linked.source_component, 'GOODS') = 'GOODS'
    )
  ORDER BY t.id DESC LIMIT 1
`;

const PAID_SUBQUERY = `
  CASE WHEN r.payment_status = 'PAID' AND r.actual_paid_amount IS NOT NULL
    THEN r.actual_paid_amount
    ELSE COALESCE((
      SELECT SUM(amount) FROM (
        SELECT t.id, t.amount FROM fund_transactions t
        WHERE t.source_type = 'PURCHASE_RECEIPT'
          AND t.source_id = CAST(r.id AS TEXT)
          AND t.direction = 'OUT'
          AND t.is_void = 0
        UNION
        SELECT id, amount FROM fund_transactions
        WHERE id = (${LEGACY_PURCHASE_PAYMENT_ID})
      )
    ), CASE WHEN r.payment_status = 'PAID' THEN r.total_amount ELSE 0 END)
  END
`;

const STOCK_SNAPSHOT_SQL = `
  SELECT
    i.id,
    i.name,
    i.is_active,
    i.is_stock_tracked,
    i.item_group_id,
    ig.name AS item_group_name,
    i.min_stock_quantity,
    i.target_stock_quantity,
    su.name AS smallest_unit_name,
    COALESCE(sc.stock_quantity, 0) AS qty,
    sc.last_purchase_unit_price AS unit_price,
    sc.last_purchase_conversion_factor AS conversion_factor,
    CASE
      WHEN sc.last_purchase_conversion_factor > 0 THEN COALESCE(sc.last_purchase_unit_name, du.name)
      WHEN dc.quantity_in_smallest_unit > 0 THEN du.name
      ELSE su.name
    END AS unit,
    CASE
      WHEN sc.last_purchase_conversion_factor > 0 THEN sc.last_purchase_conversion_factor
      WHEN dc.quantity_in_smallest_unit > 0 THEN dc.quantity_in_smallest_unit
      ELSE 1
    END AS factor,
    CASE
      WHEN i.is_active = 1 AND i.is_stock_tracked = 1 AND i.min_stock_quantity IS NOT NULL
           AND ROUND(COALESCE(sc.stock_quantity, 0) - i.min_stock_quantity, 12) <= 0
      THEN 1 ELSE 0
    END AS reorder_due
  FROM items i
  JOIN item_groups ig ON ig.id = i.item_group_id
  JOIN units du ON du.id = i.default_unit_id
  JOIN units su ON su.id = i.smallest_unit_id
  LEFT JOIN item_unit_conversions dc ON dc.item_id = i.id AND dc.unit_id = i.default_unit_id
  LEFT JOIN item_stock_cache sc ON sc.item_id = i.id
  WHERE i.is_stock_tracked = 1
`;

export async function handleManagerDashboard(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { from, to } = parseDateRange(url, 7);
  const nowVn = vietnamNow();
  const db = env.DB;
  await ensureStockCachePopulated(db);

  const [
    salesRes,
    outstandingSalesRes,
    purchasesRes,
    outstandingPurchasesRes,
    cashRes,
    operatingRes,
    costRes,
    ordersNoLinesRes,
    fundsRes,
    dailySalesRes,
    dailyCashRes,
    dailyPurchasesRes,
    topDishesRes,
    stockRes,
    syncSeqRes,
    conflictsRes,
    devicesRes,
  ] = await db.batch([
    // 1. Period sales
    db.prepare(
      `SELECT
        COUNT(*) AS count,
        COALESCE(SUM(total_amount), 0) AS revenue,
        COALESCE(SUM(CASE WHEN settlement_status = 'DEBT' THEN 1 ELSE 0 END), 0) AS debt_count,
        COALESCE(SUM(CASE WHEN settlement_status = 'DEBT' THEN total_amount - COALESCE(actual_received_amount, 0) ELSE 0 END), 0) AS debt,
        COALESCE(SUM(COALESCE(actual_received_amount, CASE WHEN settlement_status = 'PAID' THEN total_amount ELSE 0 END)), 0) AS collected
       FROM sales_orders
       WHERE status = 'PAID' AND business_day BETWEEN ? AND ?`,
    ).bind(from, to),
    // 2. All-time open / customer debt
    db.prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN status = 'OPEN' THEN 1 ELSE 0 END), 0) AS open_count,
        COALESCE(SUM(CASE WHEN status = 'PAID' THEN 1 ELSE 0 END), 0) AS debt_count,
        COALESCE(SUM(CASE WHEN status = 'PAID' THEN total_amount - COALESCE(actual_received_amount, 0) ELSE 0 END), 0) AS customer_debt
       FROM sales_orders
       WHERE status = 'OPEN' OR (status = 'PAID' AND settlement_status = 'DEBT')`,
    ),
    // 3. Period purchases
    db.prepare(
      `WITH receipts AS (
        SELECT r.id, r.total_amount, r.goods_rounding_amount, r.payment_status, r.shipping_fee,
               (${PAID_SUBQUERY}) AS paid
        FROM purchase_receipts r
        WHERE r.is_void = 0 AND r.business_day BETWEEN ? AND ?
      )
      SELECT
        COUNT(*) AS count,
        COALESCE(SUM(total_amount), 0) AS total,
        COALESCE(SUM(shipping_fee), 0) AS shipping,
        COALESCE(SUM(paid), 0) AS paid,
        COALESCE(SUM(CASE WHEN payment_status = 'DEBT' THEN 1 ELSE 0 END), 0) AS debt_count,
        COALESCE(SUM(CASE WHEN payment_status = 'DEBT' THEN total_amount + goods_rounding_amount - paid ELSE 0 END), 0) AS debt
      FROM receipts`,
    ).bind(from, to),
    // 4. All-time outstanding supplier debt (includes goods_rounding_amount per OC11 rule)
    db.prepare(
      `WITH receipts AS (
        SELECT r.id, r.total_amount, r.goods_rounding_amount, (${PAID_SUBQUERY}) AS paid
        FROM purchase_receipts r
        WHERE r.is_void = 0 AND r.payment_status = 'DEBT'
      )
      SELECT
        COUNT(*) AS receipt_count,
        COALESCE(SUM(total_amount + goods_rounding_amount - paid), 0) AS supplier_debt
      FROM receipts`,
    ),
    // 5. Period cashflow (NORMAL, non-void)
    db.prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount ELSE 0 END), 0) AS income,
        COALESCE(SUM(CASE WHEN direction = 'OUT' THEN amount ELSE 0 END), 0) AS expense
       FROM fund_transactions
       WHERE is_void = 0 AND transaction_type = 'NORMAL' AND business_day BETWEEN ? AND ?`,
    ).bind(from, to),
    // 6. Operating & unclassified expenses
    db.prepare(
      `WITH flows AS (
        SELECT
          t.amount,
          COALESCE(t.category_id, 0) AS category_id,
          CASE
            WHEN t.direction = 'OUT'
              AND COALESCE(t.source_type, '') NOT IN ('PURCHASE_RECEIPT', 'PURCHASE_RECEIPT_BATCH', 'SALE')
              AND COALESCE(c.name, '') != 'Thanh toán nhà cung cấp'
              AND NOT EXISTS (
                SELECT 1 FROM purchase_receipts r
                WHERE t.source_type IS NULL
                  AND r.payment_reference_code = NULLIF(t.reference_code, '')
                  AND r.is_void = 0
                  AND t.id = (${LEGACY_PURCHASE_PAYMENT_ID})
              )
            THEN 1 ELSE 0
          END AS eligible
        FROM fund_transactions t
        LEFT JOIN fund_transaction_categories c ON c.id = t.category_id
        WHERE t.is_void = 0 AND t.transaction_type = 'NORMAL' AND t.business_day BETWEEN ? AND ?
      )
      SELECT
        COALESCE(SUM(CASE WHEN eligible = 1 AND category_id > 0 THEN amount ELSE 0 END), 0) AS operating,
        COALESCE(SUM(CASE WHEN eligible = 1 AND category_id = 0 THEN amount ELSE 0 END), 0) AS unclassified
      FROM flows`,
    ).bind(from, to),
    // 7. Period COGS
    db.prepare(
      `SELECT
        COALESCE(ROUND(SUM(l.cost_total_snapshot)), 0) AS cost,
        COUNT(*) - COUNT(l.cost_total_snapshot) AS missing_lines
       FROM sales_orders s
       JOIN sales_order_items l ON l.sales_order_id = s.id
       WHERE s.status = 'PAID' AND s.business_day BETWEEN ? AND ?`,
    ).bind(from, to),
    // 8. Paid orders without lines
    db.prepare(
      `SELECT COUNT(*) AS no_lines
       FROM sales_orders s
       WHERE s.status = 'PAID' AND s.business_day BETWEEN ? AND ?
         AND NOT EXISTS (SELECT 1 FROM sales_order_items i WHERE i.sales_order_id = s.id)`,
    ).bind(from, to),
    // 9. Fund accounts
    db.prepare(
      `SELECT id, name, type, bank_name, current_balance, is_active, is_default
       FROM fund_accounts
       ORDER BY is_default DESC, is_active DESC, name COLLATE NOCASE, id`,
    ),
    // 10. Daily sales
    db.prepare(
      `SELECT business_day AS day, COUNT(*) AS orders, COALESCE(SUM(total_amount), 0) AS revenue
       FROM sales_orders
       WHERE status = 'PAID' AND business_day BETWEEN ? AND ?
       GROUP BY business_day ORDER BY business_day`,
    ).bind(from, to),
    // 11. Daily cashflow
    db.prepare(
      `SELECT
        business_day AS day,
        COALESCE(SUM(CASE WHEN direction = 'IN' THEN amount ELSE 0 END), 0) AS income,
        COALESCE(SUM(CASE WHEN direction = 'OUT' THEN amount ELSE 0 END), 0) AS expense
       FROM fund_transactions
       WHERE is_void = 0 AND transaction_type = 'NORMAL' AND business_day BETWEEN ? AND ?
       GROUP BY business_day ORDER BY business_day`,
    ).bind(from, to),
    // 12. Daily purchases
    db.prepare(
      `SELECT business_day AS day, COALESCE(SUM(total_amount), 0) AS purchases
       FROM purchase_receipts
       WHERE is_void = 0 AND business_day BETWEEN ? AND ?
       GROUP BY business_day ORDER BY business_day`,
    ).bind(from, to),
    // 13. Top dishes
    db.prepare(
      `SELECT
        l.item_name_snapshot || CASE WHEN COALESCE(l.option_name_snapshot, '') = '' THEN '' ELSE ' · ' || l.option_name_snapshot END AS dish,
        l.unit_name_snapshot AS unit,
        ROUND(SUM(l.quantity), 4) AS quantity,
        SUM(l.line_total) AS revenue
       FROM sales_orders s
       JOIN sales_order_items l ON l.sales_order_id = s.id
       WHERE s.status = 'PAID' AND s.business_day BETWEEN ? AND ?
       GROUP BY dish, l.unit_name_snapshot
       ORDER BY revenue DESC LIMIT 10`,
    ).bind(from, to),
    // 14. Stock snapshot (reads item_stock_cache — zero 15k movement scan)
    db.prepare(STOCK_SNAPSHOT_SQL),
    // 15. Sync seq
    db.prepare("SELECT COALESCE(MAX(server_seq), 0) AS latest_seq FROM sync_oplog"),
    // 16. Open conflicts
    db.prepare("SELECT COUNT(*) AS cnt FROM sync_conflicts WHERE status = 'OPEN'"),
    // 17. Active devices
    db.prepare(
      `SELECT device_id, role, name, status, last_seen_at
       FROM sync_devices
       WHERE status = 'ACTIVE'
       ORDER BY role, last_seen_at DESC`,
    ),
  ]);

  const sales = ((salesRes.results ?? [])[0] ?? {}) as Record<string, number>;
  const outstandingSales = ((outstandingSalesRes.results ?? [])[0] ?? {}) as Record<string, number>;
  const purchases = ((purchasesRes.results ?? [])[0] ?? {}) as Record<string, number>;
  const outstandingPurchases = ((outstandingPurchasesRes.results ?? [])[0] ?? {}) as Record<string, number>;
  const cash = ((cashRes.results ?? [])[0] ?? {}) as Record<string, number>;
  const op = ((operatingRes.results ?? [])[0] ?? {}) as Record<string, number>;
  const costRow = ((costRes.results ?? [])[0] ?? {}) as Record<string, number>;
  const noLinesRow = ((ordersNoLinesRes.results ?? [])[0] ?? {}) as Record<string, number>;

  const revenue = Number(sales.revenue ?? 0);
  const missingLines = Number(costRow.missing_lines ?? 0);
  const noLines = Number(noLinesRow.no_lines ?? 0);
  const costVal = missingLines > 0 || noLines > 0 ? null : Number(costRow.cost ?? 0);
  const gross = costVal !== null ? revenue - costVal : null;
  const operating = Number(op.operating ?? 0);
  const unclassified = Number(op.unclassified ?? 0);
  const profit = gross !== null && unclassified === 0 ? gross - operating : null;

  const funds = ((fundsRes.results ?? []) as Array<Record<string, unknown>>).map((f) => ({
    id: Number(f.id),
    name: String(f.name),
    type: String(f.type),
    bank_name: f.bank_name ? String(f.bank_name) : null,
    current_balance: Number(f.current_balance ?? 0),
    is_active: Boolean(f.is_active),
    is_default: Boolean(f.is_default),
  }));
  const totalBalance = funds.reduce((sum, f) => sum + f.current_balance, 0);

  // Merge daily series
  const dailyMap = new Map<
    string,
    { day: string; orders: number; revenue: number; income: number; expense: number; purchases: number }
  >();
  let cursor = from;
  while (cursor <= to) {
    dailyMap.set(cursor, { day: cursor, orders: 0, revenue: 0, income: 0, expense: 0, purchases: 0 });
    cursor = addDays(cursor, 1);
  }
  for (const r of (dailySalesRes.results ?? []) as Array<Record<string, unknown>>) {
    const row = dailyMap.get(String(r.day));
    if (row) {
      row.orders = Number(r.orders ?? 0);
      row.revenue = Number(r.revenue ?? 0);
    }
  }
  for (const r of (dailyCashRes.results ?? []) as Array<Record<string, unknown>>) {
    const row = dailyMap.get(String(r.day));
    if (row) {
      row.income = Number(r.income ?? 0);
      row.expense = Number(r.expense ?? 0);
    }
  }
  for (const r of (dailyPurchasesRes.results ?? []) as Array<Record<string, unknown>>) {
    const row = dailyMap.get(String(r.day));
    if (row) {
      row.purchases = Number(r.purchases ?? 0);
    }
  }

  // Stock summary + alerts
  let positive = 0;
  let zero = 0;
  let negative = 0;
  let reorderCount = 0;
  let unpriced = 0;
  let estimatedValue = 0;
  const alertCandidates: Array<{ id: number; name: string; quantity: number; unit: string }> = [];
  for (const row of (stockRes.results ?? []) as Array<Record<string, unknown>>) {
    const isActive = Number(row.is_active ?? 0) === 1;
    const qty = Number(row.qty ?? 0);
    const qtyNorm = Math.round(qty * 1e6) / 1e6;
    const factor = Number(row.factor ?? 1) || 1;
    const conv = Number(row.conversion_factor ?? 0);
    const unitPrice = row.unit_price === null || row.unit_price === undefined ? null : Number(row.unit_price);
    if (Number(row.reorder_due ?? 0) === 1) reorderCount++;
    if (isActive) {
      if (qtyNorm > 0) {
        positive++;
        if (unitPrice === null || conv <= 0) unpriced++;
        else estimatedValue += Math.round(qty * (unitPrice / conv));
      } else if (qtyNorm === 0) {
        zero++;
      } else {
        negative++;
      }
      if (qtyNorm <= 0) {
        alertCandidates.push({
          id: Number(row.id),
          name: String(row.name),
          quantity: Math.round((qtyNorm / factor) * 1000) / 1000,
          unit: String(row.unit),
        });
      }
    }
  }
  alertCandidates.sort((a, b) => a.quantity - b.quantity || a.name.localeCompare(b.name, "vi"));
  const [quota, backup] = await Promise.all([getQuotaStatus(db), getBackupStatusMeta(db)]);

  return jsonResponse({
    from,
    to,
    as_of: nowVn,
    sales: {
      count: Number(sales.count ?? 0),
      revenue,
      collected: Number(sales.collected ?? 0),
      debt_count: Number(sales.debt_count ?? 0),
      debt: Number(sales.debt ?? 0),
    },
    outstanding: {
      open_orders: Number(outstandingSales.open_count ?? 0),
      customer_debt_count: Number(outstandingSales.debt_count ?? 0),
      customer_debt: Number(outstandingSales.customer_debt ?? 0),
      supplier_debt_count: Number(outstandingPurchases.receipt_count ?? 0),
      supplier_debt: Number(outstandingPurchases.supplier_debt ?? 0),
    },
    purchases: {
      count: Number(purchases.count ?? 0),
      total: Number(purchases.total ?? 0),
      shipping: Number(purchases.shipping ?? 0),
      paid: Number(purchases.paid ?? 0),
      debt_count: Number(purchases.debt_count ?? 0),
      debt: Number(purchases.debt ?? 0),
    },
    cash: {
      income: Number(cash.income ?? 0),
      expense: Number(cash.expense ?? 0),
      net: Number(cash.income ?? 0) - Number(cash.expense ?? 0),
    },
    profit_summary: {
      revenue,
      cost: costVal,
      gross,
      operating,
      unclassified,
      profit,
      missing_lines: missingLines,
      orders_without_lines: noLines,
    },
    funds: {
      total_balance: totalBalance,
      accounts: funds,
    },
    daily: [...dailyMap.values()],
    top_dishes: (topDishesRes.results ?? []).map((r: unknown) => {
      const row = r as Record<string, unknown>;
      return {
        dish: String(row.dish),
        unit: String(row.unit),
        quantity: Number(row.quantity ?? 0),
        revenue: Number(row.revenue ?? 0),
      };
    }),
    stock: {
      positive,
      zero,
      negative,
      reorder_count: reorderCount,
      estimated_value: estimatedValue,
      unpriced,
      alerts: alertCandidates.slice(0, 20),
    },
    sync: {
      latest_seq: Number(((syncSeqRes.results ?? [])[0] as { latest_seq?: number } | undefined)?.latest_seq ?? 0),
      open_conflicts: Number(((conflictsRes.results ?? [])[0] as { cnt?: number } | undefined)?.cnt ?? 0),
      devices: (devicesRes.results ?? []).map((d: unknown) => {
        const row = d as Record<string, unknown>;
        return {
          device_id: String(row.device_id),
          role: String(row.role),
          name: String(row.name),
          last_seen_at: row.last_seen_at ? String(row.last_seen_at) : null,
        };
      }),
    },
    quota,
    backup,
  });
}

export async function handleManagerOrders(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { from, to } = parseDateRange(url, 7);
  const statusFilter = (url.searchParams.get("status") ?? "ALL").toUpperCase();
  const q = vnFold(url.searchParams.get("q") ?? "");

  const clauses = ["s.business_day BETWEEN ? AND ?"];
  const params: unknown[] = [from, to];
  if (statusFilter === "PAID") {
    clauses.push("s.status = 'PAID'");
  } else if (statusFilter === "OPEN") {
    clauses.push("s.status = 'OPEN'");
  } else if (statusFilter === "DEBT") {
    clauses.push("s.status = 'PAID' AND s.settlement_status = 'DEBT'");
  }

  const res = await env.DB.prepare(
    `SELECT
      s.id, s.order_code, s.order_time, s.business_day, s.status,
      s.order_type, s.settlement_status, s.total_amount,
      s.actual_received_amount, s.guest_count,
      COALESCE(c.name, 'Khách lẻ') AS customer_name,
      COALESCE(rt.name, CASE WHEN s.order_type = 'TAKEAWAY' THEN 'Mang về' ELSE 'Tại quán' END) AS table_name,
      f.name AS fund_name
     FROM sales_orders s
     LEFT JOIN customers c ON c.id = s.customer_id
     LEFT JOIN restaurant_tables rt ON rt.id = s.table_id
     LEFT JOIN fund_accounts f ON f.id = s.fund_account_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY s.order_time DESC, s.id DESC
     LIMIT 200`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();

  let orders = (res.results ?? []).map((r) => {
    const total = Number(r.total_amount ?? 0);
    const received =
      r.actual_received_amount === null || r.actual_received_amount === undefined
        ? r.settlement_status === "PAID" && r.status === "PAID"
          ? total
          : 0
        : Number(r.actual_received_amount);
    return {
      id: Number(r.id),
      order_code: String(r.order_code),
      order_time: String(r.order_time),
      business_day: String(r.business_day),
      status: String(r.status),
      order_type: String(r.order_type),
      settlement_status: String(r.settlement_status),
      total_amount: total,
      collected: received,
      debt: r.status === "PAID" && r.settlement_status === "DEBT" ? Math.max(0, total - received) : 0,
      guest_count: r.guest_count === null || r.guest_count === undefined ? null : Number(r.guest_count),
      customer_name: String(r.customer_name),
      table_name: String(r.table_name),
      fund_name: r.fund_name ? String(r.fund_name) : null,
    };
  });

  if (q) {
    orders = orders.filter((o) =>
      vnFold(`${o.order_code} ${o.customer_name} ${o.table_name}`).includes(q),
    );
  }
  return jsonResponse({ from, to, orders: orders.slice(0, 120) });
}

export async function handleManagerOrderDetail(orderId: number, env: Env): Promise<Response> {
  const [orderRes, itemsRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT
        s.*,
        COALESCE(c.name, 'Khách lẻ') AS customer_name,
        COALESCE(rt.name, CASE WHEN s.order_type = 'TAKEAWAY' THEN 'Mang về' ELSE 'Tại quán' END) AS table_name,
        f.name AS fund_name
       FROM sales_orders s
       LEFT JOIN customers c ON c.id = s.customer_id
       LEFT JOIN restaurant_tables rt ON rt.id = s.table_id
       LEFT JOIN fund_accounts f ON f.id = s.fund_account_id
       WHERE s.id = ? LIMIT 1`,
    ).bind(orderId),
    env.DB.prepare(
      `SELECT id, item_name_snapshot, option_name_snapshot, unit_name_snapshot,
              quantity, unit_price, line_total, cost_total_snapshot, note
       FROM sales_order_items
       WHERE sales_order_id = ?
       ORDER BY id`,
    ).bind(orderId),
  ]);
  const order = (orderRes.results ?? [])[0] as Record<string, unknown> | undefined;
  if (!order) throw new ApiError(404, "Không tìm thấy đơn hàng.");
  return jsonResponse({ order, items: itemsRes.results ?? [] });
}

export async function handleManagerPurchases(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { from, to } = parseDateRange(url, 30);
  const statusFilter = (url.searchParams.get("status") ?? "ALL").toUpperCase();
  const q = vnFold(url.searchParams.get("q") ?? "");

  const [listRes, debtRes] = await env.DB.batch([
    env.DB.prepare(
      `WITH receipts AS (
        SELECT
          r.id, r.receipt_code, r.receipt_time, r.business_day, r.supplier_id,
          r.description, r.goods_total, r.goods_rounding_amount, r.shipping_fee,
          r.total_amount, r.actual_paid_amount, r.payment_status,
          s.name AS supplier_name,
          (${PAID_SUBQUERY}) AS paid
        FROM purchase_receipts r
        JOIN suppliers s ON s.id = r.supplier_id
        WHERE r.is_void = 0 AND r.business_day BETWEEN ? AND ?
          ${statusFilter === "DEBT" || statusFilter === "PAID" ? "AND r.payment_status = ?" : ""}
      )
      SELECT * FROM receipts ORDER BY receipt_time DESC, id DESC LIMIT 200`,
    ).bind(
      ...(statusFilter === "DEBT" || statusFilter === "PAID" ? [from, to, statusFilter] : [from, to]),
    ),
    env.DB.prepare(
      `WITH receipts AS (
        SELECT
          r.id, r.supplier_id, s.name AS supplier_name,
          r.total_amount, r.goods_rounding_amount,
          (${PAID_SUBQUERY}) AS paid
        FROM purchase_receipts r
        JOIN suppliers s ON s.id = r.supplier_id
        WHERE r.is_void = 0 AND r.payment_status = 'DEBT'
      )
      SELECT
        supplier_id, supplier_name,
        COUNT(*) AS debt_receipts,
        COALESCE(SUM(total_amount + goods_rounding_amount - paid), 0) AS debt_amount
      FROM receipts
      GROUP BY supplier_id, supplier_name
      HAVING debt_amount != 0
      ORDER BY debt_amount DESC`,
    ),
  ]);

  let receipts = ((listRes.results ?? []) as Array<Record<string, unknown>>).map((r) => {
    const code = String(r.receipt_code);
    const total = Number(r.total_amount ?? 0);
    const rounding = Number(r.goods_rounding_amount ?? 0);
    const paid = Number(r.paid ?? 0);
    const isDebt = String(r.payment_status) === "DEBT";
    return {
      id: Number(r.id),
      receipt_code: code,
      source: code.startsWith("NK-MB-") ? "ANDROID" : "POS",
      receipt_time: String(r.receipt_time),
      business_day: String(r.business_day),
      supplier_id: Number(r.supplier_id),
      supplier_name: String(r.supplier_name),
      description: r.description ? String(r.description) : null,
      goods_total: Number(r.goods_total ?? 0),
      goods_rounding_amount: rounding,
      shipping_fee: Number(r.shipping_fee ?? 0),
      total_amount: total,
      paid,
      due: isDebt ? total + rounding - paid : 0,
      payment_status: String(r.payment_status),
    };
  });

  if (q) {
    receipts = receipts.filter((r) =>
      vnFold(`${r.receipt_code} ${r.supplier_name} ${r.description ?? ""}`).includes(q),
    );
  }

  return jsonResponse({
    from,
    to,
    receipts: receipts.slice(0, 120),
    supplier_debts: (debtRes.results ?? []).map((r: unknown) => {
      const row = r as Record<string, unknown>;
      return {
        supplier_id: Number(row.supplier_id),
        supplier_name: String(row.supplier_name),
        debt_receipts: Number(row.debt_receipts ?? 0),
        debt_amount: Number(row.debt_amount ?? 0),
      };
    }),
  });
}

export async function handleManagerPurchaseDetail(receiptId: number, env: Env): Promise<Response> {
  const [headerRes, itemsRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT r.*, s.name AS supplier_name, (${PAID_SUBQUERY}) AS paid
       FROM purchase_receipts r
       JOIN suppliers s ON s.id = r.supplier_id
       WHERE r.id = ? LIMIT 1`,
    ).bind(receiptId),
    env.DB.prepare(
      `SELECT pri.*, i.name AS item_name, u.name AS unit_name
       FROM purchase_receipt_items pri
       JOIN items i ON i.id = pri.item_id
       JOIN units u ON u.id = pri.unit_id
       WHERE pri.purchase_receipt_id = ?
       ORDER BY pri.id`,
    ).bind(receiptId),
  ]);
  const receipt = (headerRes.results ?? [])[0] as Record<string, unknown> | undefined;
  if (!receipt) throw new ApiError(404, "Không tìm thấy phiếu nhập.");
  return jsonResponse({ receipt, items: itemsRes.results ?? [] });
}

export async function handleManagerInventory(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const filter = (url.searchParams.get("filter") ?? "ALL").toUpperCase();
  const q = vnFold(url.searchParams.get("q") ?? "");
  const nowVn = vietnamNow();
  await ensureStockCachePopulated(env.DB);

  const res = await env.DB.prepare(STOCK_SNAPSHOT_SQL).all<Record<string, unknown>>();

  let items = (res.results ?? []).map((r) => {
    const qtyRaw = Number(r.qty ?? 0);
    const factor = Number(r.factor ?? 1) || 1;
    const conv = Number(r.conversion_factor ?? 0);
    const unitPrice = r.unit_price === null || r.unit_price === undefined ? null : Number(r.unit_price);
    const displayQty = Math.round((qtyRaw / factor) * 1000) / 1000;
    const valuation =
      qtyRaw <= 0
        ? 0
        : unitPrice !== null && conv > 0
          ? Math.round(qtyRaw * (unitPrice / conv))
          : null;
    const status =
      Math.round(qtyRaw * 1e6) < 0 ? "NEGATIVE" : Math.round(qtyRaw * 1e6) === 0 ? "ZERO" : "POSITIVE";

    return {
      id: Number(r.id),
      name: String(r.name),
      group_name: String(r.item_group_name),
      unit: String(r.unit),
      smallest_unit: String(r.smallest_unit_name),
      quantity: displayQty,
      smallest_quantity: Math.round(qtyRaw * 1000) / 1000,
      min_stock_quantity: r.min_stock_quantity === null ? null : Number(r.min_stock_quantity),
      target_stock_quantity: r.target_stock_quantity === null ? null : Number(r.target_stock_quantity),
      last_purchase_unit_price: unitPrice,
      valuation,
      is_active: Number(r.is_active ?? 0) === 1,
      reorder_due: Number(r.reorder_due ?? 0) === 1,
      status,
    };
  });

  const counts = {
    all: items.filter((i) => i.is_active).length,
    negative: items.filter((i) => i.is_active && i.status === "NEGATIVE").length,
    zero: items.filter((i) => i.is_active && i.status === "ZERO").length,
    positive: items.filter((i) => i.is_active && i.status === "POSITIVE").length,
    reorder: items.filter((i) => i.is_active && i.reorder_due).length,
  };

  if (filter === "NEGATIVE") items = items.filter((i) => i.is_active && i.status === "NEGATIVE");
  else if (filter === "ZERO") items = items.filter((i) => i.is_active && i.status === "ZERO");
  else if (filter === "POSITIVE") items = items.filter((i) => i.is_active && i.status === "POSITIVE");
  else if (filter === "REORDER") items = items.filter((i) => i.is_active && i.reorder_due);
  else items = items.filter((i) => i.is_active || i.smallest_quantity !== 0);

  if (q) {
    items = items.filter((i) => vnFold(`${i.name} ${i.group_name}`).includes(q));
  }

  items.sort((a, b) => a.quantity - b.quantity || a.name.localeCompare(b.name, "vi"));
  return jsonResponse({ as_of: nowVn, counts, items });
}

async function fetchMenuItemWithOptions(db: D1Database, itemId: number) {
  const [itemRes, optsRes] = await db.batch([
    db.prepare(
      `SELECT
        mi.id, mi.name, mi.menu_group_id, mg.name AS group_name,
        mi.sale_unit_id, u.name AS unit_name, mi.base_price,
        mi.reference_cost, mi.display_order, mi.is_active, mi.note,
        mi.sync_uid, mi.row_version, mi.updated_at
       FROM menu_items mi
       JOIN menu_groups mg ON mg.id = mi.menu_group_id
       JOIN units u ON u.id = mi.sale_unit_id
       WHERE mi.id = ? LIMIT 1`,
    ).bind(itemId),
    db.prepare(
      `SELECT
        mio.id, mio.menu_item_id, mio.service_option_id,
        so.name AS service_option_name, mio.extra_price,
        mio.reference_cost, mio.display_order, mio.is_active
       FROM menu_item_options mio
       JOIN service_options so ON so.id = mio.service_option_id
       WHERE mio.menu_item_id = ?
       ORDER BY mio.display_order, mio.id`,
    ).bind(itemId),
  ]);
  const item = (itemRes.results ?? [])[0] as Record<string, unknown> | undefined;
  if (!item) return null;
  const options = ((optsRes.results ?? []) as Array<Record<string, unknown>>).map((o) => ({
    id: Number(o.id),
    service_option_id: Number(o.service_option_id),
    service_option_name: String(o.service_option_name),
    extra_price: Number(o.extra_price ?? 0),
    sale_price: Number(item.base_price ?? 0) + Number(o.extra_price ?? 0),
    reference_cost: o.reference_cost === null ? null : Number(o.reference_cost),
    is_active: Number(o.is_active ?? 0) === 1,
  }));
  return {
    id: Number(item.id),
    name: String(item.name),
    menu_group_id: Number(item.menu_group_id),
    group_name: String(item.group_name),
    sale_unit_id: Number(item.sale_unit_id),
    unit_name: String(item.unit_name),
    base_price: Number(item.base_price ?? 0),
    reference_cost: item.reference_cost === null ? null : Number(item.reference_cost),
    display_order: Number(item.display_order ?? 0),
    is_active: Number(item.is_active ?? 0) === 1,
    note: item.note ? String(item.note) : null,
    sync_uid: item.sync_uid ? String(item.sync_uid) : `legacy-menu_items-${item.id}`,
    row_version: Number(item.row_version ?? 1),
    updated_at: item.updated_at ? String(item.updated_at) : null,
    options,
  };
}

export async function handleManagerMenuList(env: Env): Promise<Response> {
  const [groupsRes, itemsRes, optsRes] = await env.DB.batch([
    env.DB.prepare(
      "SELECT id, name, display_order, is_active FROM menu_groups ORDER BY is_active DESC, display_order, id",
    ),
    env.DB.prepare(
      `SELECT
        mi.id, mi.name, mi.menu_group_id, mg.name AS group_name,
        mi.sale_unit_id, u.name AS unit_name, mi.base_price,
        mi.reference_cost, mi.display_order, mi.is_active, mi.note,
        mi.sync_uid, mi.row_version, mi.updated_at
       FROM menu_items mi
       JOIN menu_groups mg ON mg.id = mi.menu_group_id
       JOIN units u ON u.id = mi.sale_unit_id
       ORDER BY mi.is_active DESC, mg.display_order, mi.display_order, mi.name COLLATE NOCASE, mi.id`,
    ),
    env.DB.prepare(
      `SELECT
        mio.id, mio.menu_item_id, mio.service_option_id,
        so.name AS service_option_name, mio.extra_price,
        mio.reference_cost, mio.display_order, mio.is_active
       FROM menu_item_options mio
       JOIN service_options so ON so.id = mio.service_option_id
       ORDER BY mio.display_order, mio.id`,
    ),
  ]);

  const optsByItem = new Map<number, Array<Record<string, unknown>>>();
  for (const o of (optsRes.results ?? []) as Array<Record<string, unknown>>) {
    const mid = Number(o.menu_item_id);
    if (!optsByItem.has(mid)) optsByItem.set(mid, []);
    optsByItem.get(mid)!.push(o);
  }

  const items = ((itemsRes.results ?? []) as Array<Record<string, unknown>>).map((mi) => {
    const id = Number(mi.id);
    const basePrice = Number(mi.base_price ?? 0);
    const options = (optsByItem.get(id) ?? []).map((o) => ({
      id: Number(o.id),
      service_option_id: Number(o.service_option_id),
      service_option_name: String(o.service_option_name),
      extra_price: Number(o.extra_price ?? 0),
      sale_price: basePrice + Number(o.extra_price ?? 0),
      reference_cost: o.reference_cost === null ? null : Number(o.reference_cost),
      is_active: Number(o.is_active ?? 0) === 1,
    }));
    return {
      id,
      name: String(mi.name),
      menu_group_id: Number(mi.menu_group_id),
      group_name: String(mi.group_name),
      sale_unit_id: Number(mi.sale_unit_id),
      unit_name: String(mi.unit_name),
      base_price: basePrice,
      reference_cost: mi.reference_cost === null ? null : Number(mi.reference_cost),
      display_order: Number(mi.display_order ?? 0),
      is_active: Number(mi.is_active ?? 0) === 1,
      note: mi.note ? String(mi.note) : null,
      sync_uid: mi.sync_uid ? String(mi.sync_uid) : `legacy-menu_items-${id}`,
      row_version: Number(mi.row_version ?? 1),
      updated_at: mi.updated_at ? String(mi.updated_at) : null,
      options,
    };
  });

  return jsonResponse({
    groups: (groupsRes.results ?? []).map((g: unknown) => {
      const row = g as Record<string, unknown>;
      return {
        id: Number(row.id),
        name: String(row.name),
        display_order: Number(row.display_order ?? 0),
        is_active: Number(row.is_active ?? 0) === 1,
      };
    }),
    items,
  });
}

export async function handleManagerMenuItemPatch(
  itemId: number,
  request: Request,
  env: Env,
  user: CloudManagerUser,
): Promise<Response> {
  const body = await readJsonBody<{
    expected_version?: number;
    name?: string;
    base_price?: number;
    is_active?: boolean;
    note?: string | null;
    options?: Array<{ id: number; extra_price: number; is_active: boolean }>;
  }>(request, 32_768);

  const expectedVersion = Number(body.expected_version);
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new ApiError(422, "Thiếu phiên bản món (expected_version) hợp lệ.");
  }

  const current = await fetchMenuItemWithOptions(env.DB, itemId);
  if (!current) {
    throw new ApiError(404, "Không tìm thấy món trong thực đơn.");
  }

  if (current.row_version !== expectedVersion) {
    return jsonResponse(
      {
        detail: "Món này vừa được cập nhật từ thiết bị khác. Vui lòng tải lại trước khi lưu.",
        code: "MENU_VERSION_CONFLICT",
        server_item: current,
      },
      409,
    );
  }

  const nextName = body.name !== undefined ? body.name.trim() : current.name;
  if (!nextName || nextName.length > 150) {
    throw new ApiError(422, "Tên món phải từ 1 đến 150 ký tự.");
  }
  const nextBasePrice = body.base_price !== undefined ? Number(body.base_price) : current.base_price;
  if (!Number.isInteger(nextBasePrice) || nextBasePrice < 0) {
    throw new ApiError(422, "Giá bán cơ bản phải là số nguyên >= 0.");
  }
  const nextActive = body.is_active !== undefined ? Boolean(body.is_active) : current.is_active;
  const nextNote =
    body.note !== undefined
      ? body.note === null
        ? null
        : body.note.trim().slice(0, 500) || null
      : current.note;

  const optionUpdates: Array<{ id: number; service_option_id: number; extra_price: number; is_active: boolean }> = [];
  if (Array.isArray(body.options)) {
    const validById = new Map(current.options.map((o) => [o.id, o]));
    for (const opt of body.options) {
      const existingOpt = validById.get(Number(opt.id));
      if (!existingOpt) {
        throw new ApiError(422, `Tùy chọn món #${opt.id} không thuộc món này.`);
      }
      const extraPrice = Number(opt.extra_price);
      if (!Number.isInteger(extraPrice) || extraPrice < 0) {
        throw new ApiError(422, `Giá phụ thu của "${existingOpt.service_option_name}" phải >= 0.`);
      }
      optionUpdates.push({
        id: existingOpt.id,
        service_option_id: existingOpt.service_option_id,
        extra_price: extraPrice,
        is_active: Boolean(opt.is_active),
      });
    }
  }

  const nextVersion = current.row_version + 1;
  const syncUid = current.sync_uid;
  const clientSyncId = `mgr-menu-${randomHex(10)}`;
  const opPayload = {
    menu_item_id: itemId,
    sync_uid: syncUid,
    name: nextName,
    base_price: nextBasePrice,
    is_active: nextActive,
    note: nextNote,
    row_version: nextVersion,
    updated_by: user.username,
    options: optionUpdates,
  };
  const payloadJson = JSON.stringify(opPayload);
  const payloadHash = await sha256Hex(payloadJson);

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE menu_items
       SET name = ?, base_price = ?, is_active = ?, note = ?,
           sync_uid = COALESCE(sync_uid, ?),
           row_version = row_version + 1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND row_version = ?`,
    ).bind(nextName, nextBasePrice, nextActive ? 1 : 0, nextNote, syncUid, itemId, expectedVersion),
  ];

  for (const opt of optionUpdates) {
    stmts.push(
      env.DB.prepare(
        `UPDATE menu_item_options
         SET extra_price = ?, is_active = ?
         WHERE id = ? AND menu_item_id = ?`,
      ).bind(opt.extra_price, opt.is_active ? 1 : 0, opt.id, itemId),
    );
  }

  stmts.push(
    env.DB.prepare(
      `INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json)
       VALUES (?, 'manager-web', 'MENU_ITEM', 'MANAGER_MENU_UPDATE', ?, ?)`,
    ).bind(clientSyncId, syncUid, payloadJson),
    env.DB.prepare(
      `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
       VALUES (?, 'manager-web', 'MANAGER_MENU_UPDATE', ?, (SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?), ?)`,
    ).bind(clientSyncId, payloadHash, clientSyncId, JSON.stringify({ status: "APPLIED", menu_item_id: itemId })),
  );

  const batchRes = await env.DB.batch(stmts);
  const updatedChanges = Number((batchRes[0]?.meta as { changes?: number } | undefined)?.changes ?? 0);
  if (updatedChanges === 0) {
    const fresh = await fetchMenuItemWithOptions(env.DB, itemId);
    return jsonResponse(
      {
        detail: "Món này vừa được cập nhật từ thiết bị khác. Vui lòng tải lại trước khi lưu.",
        code: "MENU_VERSION_CONFLICT",
        server_item: fresh,
      },
      409,
    );
  }

  const [freshItem, seqRow] = await Promise.all([
    fetchMenuItemWithOptions(env.DB, itemId),
    env.DB.prepare("SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?")
      .bind(clientSyncId)
      .first<{ server_seq: number }>(),
  ]);

  return jsonResponse({ item: freshItem, server_seq: seqRow?.server_seq ?? 0 });
}

export async function handleManagerSyncOverview(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const origin = `${url.protocol}//${url.host}`;
  const storeId = await getStoreId(env.DB);
  const [seqRes, conflictsRes, devicesRes, historyRes, androidStatus, quota, backup] = await Promise.all([
    env.DB.prepare("SELECT COALESCE(MAX(server_seq), 0) AS latest_seq FROM sync_oplog").first<{
      latest_seq: number;
    }>(),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM sync_conflicts WHERE status = 'OPEN'").first<{
      cnt: number;
    }>(),
    env.DB.prepare(
      `SELECT device_id, role, name, status, created_at, last_seen_at
       FROM sync_devices ORDER BY status ASC, role ASC, created_at DESC`,
    ).all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT run_id, device_id, step, http_status, elapsed_ms, received_count, error, created_at
       FROM sync_history ORDER BY id DESC LIMIT 30`,
    ).all<Record<string, unknown>>(),
    buildDeviceStatus(env, origin),
    getQuotaStatus(env.DB),
    getBackupStatusMeta(env.DB),
  ]);

  return jsonResponse({
    store_id: storeId,
    latest_seq: Number(seqRes?.latest_seq ?? 0),
    open_conflicts: Number(conflictsRes?.cnt ?? 0),
    devices: devicesRes.results ?? [],
    history: historyRes.results ?? [],
    android: androidStatus,
    quota,
    backup,
  });
}

export async function handleManagerAndroidAction(
  action: string,
  request: Request,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);
  let identifier = (url.searchParams.get("identifier") ?? "").trim();
  if (!identifier && request.method.toUpperCase() === "POST") {
    try {
      const body = await readJsonBody<{ identifier?: string }>(request, 4096);
      if (body.identifier) identifier = String(body.identifier).trim();
    } catch {
      // Allow empty body on actions like new/cancel/status
    }
  }
  const origin = `${url.protocol}//${url.host}`;
  return jsonResponse(await runAdminDeviceAction(action, identifier, env, origin));
}
