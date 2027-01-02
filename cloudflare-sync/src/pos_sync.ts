import { canonicalJson, sha256Hex } from "./hash";
import { getStoreId, jsonResponse, readJsonBody } from "./http";
import { getQuotaStatus, trackD1Usage } from "./quota";
import { refreshStockCacheForItems } from "./stock_cache";
import { businessDayFromTimestamp, unixSeconds, vietnamNow } from "./time";
import { ApiError, type Env, type PosPushOperation, type SyncDevice } from "./types";

const MAX_BATCH_OPS = 50;
const COMPACT_ROW_CAP = 200;

const CATALOG_TABLES = new Set([
  "item_groups",
  "units",
  "items",
  "item_unit_conversions",
  "suppliers",
  "customers",
  "employees",
  "menu_groups",
  "menu_items",
  "menu_item_options",
  "menu_item_ingredients",
  "recipes",
  "recipe_ingredients",
  "kitchen_print_items",
  "restaurant_areas",
  "restaurant_tables",
  "fund_accounts",
  "fund_transaction_categories",
  "sale_surcharge_presets",
  "service_options",
]);

type FundEffect = { fund_account_id: number; direction: string; amount: number; is_void: number };

/**
 * Move fund balances by the difference a voucher makes. Never write an absolute
 * balance here: the PC may not have seen receipts from POS Mini or Android yet.
 */
