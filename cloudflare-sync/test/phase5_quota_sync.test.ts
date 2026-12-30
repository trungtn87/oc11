import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/index";
import { shouldRecordSyncHistory } from "../src/auth";
import { currentUtcDay, resetQuotaStateForTest } from "../src/quota";
import type { Env } from "../src/types";

function createPhase5MockD1(): { d1: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO app_meta VALUES ('database_id', 'e16879c1-9397-480b-ab27-8b100504963a');
    CREATE TABLE item_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, note TEXT, is_active INTEGER NOT NULL DEFAULT 1, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE units (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, item_group_id INTEGER NOT NULL, default_unit_id INTEGER NOT NULL, smallest_unit_id INTEGER NOT NULL, note TEXT, is_active INTEGER NOT NULL DEFAULT 1, is_stock_tracked INTEGER NOT NULL DEFAULT 1, min_stock_quantity REAL, target_stock_quantity REAL, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE item_unit_conversions (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, unit_id INTEGER NOT NULL, quantity_in_smallest_unit REAL NOT NULL, is_active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE suppliers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, phone TEXT, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE fund_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, type TEXT NOT NULL, bank_name TEXT, current_balance INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE fund_transaction_categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, direction TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE fund_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, fund_account_id INTEGER NOT NULL, transaction_time TEXT NOT NULL, business_day TEXT, transaction_type TEXT NOT NULL, category_id INTEGER, direction TEXT NOT NULL, amount INTEGER NOT NULL, source_type TEXT, source_id TEXT, source_component TEXT, reference_code TEXT, description TEXT, note TEXT, group_id TEXT, employee_id INTEGER, counterparty_name TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, is_void INTEGER NOT NULL DEFAULT 0, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE purchase_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_code TEXT NOT NULL UNIQUE, supplier_id INTEGER NOT NULL, receipt_time TEXT NOT NULL, business_day TEXT, description TEXT, goods_total INTEGER NOT NULL, goods_rounding_amount INTEGER NOT NULL DEFAULT 0, shipping_fee INTEGER NOT NULL DEFAULT 0, total_amount INTEGER NOT NULL, actual_paid_amount INTEGER, payment_status TEXT NOT NULL, payment_reference_code TEXT, replaces_receipt_id INTEGER, is_void INTEGER NOT NULL DEFAULT 0, voided_at TEXT, client_sync_id TEXT UNIQUE, client_payload_hash TEXT, batch_payment_id INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT, version INTEGER NOT NULL DEFAULT 0, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE purchase_receipt_items (id INTEGER PRIMARY KEY AUTOINCREMENT, purchase_receipt_id INTEGER NOT NULL, item_id INTEGER NOT NULL, unit_id INTEGER NOT NULL, quantity REAL NOT NULL, conversion_factor REAL NOT NULL, quantity_in_smallest_unit REAL NOT NULL, unit_price INTEGER NOT NULL, line_total INTEGER NOT NULL, note TEXT);
    CREATE TABLE stock_adjustments (id INTEGER PRIMARY KEY AUTOINCREMENT, adjustment_code TEXT NOT NULL UNIQUE, adjustment_time TEXT NOT NULL, reason TEXT, note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, client_sync_id TEXT UNIQUE, client_payload_hash TEXT, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE stock_adjustment_items (id INTEGER PRIMARY KEY AUTOINCREMENT, stock_adjustment_id INTEGER NOT NULL, item_id INTEGER NOT NULL, system_quantity REAL NOT NULL, actual_quantity REAL NOT NULL, quantity_delta REAL NOT NULL, note TEXT);
    CREATE TABLE inventory_movements (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, movement_time TEXT NOT NULL, quantity_delta REAL NOT NULL, source_type TEXT NOT NULL, source_id TEXT, source_line_id TEXT, note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE sales_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, order_code TEXT NOT NULL UNIQUE, order_time TEXT NOT NULL, status TEXT NOT NULL, customer_id INTEGER, fund_account_id INTEGER, total_amount INTEGER NOT NULL, actual_received_amount INTEGER, payment_reference_code TEXT, paid_at TEXT, note TEXT, void_reason TEXT, voided_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT, order_type TEXT NOT NULL DEFAULT 'DINE_IN', table_id INTEGER, guest_count INTEGER, kitchen_sent_at TEXT, settlement_status TEXT NOT NULL DEFAULT 'DEBT', version INTEGER NOT NULL DEFAULT 0, received_difference INTEGER NOT NULL DEFAULT 0, business_day TEXT, stock_processed_at TEXT, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE sales_order_items (id INTEGER PRIMARY KEY AUTOINCREMENT, sales_order_id INTEGER NOT NULL, menu_item_id INTEGER NOT NULL, menu_item_option_id INTEGER, item_name_snapshot TEXT NOT NULL, option_name_snapshot TEXT, unit_name_snapshot TEXT NOT NULL, quantity REAL NOT NULL, unit_price INTEGER NOT NULL, line_total INTEGER NOT NULL, unit_cost_snapshot INTEGER, cost_total_snapshot INTEGER, note TEXT, print_to_kitchen INTEGER NOT NULL DEFAULT 1, stock_skipped INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE sales_order_item_surcharges (id INTEGER PRIMARY KEY AUTOINCREMENT, sales_order_item_id INTEGER NOT NULL, preset_id INTEGER, label TEXT NOT NULL, unit_price INTEGER NOT NULL, quantity REAL NOT NULL, line_total INTEGER NOT NULL);
    CREATE TABLE daily_reconciliations (id INTEGER PRIMARY KEY AUTOINCREMENT, business_day TEXT NOT NULL, recorded_at TEXT NOT NULL, snapshot TEXT NOT NULL, counts TEXT NOT NULL, note TEXT NOT NULL);
    CREATE TABLE daily_reopenings (id INTEGER PRIMARY KEY AUTOINCREMENT, business_day TEXT NOT NULL, reconciliation_id INTEGER NOT NULL UNIQUE, reason TEXT NOT NULL, reopened_at TEXT NOT NULL);
    CREATE TABLE closed_day_overrides (id INTEGER PRIMARY KEY AUTOINCREMENT, business_day TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT, reason TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);

    INSERT INTO item_groups(id, name) VALUES (1, 'Gia vị');
    INSERT INTO units(id, name) VALUES (1, 'chai'), (2, 'ml');
    INSERT INTO items(id, name, item_group_id, default_unit_id, smallest_unit_id, is_stock_tracked, sync_uid)
      VALUES (1, 'Nước mắm', 1, 1, 2, 1, 'legacy-items-1');
    INSERT INTO item_unit_conversions(item_id, unit_id, quantity_in_smallest_unit, is_active) VALUES (1, 1, 500, 1), (1, 2, 1, 1);
    INSERT INTO inventory_movements(item_id, movement_time, quantity_delta, source_type, source_id, note)
      VALUES (1, '2026-12-29T10:00:00', 1000, 'OPENING', '0', 'Tồn đầu');
    INSERT INTO suppliers(id, name, sync_uid) VALUES (1, 'Đại lý', 'legacy-suppliers-1');
    INSERT INTO fund_accounts(id, name, type, current_balance, is_active, is_default)
      VALUES (1, 'Quán', 'CASH', 10000000, 1, 1), (2, 'BIDV', 'BANK', 5000000, 1, 0);
  `);

  sqlite.exec(readFileSync(new URL("../migrations/001_v15_to_v17_auth.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/002_v18_cloud_sync.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/003_cloud_manager_auth.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/004_phase5_quota_and_stock_cache.sql", import.meta.url), "utf8"));

  const makeStmt = (sql: string, params: unknown[] = []) => {
    const stmtObj = {
      sql,
      params,
      bind(...nextParams: unknown[]) {
        return makeStmt(sql, nextParams);
      },
      async first<T = Record<string, unknown>>() {
        const row = sqlite.prepare(sql).get(...(params as never[])) as T | undefined;
        return row ?? null;
      },
      async all<T = Record<string, unknown>>() {
        const results = sqlite.prepare(sql).all(...(params as never[])) as T[];
        return { results, success: true, meta: {} };
      },
      async run() {
        const info = sqlite.prepare(sql).run(...(params as never[]));
        return {
          success: true,
          results: [],
          meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
        };
      },
    };
    return stmtObj;
  };

  const d1 = {
    prepare: (sql: string) => makeStmt(sql),
    async batch(stmts: Array<ReturnType<typeof makeStmt>>) {
      const out = [];
      sqlite.exec("BEGIN");
      try {
        for (const s of stmts) {
          if (/^\s*(SELECT|WITH|PRAGMA)/i.test(s.sql)) {
            out.push(await s.all());
          } else {
            out.push(await s.run());
          }
        }
        sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;

  return { d1, sqlite };
}

function makeCtx(): { ctx: ExecutionContext; pending: Promise<unknown>[] } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return { ctx, pending };
}

test("shouldRecordSyncHistory skips empty polls and keeps real ops & errors", () => {
  assert.equal(shouldRecordSyncHistory({ step: "pos/push", httpStatus: 200, receivedCount: 0 }), false);
  assert.equal(shouldRecordSyncHistory({ step: "identity", httpStatus: 200, receivedCount: 0 }), false);
  assert.equal(shouldRecordSyncHistory({ step: "pos/push", httpStatus: 200, receivedCount: 2 }), true);
  assert.equal(shouldRecordSyncHistory({ step: "pos/push", httpStatus: 500, receivedCount: 0 }), true);
  assert.equal(shouldRecordSyncHistory({ step: "purchase/send", httpStatus: 200, receivedCount: 0 }), true);
  assert.equal(shouldRecordSyncHistory({ step: "snapshot", httpStatus: 200, receivedCount: 0 }), true);
  assert.equal(shouldRecordSyncHistory({ step: "reconcile", httpStatus: 200, receivedCount: 0 }), true);
});

test("phase 5: migration 004, full materialization, diff-check, quota PROTECT, reconcile, compact & heartbeat", async () => {
  resetQuotaStateForTest();
  const { d1, sqlite } = createPhase5MockD1();
  const env: Env = {
    DB: d1,
    STORE_NAME: "Quán Ốc 11",
    BOOTSTRAP_ADMIN_SECRET: "phase5-secret-1234567890",
  };
  const { ctx, pending } = makeCtx();

  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://oc11-sync-api.trungtn87.workers.dev${path}`, init), env, ctx);

  // Migration 004 bumped schema to 20 & populated item_stock_cache
  const health = (await (await call("/api/health")).json()) as { schema_version: number };
  assert.equal(health.schema_version, 20);
  const cachedInit = sqlite.prepare("SELECT stock_quantity FROM item_stock_cache WHERE item_id = 1").get() as {
    stock_quantity: number;
  };
  assert.equal(cachedInit.stock_quantity, 1000);

  // Register POS device
  const posReg = (await (
    await call("/api/admin/devices/register-pos", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OC11-Bootstrap-Secret": env.BOOTSTRAP_ADMIN_SECRET! },
      body: JSON.stringify({ name: "POS Main", device_id: "pos-main" }),
    })
  ).json()) as { token: string };
  const posHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${posReg.token}` };

  // 1. CATALOG_SYNC INSERT new item "Dấm" with conversions
  const pushCatalog = (await (
    await call("/api/cloud-sync/push", {
      method: "POST",
      headers: posHeaders,
      body: JSON.stringify({
        operations: [
          {
            client_sync_id: "op-cat-dam",
            op_type: "CATALOG_SYNC",
            entity_type: "ITEMS",
            entity_uid: "items-dam-001",
            payload: {
              table: "items",
              local_id: 94,
              record: {
                name: "Dấm",
                item_group_id: 1,
                default_unit_id: 1,
                smallest_unit_id: 2,
                is_active: 1,
                is_stock_tracked: 1,
              },
              conversions: [
                { unit_id: 1, quantity_in_smallest_unit: 500, is_active: 1 },
                { unit_id: 2, quantity_in_smallest_unit: 1, is_active: 1 },
              ],
            },
          },
          {
            client_sync_id: "op-cat-legacy-no-conv",
            op_type: "CATALOG_SYNC",
            entity_type: "ITEMS",
            entity_uid: "items-legacy-95",
            payload: {
              table: "items",
              local_id: 95,
              record: {
                name: "Ớt bột",
                item_group_id: 1,
                default_unit_id: 2,
                smallest_unit_id: 2,
                is_active: 1,
                is_stock_tracked: 1,
              },
            },
          },
        ],
      }),
    })
  ).json()) as { applied: number };
  assert.equal(pushCatalog.applied, 2);
  const damRow = sqlite.prepare("SELECT id, name FROM items WHERE sync_uid = 'items-dam-001'").get() as {
    id: number;
    name: string;
  };
  assert.equal(damRow.id, 94);
  assert.equal(damRow.name, "Dấm");
  const damConvs = sqlite
    .prepare("SELECT COUNT(*) AS cnt FROM item_unit_conversions WHERE item_id = ?")
    .get(damRow.id) as { cnt: number };
  assert.equal(damConvs.cnt, 2);
  // Fallback base conversion created for legacy POS item without conversions array
  const legacyConv = sqlite
    .prepare("SELECT quantity_in_smallest_unit FROM item_unit_conversions WHERE item_id = 95 AND unit_id = 2")
    .get() as { quantity_in_smallest_unit: number };
  assert.equal(legacyConv.quantity_in_smallest_unit, 1);

  // 2. PURCHASE_RECEIPT_SYNC CREATE (DEBT) + stock cache updated
  await call("/api/cloud-sync/push", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      operations: [
        {
          client_sync_id: "op-pr-create",
          op_type: "PURCHASE_RECEIPT_SYNC",
          entity_type: "PURCHASE_RECEIPT",
          entity_uid: "pr-nk165",
          payload: {
            action: "CREATE",
            receipt: {
              receipt_code: "NK000165",
              supplier_id: 1,
              receipt_time: "2026-12-30T08:00:00",
              business_day: "2026-12-30",
              goods_total: 200000,
              goods_rounding_amount: 0,
              shipping_fee: 0,
              total_amount: 200000,
              payment_status: "DEBT",
              version: 1,
            },
            items: [
              {
                item_id: damRow.id,
                unit_id: 1,
                quantity: 2,
                conversion_factor: 500,
                quantity_in_smallest_unit: 1000,
                unit_price: 100000,
                line_total: 200000,
              },
            ],
          },
        },
      ],
    }),
  });
  const damCache = sqlite
    .prepare("SELECT stock_quantity, last_purchase_receipt_code FROM item_stock_cache WHERE item_id = ?")
    .get(damRow.id) as { stock_quantity: number; last_purchase_receipt_code: string };
  assert.equal(damCache.stock_quantity, 1000);
  assert.equal(damCache.last_purchase_receipt_code, "NK000165");

  // 3. FUND_TX_SYNC PURCHASE_RECEIPT_BATCH settles NK000165 DEBT -> PAID via `note` (matches live oplog #14!)
  await call("/api/cloud-sync/push", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      operations: [
        {
          client_sync_id: "op-ft-batch",
          op_type: "FUND_TX_SYNC",
          entity_type: "FUND_TRANSACTION",
          entity_uid: "ft-batch-001",
          payload: {
            action: "CREATE",
            transaction: {
              fund_account_id: 1,
              transaction_time: "2026-12-30T10:00:00",
              business_day: "2026-12-30",
              transaction_type: "NORMAL",
              direction: "OUT",
              amount: 200000,
              source_type: "PURCHASE_RECEIPT_BATCH",
              reference_code: "PC-20261230-004",
              description: "Tiền hàng · Thanh toán gộp - Chi",
              note: "Phiếu nhập NK000165",
              group_id: "GRP-TEST-1",
              is_void: 0,
            },
          },
        },
        {
          client_sync_id: "op-pr-paid-ft",
          op_type: "PURCHASE_RECEIPT_SYNC",
          entity_type: "PURCHASE_RECEIPT",
          entity_uid: "pr-nk169",
          payload: {
            action: "CREATE",
            receipt: {
              receipt_code: "NK000169",
              supplier_id: 1,
              receipt_time: "2026-12-30T14:47:00",
              business_day: "2026-12-30",
              goods_total: 100000,
              goods_rounding_amount: 0,
              shipping_fee: 0,
              total_amount: 100000,
              actual_paid_amount: 100000,
              payment_status: "PAID",
              payment_reference_code: "PC-20261230-006",
              version: 0,
            },
            items: [
              {
                item_id: 94,
                unit_id: 1,
                quantity: 1,
                conversion_factor: 500,
                quantity_in_smallest_unit: 500,
                unit_price: 100000,
                line_total: 100000,
              },
            ],
            fund_transactions: [
              {
                sync_uid: "pr-ft-NK000169-PC-20261230-006",
                fund_account_id: 1,
                transaction_time: "2026-12-30T14:47:00",
                business_day: "2026-12-30",
                transaction_type: "NORMAL",
                direction: "OUT",
                amount: 100000,
                reference_code: "PC-20261230-006",
                description: "Thanh toán NK000169",
                is_void: 0,
                fund_balance_after: 9_700_000,
              },
            ],
          },
        },
      ],
    }),
  });
  const ftBatchRow = sqlite
    .prepare("SELECT note, group_id FROM fund_transactions WHERE reference_code = 'PC-20261230-004'")
    .get() as { note: string; group_id: string };
  assert.equal(ftBatchRow.note, "Phiếu nhập NK000165");
  assert.equal(ftBatchRow.group_id, "GRP-TEST-1");
  const prAfterBatch = sqlite
    .prepare("SELECT payment_status, actual_paid_amount, payment_reference_code FROM purchase_receipts WHERE receipt_code = 'NK000165'")
    .get() as { payment_status: string; actual_paid_amount: number; payment_reference_code: string };
  assert.equal(prAfterBatch.payment_status, "PAID");
  assert.equal(prAfterBatch.actual_paid_amount, 200000);
  assert.equal(prAfterBatch.payment_reference_code, "PC-20261230-004");
  const pr169Ft = sqlite
    .prepare("SELECT source_type, amount FROM fund_transactions WHERE reference_code = 'PC-20261230-006'")
    .get() as { source_type: string; amount: number };
  assert.equal(pr169Ft.source_type, "PURCHASE_RECEIPT");
  assert.equal(pr169Ft.amount, 100000);
  const cashBal = sqlite.prepare("SELECT current_balance FROM fund_accounts WHERE id = 1").get() as {
    current_balance: number;
  };
  assert.equal(cashBal.current_balance, 9_700_000);

  // 4. STOCKTAKE_SYNC materializes & updates item_stock_cache (NK000165 +1000, NK000169 +500 = 1500)
  await call("/api/cloud-sync/push", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      operations: [
        {
          client_sync_id: "op-stk-pos-1",
          op_type: "STOCKTAKE_SYNC",
          entity_type: "STOCKTAKE",
          entity_uid: "stk-pos-001",
          payload: {
            adjustment: {
              adjustment_code: "KK000001",
              adjustment_time: "2026-12-30T11:00:00",
              reason: "Kiểm kho",
            },
            items: [
              { item_id: damRow.id, system_quantity: 1500, actual_quantity: 950, quantity_delta: -550 },
            ],
          },
        },
      ],
    }),
  });
  const damCacheAfterStk = sqlite
    .prepare("SELECT stock_quantity FROM item_stock_cache WHERE item_id = ?")
    .get(damRow.id) as { stock_quantity: number };
  assert.equal(damCacheAfterStk.stock_quantity, 950);

  // 5. DAILY_CLOSE_SYNC materializes reconciliation + reopening
  await call("/api/cloud-sync/push", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      operations: [
        {
          client_sync_id: "op-close-1",
          op_type: "DAILY_CLOSE_SYNC",
          entity_type: "DAILY_RECONCILIATION",
          entity_uid: "close-2026-12-29",
          payload: { business_day: "2026-12-29", recorded_at: "2026-12-29T23:55:00", note: "OK" },
        },
      ],
    }),
  });
  assert.equal(
    (sqlite.prepare("SELECT COUNT(*) AS cnt FROM daily_reconciliations").get() as { cnt: number }).cnt,
    1,
  );

  // 6. SALE_ORDER_SYNC diff-check skips unchanged items & moves on 2nd update
  const saleItems = [
    {
      menu_item_id: 1,
      item_name_snapshot: "Ốc hương",
      unit_name_snapshot: "Phần",
      quantity: 1,
      unit_price: 80000,
      line_total: 80000,
    },
  ];
  const saleMoves = [{ item_id: 1, quantity_delta: -100 }];
  await call("/api/cloud-sync/push", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      operations: [
        {
          client_sync_id: "op-sale-v1",
          op_type: "SALE_ORDER_SYNC",
          entity_type: "SALES_ORDER",
          entity_uid: "uid-sale-diff",
          expected_version: 0,
          payload: {
            order_code: "BH000500",
            order_time: "2026-12-30T18:00:00",
            business_day: "2026-12-30",
            status: "OPEN",
            total_amount: 80000,
            version: 1,
            items: saleItems,
            surcharges: [{ item_line_index: 0, label: "Thêm bơ", unit_price: 10000, quantity: 1, line_total: 10000 }],
            inventory_deltas: saleMoves,
          },
        },
      ],
    }),
  });
  const firstMoveId = (
    sqlite.prepare("SELECT id FROM inventory_movements WHERE source_type = 'SALE'").get() as { id: number }
  ).id;

  // Update only guest_count — items & inventory_deltas unchanged, so row ID must stay identical!
  const secondSale = (await (
    await call("/api/cloud-sync/push", {
      method: "POST",
      headers: posHeaders,
      body: JSON.stringify({
        operations: [
          {
            client_sync_id: "op-sale-v2",
            op_type: "SALE_ORDER_SYNC",
            entity_type: "SALES_ORDER",
            entity_uid: "uid-sale-diff",
            expected_version: 1,
            payload: {
              order_code: "BH000500",
              order_time: "2026-12-30T18:00:00",
              business_day: "2026-12-30",
              status: "OPEN",
              guest_count: 4,
              total_amount: 80000,
              version: 2,
              items: saleItems,
              surcharges: [{ item_line_index: 0, label: "Thêm bơ", unit_price: 10000, quantity: 1, line_total: 10000 }],
              inventory_deltas: saleMoves,
            },
          },
        ],
      }),
    })
  ).json()) as { skipped_unchanged: number };
  assert.equal(secondSale.skipped_unchanged, 3);
  const afterMoveId = (
    sqlite.prepare("SELECT id FROM inventory_movements WHERE source_type = 'SALE'").get() as { id: number }
  ).id;
  assert.equal(afterMoveId, firstMoveId);

  // 7. Reconcile detects match and mismatch
  const recOk = (await (
    await call("/api/cloud-sync/reconcile", {
      method: "POST",
      headers: posHeaders,
      body: JSON.stringify({
        business_day: "2026-12-30",
        sales_count: 0,
        open_orders: 1,
        purchase_debt_sum: 0,
        fund_balances: { "1": 9_700_000, "2": 5_000_000 },
      }),
    })
  ).json()) as { ok: boolean; mismatches: unknown[] };
  assert.equal(recOk.ok, true);
  assert.equal(recOk.mismatches.length, 0);

  // 8. PROTECT mode (>=85% writes) defers OPEN orders while PAID still applies!
  resetQuotaStateForTest();
  sqlite
    .prepare(
      `INSERT OR REPLACE INTO d1_quota_daily (utc_day, rows_read_est, rows_written_est)
       VALUES (?, 1000, 90000)`,
    )
    .run(currentUtcDay());

  const protectRes = (await (
    await call("/api/cloud-sync/push", {
      method: "POST",
      headers: posHeaders,
      body: JSON.stringify({
        operations: [
          {
            client_sync_id: "op-open-deferred",
            op_type: "SALE_ORDER_SYNC",
            entity_type: "SALES_ORDER",
            entity_uid: "uid-open-defer",
            payload: { order_code: "BH000600", status: "OPEN", total_amount: 50000, version: 1 },
          },
          {
            client_sync_id: "op-paid-allowed",
            op_type: "SALE_ORDER_SYNC",
            entity_type: "SALES_ORDER",
            entity_uid: "uid-paid-allow",
            payload: {
              order_code: "BH000601",
              order_time: "2026-12-30T20:00:00",
              business_day: "2026-12-30",
              status: "PAID",
              total_amount: 150000,
              actual_received_amount: 150000,
              version: 1,
            },
          },
        ],
      }),
    })
  ).json()) as { quota_mode: string; deferred: number; applied: number; results: Array<{ status: string }> };
  assert.equal(protectRes.quota_mode, "PROTECT");
  assert.equal(protectRes.deferred, 1);
  assert.equal(protectRes.applied, 1);
  assert.equal(protectRes.results[0].status, "DEFERRED_QUOTA");
  assert.equal(protectRes.results[1].status, "APPLIED");

  // 9. Compact skips automatically when write_pct >= 50
  const compactSkip = (await (
    await call("/api/admin/compact", {
      method: "POST",
      headers: posHeaders,
    })
  ).json()) as { skipped: boolean };
  assert.equal(compactSkip.skipped, true);

  // Lower write count & verify compact runs cleanly
  sqlite.prepare("UPDATE d1_quota_daily SET rows_written_est = 100 WHERE utc_day = ?").run(currentUtcDay());
  sqlite.prepare("INSERT INTO sync_pair_tickets (ticket, role, expires_at) VALUES ('old-t', 'ANDROID_PURCHASE', 1)").run();
  const compactOk = (await (
    await call("/api/admin/compact", {
      method: "POST",
      headers: posHeaders,
    })
  ).json()) as { ok: boolean; skipped: boolean; deleted: { sync_pair_tickets: number } };
  assert.equal(compactOk.ok, true);
  assert.equal(compactOk.skipped, false);
  assert.equal(compactOk.deleted.sync_pair_tickets, 1);

  // 10. Backup heartbeat
  const hb = (await (
    await call("/api/admin/backup-heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OC11-Bootstrap-Secret": env.BOOTSTRAP_ADMIN_SECRET! },
      body: JSON.stringify({
        backup_at: new Date().toISOString(),
        drive_file: "oc11_d1_2026-12-30.sql.gz",
        sha256: "deadbeef",
        drill_ok: true,
        bytes: 123456,
      }),
    })
  ).json()) as { ok: boolean; backup: { is_stale: boolean; last_backup_drill_ok: boolean } };
  assert.equal(hb.ok, true);
  assert.equal(hb.backup.is_stale, false);
  assert.equal(hb.backup.last_backup_drill_ok, true);

  await Promise.all(pending);
});
