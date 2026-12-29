import { canonicalJson, sha256Hex } from "./hash";
import { getStoreId, jsonResponse, readJsonBody } from "./http";
import { businessDayFromTimestamp, vietnamNow } from "./time";
import { ApiError, type Env, type PosPushOperation, type SyncDevice } from "./types";

const MAX_BATCH_OPS = 50;

const CATALOG_TABLES = new Set([
  "item_groups",
  "units",
  "items",
  "suppliers",
  "customers",
  "employees",
  "menu_groups",
  "menu_items",
  "recipes",
  "restaurant_areas",
  "restaurant_tables",
  "fund_accounts",
  "fund_transaction_categories",
  "sale_surcharge_presets",
  "service_options",
]);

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

async function applySaleOrderOp(
  db: D1Database,
  op: PosPushOperation,
  device: SyncDevice,
  digest: string,
): Promise<{ status: "APPLIED" | "CONFLICT"; serverSeq: number; conflictId?: number }> {
  const p = op.payload;
  const orderCode = String(p.order_code ?? "").trim();
  if (!orderCode) {
    throw new ApiError(422, "SALE_ORDER_SYNC thiếu order_code.");
  }
  const orderTime = String(p.order_time ?? op.occurred_at ?? vietnamNow());
  const bizDay = String(p.business_day ?? businessDayFromTimestamp(orderTime));
  const incomingVersion = Number(p.version ?? 0);
  const expectedVersion = op.expected_version;

  const existing = await db
    .prepare("SELECT id, version, status, sync_uid FROM sales_orders WHERE order_code = ? OR sync_uid = ? LIMIT 1")
    .bind(orderCode, op.entity_uid)
    .first<{ id: number; version: number; status: string; sync_uid: string | null }>();

  // Optimistic locking when a different version was already written from another source
  if (
    existing &&
    expectedVersion !== null &&
    expectedVersion !== undefined &&
    existing.version > expectedVersion &&
    incomingVersion <= existing.version
  ) {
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
    const appliedRes = await db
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
    void appliedRes;
    return { status: "CONFLICT", serverSeq: 0, conflictId };
  }

  let conflictId: number | undefined;
  const stmts: D1PreparedStatement[] = [];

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
            stock_processed_at = ?, version = ?, sync_uid = ?,
            row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
        )
        .bind(
          orderCode,
          orderTime,
          bizDay,
          String(p.status ?? "OPEN"),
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
          String(p.settlement_status ?? (p.status === "PAID" ? "PAID" : "DEBT")),
          p.stock_processed_at ?? null,
          Math.max(incomingVersion, existing.version + 1),
          op.entity_uid,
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
            version, sync_uid, row_version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        )
        .bind(
          orderCode,
          orderTime,
          bizDay,
          String(p.status ?? "OPEN"),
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
          String(p.settlement_status ?? (p.status === "PAID" ? "PAID" : "DEBT")),
          p.stock_processed_at ?? null,
          incomingVersion,
          op.entity_uid,
        ),
    );
  }

  // Replace line items if provided in snapshot
  if (Array.isArray(p.items)) {
    const orderIdExpr = "(SELECT id FROM sales_orders WHERE order_code = ?)";
    stmts.push(
      db.prepare(`DELETE FROM sales_order_items WHERE sales_order_id = ${orderIdExpr}`).bind(orderCode),
    );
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
    }
  }

  // Replace inventory movements for this order using idempotent source marker when provided
  if (Array.isArray(p.inventory_deltas)) {
    stmts.push(
      db
        .prepare(
          `DELETE FROM inventory_movements
           WHERE source_type = 'SALE'
             AND source_id = CAST((SELECT id FROM sales_orders WHERE order_code = ?) AS TEXT)`,
        )
        .bind(orderCode),
    );
    for (const rawMove of p.inventory_deltas) {
      const m = rawMove as Record<string, unknown>;
      stmts.push(
        db
          .prepare(
            `INSERT INTO inventory_movements (
              item_id, movement_time, quantity_delta, source_type, source_id, source_line_id, note, created_at
            ) VALUES (
              ?, ?, ?, 'SALE',
              CAST((SELECT id FROM sales_orders WHERE order_code = ?) AS TEXT),
              ?, ?, CURRENT_TIMESTAMP
            )`,
          )
          .bind(
            Number(m.item_id),
            String(m.movement_time ?? orderTime),
            Number(m.quantity_delta),
            orderCode,
            m.source_line_id === undefined ? null : String(m.source_line_id),
            String(m.note ?? `Bán hàng ${orderCode}`),
          ),
      );
    }

    // Conflict check 2: Late offline sale whose consumed item was stocktaken after order_time
    const itemIds = [...new Set(p.inventory_deltas.map((m) => Number((m as Record<string, unknown>).item_id)))].filter(
      (id) => Number.isInteger(id) && id > 0,
    );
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

  // Conflict check 3: Late offline sale landing in a business_day already reconciled/closed on Cloud
  const closedRecId = await isClosedBusinessDay(db, bizDay);
  if (closedRecId !== null && String(p.status) === "PAID") {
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
  const seqRow = await db
    .prepare("SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?")
    .bind(op.client_sync_id)
    .first<{ server_seq: number }>();
  const openConflict = await db
    .prepare("SELECT id FROM sync_conflicts WHERE client_sync_id = ? ORDER BY id DESC LIMIT 1")
    .bind(op.client_sync_id)
    .first<{ id: number }>();
  if (openConflict) conflictId = openConflict.id;

  return { status: "APPLIED", serverSeq: seqRow?.server_seq ?? 0, conflictId };
}

async function applyCatalogOp(
  db: D1Database,
  op: PosPushOperation,
  device: SyncDevice,
  digest: string,
): Promise<{ status: "APPLIED" | "CONFLICT"; serverSeq: number; conflictId?: number }> {
  const table = String(op.payload.table ?? op.entity_type).toLowerCase();
  if (!CATALOG_TABLES.has(table)) {
    // Unknown catalog table: still record in oplog for auditability & multi-node relay
    await db.batch([
      db
        .prepare(
          `INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(op.client_sync_id, device.device_id, op.entity_type, op.op_type, op.entity_uid, JSON.stringify(op.payload)),
      db
        .prepare(
          `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
           VALUES (?, ?, ?, ?, (SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?), ?)`,
        )
        .bind(op.client_sync_id, device.device_id, op.op_type, digest, op.client_sync_id, '{"status":"APPLIED"}'),
    ]);
    const seqRow = await db
      .prepare("SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?")
      .bind(op.client_sync_id)
      .first<{ server_seq: number }>();
    return { status: "APPLIED", serverSeq: seqRow?.server_seq ?? 0 };
  }

  const record = (op.payload.record ?? {}) as Record<string, unknown>;
  const existing = await db
    .prepare(`SELECT id, row_version FROM "${table}" WHERE sync_uid = ? LIMIT 1`)
    .bind(op.entity_uid)
    .first<{ id: number; row_version: number }>();

  if (
    existing &&
    op.expected_version !== null &&
    op.expected_version !== undefined &&
    existing.row_version > op.expected_version
  ) {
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
    return { status: "CONFLICT", serverSeq: 0, conflictId };
  }

  // Safely record catalog mutation into oplog (and apply validated column updates when table exists)
  const stmts: D1PreparedStatement[] = [];
  if (existing && Object.keys(record).length > 0) {
    const colInfo = await db.prepare(`PRAGMA table_info("${table}")`).all<{ name: string }>();
    const validCols = new Set((colInfo.results ?? []).map((c) => c.name));
    validCols.delete("id");
    validCols.delete("sync_uid");
    validCols.delete("row_version");
    validCols.delete("updated_at");
    const entries = Object.entries(record).filter(([k]) => validCols.has(k));
    if (entries.length > 0) {
      const setClause = entries.map(([k]) => `"${k}" = ?`).join(", ");
      const values = entries.map(([, v]) => (typeof v === "boolean" ? (v ? 1 : 0) : v ?? null));
      stmts.push(
        db
          .prepare(
            `UPDATE "${table}" SET ${setClause}, row_version = row_version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          )
          .bind(...values, existing.id),
      );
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
  const seqRow = await db
    .prepare("SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?")
    .bind(op.client_sync_id)
    .first<{ server_seq: number }>();
  return { status: "APPLIED", serverSeq: seqRow?.server_seq ?? 0 };
}

async function applyGenericOplogOp(
  db: D1Database,
  op: PosPushOperation,
  device: SyncDevice,
  digest: string,
): Promise<{ status: "APPLIED"; serverSeq: number }> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(op.client_sync_id, device.device_id, op.entity_type, op.op_type, op.entity_uid, JSON.stringify(op.payload)),
    db
      .prepare(
        `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
         VALUES (?, ?, ?, ?, (SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?), '{"status":"APPLIED"}')`,
      )
      .bind(op.client_sync_id, device.device_id, op.op_type, digest, op.client_sync_id),
  ]);
  const seqRow = await db
    .prepare("SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?")
    .bind(op.client_sync_id)
    .first<{ server_seq: number }>();
  return { status: "APPLIED", serverSeq: seqRow?.server_seq ?? 0 };
}