function fundEffectStmts(db: D1Database, before: FundEffect | null, after: FundEffect): D1PreparedStatement[] {
  const deltas = new Map<number, number>();
  const add = (fx: FundEffect, sign: number) => {
    if (Number(fx.is_void) === 1) return;
    const signed = String(fx.direction).toUpperCase() === "IN" ? Number(fx.amount) : -Number(fx.amount);
    deltas.set(Number(fx.fund_account_id), (deltas.get(Number(fx.fund_account_id)) ?? 0) + sign * signed);
  };
  if (before) add(before, -1);
  add(after, 1);
  return [...deltas]
    .filter(([, delta]) => delta !== 0)
    .map(([id, delta]) =>
      db
        .prepare(
          "UPDATE fund_accounts SET current_balance = current_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        )
        .bind(delta, id),
    );
}

/** Active receipts already on the Cloud for this order that the PC's copy does not know about. */
async function hasUnknownReceipt(db: D1Database, orderId: number, incoming: unknown): Promise<boolean> {
  if (!Array.isArray(incoming)) return false;
  const known = new Set<string>();
  for (const ft of incoming as Array<Record<string, unknown>>) {
    if (ft.sync_uid) known.add(String(ft.sync_uid));
    if (ft.reference_code) known.add(String(ft.reference_code));
  }
  const res = await db
    .prepare(
      `SELECT sync_uid, reference_code FROM fund_transactions
       WHERE source_type = 'SALE' AND source_id = ? AND direction = 'IN' AND is_void = 0`,
    )
    .bind(String(orderId))
    .all<{ sync_uid: string | null; reference_code: string | null }>();
  return (res.results ?? []).some((r) => !known.has(r.sync_uid ?? "") && !known.has(r.reference_code ?? ""));
}

function normalizeBool(v: unknown): unknown {
  if (typeof v === "boolean") return v ? 1 : 0;
  return v ?? null;
}

async function isClosedBusinessDay(db: D1Database, day: string): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT r.id FROM daily_reconciliations r
       WHERE r.business_day = ?
         AND NOT EXISTS (SELECT 1 FROM daily_reopenings o WHERE o.reconciliation_id = r.id)
       ORDER BY r.id DESC LIMIT 1`,
    )
    .bind(day)
    .first<{ id: number }>();
  return row ? row.id : null;
}

const tableColumnsCache = new WeakMap<D1Database, Map<string, Set<string>>>();

export async function getValidTableColumns(db: D1Database, table: string): Promise<Set<string>> {
  let dbCache = tableColumnsCache.get(db);
  if (!dbCache) {
    dbCache = new Map<string, Set<string>>();
    tableColumnsCache.set(db, dbCache);
  }
  const cached = dbCache.get(table);
  if (cached) return cached;

  const colInfo = await db.prepare(`PRAGMA table_info("${table}")`).all<{ name: string }>();
  const cols = new Set((colInfo.results ?? []).map((c) => c.name));
  dbCache.set(table, cols);
  return cols;
}

async function recordOplogAndApplied(
  db: D1Database,
  op: PosPushOperation,
  device: SyncDevice,
  digest: string,
  extraResult: Record<string, unknown> = {},
): Promise<number> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        op.client_sync_id,
        device.device_id,
        op.entity_type,
        op.op_type,
        op.entity_uid,
        JSON.stringify(op.payload),
      ),
    db
      .prepare(
        `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
         VALUES (?, ?, ?, ?, (SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?), ?)`,
      )
      .bind(
        op.client_sync_id,
        device.device_id,
        op.op_type,
        digest,
        op.client_sync_id,
        JSON.stringify({ status: "APPLIED", ...extraResult }),
      ),
  ]);
  const seqRow = await db
    .prepare("SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?")
    .bind(op.client_sync_id)
    .first<{ server_seq: number }>();
  return seqRow?.server_seq ?? 0;
}

async function applySaleOrderOp(
  db: D1Database,
  op: PosPushOperation,
  device: SyncDevice,
  digest: string,
  quotaMode: string,
): Promise<{
  status: "APPLIED" | "CONFLICT" | "DEFERRED_QUOTA";
  serverSeq: number;
  conflictId?: number;
  skippedUnchanged?: number;
  rowsWrittenEst?: number;
}> {
  const p = op.payload;
  const orderCode = String(p.order_code ?? "").trim();
  if (!orderCode) {
    throw new ApiError(422, "SALE_ORDER_SYNC thiếu order_code.");
  }
  const orderStatus = String(p.status ?? "OPEN").toUpperCase();

  // In PROTECT mode (>=85% daily D1 quota), defer OPEN (in-progress) table orders so PAID/VOID still succeed
  if (quotaMode === "PROTECT" && orderStatus === "OPEN") {
    return { status: "DEFERRED_QUOTA", serverSeq: 0 };
  }

  const orderTime = String(p.order_time ?? op.occurred_at ?? vietnamNow());
  const bizDay = String(p.business_day ?? businessDayFromTimestamp(orderTime));
  const incomingVersion = Number(p.version ?? 0);
  const expectedVersion = op.expected_version;

  const [existing, closedRecId, rawPrevHashes, orderCols] = await Promise.all([
    db
      .prepare("SELECT id, version, status, sync_uid FROM sales_orders WHERE order_code = ? OR sync_uid = ? LIMIT 1")
      .bind(orderCode, op.entity_uid)
      .first<{ id: number; version: number; status: string; sync_uid: string | null }>(),
    isClosedBusinessDay(db, bizDay),
    db
      .prepare(
        `SELECT items_hash, moves_hash, surcharges_hash, funds_hash
         FROM sync_order_hashes WHERE order_code = ?`,
      )
      .bind(orderCode)
      .first<{
        items_hash: string;
        moves_hash: string;
        surcharges_hash: string;
        funds_hash: string;
      }>()
      .catch(() => null),
    getValidTableColumns(db, "sales_orders"),
  ]);

  // Optimistic locking when a different version was already written from another source
  const staleVersion =
    existing !== null &&
    expectedVersion !== null &&
    expectedVersion !== undefined &&
    existing.version > expectedVersion &&
    incomingVersion <= existing.version;
  // A higher PC version does not help when POS Mini already collected the money for this order.
  const paidElsewhere =
    !staleVersion && existing?.status === "PAID" && (await hasUnknownReceipt(db, existing.id, p.fund_transactions));
  if (staleVersion || paidElsewhere) {
    const conflictRes = await db
      .prepare(
        `INSERT INTO sync_conflicts (
          conflict_type, entity_type, entity_ref, device_id, client_sync_id,
          local_payload_json, server_state_json
        ) VALUES ('VERSION_CONFLICT', 'SALES_ORDER', ?, ?, ?, ?, ?)`,
      )
      .bind(
        orderCode,
        device.device_id,
        op.client_sync_id,
        JSON.stringify(op.payload),
        JSON.stringify(existing),
      )
      .run();
    const conflictId = Number(conflictRes.meta.last_row_id);
    await db
      .prepare(
        `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
         VALUES (?, ?, ?, ?, 0, ?)`,
      )
      .bind(
        op.client_sync_id,
        device.device_id,
        op.op_type,
        digest,
        JSON.stringify({ status: "CONFLICT", conflict_id: conflictId }),
      )
      .run();
    return { status: "CONFLICT", serverSeq: 0, conflictId, rowsWrittenEst: 3 };
  }

  // Diff-check hashes against sync_order_hashes to skip unnecessary DELETE+INSERT rewrites
  const prevHashes = existing ? rawPrevHashes : null;

  const hasItems = Array.isArray(p.items);
  const hasMoves = Array.isArray(p.inventory_deltas);
  const hasSurcharges = Array.isArray(p.surcharges);
  const hasFunds = Array.isArray(p.fund_transactions);

  const itemsHash = hasItems ? await sha256Hex(canonicalJson(p.items)) : (prevHashes?.items_hash ?? "");
  const movesHash = hasMoves ? await sha256Hex(canonicalJson(p.inventory_deltas)) : (prevHashes?.moves_hash ?? "");
  const surchargesHash = hasSurcharges
    ? await sha256Hex(canonicalJson(p.surcharges))
    : (prevHashes?.surcharges_hash ?? "");
  const fundsHash = hasFunds
    ? await sha256Hex(canonicalJson(p.fund_transactions))
    : (prevHashes?.funds_hash ?? "");

  const itemsChanged = hasItems && (!existing || !prevHashes || prevHashes.items_hash !== itemsHash);
  const movesChanged = hasMoves && (!existing || !prevHashes || prevHashes.moves_hash !== movesHash);
  const surchargesChanged =
    hasSurcharges && (!existing || !prevHashes || prevHashes.surcharges_hash !== surchargesHash);
  const fundsChanged = hasFunds && (!existing || !prevHashes || prevHashes.funds_hash !== fundsHash);

  let skippedUnchanged = 0;
  if (existing && hasItems && !itemsChanged) skippedUnchanged++;
  if (existing && hasMoves && !movesChanged) skippedUnchanged++;
  if (existing && hasSurcharges && !surchargesChanged) skippedUnchanged++;
  if (existing && hasFunds && !fundsChanged) skippedUnchanged++;

  let conflictId: number | undefined;
  let rowsWrittenEst = 10; // header + oplog + applied + hash
  const stmts: D1PreparedStatement[] = [];
  const affectedItemIds = new Set<number>();
  const hasDiscountCols = orderCols.has("discount_amount") && orderCols.has("discount_reason");
  const discountAmount = Math.max(0, Number(p.discount_amount ?? 0));
  const discountReason = p.discount_reason ? String(p.discount_reason) : null;

  if (existing) {
    stmts.push(
      db
        .prepare(
          `UPDATE sales_orders SET
            order_code = ?, order_time = ?, business_day = ?, status = ?,
            customer_id = ?, fund_account_id = ?, total_amount = ?,
            actual_received_amount = ?, received_difference = ?,
            payment_reference_code = ?, paid_at = ?, note = ?,
            void_reason = ?, voided_at = ?, order_type = ?, table_id = ?,
            guest_count = ?, kitchen_sent_at = ?, settlement_status = ?,
            stock_processed_at = ?, version = ?, sync_uid = ?,${
              hasDiscountCols ? "\n            discount_amount = ?, discount_reason = ?," : ""
            }
            row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
        )
        .bind(
          orderCode,
          orderTime,
          bizDay,
          orderStatus,
          p.customer_id ?? null,
          p.fund_account_id ?? null,
          Number(p.total_amount ?? 0),
          p.actual_received_amount ?? null,
          Number(p.received_difference ?? 0),
          p.payment_reference_code ?? null,
          p.paid_at ?? null,
          p.note ?? null,
          p.void_reason ?? null,
          p.voided_at ?? null,
          String(p.order_type ?? "DINE_IN"),
          p.table_id ?? null,
          p.guest_count ?? null,
          p.kitchen_sent_at ?? null,
          String(p.settlement_status ?? (orderStatus === "PAID" ? "PAID" : "DEBT")),
          p.stock_processed_at ?? null,
          Math.max(incomingVersion, existing.version + 1),
          op.entity_uid,
          ...(hasDiscountCols ? [discountAmount, discountReason] : []),
          existing.id,
        ),
    );
  } else {
    stmts.push(
      db
        .prepare(
          `INSERT INTO sales_orders (
            order_code, order_time, business_day, status, customer_id,
            fund_account_id, total_amount, actual_received_amount,
            received_difference, payment_reference_code, paid_at, note,
            void_reason, voided_at, order_type, table_id, guest_count,
            kitchen_sent_at, settlement_status, stock_processed_at,
            version, sync_uid,${hasDiscountCols ? " discount_amount, discount_reason," : ""}
            row_version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,${
            hasDiscountCols ? " ?, ?," : ""
          } 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        )
        .bind(
          orderCode,
          orderTime,
          bizDay,
          orderStatus,
          p.customer_id ?? null,
          p.fund_account_id ?? null,
          Number(p.total_amount ?? 0),
          p.actual_received_amount ?? null,
          Number(p.received_difference ?? 0),
          p.payment_reference_code ?? null,
          p.paid_at ?? null,
          p.note ?? null,
          p.void_reason ?? null,
          p.voided_at ?? null,
          String(p.order_type ?? "DINE_IN"),
          p.table_id ?? null,
          p.guest_count ?? null,
          p.kitchen_sent_at ?? null,
          String(p.settlement_status ?? (orderStatus === "PAID" ? "PAID" : "DEBT")),
          p.stock_processed_at ?? null,
          incomingVersion,
          op.entity_uid,
          ...(hasDiscountCols ? [discountAmount, discountReason] : []),
        ),
    );
  }

  const orderIdExpr = "(SELECT id FROM sales_orders WHERE order_code = ?)";

  // Replace line items ONLY when hash changed
  if (itemsChanged && Array.isArray(p.items)) {
    stmts.push(
      db.prepare(`DELETE FROM sales_order_items WHERE sales_order_id = ${orderIdExpr}`).bind(orderCode),
    );
    rowsWrittenEst += 2;
    for (const rawLine of p.items) {
      const line = rawLine as Record<string, unknown>;
      stmts.push(
        db
          .prepare(
            `INSERT INTO sales_order_items (
              sales_order_id, menu_item_id, menu_item_option_id,
              item_name_snapshot, option_name_snapshot, unit_name_snapshot,
              quantity, unit_price, line_total, unit_cost_snapshot,
              cost_total_snapshot, note, print_to_kitchen, stock_skipped
            ) VALUES (${orderIdExpr}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            orderCode,
            Number(line.menu_item_id),
            line.menu_item_option_id ?? null,
            String(line.item_name_snapshot ?? ""),
            line.option_name_snapshot ?? null,
            String(line.unit_name_snapshot ?? "Phần"),
            Number(line.quantity ?? 1),
            Number(line.unit_price ?? 0),
            Number(line.line_total ?? 0),
            line.unit_cost_snapshot ?? null,
            line.cost_total_snapshot ?? null,
            line.note ?? null,
            line.print_to_kitchen === undefined ? 1 : Number(Boolean(line.print_to_kitchen)),
            line.stock_skipped === undefined ? 0 : Number(Boolean(line.stock_skipped)),
          ),
      );
      rowsWrittenEst += 2;
    }
  }

  // Save surcharges if provided & table exists
  if (surchargesChanged && Array.isArray(p.surcharges)) {
    const surCols = await getValidTableColumns(db, "sales_order_item_surcharges");
    if (surCols.size > 0 && surCols.has("sales_order_item_id")) {
      stmts.push(
        db
          .prepare(
            `DELETE FROM sales_order_item_surcharges
             WHERE sales_order_item_id IN (SELECT id FROM sales_order_items WHERE sales_order_id = ${orderIdExpr})`,
          )
          .bind(orderCode),
      );
      for (const rawS of p.surcharges) {
        const s = rawS as Record<string, unknown>;
        const lineIdx = Number(s.item_line_index ?? 0);
        const lineIdSubquery = `(SELECT id FROM sales_order_items WHERE sales_order_id = ${orderIdExpr} ORDER BY id LIMIT 1 OFFSET ?)`;
        if (surCols.has("name") && surCols.has("amount")) {
          stmts.push(
            db
              .prepare(
                `INSERT INTO sales_order_item_surcharges (
                  sales_order_item_id, name, amount
                ) VALUES (${lineIdSubquery}, ?, ?)`,
              )
              .bind(
                orderCode,
                Math.max(0, lineIdx),
                String(s.name ?? s.label ?? ""),
                Number(s.amount ?? s.line_total ?? 0),
              ),
          );
          rowsWrittenEst += 2;
        } else if (surCols.has("label") && surCols.has("line_total")) {
          stmts.push(
            db
              .prepare(
                `INSERT INTO sales_order_item_surcharges (
                  sales_order_item_id, preset_id, label, unit_price, quantity, line_total
                ) VALUES (${lineIdSubquery}, ?, ?, ?, ?, ?)`,
              )
              .bind(
                orderCode,
                Math.max(0, lineIdx),
                s.preset_id ?? null,
                String(s.label ?? s.name ?? ""),
                Number(s.unit_price ?? s.amount ?? 0),
                Number(s.quantity ?? 1),
                Number(s.line_total ?? s.amount ?? 0),
              ),
          );
          rowsWrittenEst += 2;
        }
      }
    }
  }

  // Replace inventory movements ONLY when hash changed
  if (movesChanged && Array.isArray(p.inventory_deltas)) {
    // Capture previous item_ids so removed items also get their cache refreshed
    if (existing) {
      const oldMoves = await db
        .prepare(
          "SELECT DISTINCT item_id FROM inventory_movements WHERE source_type IN ('SALE', 'SALE_VOID') AND source_id = ?",
        )
        .bind(String(existing.id))
        .all<{ item_id: number }>();
      for (const om of oldMoves.results ?? []) affectedItemIds.add(Number(om.item_id));
    }

    stmts.push(
      db
        .prepare(
          `DELETE FROM inventory_movements
           WHERE source_type IN ('SALE', 'SALE_VOID')
             AND source_id = CAST(${orderIdExpr} AS TEXT)`,
        )
        .bind(orderCode),
    );
    rowsWrittenEst += 4;
    const MOVE_CHUNK = 15;
    for (let i = 0; i < p.inventory_deltas.length; i += MOVE_CHUNK) {
      const chunk = p.inventory_deltas.slice(i, i + MOVE_CHUNK);
      const valuesSql: string[] = [];
      const binds: unknown[] = [];
      for (const rawMove of chunk) {
        const m = rawMove as Record<string, unknown>;
        const iid = Number(m.item_id);
        if (Number.isInteger(iid) && iid > 0) affectedItemIds.add(iid);
        const moveType = m.source_type === "SALE_VOID" ? "SALE_VOID" : "SALE";
        valuesSql.push("(?, ?, ?, ?, ?, ?)");
        binds.push(
          iid,
          String(m.movement_time ?? orderTime),
          Number(m.quantity_delta),
          moveType,
          m.source_line_id === undefined || m.source_line_id === null ? null : String(m.source_line_id),
          String(m.note ?? `Bán hàng ${orderCode}`),
        );
      }
      binds.push(orderCode);
      stmts.push(
        db
          .prepare(
            `WITH src(item_id, movement_time, quantity_delta, source_type, source_line_id, note) AS (VALUES ${valuesSql.join(", ")})
             INSERT INTO inventory_movements (
               item_id, movement_time, quantity_delta, source_type, source_id, source_line_id, note, created_at
             )
             SELECT s.item_id, s.movement_time, s.quantity_delta, s.source_type, CAST(so.id AS TEXT), s.source_line_id, s.note, CURRENT_TIMESTAMP
             FROM src s
             JOIN sales_orders so ON so.order_code = ?`,
          )
          .bind(...binds),
      );
      rowsWrittenEst += 4 * chunk.length;
    }

    // Conflict check 2: Late offline sale whose consumed item was stocktaken after order_time
    const itemIds = [...affectedItemIds];
    if (itemIds.length > 0) {
      const placeholders = itemIds.map(() => "?").join(",");
      const laterStocktake = await db
        .prepare(
          `SELECT sa.adjustment_code, sa.adjustment_time, sai.item_id
           FROM stock_adjustment_items sai
           JOIN stock_adjustments sa ON sa.id = sai.stock_adjustment_id
           WHERE sai.item_id IN (${placeholders}) AND sa.adjustment_time > ?
           ORDER BY sa.adjustment_time DESC LIMIT 1`,
        )
        .bind(...itemIds, orderTime)
        .first<{ adjustment_code: string; adjustment_time: string; item_id: number }>();

      if (laterStocktake) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO sync_conflicts (
                conflict_type, entity_type, entity_ref, device_id, client_sync_id,
                local_payload_json, server_state_json
              ) VALUES ('LATE_SALE_BEFORE_STOCKTAKE', 'SALES_ORDER', ?, ?, ?, ?, ?)`,
            )
            .bind(
              orderCode,
              device.device_id,
              op.client_sync_id,
              JSON.stringify({ order_code: orderCode, order_time: orderTime, item_ids: itemIds }),
              JSON.stringify(laterStocktake),
            ),
        );
      }
    }
  }

  // Save SALE fund_transactions if provided
  if (fundsChanged && Array.isArray(p.fund_transactions)) {
    for (const rawFt of p.fund_transactions) {
      const ft = rawFt as Record<string, unknown>;
      const ftSyncUid = ft.sync_uid ? String(ft.sync_uid) : `sale-ft-${orderCode}-${String(ft.reference_code ?? "")}`;
      const existingFt = await db
        .prepare(
          `SELECT id, amount, is_void, direction, fund_account_id
           FROM fund_transactions
           WHERE sync_uid = ?
              OR (source_type = 'SALE' AND source_id = CAST(${orderIdExpr} AS TEXT) AND reference_code = ?)
           LIMIT 1`,
        )
        .bind(ftSyncUid, orderCode, ft.reference_code ?? "")
        .first<{ id: number; amount: number; is_void: number; direction: string; fund_account_id: number }>();

      if (existingFt) {
        stmts.push(
          db
            .prepare(
              `UPDATE fund_transactions SET
                 fund_account_id = ?, direction = ?, amount = ?, is_void = ?, description = ?, reference_code = ?,
                 transaction_time = ?, business_day = ?, row_version = row_version + 1,
                 updated_at = CURRENT_TIMESTAMP
               WHERE id = ?`,
            )
            .bind(
              Number(ft.fund_account_id),
              String(ft.direction ?? existingFt.direction),
              Number(ft.amount ?? existingFt.amount),
              Number(Boolean(ft.is_void)),
              ft.description ?? null,
              ft.reference_code ?? null,
              String(ft.transaction_time ?? orderTime),
              String(ft.business_day ?? bizDay),
              existingFt.id,
            ),
        );
      } else {
        stmts.push(
          db
            .prepare(
              `INSERT INTO fund_transactions (
                fund_account_id, transaction_time, business_day, transaction_type,
                category_id, direction, amount, source_type, source_id,
                source_component, reference_code, description, is_void,
                sync_uid, row_version, created_at
              ) VALUES (
                ?, ?, ?, ?, ?, ?, ?, 'SALE', CAST(${orderIdExpr} AS TEXT),
                ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP
              )`,
            )
            .bind(
              Number(ft.fund_account_id),
              String(ft.transaction_time ?? orderTime),
              String(ft.business_day ?? bizDay),
              String(ft.transaction_type ?? "NORMAL"),
              ft.category_id ?? null,
              String(ft.direction ?? "IN"),
              Number(ft.amount ?? 0),
              orderCode,
              ft.source_component ?? null,
              ft.reference_code ?? null,
              ft.description ?? `Thu tiền đơn ${orderCode}`,
              Number(Boolean(ft.is_void)),
              ftSyncUid,
            ),
        );
      }
      stmts.push(
        ...fundEffectStmts(db, existingFt, {
          fund_account_id: Number(ft.fund_account_id),
          direction: String(ft.direction ?? existingFt?.direction ?? "IN"),
          amount: Number(ft.amount ?? existingFt?.amount ?? 0),
          is_void: Number(Boolean(ft.is_void)),
        }),
      );
      rowsWrittenEst += 7;
    }
  }

  // Conflict check 3: Late offline sale landing in a business_day already reconciled/closed on Cloud
  if (closedRecId !== null && orderStatus === "PAID") {
    stmts.push(
      db
        .prepare(
          `INSERT INTO closed_day_overrides (business_day, entity_type, entity_id, reason)
           VALUES (?, 'SALES_ORDER_SYNC', ?, 'OFFLINE_SYNC_LATE_ARRIVAL')`,
        )
        .bind(bizDay, orderCode),
    );
    stmts.push(
      db
        .prepare(
          `INSERT INTO sync_conflicts (
            conflict_type, entity_type, entity_ref, device_id, client_sync_id,
            local_payload_json, server_state_json
          ) VALUES ('LATE_OP_ON_CLOSED_DAY', 'SALES_ORDER', ?, ?, ?, ?, ?)`,
        )
        .bind(
          orderCode,
          device.device_id,
          op.client_sync_id,
          JSON.stringify({ order_code: orderCode, business_day: bizDay, total_amount: p.total_amount }),
          JSON.stringify({ reconciliation_id: closedRecId }),
        ),
    );
  }

  // Persist diff hashes for next update
  stmts.push(
    db
      .prepare(
        `INSERT INTO sync_order_hashes (order_code, items_hash, moves_hash, surcharges_hash, funds_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(order_code) DO UPDATE SET
           items_hash = excluded.items_hash,
           moves_hash = excluded.moves_hash,
           surcharges_hash = excluded.surcharges_hash,
           funds_hash = excluded.funds_hash,
           updated_at = CURRENT_TIMESTAMP`,
      )
      .bind(orderCode, itemsHash, movesHash, surchargesHash, fundsHash),
  );

  stmts.push(
    db
      .prepare(
        `INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(op.client_sync_id, device.device_id, op.entity_type, op.op_type, op.entity_uid, JSON.stringify(op.payload)),
  );
  stmts.push(
    db
      .prepare(
        `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
         VALUES (?, ?, ?, ?, (SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?), ?)`,
      )
      .bind(
        op.client_sync_id,
        device.device_id,
        op.op_type,
        digest,
        op.client_sync_id,
        JSON.stringify({ status: "APPLIED", order_code: orderCode }),
      ),
  );

  await db.batch(stmts);
  if (affectedItemIds.size > 0) {
    await refreshStockCacheForItems(db, [...affectedItemIds]).catch(() => {});
  }
  const seqRow = await db
    .prepare("SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?")
    .bind(op.client_sync_id)
    .first<{ server_seq: number }>();
  const openConflict = await db
    .prepare("SELECT id FROM sync_conflicts WHERE client_sync_id = ? ORDER BY id DESC LIMIT 1")
    .bind(op.client_sync_id)
    .first<{ id: number }>();
  if (openConflict) conflictId = openConflict.id;

  return {
    status: "APPLIED",
    serverSeq: seqRow?.server_seq ?? 0,
    conflictId,
    skippedUnchanged,
    rowsWrittenEst,
  };
}

/**
 * Materialize POS PURCHASE_RECEIPT_SYNC (`CREATE` / `UPSERT` / `UPDATE` / `VOID`) into real D1 tables.
 * Intentionally avoids `INSERT OR REPLACE` so foreign-key children are never accidentally cascaded.
 */
async function applyPurchaseReceiptOp(
  db: D1Database,
  op: PosPushOperation,
  device: SyncDevice,
  digest: string,
): Promise<{ status: "APPLIED"; serverSeq: number; rowsWrittenEst: number }> {
  const p = op.payload;
  const action = String(p.action ?? "UPSERT").toUpperCase();
  const receipt = (p.receipt ?? {}) as Record<string, unknown>;
  const items = Array.isArray(p.items) ? (p.items as Array<Record<string, unknown>>) : [];
  const receiptCode = String(receipt.receipt_code ?? "").trim();
  const clientSyncId = receipt.client_sync_id ? String(receipt.client_sync_id) : null;
  const syncUid = String(receipt.sync_uid ?? op.entity_uid);

  if (!receiptCode) {
    throw new ApiError(422, "PURCHASE_RECEIPT_SYNC thiếu receipt_code.");
  }

  const existing = await db
    .prepare(
      `SELECT id, is_void, row_version FROM purchase_receipts
       WHERE receipt_code = ? OR (client_sync_id IS NOT NULL AND client_sync_id = ?) OR sync_uid = ?
       LIMIT 1`,
    )
    .bind(receiptCode, clientSyncId ?? "", syncUid)
    .first<{ id: number; is_void: number; row_version: number }>();

  const affectedItemIds = new Set<number>();
  if (existing) {
    const oldItems = await db
      .prepare("SELECT DISTINCT item_id FROM purchase_receipt_items WHERE purchase_receipt_id = ?")
      .bind(existing.id)
      .all<{ item_id: number }>();
    for (const r of oldItems.results ?? []) affectedItemIds.add(Number(r.item_id));
  }
  for (const line of items) {
    const iid = Number(line.item_id);
    if (Number.isInteger(iid) && iid > 0) affectedItemIds.add(iid);
  }

  const stmts: D1PreparedStatement[] = [];
  const isVoid = action === "VOID" || Number(receipt.is_void ?? 0) === 1;
  const receiptTime = String(receipt.receipt_time ?? op.occurred_at ?? vietnamNow());
  const bizDay = String(receipt.business_day ?? businessDayFromTimestamp(receiptTime));
  const receiptIdExpr = "(SELECT id FROM purchase_receipts WHERE receipt_code = ?)";
  let rowsWrittenEst = 10;

  if (existing) {
    stmts.push(
      db
        .prepare(
          `UPDATE purchase_receipts SET
            supplier_id = ?, receipt_time = ?, business_day = ?, description = ?,
            goods_total = ?, goods_rounding_amount = ?, shipping_fee = ?,
            total_amount = ?, actual_paid_amount = ?, payment_status = ?,
            payment_reference_code = ?, replaces_receipt_id = ?,
            is_void = ?, voided_at = ?, batch_payment_id = ?,
            version = ?, sync_uid = COALESCE(sync_uid, ?),
            row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
        )
        .bind(
          Number(receipt.supplier_id),
          receiptTime,
          bizDay,
          receipt.description ?? null,
          Number(receipt.goods_total ?? 0),
          Number(receipt.goods_rounding_amount ?? 0),
          Number(receipt.shipping_fee ?? 0),
          Number(receipt.total_amount ?? 0),
          receipt.actual_paid_amount ?? null,
          String(receipt.payment_status ?? "DEBT"),
          receipt.payment_reference_code ?? null,
          receipt.replaces_receipt_id ?? null,
          isVoid ? 1 : 0,
          isVoid ? (receipt.voided_at ?? vietnamNow()) : null,
          receipt.batch_payment_id ?? null,
          Number(receipt.version ?? 0),
          syncUid,
          existing.id,
        ),
    );
    stmts.push(
      db
        .prepare(
          "DELETE FROM inventory_movements WHERE source_type IN ('PURCHASE_RECEIPT', 'PURCHASE_RECEIPT_VOID') AND source_id = ?",
        )
        .bind(String(existing.id)),
    );
    if (!isVoid && items.length > 0) {
      stmts.push(
        db.prepare("DELETE FROM purchase_receipt_items WHERE purchase_receipt_id = ?").bind(existing.id),
      );
    }
  } else {
    stmts.push(
      db
        .prepare(
          `INSERT INTO purchase_receipts (
            receipt_code, supplier_id, receipt_time, business_day, description,
            goods_total, goods_rounding_amount, shipping_fee, total_amount,
            actual_paid_amount, payment_status, payment_reference_code,
            replaces_receipt_id, is_void, voided_at, client_sync_id,
            client_payload_hash, batch_payment_id, version, sync_uid,
            row_version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        )
        .bind(
          receiptCode,
          Number(receipt.supplier_id),
          receiptTime,
          bizDay,
          receipt.description ?? null,
          Number(receipt.goods_total ?? 0),
          Number(receipt.goods_rounding_amount ?? 0),
          Number(receipt.shipping_fee ?? 0),
          Number(receipt.total_amount ?? 0),
          receipt.actual_paid_amount ?? null,
          String(receipt.payment_status ?? "DEBT"),
          receipt.payment_reference_code ?? null,
          receipt.replaces_receipt_id ?? null,
          isVoid ? 1 : 0,
          isVoid ? (receipt.voided_at ?? vietnamNow()) : null,
          clientSyncId,
          receipt.client_payload_hash ?? null,
          receipt.batch_payment_id ?? null,
          Number(receipt.version ?? 0),
          syncUid,
        ),
    );
  }

  const movements = Array.isArray(p.movements) ? (p.movements as Array<Record<string, unknown>>) : [];
  if (!isVoid) {
    for (const line of items) {
      const qtySmallest = Number(
        line.quantity_in_smallest_unit ??
          Number(line.quantity ?? 0) * Number(line.conversion_factor ?? 1),
      );
      stmts.push(
        db
          .prepare(
            `INSERT INTO purchase_receipt_items (
              purchase_receipt_id, item_id, unit_id, quantity, conversion_factor,
              quantity_in_smallest_unit, unit_price, line_total, note
            ) VALUES (${receiptIdExpr}, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            receiptCode,
            Number(line.item_id),
            Number(line.unit_id),
            Number(line.quantity ?? 0),
            Number(line.conversion_factor ?? 1),
            qtySmallest,
            Number(line.unit_price ?? 0),
            Number(line.line_total ?? 0),
            line.note ?? null,
          ),
      );
      if (movements.length === 0) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO inventory_movements (
                item_id, movement_time, quantity_delta, source_type, source_id, source_line_id, note, created_at
              ) VALUES (
                ?, ?, ?, 'PURCHASE_RECEIPT',
                CAST(${receiptIdExpr} AS TEXT),
                CAST(last_insert_rowid() AS TEXT),
                ?, CURRENT_TIMESTAMP
              )`,
            )
            .bind(
              Number(line.item_id),
              receiptTime,
              qtySmallest,
              receiptCode,
              `Nhập hàng ${receiptCode}`,
            ),
        );
        rowsWrittenEst += 3;
      }
      rowsWrittenEst += 3;
    }
  }
  if (movements.length > 0) {
    for (const m of movements) {
      const iid = Number(m.item_id);
      if (Number.isInteger(iid) && iid > 0) affectedItemIds.add(iid);
      const mType = m.source_type === "PURCHASE_RECEIPT_VOID" ? "PURCHASE_RECEIPT_VOID" : "PURCHASE_RECEIPT";
      stmts.push(
        db
          .prepare(
            `INSERT INTO inventory_movements (
              item_id, movement_time, quantity_delta, source_type, source_id, source_line_id, note, created_at
            ) VALUES (
              ?, ?, ?, ?,
              CAST(${receiptIdExpr} AS TEXT),
              ?, ?, CURRENT_TIMESTAMP
            )`,
          )
          .bind(
            iid,
            String(m.movement_time ?? receiptTime),
            Number(m.quantity_delta),
            mType,
            receiptCode,
            m.source_line_id === undefined || m.source_line_id === null ? null : String(m.source_line_id),
            String(m.note ?? `Nhập hàng ${receiptCode}`),
          ),
      );
      rowsWrittenEst += 3;
    }
  }

  // Upsert linked PURCHASE_RECEIPT fund_transactions if provided
  if (Array.isArray(p.fund_transactions) && p.fund_transactions.length > 0) {
    const ftCols = await getValidTableColumns(db, "fund_transactions");
    for (const rawFt of p.fund_transactions) {
      const ft = rawFt as Record<string, unknown>;
      const fundAccountId = Number(ft.fund_account_id);
      if (!Number.isInteger(fundAccountId) || fundAccountId <= 0) continue;
      const ftSyncUid = ft.sync_uid
        ? String(ft.sync_uid)
        : `pr-ft-${receiptCode}-${String(ft.reference_code ?? "")}`;
      const existingFt = await db
        .prepare(
          `SELECT id, fund_account_id, direction, amount, is_void FROM fund_transactions
           WHERE sync_uid = ?
              OR (source_type = 'PURCHASE_RECEIPT' AND source_id = CAST(${receiptIdExpr} AS TEXT) AND reference_code = ?)
           LIMIT 1`,
        )
        .bind(ftSyncUid, receiptCode, ft.reference_code ?? "")
        .first<{ id: number } & FundEffect>();

      if (existingFt) {
        const setParts = [
          "fund_account_id = ?",
          "direction = ?",
          "amount = ?",
          "is_void = ?",
          "description = ?",
          "reference_code = ?",
          "transaction_time = ?",
          "business_day = ?",
          "row_version = row_version + 1",
          "updated_at = CURRENT_TIMESTAMP",
        ];
        const binds: unknown[] = [
          fundAccountId,
          String(ft.direction ?? existingFt.direction),
          Number(ft.amount ?? existingFt.amount),
          Number(Boolean(ft.is_void)),
          ft.description ?? null,
          ft.reference_code ?? null,
          String(ft.transaction_time ?? receiptTime),
          String(ft.business_day ?? bizDay),
        ];
        if (ftCols.has("note")) {
          setParts.push("note = ?");
          binds.push(ft.note ?? null);
        }
        binds.push(existingFt.id);
        stmts.push(db.prepare(`UPDATE fund_transactions SET ${setParts.join(", ")} WHERE id = ?`).bind(...binds));
      } else {
        const cols = [
          "fund_account_id",
          "transaction_time",
          "business_day",
          "transaction_type",
          "category_id",
          "direction",
          "amount",
          "source_type",
          "source_id",
          "source_component",
          "reference_code",
          "description",
          "is_void",
          "sync_uid",
          "row_version",
          "created_at",
        ];
        const exprs = [
          "?", "?", "?", "?", "?", "?", "?",
          "'PURCHASE_RECEIPT'",
          `CAST(${receiptIdExpr} AS TEXT)`,
          "?", "?", "?", "?", "?", "1", "CURRENT_TIMESTAMP",
        ];
        const binds: unknown[] = [
          fundAccountId,
          String(ft.transaction_time ?? receiptTime),
          String(ft.business_day ?? bizDay),
          String(ft.transaction_type ?? "NORMAL"),
          ft.category_id ?? null,
          String(ft.direction ?? "OUT"),
          Number(ft.amount ?? 0),
          receiptCode,
          ft.source_component ?? null,
          ft.reference_code ?? null,
          ft.description ?? `Thanh toán phiếu nhập ${receiptCode}`,
          Number(Boolean(ft.is_void)),
          ftSyncUid,
        ];
        if (ftCols.has("note")) {
          cols.push("note");
          exprs.push("?");
          binds.push(ft.note ?? null);
        }
        stmts.push(
          db.prepare(`INSERT INTO fund_transactions (${cols.join(", ")}) VALUES (${exprs.join(", ")})`).bind(...binds),
        );
      }
      stmts.push(
        ...fundEffectStmts(db, existingFt, {
          fund_account_id: fundAccountId,
          direction: String(ft.direction ?? existingFt?.direction ?? "OUT"),
          amount: Number(ft.amount ?? existingFt?.amount ?? 0),
          is_void: Number(Boolean(ft.is_void)),
        }),
      );
      rowsWrittenEst += 7;
    }
  }

  await db.batch(stmts);
  if (affectedItemIds.size > 0) {
    await refreshStockCacheForItems(db, [...affectedItemIds]).catch(() => {});
  }
  const serverSeq = await recordOplogAndApplied(db, op, device, digest, {
    receipt_code: receiptCode,
    action: isVoid ? "VOID" : existing ? "UPDATE" : "CREATE",
  });
  return { status: "APPLIED", serverSeq, rowsWrittenEst };
}

/**
 * Materialize POS STOCKTAKE_SYNC into `stock_adjustments`, `stock_adjustment_items`,
 * and `inventory_movements`.
 */
async function applyStocktakeOp(
  db: D1Database,
  op: PosPushOperation,
  device: SyncDevice,
  digest: string,
): Promise<{ status: "APPLIED"; serverSeq: number; rowsWrittenEst: number }> {
  const p = op.payload;
  const adj = (p.adjustment ?? {}) as Record<string, unknown>;
  const items = Array.isArray(p.items) ? (p.items as Array<Record<string, unknown>>) : [];
  const adjCode = String(adj.adjustment_code ?? "").trim();
  const clientSyncId = adj.client_sync_id ? String(adj.client_sync_id) : null;
  const syncUid = String(adj.sync_uid ?? op.entity_uid);

  if (!adjCode) {
    throw new ApiError(422, "STOCKTAKE_SYNC thiếu adjustment_code.");
  }

  const existing = await db
    .prepare(
      `SELECT id FROM stock_adjustments
       WHERE adjustment_code = ? OR (client_sync_id IS NOT NULL AND client_sync_id = ?) OR sync_uid = ?
       LIMIT 1`,
    )
    .bind(adjCode, clientSyncId ?? "", syncUid)
    .first<{ id: number }>();

  let rowsWrittenEst = 4;
  if (!existing) {
    const adjTime = String(adj.adjustment_time ?? op.occurred_at ?? vietnamNow());
    const reason = String(adj.reason ?? "Kiểm kho");
    const note = adj.note === undefined || adj.note === null ? null : String(adj.note);
    const movementNote = note ? `${reason} - ${note}` : reason;
    const adjIdExpr = "(SELECT id FROM stock_adjustments WHERE adjustment_code = ?)";
    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO stock_adjustments (
            adjustment_code, adjustment_time, reason, note, client_sync_id,
            client_payload_hash, sync_uid, row_version, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP)`,
        )
        .bind(
          adjCode,
          adjTime,
          reason,
          note,
          clientSyncId,
          adj.client_payload_hash ?? null,
          syncUid,
        ),
    ];
    const affectedItemIds: number[] = [];
    for (const line of items) {
      const iid = Number(line.item_id);
      affectedItemIds.push(iid);
      stmts.push(
        db
          .prepare(
            `INSERT INTO stock_adjustment_items (
              stock_adjustment_id, item_id, system_quantity, actual_quantity, quantity_delta, note
            ) VALUES (${adjIdExpr}, ?, ?, ?, ?, ?)`,
          )
          .bind(
            adjCode,
            iid,
            Number(line.system_quantity ?? 0),
            Number(line.actual_quantity ?? 0),
            Number(line.quantity_delta ?? 0),
            line.note ?? note,
          ),
      );
      stmts.push(
        db
          .prepare(
            `INSERT INTO inventory_movements (
              item_id, movement_time, quantity_delta, source_type, source_id, source_line_id, note, created_at
            ) VALUES (
              ?, ?, ?, 'STOCK_ADJUSTMENT',
              CAST(${adjIdExpr} AS TEXT),
              CAST(last_insert_rowid() AS TEXT),
              ?, CURRENT_TIMESTAMP
            )`,
          )
          .bind(iid, adjTime, Number(line.quantity_delta ?? 0), adjCode, movementNote),
      );
      rowsWrittenEst += 6;
    }
    await db.batch(stmts);
    if (affectedItemIds.length > 0) {
      await refreshStockCacheForItems(db, affectedItemIds).catch(() => {});
    }
  }

  const serverSeq = await recordOplogAndApplied(db, op, device, digest, { adjustment_code: adjCode });
  return { status: "APPLIED", serverSeq, rowsWrittenEst };
}

function extractReceiptCodesFromText(text: string | null | undefined): string[] {
  if (!text) return [];
  const matches = text.match(/NK[A-Z0-9-]+/gi) ?? [];
  return [...new Set(matches.map((m) => m.toUpperCase()))];
}

/**
 * Materialize POS FUND_TX_SYNC (`CREATE` / `UPSERT` / `UPDATE` / `VOID` / `VOID_BATCH`)
 * into `fund_transactions`, updating `fund_accounts.current_balance` and settling
 * `PURCHASE_RECEIPT_BATCH` DEBT receipts when applicable.
 */
async function applyFundTxOp(
  db: D1Database,
  op: PosPushOperation,
  device: SyncDevice,
  digest: string,
): Promise<{ status: "APPLIED"; serverSeq: number; rowsWrittenEst: number }> {
  const p = op.payload;
  const action = String(p.action ?? "UPSERT").toUpperCase();
  let rowsWrittenEst = 8;

  if (action === "VOID_BATCH") {
    const rawCodes = Array.isArray(p.codes)
      ? (p.codes as string[])
      : typeof p.codes === "string"
        ? p.codes.split(",").map((s) => s.trim()).filter(Boolean)
        : [];
    const stmts: D1PreparedStatement[] = [];
    for (const refCode of rawCodes) {
      const txRow = await db
        .prepare("SELECT id, fund_account_id, amount, is_void FROM fund_transactions WHERE reference_code = ? AND is_void = 0")
        .bind(refCode)
        .first<{ id: number; fund_account_id: number; amount: number; is_void: number }>();
      if (txRow) {
        stmts.push(
          db.prepare("UPDATE fund_transactions SET is_void = 1, row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
            .bind(txRow.id),
          db.prepare("UPDATE fund_accounts SET current_balance = current_balance + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
            .bind(txRow.amount, txRow.fund_account_id),
        );
        rowsWrittenEst += 8;
      }
    }
    const batchReceiptCodes = Array.isArray(p.batch_receipt_codes)
      ? (p.batch_receipt_codes as string[])
      : [];
    for (const rc of batchReceiptCodes) {
      stmts.push(
        db
          .prepare(
            `UPDATE purchase_receipts
             SET payment_status = 'DEBT', actual_paid_amount = NULL,
                 payment_reference_code = NULL, batch_payment_id = NULL,
                 row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
             WHERE receipt_code = ? AND is_void = 0`,
          )
          .bind(rc),
      );
      rowsWrittenEst += 8;
    }
    if (p.primary_id) {
      stmts.push(
        db
          .prepare(
            `UPDATE purchase_receipts
             SET payment_status = 'DEBT', actual_paid_amount = NULL,
                 payment_reference_code = NULL, batch_payment_id = NULL,
                 row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
             WHERE batch_payment_id = ? AND is_void = 0`,
          )
          .bind(Number(p.primary_id)),
      );
    }
    if (stmts.length > 0) await db.batch(stmts);
    const serverSeq = await recordOplogAndApplied(db, op, device, digest, { action: "VOID_BATCH", codes: rawCodes });
    return { status: "APPLIED", serverSeq, rowsWrittenEst };
  }

  const tx = (p.transaction ?? {}) as Record<string, unknown>;
  const fundAccountId = Number(tx.fund_account_id);
  const amount = Number(tx.amount ?? 0);
  const direction = String(tx.direction ?? "OUT").toUpperCase();
  const isVoid = action === "VOID" || Number(tx.is_void ?? 0) === 1;
  const refCode = tx.reference_code ? String(tx.reference_code).trim() : null;
  const syncUid = String(tx.sync_uid ?? op.entity_uid);
  const sourceType = tx.source_type ? String(tx.source_type) : null;
  const description = tx.description ? String(tx.description) : null;
  const note = tx.note ? String(tx.note) : null;
  const txTime = String(tx.transaction_time ?? op.occurred_at ?? vietnamNow());
  const bizDay = String(tx.business_day ?? businessDayFromTimestamp(txTime));

  if (!Number.isInteger(fundAccountId) || fundAccountId <= 0) {
    throw new ApiError(422, "FUND_TX_SYNC thiếu fund_account_id hợp lệ.");
  }

  // Idempotent lookup: sync_uid OR (reference_code + fund_account_id + direction)
  let existing = await db
    .prepare("SELECT id, fund_account_id, direction, amount, is_void FROM fund_transactions WHERE sync_uid = ? LIMIT 1")
    .bind(syncUid)
    .first<{ id: number; fund_account_id: number; direction: string; amount: number; is_void: number }>();
  if (!existing && refCode) {
    existing = await db
      .prepare(
        `SELECT id, fund_account_id, direction, amount, is_void
         FROM fund_transactions
         WHERE reference_code = ? AND fund_account_id = ? AND direction = ?
         LIMIT 1`,
      )
      .bind(refCode, fundAccountId, direction)
      .first<{ id: number; fund_account_id: number; direction: string; amount: number; is_void: number }>();
  }

  const stmts: D1PreparedStatement[] = [];
  const ftCols = await getValidTableColumns(db, "fund_transactions");
  const extraOptFields: Array<[string, unknown]> = [];
  if (ftCols.has("note")) extraOptFields.push(["note", note]);
  if (ftCols.has("group_id")) extraOptFields.push(["group_id", tx.group_id ?? null]);
  if (ftCols.has("employee_id")) extraOptFields.push(["employee_id", tx.employee_id ?? null]);
  if (ftCols.has("counterparty_name")) extraOptFields.push(["counterparty_name", tx.counterparty_name ?? null]);

  stmts.push(
    ...fundEffectStmts(db, existing, { fund_account_id: fundAccountId, direction, amount, is_void: isVoid ? 1 : 0 }),
  );

  if (existing) {
    const extraSet = extraOptFields.map(([col]) => `, ${col} = ?`).join("");
    const extraVals = extraOptFields.map(([, val]) => val);
    stmts.push(
      db
        .prepare(
          `UPDATE fund_transactions SET
             fund_account_id = ?, transaction_time = ?, business_day = ?,
             transaction_type = ?, category_id = ?, direction = ?, amount = ?,
             source_type = ?, source_id = ?, source_component = ?,
             reference_code = ?, description = ?, is_void = ?,
             sync_uid = COALESCE(sync_uid, ?)${extraSet},
             row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
        )
        .bind(
          fundAccountId,
          txTime,
          bizDay,
          String(tx.transaction_type ?? "NORMAL"),
          tx.category_id ?? null,
          direction,
          amount,
          sourceType,
          tx.source_id === undefined || tx.source_id === null ? null : String(tx.source_id),
          tx.source_component ?? null,
          refCode,
          description,
          isVoid ? 1 : 0,
          syncUid,
          ...extraVals,
          existing.id,
        ),
    );
  } else {
    const extraCols = extraOptFields.map(([col]) => `, ${col}`).join("");
    const extraQ = extraOptFields.map(() => ", ?").join("");
    const extraVals = extraOptFields.map(([, val]) => val);
    stmts.push(
      db
        .prepare(
          `INSERT INTO fund_transactions (
            fund_account_id, transaction_time, business_day, transaction_type,
            category_id, direction, amount, source_type, source_id,
            source_component, reference_code, description, is_void,
            sync_uid${extraCols}, row_version, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${extraQ}, 1, CURRENT_TIMESTAMP)`,
        )
        .bind(
          fundAccountId,
          txTime,
          bizDay,
          String(tx.transaction_type ?? "NORMAL"),
          tx.category_id ?? null,
          direction,
          amount,
          sourceType,
          tx.source_id === undefined || tx.source_id === null ? null : String(tx.source_id),
          tx.source_component ?? null,
          refCode,
          description,
          isVoid ? 1 : 0,
          syncUid,
          ...extraVals,
        ),
    );
  }

  // Settle DEBT receipts referenced by PURCHASE_RECEIPT_BATCH (check note AND description)
  if (!isVoid && sourceType === "PURCHASE_RECEIPT_BATCH") {
    const batchCodes = Array.isArray(p.batch_receipt_codes)
      ? (p.batch_receipt_codes as unknown[]).map((c) => String(c).trim().toUpperCase()).filter(Boolean)
      : [...new Set([...extractReceiptCodesFromText(note), ...extractReceiptCodesFromText(description)])];
    for (const rc of batchCodes) {
      stmts.push(
        db
          .prepare(
            `UPDATE purchase_receipts
             SET payment_status = 'PAID',
                 actual_paid_amount = COALESCE(actual_paid_amount, total_amount + goods_rounding_amount),
                 payment_reference_code = COALESCE(?, payment_reference_code),
                 batch_payment_id = COALESCE(
                   batch_payment_id,
                   (SELECT id FROM fund_transactions WHERE sync_uid = ? LIMIT 1)
                 ),
                 row_version = row_version + 1,
                 updated_at = CURRENT_TIMESTAMP
             WHERE receipt_code = ? AND is_void = 0 AND payment_status = 'DEBT'`,
          )
          .bind(refCode, syncUid, rc),
      );
      rowsWrittenEst += 7;
    }
  }

  await db.batch(stmts);
  const serverSeq = await recordOplogAndApplied(db, op, device, digest, {
    reference_code: refCode,
    action: isVoid ? "VOID" : existing ? "UPDATE" : "CREATE",
  });
  return { status: "APPLIED", serverSeq, rowsWrittenEst };
}

/**
 * Materialize POS DAILY_CLOSE_SYNC (`DAILY_RECONCILIATION` / `DAILY_REOPENING`).
 */
async function applyDailyCloseOp(
  db: D1Database,
  op: PosPushOperation,
  device: SyncDevice,
  digest: string,
): Promise<{ status: "APPLIED"; serverSeq: number; rowsWrittenEst: number }> {
  const p = op.payload;
  const bizDay = String(p.business_day ?? "").trim();
  if (!bizDay) {
    throw new ApiError(422, "DAILY_CLOSE_SYNC thiếu business_day.");
  }

  if (op.entity_type === "DAILY_REOPENING") {
    const rec = await db
      .prepare("SELECT id FROM daily_reconciliations WHERE business_day = ? ORDER BY id DESC LIMIT 1")
      .bind(bizDay)
      .first<{ id: number }>();
    const recId = rec?.id ?? Number(p.reconciliation_id ?? 0);
    if (recId > 0) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO daily_reopenings (business_day, reconciliation_id, reason, reopened_at)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(bizDay, recId, String(p.reason ?? "Mở lại ngày"), String(op.occurred_at ?? vietnamNow()))
        .run();
    }
  } else {
    const recordedAt = String(p.recorded_at ?? op.occurred_at ?? vietnamNow());
    const existing = await db
      .prepare("SELECT id FROM daily_reconciliations WHERE business_day = ? AND recorded_at = ? LIMIT 1")
      .bind(bizDay, recordedAt)
      .first<{ id: number }>();
    if (!existing) {
      const snapshotJson =
        typeof p.snapshot === "string" ? p.snapshot : JSON.stringify(p.snapshot ?? {});
      const countsJson =
        typeof p.counts === "string" ? p.counts : JSON.stringify(p.counts ?? {});
      await db
        .prepare(
          `INSERT INTO daily_reconciliations (business_day, recorded_at, snapshot, counts, note)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(bizDay, recordedAt, snapshotJson, countsJson, String(p.note ?? ""))
        .run();
    }
  }

  const serverSeq = await recordOplogAndApplied(db, op, device, digest, { business_day: bizDay });
  return { status: "APPLIED", serverSeq, rowsWrittenEst: 5 };
}

async function applyCatalogOp(
  db: D1Database,
  op: PosPushOperation,
  device: SyncDevice,
  digest: string,
): Promise<{ status: "APPLIED" | "CONFLICT"; serverSeq: number; conflictId?: number; rowsWrittenEst: number }> {
  const table = String(op.payload.table ?? op.entity_type).toLowerCase();
  if (!CATALOG_TABLES.has(table)) {
    const serverSeq = await recordOplogAndApplied(db, op, device, digest);
    return { status: "APPLIED", serverSeq, rowsWrittenEst: 4 };
  }

  const validCols = await getValidTableColumns(db, table);
  const hasSyncUid = validCols.has("sync_uid");
  const hasRowVersion = validCols.has("row_version");
  const record = (op.payload.record ?? {}) as Record<string, unknown>;
  const localIdNum = Number(op.payload.local_id);
  const hasLocalId = Number.isInteger(localIdNum) && localIdNum > 0;

  if (op.payload.deleted === true) {
    // Only options are removed on the PC; other catalog rows are deactivated instead.
    if (table === "menu_item_options" && hasLocalId) {
      await db.prepare("DELETE FROM menu_item_options WHERE id = ?").bind(localIdNum).run();
    }
    const serverSeq = await recordOplogAndApplied(db, op, device, digest);
    return { status: "APPLIED", serverSeq, rowsWrittenEst: 5 };
  }
  // Balances follow vouchers, never the account's own record.
  if (table === "fund_accounts") delete record.current_balance;

  let existing: { id: number; row_version: number } | null = null;
  if (hasSyncUid) {
    existing = await db
      .prepare(
        `SELECT id, ${hasRowVersion ? "row_version" : "1 AS row_version"} FROM "${table}" WHERE sync_uid = ? LIMIT 1`,
      )
      .bind(op.entity_uid)
      .first<{ id: number; row_version: number }>();
  } else if (hasLocalId) {
    existing = await db
      .prepare(
        `SELECT id, ${hasRowVersion ? "row_version" : "1 AS row_version"} FROM "${table}" WHERE id = ? LIMIT 1`,
      )
      .bind(localIdNum)
      .first<{ id: number; row_version: number }>();
  }

  // Only dishes and their options can also be edited on the Cloud (manager web). Every other
  // catalog table belongs to the PC, so a version difference there is not a conflict.
  let conflicted =
    table === "menu_items" &&
    hasRowVersion &&
    existing !== null &&
    op.expected_version !== null &&
    op.expected_version !== undefined &&
    existing.row_version > op.expected_version;
  if (table === "menu_item_options" && existing && Number.isInteger(op.payload.known_seq)) {
    const managerEdit = await db
      .prepare(
        `SELECT 1 AS hit FROM sync_oplog
         WHERE server_seq > ? AND op_type = 'MANAGER_MENU_UPDATE'
           AND json_extract(payload_json, '$.menu_item_id') = ? LIMIT 1`,
      )
      .bind(Number(op.payload.known_seq), Number(record.menu_item_id))
      .first<{ hit: number }>();
    conflicted = managerEdit !== null;
  }

  if (conflicted && existing) {
    const serverRow = await db
      .prepare(`SELECT * FROM "${table}" WHERE id = ?`)
      .bind(existing.id)
      .first<Record<string, unknown>>();
    const res = await db
      .prepare(
        `INSERT INTO sync_conflicts (
          conflict_type, entity_type, entity_ref, device_id, client_sync_id,
          local_payload_json, server_state_json
        ) VALUES ('CATALOG_VERSION_CONFLICT', ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        table.toUpperCase(),
        op.entity_uid,
        device.device_id,
        op.client_sync_id,
        JSON.stringify(record),
        JSON.stringify(serverRow ?? existing),
      )
      .run();
    const conflictId = Number(res.meta.last_row_id);
    await db
      .prepare(
        `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
         VALUES (?, ?, ?, ?, 0, ?)`,
      )
      .bind(
        op.client_sync_id,
        device.device_id,
        op.op_type,
        digest,
        JSON.stringify({ status: "CONFLICT", conflict_id: conflictId }),
      )
      .run();
    return { status: "CONFLICT", serverSeq: 0, conflictId, rowsWrittenEst: 3 };
  }

  validCols.delete("id");
  const stmts: D1PreparedStatement[] = [];
  let rowsWrittenEst = 5;
  if (table === "menu_item_options" && hasLocalId && record.menu_item_id && record.service_option_id) {
    // An option removed and added again on the PC has a new id; drop the old row it replaces.
    await db
      .prepare("DELETE FROM menu_item_options WHERE menu_item_id = ? AND service_option_id = ? AND id <> ?")
      .bind(Number(record.menu_item_id), Number(record.service_option_id), localIdNum)
      .run();
  }
  let newItemCacheId: number | null = null;

  if (existing && Object.keys(record).length > 0) {
    const updateCols = new Set(validCols);
    updateCols.delete("sync_uid");
    updateCols.delete("row_version");
    updateCols.delete("updated_at");
    const entries = Object.entries(record).filter(([k]) => updateCols.has(k));
    if (entries.length > 0) {
      const setClause = entries.map(([k]) => `"${k}" = ?`).join(", ");
      const values = entries.map(([, v]) => normalizeBool(v));
      const bumpVersion = validCols.has("row_version") ? ", row_version = row_version + 1" : "";
      const bumpUpdated = validCols.has("updated_at") ? ", updated_at = CURRENT_TIMESTAMP" : "";
      stmts.push(
        db
          .prepare(`UPDATE "${table}" SET ${setClause}${bumpVersion}${bumpUpdated} WHERE id = ?`)
          .bind(...values, existing.id),
      );
      rowsWrittenEst += 3;
    }
    if (table === "items") newItemCacheId = existing.id;
  } else if (!existing && Object.keys(record).length > 0) {
    // INSERT new catalog row (Phase 5B: fixes unmaterialized new items like "Dấm")
    const entries = Object.entries(record).filter(([k]) => validCols.has(k) && k !== "sync_uid" && k !== "row_version" && k !== "updated_at");
    const cols: string[] = [];
    const vals: unknown[] = [];
    const localIdRaw = Number(op.payload.local_id);
    if (Number.isInteger(localIdRaw) && localIdRaw > 0) {
      const idTaken = await db
        .prepare(`SELECT id FROM "${table}" WHERE id = ? LIMIT 1`)
        .bind(localIdRaw)
        .first<{ id: number }>();
      if (!idTaken) {
        cols.push('"id"');
        vals.push(localIdRaw);
      }
    }
    for (const [k, v] of entries) {
      cols.push(`"${k}"`);
      vals.push(normalizeBool(v));
    }
    if (validCols.has("sync_uid")) {
      cols.push('"sync_uid"');
      vals.push(op.entity_uid);
    }
    if (validCols.has("row_version")) {
      cols.push('"row_version"');
      vals.push(1);
    }
    if (cols.length > 0) {
      const placeholders = cols.map(() => "?").join(", ");
      const insertRes = await db
        .prepare(`INSERT INTO "${table}" (${cols.join(", ")}) VALUES (${placeholders})`)
        .bind(...vals)
        .run();
      rowsWrittenEst += 4;
      if (table === "items") {
        newItemCacheId = Number(insertRes.meta.last_row_id);
      }
    }
  }

  // Upsert item_unit_conversions if included with an `items` CATALOG_SYNC op,
  // or ensure base conversion (smallest_unit_id -> 1) exists for legacy POS clients.
  const resolvedItemId = existing?.id ?? newItemCacheId;
  if (table === "items" && resolvedItemId) {
    if (Array.isArray(op.payload.conversions)) {
      for (const rawConv of op.payload.conversions) {
        const c = rawConv as Record<string, unknown>;
        const unitId = Number(c.unit_id);
        const qty = Number(c.quantity_in_smallest_unit);
        if (!Number.isInteger(unitId) || unitId <= 0 || !Number.isFinite(qty) || qty <= 0) continue;
        const isAct = c.is_active === undefined ? 1 : Number(Boolean(c.is_active));
        const existingConv = await db
          .prepare("SELECT id FROM item_unit_conversions WHERE item_id = ? AND unit_id = ? LIMIT 1")
          .bind(resolvedItemId, unitId)
          .first<{ id: number }>();
        if (existingConv) {
          stmts.push(
            db
              .prepare("UPDATE item_unit_conversions SET quantity_in_smallest_unit = ?, is_active = ? WHERE id = ?")
              .bind(qty, isAct, existingConv.id),
          );
        } else {
          stmts.push(
            db
              .prepare(
                "INSERT INTO item_unit_conversions (item_id, unit_id, quantity_in_smallest_unit, is_active) VALUES (?, ?, ?, ?)",
              )
              .bind(resolvedItemId, unitId, qty, isAct),
          );
        }
        rowsWrittenEst += 2;
      }
    } else {
      const smallestUnitId = Number(record.smallest_unit_id);
      if (Number.isInteger(smallestUnitId) && smallestUnitId > 0) {
        const baseConv = await db
          .prepare("SELECT id FROM item_unit_conversions WHERE item_id = ? AND unit_id = ? LIMIT 1")
          .bind(resolvedItemId, smallestUnitId)
          .first<{ id: number }>();
        if (!baseConv) {
          stmts.push(
            db
              .prepare(
                "INSERT INTO item_unit_conversions (item_id, unit_id, quantity_in_smallest_unit, is_active) VALUES (?, ?, 1, 1)",
              )
              .bind(resolvedItemId, smallestUnitId),
          );
          rowsWrittenEst += 2;
        }
      }
    }
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(op.client_sync_id, device.device_id, op.entity_type, op.op_type, op.entity_uid, JSON.stringify(op.payload)),
  );
  stmts.push(
    db
      .prepare(
        `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
         VALUES (?, ?, ?, ?, (SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?), '{"status":"APPLIED"}')`,
      )
      .bind(op.client_sync_id, device.device_id, op.op_type, digest, op.client_sync_id),
  );
  await db.batch(stmts);
  if (table === "items" && resolvedItemId) {
    await refreshStockCacheForItems(db, [resolvedItemId]).catch(() => {});
  }
  const seqRow = await db
    .prepare("SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?")
    .bind(op.client_sync_id)
    .first<{ server_seq: number }>();
  return { status: "APPLIED", serverSeq: seqRow?.server_seq ?? 0, rowsWrittenEst };
}

async function applyGenericOplogOp(
  db: D1Database,
  op: PosPushOperation,
  device: SyncDevice,
  digest: string,
): Promise<{ status: "APPLIED"; serverSeq: number; rowsWrittenEst: number }> {
  const serverSeq = await recordOplogAndApplied(db, op, device, digest);
  return { status: "APPLIED", serverSeq, rowsWrittenEst: 4 };
}

export async function handlePosPush(
  request: Request,
  env: Env,
  device: SyncDevice,
  ctx?: ExecutionContext,
): Promise<{ response: Response; receivedCount: number }> {
  const body = await readJsonBody<{ operations?: PosPushOperation[] }>(request, 4 * 1024 * 1024);
  const operations = body.operations;
  if (!Array.isArray(operations) || operations.length > MAX_BATCH_OPS) {
    throw new ApiError(422, `Mỗi lượt đẩy tối đa ${MAX_BATCH_OPS} thao tác.`);
  }

  const quota = await getQuotaStatus(env.DB);
  const results: Array<Record<string, unknown>> = [];
  let appliedCount = 0;
  let skippedUnchangedTotal = 0;
  let deferredTotal = 0;
  let rowsWrittenTotal = 0;

  for (const op of operations) {
    if (!op || !op.client_sync_id || !op.op_type || !op.entity_type) {
      results.push({ client_sync_id: op?.client_sync_id ?? "", status: "ERROR", error: "Thiếu trường bắt buộc." });
      continue;
    }
    const digest = op.payload_hash || (await sha256Hex(canonicalJson(op.payload ?? {})));

    const prev = await env.DB.prepare(
      "SELECT payload_hash, server_seq, result_json FROM sync_applied_ops WHERE client_sync_id = ?",
    )
      .bind(op.client_sync_id)
      .first<{ payload_hash: string; server_seq: number; result_json: string }>();

    if (prev) {
      if (prev.payload_hash !== digest) {
        results.push({
          client_sync_id: op.client_sync_id,
          status: "CONFLICT",
          code: "SYNC_ID_REUSED",
          error: "Mã đồng bộ đã tồn tại với nội dung khác.",
        });
        continue;
      }
      results.push({
        client_sync_id: op.client_sync_id,
        status: "DUPLICATE",
        server_seq: prev.server_seq,
      });
      appliedCount++;
      continue;
    }

    try {
      let outcome: {
        status: "APPLIED" | "CONFLICT" | "DEFERRED_QUOTA";
        serverSeq: number;
        conflictId?: number;
        skippedUnchanged?: number;
        rowsWrittenEst?: number;
      };
      if (op.op_type === "SALE_ORDER_SYNC") {
        outcome = await applySaleOrderOp(env.DB, op, device, digest, quota.mode);
      } else if (op.op_type === "PURCHASE_RECEIPT_SYNC") {
        outcome = await applyPurchaseReceiptOp(env.DB, op, device, digest);
      } else if (op.op_type === "STOCKTAKE_SYNC") {
        outcome = await applyStocktakeOp(env.DB, op, device, digest);
      } else if (op.op_type === "FUND_TX_SYNC") {
        outcome = await applyFundTxOp(env.DB, op, device, digest);
      } else if (op.op_type === "DAILY_CLOSE_SYNC") {
        outcome = await applyDailyCloseOp(env.DB, op, device, digest);
      } else if (op.op_type === "CATALOG_SYNC") {
        outcome = await applyCatalogOp(env.DB, op, device, digest);
      } else {
        outcome = await applyGenericOplogOp(env.DB, op, device, digest);
      }
      skippedUnchangedTotal += outcome.skippedUnchanged ?? 0;
      rowsWrittenTotal += outcome.rowsWrittenEst ?? 0;
      if (outcome.status === "DEFERRED_QUOTA") deferredTotal++;
      results.push({
        client_sync_id: op.client_sync_id,
        status: outcome.status,
        server_seq: outcome.serverSeq,
        ...(outcome.conflictId ? { conflict_id: outcome.conflictId } : {}),
      });
      if (outcome.status === "APPLIED") appliedCount++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const hardError =
        (err instanceof ApiError && err.status === 422) ||
        /FOREIGN KEY constraint failed|SQLITE_CONSTRAINT/i.test(msg);
      results.push({
        client_sync_id: op.client_sync_id,
        status: "ERROR",
        error: msg,
        hard_error: hardError,
      });
    }
  }

  trackD1Usage(env.DB, ctx ?? null, {
    workerRequests: 1,
    pushOps: appliedCount,
    skippedUnchanged: skippedUnchangedTotal,
    deferredOps: deferredTotal,
    rowsWritten: rowsWrittenTotal,
    rowsRead: operations.length * 8,
  });

  return {
    response: jsonResponse({
      results,
      processed: operations.length,
      applied: appliedCount,
      deferred: deferredTotal,
      skipped_unchanged: skippedUnchangedTotal,
      quota_mode: quota.mode,
    }),
    receivedCount: appliedCount,
  };
}

export async function handlePosPull(
  request: Request,
  env: Env,
  device: SyncDevice,
  ctx?: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const sinceSeq = Math.max(0, Number(url.searchParams.get("since_seq") ?? "0") || 0);
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? "100") || 100));

  // One batch reads one snapshot, so latest_seq never covers an event missing from `events`.
  const [[eventsRes, latestRes], conflictRes, quota] = await Promise.all([
    env.DB.batch<Record<string, unknown>>([
      env.DB.prepare(
      `SELECT server_seq, client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json, created_at
       FROM sync_oplog
       WHERE server_seq > ? AND device_id != ?
       ORDER BY server_seq ASC
       LIMIT ?`,
    )
      .bind(sinceSeq, device.device_id, limit),
      env.DB.prepare("SELECT COALESCE(MAX(server_seq), 0) AS latest_seq FROM sync_oplog"),
    ]),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM sync_conflicts WHERE status = 'OPEN'").first<{
      cnt: number;
    }>(),
    getQuotaStatus(env.DB),
  ]);

  const events = (eventsRes.results ?? []).map((row) => ({
    server_seq: Number(row.server_seq),
    client_sync_id: String(row.client_sync_id),
    device_id: String(row.device_id),
    entity_type: String(row.entity_type),
    op_type: String(row.op_type),
    entity_uid: row.entity_uid ? String(row.entity_uid) : null,
    payload: JSON.parse(String(row.payload_json)),
    created_at: String(row.created_at),
  }));

  trackD1Usage(env.DB, ctx ?? null, {
    workerRequests: 1,
    rowsRead: events.length + 3,
  });

  return jsonResponse({
    latest_seq: Number(latestRes.results?.[0]?.latest_seq ?? 0),
    open_conflicts: Number(conflictRes?.cnt ?? 0),
    quota_mode: quota.mode,
    events,
  });
}