export async function handlePosPush(
  request: Request,
  env: Env,
  device: SyncDevice,
): Promise<{ response: Response; receivedCount: number }> {
  const body = await readJsonBody<{ operations?: PosPushOperation[] }>(request, 4 * 1024 * 1024);
  const operations = body.operations;
  if (!Array.isArray(operations) || operations.length > MAX_BATCH_OPS) {
    throw new ApiError(422, `Mỗi lượt đẩy tối đa ${MAX_BATCH_OPS} thao tác.`);
  }

  const results: Array<Record<string, unknown>> = [];
  let appliedCount = 0;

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
      let outcome: { status: "APPLIED" | "CONFLICT"; serverSeq: number; conflictId?: number };
      if (op.op_type === "SALE_ORDER_SYNC") {
        outcome = await applySaleOrderOp(env.DB, op, device, digest);
      } else if (op.op_type === "CATALOG_SYNC") {
        outcome = await applyCatalogOp(env.DB, op, device, digest);
      } else {
        outcome = await applyGenericOplogOp(env.DB, op, device, digest);
      }
      results.push({
        client_sync_id: op.client_sync_id,
        status: outcome.status,
        server_seq: outcome.serverSeq,
        ...(outcome.conflictId ? { conflict_id: outcome.conflictId } : {}),
      });
      if (outcome.status === "APPLIED") appliedCount++;
    } catch (err) {
      results.push({
        client_sync_id: op.client_sync_id,
        status: "ERROR",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    response: jsonResponse({ results, processed: operations.length, applied: appliedCount }),
    receivedCount: appliedCount,
  };
}

export async function handlePosPull(
  request: Request,
  env: Env,
  device: SyncDevice,
): Promise<Response> {
  const url = new URL(request.url);
  const sinceSeq = Math.max(0, Number(url.searchParams.get("since_seq") ?? "0") || 0);
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? "100") || 100));

  const [eventsRes, latestRes, conflictRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT server_seq, client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json, created_at
       FROM sync_oplog
       WHERE server_seq > ? AND device_id != ?
       ORDER BY server_seq ASC
       LIMIT ?`,
    ).bind(sinceSeq, device.device_id, limit),
    env.DB.prepare("SELECT COALESCE(MAX(server_seq), 0) AS latest_seq FROM sync_oplog"),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM sync_conflicts WHERE status = 'OPEN'"),
  ]);

  const events = ((eventsRes.results ?? []) as Array<Record<string, unknown>>).map((row) => ({
    server_seq: Number(row.server_seq),
    client_sync_id: String(row.client_sync_id),
    device_id: String(row.device_id),
    entity_type: String(row.entity_type),
    op_type: String(row.op_type),
    entity_uid: row.entity_uid ? String(row.entity_uid) : null,
    payload: JSON.parse(String(row.payload_json)),
    created_at: String(row.created_at),
  }));

  const latestSeq = Number(((latestRes.results ?? [])[0] as { latest_seq?: number } | undefined)?.latest_seq ?? 0);
  const openConflicts = Number(((conflictRes.results ?? [])[0] as { cnt?: number } | undefined)?.cnt ?? 0);

  return jsonResponse({
    latest_seq: latestSeq,
    open_conflicts: openConflicts,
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

export async function handleCloudSyncStatus(env: Env): Promise<Response> {
  const storeId = await getStoreId(env.DB);
  const [seqRes, conflictRes, devicesRes] = await env.DB.batch([
    env.DB.prepare("SELECT COALESCE(MAX(server_seq), 0) AS latest_seq FROM sync_oplog"),
    env.DB.prepare("SELECT COUNT(*) AS cnt FROM sync_conflicts WHERE status = 'OPEN'"),
    env.DB.prepare("SELECT role, COUNT(*) AS cnt FROM sync_devices WHERE status = 'ACTIVE' GROUP BY role"),
  ]);
  return jsonResponse({
    store_id: storeId,
    latest_seq: Number(((seqRes.results ?? [])[0] as { latest_seq?: number } | undefined)?.latest_seq ?? 0),
    open_conflicts: Number(((conflictRes.results ?? [])[0] as { cnt?: number } | undefined)?.cnt ?? 0),
    active_devices: devicesRes.results ?? [],
  });
}