export async function handleListConflicts(env: Env, statusFilter = "OPEN"): Promise<Response> {
  const valid = new Set(["OPEN", "RESOLVED_KEEP_SERVER", "RESOLVED_KEEP_LOCAL", "RESOLVED_MANUAL", "ALL"]);
  const filter = valid.has(statusFilter) ? statusFilter : "OPEN";
  const stmt =
    filter === "ALL"
      ? env.DB.prepare("SELECT * FROM sync_conflicts ORDER BY id DESC LIMIT 100")
      : env.DB.prepare("SELECT * FROM sync_conflicts WHERE status = ? ORDER BY id DESC LIMIT 100").bind(filter);
  const res = await stmt.all<Record<string, unknown>>();
  return jsonResponse({
    conflicts: (res.results ?? []).map((r) => ({
      ...r,
      local_payload: JSON.parse(String(r.local_payload_json ?? "{}")),
      server_state: JSON.parse(String(r.server_state_json ?? "{}")),
    })),
  });
}

export async function handleResolveConflict(
  conflictId: number,
  request: Request,
  env: Env,
): Promise<Response> {
  const body = await readJsonBody<{ status?: string; resolution_note?: string }>(request, 16_384);
  const allowed = new Set(["RESOLVED_KEEP_SERVER", "RESOLVED_KEEP_LOCAL", "RESOLVED_MANUAL"]);
  const nextStatus = String(body.status ?? "RESOLVED_MANUAL").toUpperCase();
  if (!allowed.has(nextStatus)) {
    throw new ApiError(422, "Trạng thái xử lý xung đột không hợp lệ.");
  }
  const existing = await env.DB.prepare("SELECT id FROM sync_conflicts WHERE id = ?")
    .bind(conflictId)
    .first<{ id: number }>();
  if (!existing) throw new ApiError(404, "Không tìm thấy xung đột.");
  await env.DB.prepare(
    `UPDATE sync_conflicts
     SET status = ?, resolution_note = ?, resolved_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
  )
    .bind(nextStatus, (body.resolution_note ?? "").trim() || null, conflictId)
    .run();
  return jsonResponse({ id: conflictId, status: nextStatus });
}

export async function getBackupStatusMeta(db: D1Database): Promise<{
  last_backup_at: string | null;
  last_backup_drive_file: string | null;
  last_backup_sha256: string | null;
  last_backup_drill_ok: boolean | null;
  last_backup_bytes: number | null;
  stale_hours: number | null;
  is_stale: boolean;
}> {
  const rows = await db
    .prepare(
      `SELECT key, value FROM app_meta
       WHERE key IN ('last_backup_at', 'last_backup_drive_file', 'last_backup_sha256',
                     'last_backup_drill_ok', 'last_backup_bytes')`,
    )
    .all<{ key: string; value: string }>();
  const map = new Map((rows.results ?? []).map((r) => [r.key, r.value]));
  const lastAt = map.get("last_backup_at") ?? null;
  let staleHours: number | null = null;
  if (lastAt) {
    const parsed = Date.parse(lastAt);
    if (!Number.isNaN(parsed)) {
      staleHours = Math.round(((Date.now() - parsed) / 3_600_000) * 10) / 10;
    }
  }
  return {
    last_backup_at: lastAt,
    last_backup_drive_file: map.get("last_backup_drive_file") ?? null,
    last_backup_sha256: map.get("last_backup_sha256") ?? null,
    last_backup_drill_ok: map.has("last_backup_drill_ok")
      ? map.get("last_backup_drill_ok") === "1"
      : null,
    last_backup_bytes: map.has("last_backup_bytes") ? Number(map.get("last_backup_bytes")) : null,
    stale_hours: staleHours,
    is_stale: staleHours === null || staleHours > 26,
  };
}

export async function handleCloudSyncStatus(env: Env): Promise<Response> {
  const storeId = await getStoreId(env.DB);
  const [seqRes, conflictRes, devicesRes, quota, backup] = await Promise.all([
    env.DB.prepare("SELECT COALESCE(MAX(server_seq), 0) AS latest_seq FROM sync_oplog").first<{
      latest_seq: number;
    }>(),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM sync_conflicts WHERE status = 'OPEN'").first<{
      cnt: number;
    }>(),
    env.DB.prepare("SELECT role, COUNT(*) AS cnt FROM sync_devices WHERE status = 'ACTIVE' GROUP BY role").all(),
    getQuotaStatus(env.DB),
    getBackupStatusMeta(env.DB),
  ]);
  return jsonResponse({
    store_id: storeId,
    latest_seq: Number(seqRes?.latest_seq ?? 0),
    open_conflicts: Number(conflictRes?.cnt ?? 0),
    active_devices: devicesRes.results ?? [],
    quota,
    backup,
  });
}

/**
 * Lightweight reconciliation endpoint comparing POS local checksums against D1
 * using aggregate queries and `item_stock_cache` (minimal rows_read).
 */
export async function handleReconcile(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody<{
    business_day?: string;
    sales_count?: number;
    sales_revenue?: number;
    open_orders?: number;
    purchase_count?: number;
    purchase_debt_sum?: number;
    fund_balances?: Record<string, number>;
    stock_item_count?: number;
  }>(request, 65_536);

  const day = (body.business_day ?? vietnamNow().slice(0, 10)).slice(0, 10);

  const [salesRes, openRes, debtRes, fundsRes, stockRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS rev
       FROM sales_orders WHERE status = 'PAID' AND business_day = ?`,
    ).bind(day),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM sales_orders WHERE status = 'OPEN'"),
    env.DB.prepare(
      `SELECT COUNT(*) AS cnt,
              COALESCE(SUM(total_amount + goods_rounding_amount - COALESCE(actual_paid_amount, 0)), 0) AS debt
       FROM purchase_receipts WHERE is_void = 0 AND payment_status = 'DEBT'`,
    ),
    env.DB.prepare("SELECT id, name, current_balance FROM fund_accounts ORDER BY id"),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM item_stock_cache"),
  ]);

  const sRow = ((salesRes.results ?? [])[0] ?? {}) as { cnt?: number; rev?: number };
  const oRow = ((openRes.results ?? [])[0] ?? {}) as { cnt?: number };
  const dRow = ((debtRes.results ?? [])[0] ?? {}) as { cnt?: number; debt?: number };
  const stRow = ((stockRes.results ?? [])[0] ?? {}) as { cnt?: number };
  const serverFunds: Record<string, number> = {};
  for (const r of (fundsRes.results ?? []) as Array<{ id: number; name: string; current_balance: number }>) {
    serverFunds[String(r.id)] = Number(r.current_balance);
  }

  const server = {
    business_day: day,
    sales_count: Number(sRow.cnt ?? 0),
    sales_revenue: Number(sRow.rev ?? 0),
    open_orders: Number(oRow.cnt ?? 0),
    purchase_debt_count: Number(dRow.cnt ?? 0),
    purchase_debt_sum: Number(dRow.debt ?? 0),
    fund_balances: serverFunds,
    stock_item_count: Number(stRow.cnt ?? 0),
  };

  const mismatches: Array<{ field: string; local: unknown; server: unknown }> = [];
  if (body.sales_count !== undefined && Number(body.sales_count) !== server.sales_count) {
    mismatches.push({ field: "sales_count", local: body.sales_count, server: server.sales_count });
  }
  if (body.sales_revenue !== undefined && Number(body.sales_revenue) !== server.sales_revenue) {
    mismatches.push({ field: "sales_revenue", local: body.sales_revenue, server: server.sales_revenue });
  }
  if (body.open_orders !== undefined && Number(body.open_orders) !== server.open_orders) {
    mismatches.push({ field: "open_orders", local: body.open_orders, server: server.open_orders });
  }
  if (body.purchase_debt_sum !== undefined && Number(body.purchase_debt_sum) !== server.purchase_debt_sum) {
    mismatches.push({
      field: "purchase_debt_sum",
      local: body.purchase_debt_sum,
      server: server.purchase_debt_sum,
    });
  }
  if (body.fund_balances && typeof body.fund_balances === "object") {
    for (const [id, localBal] of Object.entries(body.fund_balances)) {
      if (id in serverFunds && Number(localBal) !== serverFunds[id]) {
        mismatches.push({ field: `fund_balance_${id}`, local: localBal, server: serverFunds[id] });
      }
    }
  }

  return jsonResponse({
    ok: mismatches.length === 0,
    checked_at: vietnamNow(),
    server,
    mismatches,
  });
}

/**
 * Set fund balances to the PC's once the PC has sent and received every money movement.
 * The PC checks its own queue; here each write is skipped if another device has since
 * added an event that the PC has not pulled.
 */
export async function handleAlignFunds(request: Request, env: Env, device: SyncDevice): Promise<Response> {
  const body = await readJsonBody<{ since_seq?: number; fund_balances?: Record<string, number> }>(request, 65_536);
  const sinceSeq = Number(body.since_seq);
  const balances = Object.entries(body.fund_balances ?? {}).map(([id, bal]) => [Number(id), Number(bal)]);
  if (!Number.isInteger(sinceSeq) || sinceSeq < 0 || !balances.every((pair) => pair.every(Number.isInteger))) {
    throw new ApiError(422, "Số dư quỹ cần đối chiếu không hợp lệ.");
  }
  const unseen = "SELECT 1 FROM sync_oplog WHERE server_seq > ? AND device_id <> ?";
  const results = await env.DB.batch([
    env.DB.prepare(`SELECT EXISTS(${unseen}) AS hit`).bind(sinceSeq, device.device_id),
    ...balances.map(([id, balance]) =>
      env.DB.prepare(
        `UPDATE fund_accounts SET current_balance = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND current_balance <> ? AND NOT EXISTS (${unseen})`,
      ).bind(balance, id, balance, sinceSeq, device.device_id),
    ),
  ]);
  const hit = Number(((results[0].results ?? [])[0] as { hit?: number } | undefined)?.hit ?? 0);
  return jsonResponse({ aligned: hit === 0 });
}

/**
 * Budgeted compaction: deletes at most 200 expired/old rows per housekeeping table,
 * and skips automatically whenever daily D1 writes >= 50%.
 */
export async function handleAdminCompact(env: Env, ctx?: ExecutionContext): Promise<Response> {
  const quota = await getQuotaStatus(env.DB, true);
  if (quota.write_pct >= 50) {
    return jsonResponse({
      ok: false,
      skipped: true,
      reason: `Quota ghi D1 đã dùng ${quota.write_pct}% (>= 50%), tạm hoãn dọn bảng để bảo vệ hạn mức ngày.`,
      quota,
    });
  }

  const nowSec = unixSeconds();
  const res = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM sync_history
       WHERE id IN (
         SELECT id FROM sync_history
         WHERE created_at < datetime('now', '-30 days')
         ORDER BY id ASC LIMIT ?
       )`,
    ).bind(COMPACT_ROW_CAP),
    env.DB.prepare(
      `DELETE FROM sync_applied_ops
       WHERE client_sync_id IN (
         SELECT client_sync_id FROM sync_applied_ops
         WHERE applied_at < datetime('now', '-30 days')
         ORDER BY applied_at ASC LIMIT ?
       )`,
    ).bind(COMPACT_ROW_CAP),
    env.DB.prepare(
      `DELETE FROM cloud_manager_sessions
       WHERE token_hash IN (
         SELECT token_hash FROM cloud_manager_sessions
         WHERE expires_at <= ?
         LIMIT ?
       )`,
    ).bind(nowSec, COMPACT_ROW_CAP),
    env.DB.prepare(
      `DELETE FROM sync_pair_tickets
       WHERE ticket IN (
         SELECT ticket FROM sync_pair_tickets
         WHERE expires_at <= ?
         LIMIT ?
       )`,
    ).bind(nowSec, COMPACT_ROW_CAP),
  ]);

  const deleted = {
    sync_history: Number((res[0]?.meta as { changes?: number } | undefined)?.changes ?? 0),
    sync_applied_ops: Number((res[1]?.meta as { changes?: number } | undefined)?.changes ?? 0),
    cloud_manager_sessions: Number((res[2]?.meta as { changes?: number } | undefined)?.changes ?? 0),
    sync_pair_tickets: Number((res[3]?.meta as { changes?: number } | undefined)?.changes ?? 0),
  };
  const totalDeleted =
    deleted.sync_history +
    deleted.sync_applied_ops +
    deleted.cloud_manager_sessions +
    deleted.sync_pair_tickets;

  trackD1Usage(env.DB, ctx ?? null, { rowsWritten: totalDeleted * 2 });
  return jsonResponse({ ok: true, skipped: false, cap_per_table: COMPACT_ROW_CAP, deleted, quota });
}

export async function handleBackupHeartbeat(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody<{
    backup_at?: string;
    drive_file?: string;
    sha256?: string;
    drill_ok?: boolean;
    bytes?: number;
  }>(request, 16_384);

  const stamp = (body.backup_at ?? new Date().toISOString()).slice(0, 40);
  const driveFile = String(body.drive_file ?? "").slice(0, 200);
  const sha = String(body.sha256 ?? "").slice(0, 128);
  const drillOk = body.drill_ok ? "1" : "0";
  const bytes = String(Math.max(0, Math.round(Number(body.bytes ?? 0))));

  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('last_backup_at', ?)").bind(stamp),
    env.DB.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('last_backup_drive_file', ?)").bind(driveFile),
    env.DB.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('last_backup_sha256', ?)").bind(sha),
    env.DB.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('last_backup_drill_ok', ?)").bind(drillOk),
    env.DB.prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('last_backup_bytes', ?)").bind(bytes),
  ]);

  return jsonResponse({ ok: true, backup: await getBackupStatusMeta(env.DB) });
}
