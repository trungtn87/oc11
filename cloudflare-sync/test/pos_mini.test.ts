import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/index";
import { getValidTableColumns } from "../src/pos_sync";
import { resetQuotaStateForTest } from "../src/quota";
import { businessDayFromTimestamp, vietnamNow } from "../src/time";
import type { Env } from "../src/types";

function createPosMiniMockD1(options?: {
  withDiscountCols?: boolean;
  withIngredients?: boolean;
  enableForeignKeys?: boolean;
}): { d1: D1Database; sqlite: DatabaseSync; pragmaCalls: string[] } {
  const withDiscountCols = options?.withDiscountCols ?? true;
  const withIngredients = options?.withIngredients ?? true;
  const enableForeignKeys = options?.enableForeignKeys ?? true;

  const sqlite = new DatabaseSync(":memory:");
  if (enableForeignKeys) {
    sqlite.exec("PRAGMA foreign_keys = ON;");
  }

  sqlite.exec(`
    CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO app_meta VALUES ('database_id', 'e16879c1-9397-480b-ab27-8b100504963a');

    CREATE TABLE item_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, note TEXT, is_active INTEGER NOT NULL DEFAULT 1, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE units (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, item_group_id INTEGER NOT NULL, default_unit_id INTEGER NOT NULL, smallest_unit_id INTEGER NOT NULL, note TEXT, is_active INTEGER NOT NULL DEFAULT 1, is_stock_tracked INTEGER NOT NULL DEFAULT 1, min_stock_quantity REAL, target_stock_quantity REAL, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE item_unit_conversions (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, unit_id INTEGER NOT NULL, quantity_in_smallest_unit REAL NOT NULL, is_active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE suppliers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, phone TEXT, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, phone TEXT, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);

    CREATE TABLE fund_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, type TEXT NOT NULL, bank_name TEXT, current_balance INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE fund_transaction_categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, direction TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE fund_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, fund_account_id INTEGER NOT NULL, transaction_time TEXT NOT NULL, business_day TEXT, transaction_type TEXT NOT NULL, category_id INTEGER, direction TEXT NOT NULL, amount INTEGER NOT NULL, source_type TEXT, source_id TEXT, source_component TEXT, reference_code TEXT, description TEXT, note TEXT, group_id TEXT, employee_id INTEGER, counterparty_name TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, is_void INTEGER NOT NULL DEFAULT 0, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT, FOREIGN KEY (fund_account_id) REFERENCES fund_accounts(id));

    CREATE TABLE restaurant_areas (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, display_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE restaurant_tables (id INTEGER PRIMARY KEY AUTOINCREMENT, area_id INTEGER NOT NULL, name TEXT NOT NULL, seats INTEGER NOT NULL DEFAULT 4, display_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT, FOREIGN KEY (area_id) REFERENCES restaurant_areas(id));

    CREATE TABLE menu_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, display_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE menu_items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, menu_group_id INTEGER NOT NULL, sale_unit_id INTEGER NOT NULL, base_price INTEGER NOT NULL DEFAULT 0, reference_cost REAL, display_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, print_to_kitchen INTEGER NOT NULL DEFAULT 1, note TEXT, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE service_options (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, display_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE menu_item_options (id INTEGER PRIMARY KEY AUTOINCREMENT, menu_item_id INTEGER NOT NULL, service_option_id INTEGER NOT NULL, extra_price INTEGER NOT NULL DEFAULT 0, reference_cost REAL, display_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);

    CREATE TABLE purchase_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_code TEXT NOT NULL UNIQUE, supplier_id INTEGER NOT NULL, receipt_time TEXT NOT NULL, business_day TEXT, description TEXT, goods_total INTEGER NOT NULL, goods_rounding_amount INTEGER NOT NULL DEFAULT 0, shipping_fee INTEGER NOT NULL DEFAULT 0, total_amount INTEGER NOT NULL, actual_paid_amount INTEGER, payment_status TEXT NOT NULL, payment_reference_code TEXT, replaces_receipt_id INTEGER, is_void INTEGER NOT NULL DEFAULT 0, voided_at TEXT, client_sync_id TEXT UNIQUE, client_payload_hash TEXT, batch_payment_id INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT, version INTEGER NOT NULL DEFAULT 0, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, FOREIGN KEY (supplier_id) REFERENCES suppliers(id));
    CREATE TABLE purchase_receipt_items (id INTEGER PRIMARY KEY AUTOINCREMENT, purchase_receipt_id INTEGER NOT NULL, item_id INTEGER NOT NULL, unit_id INTEGER NOT NULL, quantity REAL NOT NULL, conversion_factor REAL NOT NULL, quantity_in_smallest_unit REAL NOT NULL, unit_price INTEGER NOT NULL, line_total INTEGER NOT NULL, note TEXT);
    CREATE TABLE stock_adjustments (id INTEGER PRIMARY KEY AUTOINCREMENT, adjustment_code TEXT NOT NULL UNIQUE, adjustment_time TEXT NOT NULL, reason TEXT, note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, client_sync_id TEXT UNIQUE, client_payload_hash TEXT, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE stock_adjustment_items (id INTEGER PRIMARY KEY AUTOINCREMENT, stock_adjustment_id INTEGER NOT NULL, item_id INTEGER NOT NULL, system_quantity REAL NOT NULL, actual_quantity REAL NOT NULL, quantity_delta REAL NOT NULL, note TEXT);
    CREATE TABLE inventory_movements (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, movement_time TEXT NOT NULL, quantity_delta REAL NOT NULL, source_type TEXT NOT NULL, source_id TEXT, source_line_id TEXT, note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);

    CREATE TABLE sales_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, order_code TEXT NOT NULL UNIQUE, order_time TEXT NOT NULL, status TEXT NOT NULL, customer_id INTEGER, fund_account_id INTEGER, total_amount INTEGER NOT NULL, actual_received_amount INTEGER, payment_reference_code TEXT, paid_at TEXT, note TEXT, void_reason TEXT, voided_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT, order_type TEXT NOT NULL DEFAULT 'DINE_IN', table_id INTEGER, guest_count INTEGER, kitchen_sent_at TEXT, settlement_status TEXT NOT NULL DEFAULT 'DEBT', version INTEGER NOT NULL DEFAULT 0, received_difference INTEGER NOT NULL DEFAULT 0, business_day TEXT, stock_processed_at TEXT, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE sales_order_items (id INTEGER PRIMARY KEY AUTOINCREMENT, sales_order_id INTEGER NOT NULL, menu_item_id INTEGER NOT NULL, menu_item_option_id INTEGER, item_name_snapshot TEXT NOT NULL, option_name_snapshot TEXT, unit_name_snapshot TEXT NOT NULL, quantity REAL NOT NULL, unit_price INTEGER NOT NULL, line_total INTEGER NOT NULL, unit_cost_snapshot INTEGER, cost_total_snapshot INTEGER, note TEXT, print_to_kitchen INTEGER NOT NULL DEFAULT 1, stock_skipped INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE daily_reconciliations (id INTEGER PRIMARY KEY AUTOINCREMENT, business_day TEXT NOT NULL, recorded_at TEXT NOT NULL, snapshot TEXT NOT NULL, counts TEXT NOT NULL, note TEXT NOT NULL);
    CREATE TABLE daily_reopenings (id INTEGER PRIMARY KEY AUTOINCREMENT, business_day TEXT NOT NULL, reconciliation_id INTEGER NOT NULL UNIQUE, reason TEXT NOT NULL, reopened_at TEXT NOT NULL);
    CREATE TABLE closed_day_overrides (id INTEGER PRIMARY KEY AUTOINCREMENT, business_day TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT, reason TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);

    INSERT INTO item_groups(id, name) VALUES (1, 'Hải sản');
    INSERT INTO units(id, name) VALUES (1, 'kg'), (2, 'g'), (3, 'Đĩa'), (4, 'Lon');
    INSERT INTO items(id, name, item_group_id, default_unit_id, smallest_unit_id, is_stock_tracked, sync_uid)
      VALUES (1, 'Ốc hương', 1, 1, 2, 1, 'legacy-items-1'),
             (2, 'Bia Sài Gòn', 1, 4, 4, 1, 'legacy-items-2'),
             (3, 'Khăn lạnh', 1, 4, 4, 0, 'legacy-items-3');
    INSERT INTO item_unit_conversions(item_id, unit_id, quantity_in_smallest_unit, is_active)
      VALUES (1, 1, 1000, 1), (1, 2, 1, 1), (2, 4, 1, 1), (3, 4, 1, 1);
    INSERT INTO inventory_movements(item_id, movement_time, quantity_delta, source_type, source_id, note)
      VALUES (1, '2026-12-29T10:00:00', 5000, 'OPENING', '0', 'Tồn đầu'),
             (2, '2026-12-29T10:00:00', 100, 'OPENING', '0', 'Tồn đầu');
    INSERT INTO suppliers(id, name, sync_uid) VALUES (1, 'Chợ hải sản', 'legacy-suppliers-1');
    INSERT INTO fund_accounts(id, name, type, current_balance, is_active, is_default)
      VALUES (1, 'Tiền mặt', 'CASH', 1000000, 1, 1),
             (2, 'Ngân hàng', 'BANK', 2000000, 1, 0),
             (3, 'Quỹ ngưng', 'CASH', 500000, 0, 0);
    INSERT INTO fund_transaction_categories(id, name, direction, is_active, sort_order)
      VALUES (1, 'Bán hàng', 'IN', 1, 0);

    INSERT INTO restaurant_areas(id, name, display_order, is_active)
      VALUES (1, 'Trong nhà', 1, 1), (2, 'Khu cũ', 2, 0);
    INSERT INTO restaurant_tables(id, area_id, name, seats, display_order, is_active)
      VALUES (1, 1, 'Bàn 1', 4, 1, 1), (2, 1, 'Bàn 2', 6, 2, 1), (3, 1, 'Bàn ngưng', 4, 3, 0);

    INSERT INTO menu_groups(id, name, display_order, is_active)
      VALUES (1, 'Ốc', 1, 1), (2, 'Nước', 2, 1), (3, 'Nhóm ẩn', 3, 0);
    INSERT INTO menu_items(id, name, menu_group_id, sale_unit_id, base_price, reference_cost, display_order, is_active, note)
      VALUES (1, 'Ốc hương', 1, 3, 85000, 40000, 1, 1, 'Món chủ lực'),
             (2, 'Bia Sài Gòn', 2, 4, 20000, 12000, 1, 1, NULL),
             (3, 'Món ngừng bán', 1, 3, 50000, NULL, 2, 0, NULL);
    INSERT INTO service_options(id, name, display_order, is_active)
      VALUES (1, 'Xào me', 1, 1), (2, 'Nướng mọi', 2, 1), (3, 'Tùy chọn ẩn', 3, 0);
    INSERT INTO menu_item_options(id, menu_item_id, service_option_id, extra_price, reference_cost, display_order, is_active)
      VALUES (1, 1, 1, 10000, 45000, 1, 1),
             (2, 1, 2, 0, 40000, 2, 1),
             (3, 1, 3, 5000, NULL, 3, 0);
  `);

  if (withIngredients) {
    sqlite.exec(`
      CREATE TABLE menu_item_ingredients (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        menu_item_id INTEGER NOT NULL,
        item_id INTEGER NOT NULL,
        unit_id INTEGER NOT NULL,
        quantity REAL NOT NULL
      );
      INSERT INTO menu_item_ingredients(menu_item_id, item_id, unit_id, quantity)
        VALUES (1, 1, 2, 300),
               (1, 3, 4, 1),
               (2, 2, 4, 1);
    `);
  }

  sqlite.exec(readFileSync(new URL("../migrations/001_v15_to_v17_auth.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/002_v18_cloud_sync.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/003_cloud_manager_auth.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/004_phase5_quota_and_stock_cache.sql", import.meta.url), "utf8"));
  if (withDiscountCols) {
    sqlite.exec(readFileSync(new URL("../migrations/005_sales_order_discount.sql", import.meta.url), "utf8"));
  }

  const pragmaCalls: string[] = [];

  const makeStmt = (sql: string, params: unknown[] = []) => ({
    sql,
    params,
    bind(...nextParams: unknown[]) {
      return makeStmt(sql, nextParams);
    },
    async first<T = Record<string, unknown>>() {
      if (/^\s*PRAGMA\s+table_info/i.test(sql)) pragmaCalls.push(sql);
      const row = sqlite.prepare(sql).get(...(params as never[])) as T | undefined;
      return row ?? null;
    },
    async all<T = Record<string, unknown>>() {
      if (/^\s*PRAGMA\s+table_info/i.test(sql)) pragmaCalls.push(sql);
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
  });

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

  return { d1, sqlite, pragmaCalls };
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

async function seedAndroidAndPosTokens(
  call: (path: string, init?: RequestInit) => Promise<Response>,
  bootstrapSecret: string,
): Promise<{ androidHeaders: Record<string, string>; posHeaders: Record<string, string> }> {
  const posReg = (await (
    await call("/api/admin/devices/register-pos", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OC11-Bootstrap-Secret": bootstrapSecret },
      body: JSON.stringify({ name: "POS PC", device_id: "pos-pc" }),
    })
  ).json()) as { token: string };
  const posHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${posReg.token}` };

  const pairNew = (await (
    await call("/api/admin/devices/new", { method: "POST", headers: posHeaders })
  ).json()) as { qr?: { ticket?: string } };
  const ticket = pairNew.qr?.ticket;
  assert.ok(ticket, "expected pairing ticket");

  const androidToken = "a".repeat(64);
  const pairRes = await call("/api/sync/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket, token: androidToken, model: "Redmi Note 12" }),
  });
  assert.equal(pairRes.status, 200);

  const statusRes = (await (
    await call("/api/admin/devices/status", { method: "POST", headers: posHeaders })
  ).json()) as { pending?: { id: string } | null };
  assert.ok(statusRes.pending?.id, "expected pending device id");

  const approveRes = await call(`/api/admin/devices/approve?identifier=${encodeURIComponent(statusRes.pending.id)}`, {
    method: "POST",
    headers: posHeaders,
  });
  assert.equal(approveRes.status, 200);

  const androidHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${androidToken}`,
  };
  return { androidHeaders, posHeaders };
}

test("pos-mini: bootstrap, orders, save, idempotency, update, pay (PAID/DEBT/one-step discount), void & oplog", async () => {
  resetQuotaStateForTest();
  const { d1, sqlite } = createPosMiniMockD1();
  const env: Env = {
    DB: d1,
    STORE_NAME: "Quán Ốc 11",
    BOOTSTRAP_ADMIN_SECRET: "mini-test-secret-1234567890",
  };
  const { ctx } = makeCtx();
  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://oc11-sync-api.trungtn87.workers.dev${path}`, init), env, ctx);

  // Reject unauthenticated
  const unauthRes = await call("/api/pos-mini/bootstrap");
  assert.equal(unauthRes.status, 401);

  const { androidHeaders, posHeaders } = await seedAndroidAndPosTokens(call, env.BOOTSTRAP_ADMIN_SECRET!);

  // Seed one historical PAID order today and one from yesterday
  const today = businessDayFromTimestamp(vietnamNow());
  sqlite.exec(`
    INSERT INTO sales_orders(order_code, order_time, business_day, status, order_type, settlement_status, total_amount, actual_received_amount, paid_at, version, sync_uid)
    VALUES
      ('HD-TODAY-01', '${today}T12:00:00', '${today}', 'PAID', 'TAKEAWAY', 'PAID', 85000, 85000, '${today}T12:05:00', 1, 'seed-today'),
      ('HD-YDAY-01', '2026-01-01T12:00:00', '2026-01-01', 'PAID', 'TAKEAWAY', 'PAID', 50000, 50000, '2026-01-01T12:05:00', 1, 'seed-yday');
    INSERT INTO sales_order_items(sales_order_id, menu_item_id, item_name_snapshot, unit_name_snapshot, quantity, unit_price, line_total, print_to_kitchen)
    VALUES (1, 1, 'Ốc hương', 'Đĩa', 1, 85000, 85000, 1);
  `);

  // 1. Bootstrap (using ANDROID_PURCHASE token)
  const bootRes = await call("/api/pos-mini/bootstrap", { headers: androidHeaders });
  assert.equal(bootRes.status, 200);
  const boot = (await bootRes.json()) as {
    store_name: string;
    business_day: string;
    areas: Array<{ id: number; name: string }>;
    tables: Array<{ id: number; name: string }>;
    menu_groups: Array<{ id: number; name: string }>;
    menu_items: Array<{ id: number; name: string; unit_name: string; base_price: number }>;
    menu_item_options: Array<{ id: number; option_name: string; extra_price: number }>;
    fund_accounts: Array<{ id: number; name: string }>;
    open_orders: Array<Record<string, unknown>>;
    recent_paid_orders: Array<{ order_code: string; items: Array<Record<string, unknown>> }>;
  };
  assert.equal(boot.store_name, "Quán Ốc 11");
  assert.equal(boot.business_day, today);
  assert.equal(boot.areas.length, 1);
  assert.equal(boot.tables.length, 2);
  assert.equal(boot.menu_groups.length, 2);
  assert.equal(boot.menu_items.length, 2);
  const ocHuongItem = boot.menu_items.find((i) => i.id === 1);
  assert.equal(ocHuongItem?.unit_name, "Đĩa");
  assert.equal(boot.menu_item_options.length, 2);
  assert.equal(boot.menu_item_options[0].option_name, "Xào me");
  assert.equal(boot.fund_accounts.length, 2);
  assert.equal(boot.open_orders.length, 0);
  assert.equal(boot.recent_paid_orders.length, 1);
  assert.equal(boot.recent_paid_orders[0].order_code, "HD-TODAY-01");
  assert.equal(boot.recent_paid_orders[0].items.length, 1);

  // 2. Save new OPEN order (price computed authoritatively on D1: (85000 + 10000)*2 + 20000*1 = 210000)
  const savePayload = {
    client_sync_id: "mb-save-001",
    order_type: "DINE_IN",
    table_id: 1,
    note: "Ít cay",
    items: [
      { menu_item_id: 1, menu_item_option_id: 1, quantity: 2, note: "Thơm bơ" },
      { menu_item_id: 2, quantity: 1 },
    ],
  };
  const saveRes = await call("/api/pos-mini/orders/save", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify(savePayload),
  });
  assert.equal(saveRes.status, 200);
  const saveBody = (await saveRes.json()) as {
    ok: boolean;
    duplicate?: boolean;
    server_seq: number;
    order: {
      id: number;
      order_code: string;
      sync_uid: string;
      status: string;
      settlement_status: string;
      total_amount: number;
      version: number;
      items: Array<{ unit_price: number; line_total: number; print_to_kitchen: number; option_name_snapshot: string | null }>;
    };
  };
  assert.equal(saveBody.ok, true);
  assert.equal(saveBody.order.order_code, "MB000001");
  assert.ok(saveBody.order.sync_uid.startsWith("mobile-order-"));
  assert.equal(saveBody.order.status, "OPEN");
  assert.equal(saveBody.order.settlement_status, "DEBT");
  assert.equal(saveBody.order.total_amount, 210000);
  assert.equal(saveBody.order.version, 1);
  assert.equal(saveBody.order.items.length, 2);
  assert.equal(saveBody.order.items[0].unit_price, 95000);
  assert.equal(saveBody.order.items[0].option_name_snapshot, "Xào me");
  assert.equal(saveBody.order.items[0].print_to_kitchen, 0);
  assert.equal(saveBody.order.items[1].print_to_kitchen, 0);
  assert.ok(saveBody.server_seq > 0);

  // 2b. Idempotent duplicate replay
  const dupRes = await call("/api/pos-mini/orders/save", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify(savePayload),
  });
  assert.equal(dupRes.status, 200);
  const dupBody = (await dupRes.json()) as { ok: boolean; duplicate: boolean; server_seq: number; order: { order_code: string } };
  assert.equal(dupBody.duplicate, true);
  assert.equal(dupBody.server_seq, saveBody.server_seq);
  assert.equal(dupBody.order.order_code, "MB000001");

  // 2c. Reused client_sync_id with different payload -> 409
  const reusedRes = await call("/api/pos-mini/orders/save", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({ ...savePayload, note: "Khác nội dung" }),
  });
  assert.equal(reusedRes.status, 409);

  // 2d. Busy table conflict -> 409
  const busyRes = await call("/api/pos-mini/orders/save", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-save-busy",
      order_type: "DINE_IN",
      table_id: 1,
      items: [{ menu_item_id: 2, quantity: 1 }],
    }),
  });
  assert.equal(busyRes.status, 409);

  // 3. Update existing OPEN order (by order_code) -> bumps version to 2
  const updRes = await call("/api/pos-mini/orders/save", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-save-002",
      order_code: "MB000001",
      order_type: "DINE_IN",
      table_id: 1,
      note: "Cập nhật thêm bia",
      items: [
        { menu_item_id: 1, menu_item_option_id: 1, quantity: 2 },
        { menu_item_id: 2, quantity: 3 },
      ],
    }),
  });
  assert.equal(updRes.status, 200);
  const updBody = (await updRes.json()) as { order: { version: number; total_amount: number; items: Array<unknown> } };
  assert.equal(updBody.order.version, 2);
  assert.equal(updBody.order.total_amount, 250000); // 190000 + 60000
  assert.equal(updBody.order.items.length, 2);

  // 4. Lightweight GET /api/pos-mini/orders
  const listRes = await call("/api/pos-mini/orders", { headers: androidHeaders });
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { open_orders: Array<{ order_code: string }>; recent_paid_orders: Array<unknown> };
  assert.equal(listBody.open_orders.length, 1);
  assert.equal(listBody.open_orders[0].order_code, "MB000001");
  assert.equal(listBody.recent_paid_orders.length, 1);

  // 5. Pay existing OPEN order (PAID -> fund_tx, balance update, stock deduction, stock cache refresh)
  const payRes = await call("/api/pos-mini/orders/pay", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-pay-001",
      order_id: saveBody.order.id,
      settlement_status: "PAID",
      fund_account_id: 1,
    }),
  });
  assert.equal(payRes.status, 200);
  const payBody = (await payRes.json()) as {
    ok: boolean;
    server_seq: number;
    order: {
      status: string;
      settlement_status: string;
      total_amount: number;
      actual_received_amount: number;
      received_difference: number;
      payment_reference_code: string;
      stock_processed_at: string | null;
      version: number;
    };
  };
  assert.equal(payBody.order.status, "PAID");
  assert.equal(payBody.order.settlement_status, "PAID");
  assert.equal(payBody.order.total_amount, 250000);
  assert.equal(payBody.order.actual_received_amount, 250000);
  assert.equal(payBody.order.received_difference, 0);
  assert.match(payBody.order.payment_reference_code, /^PT-MB-\d{8}-001$/);
  assert.ok(payBody.order.stock_processed_at);
  assert.equal(payBody.order.version, 3);

  // Check fund account balance & fund_transactions
  const cashAcc = sqlite.prepare("SELECT current_balance FROM fund_accounts WHERE id = 1").get() as { current_balance: number };
  assert.equal(cashAcc.current_balance, 1250000);
  const ftRow = sqlite
    .prepare("SELECT direction, transaction_type, source_type, source_id, amount, reference_code FROM fund_transactions WHERE source_type = 'SALE'")
    .get() as { direction: string; transaction_type: string; source_type: string; source_id: string; amount: number; reference_code: string };
  assert.equal(ftRow.direction, "IN");
  assert.equal(ftRow.transaction_type, "NORMAL");
  assert.equal(ftRow.source_id, String(saveBody.order.id));
  assert.equal(ftRow.amount, 250000);

  // Check stock deductions (Ốc hương: 2 * 300g = -600g => 5000-600 = 4400; Bia: 3 * 1 = -3 => 100-3 = 97; Khăn lạnh untracked -> skipped)
  const stock1 = sqlite.prepare("SELECT stock_quantity FROM item_stock_cache WHERE item_id = 1").get() as { stock_quantity: number };
  const stock2 = sqlite.prepare("SELECT stock_quantity FROM item_stock_cache WHERE item_id = 2").get() as { stock_quantity: number };
  assert.equal(stock1.stock_quantity, 4400);
  assert.equal(stock2.stock_quantity, 97);
  const untrackedMove = sqlite
    .prepare("SELECT COUNT(*) AS cnt FROM inventory_movements WHERE item_id = 3 AND source_type = 'SALE'")
    .get() as { cnt: number };
  assert.equal(untrackedMove.cnt, 0);

  // Check sync_oplog emitted MOBILE_POS_ORDER_UPSERT with full fund_transactions & inventory_deltas
  const oplogPay = sqlite
    .prepare("SELECT op_type, entity_type, entity_uid, payload_json FROM sync_oplog WHERE client_sync_id = 'mb-pay-001'")
    .get() as { op_type: string; entity_type: string; entity_uid: string; payload_json: string };
  assert.equal(oplogPay.op_type, "MOBILE_POS_ORDER_UPSERT");
  assert.equal(oplogPay.entity_type, "SALES_ORDER");
  assert.equal(oplogPay.entity_uid, saveBody.order.sync_uid);
  const oplogPayload = JSON.parse(oplogPay.payload_json) as {
    fund_transactions: Array<{ amount: number; fund_balance_after: number }>;
    inventory_deltas: Array<{ item_id: number; quantity_delta: number }>;
  };
  assert.equal(oplogPayload.fund_transactions.length, 1);
  assert.equal(oplogPayload.fund_transactions[0].fund_balance_after, 1250000);
  assert.equal(oplogPayload.inventory_deltas.length, 2);

  // Reject voiding PAID order -> 409
  const voidPaidRes = await call("/api/pos-mini/orders/void", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-void-paid",
      order_id: saveBody.order.id,
      void_reason: "Nhầm",
    }),
  });
  assert.equal(voidPaidRes.status, 409);

  // Reject updating PAID order -> 409
  const editPaidRes = await call("/api/pos-mini/orders/save", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-edit-paid",
      order_id: saveBody.order.id,
      order_type: "DINE_IN",
      table_id: 1,
      items: [{ menu_item_id: 2, quantity: 1 }],
    }),
  });
  assert.equal(editPaidRes.status, 409);

  // 6. Save & pay existing OPEN order with DEBT (no fund_tx, balance unchanged) + updated items
  const saveDebtRes = await call("/api/pos-mini/orders/save", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-save-debt",
      order_type: "DINE_IN",
      table_id: 2,
      items: [{ menu_item_id: 2, quantity: 1 }],
    }),
  });
  const saveDebt = (await saveDebtRes.json()) as { order: { id: number; order_code: string } };
  assert.equal(saveDebt.order.order_code, "MB000002");

  const payDebtRes = await call("/api/pos-mini/orders/pay", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-pay-debt",
      order_id: saveDebt.order.id,
      settlement_status: "DEBT",
      items: [{ menu_item_id: 2, quantity: 4 }],
    }),
  });
  assert.equal(payDebtRes.status, 200);
  const payDebt = (await payDebtRes.json()) as {
    order: {
      status: string;
      settlement_status: string;
      total_amount: number;
      actual_received_amount: number | null;
      fund_account_id: number | null;
      items: Array<{ quantity: number }>;
    };
  };
  assert.equal(payDebt.order.status, "PAID");
  assert.equal(payDebt.order.settlement_status, "DEBT");
  assert.equal(payDebt.order.total_amount, 80000);
  assert.equal(payDebt.order.actual_received_amount, null);
  assert.equal(payDebt.order.fund_account_id, null);
  assert.equal(payDebt.order.items[0].quantity, 4);
  const ftCountAfterDebt = sqlite.prepare("SELECT COUNT(*) AS cnt FROM fund_transactions WHERE source_type = 'SALE'").get() as { cnt: number };
  assert.equal(ftCountAfterDebt.cnt, 1);

  // 7. One-step create + pay with discount & custom actual_received_amount
  // Reject invalid discount > gross_total (422)
  const badDiscRes = await call("/api/pos-mini/orders/pay", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-pay-bad-disc",
      order_type: "TAKEAWAY",
      items: [{ menu_item_id: 1, quantity: 1 }], // 85000
      settlement_status: "PAID",
      fund_account_id: 2,
      discount_amount: 90000,
    }),
  });
  assert.equal(badDiscRes.status, 422);

  // Valid one-step pay: gross 85000 + 20000 = 105000, discount 5000 => net 100000, actual_received 98000 => diff -2000
  const oneStepRes = await call("/api/pos-mini/orders/pay", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-pay-onestep",
      order_type: "TAKEAWAY",
      note: "Khách mang về",
      items: [
        { menu_item_id: 1, menu_item_option_id: 2, quantity: 1 }, // 85000
        { menu_item_id: 2, quantity: 1 }, // 20000
      ],
      settlement_status: "PAID",
      fund_account_id: 2,
      discount_amount: 5000,
      discount_reason: "Làm tròn khách quen",
      actual_received_amount: 98000,
    }),
  });
  assert.equal(oneStepRes.status, 200);
  const oneStep = (await oneStepRes.json()) as {
    order: {
      order_code: string;
      status: string;
      total_amount: number;
      discount_amount: number;
      discount_reason: string;
      actual_received_amount: number;
      received_difference: number;
      payment_reference_code: string;
    };
  };
  assert.equal(oneStep.order.order_code, "MB000003");
  assert.equal(oneStep.order.status, "PAID");
  assert.equal(oneStep.order.total_amount, 100000);
  assert.equal(oneStep.order.discount_amount, 5000);
  assert.equal(oneStep.order.discount_reason, "Làm tròn khách quen");
  assert.equal(oneStep.order.actual_received_amount, 98000);
  assert.equal(oneStep.order.received_difference, -2000);
  assert.match(oneStep.order.payment_reference_code, /^PT-MB-\d{8}-002$/);
  const bankAcc = sqlite.prepare("SELECT current_balance FROM fund_accounts WHERE id = 2").get() as { current_balance: number };
  assert.equal(bankAcc.current_balance, 2098000);

  // 8. Save & Void OPEN order
  const toVoidRes = await call("/api/pos-mini/orders/save", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-save-void",
      order_type: "TAKEAWAY",
      items: [{ menu_item_id: 2, quantity: 2 }],
    }),
  });
  const toVoid = (await toVoidRes.json()) as { order: { id: number; order_code: string } };
  assert.equal(toVoid.order.order_code, "MB000004");

  const voidRes = await call("/api/pos-mini/orders/void", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-void-001",
      order_id: toVoid.order.id,
      void_reason: "Khách đổi ý",
    }),
  });
  assert.equal(voidRes.status, 200);
  const voidBody = (await voidRes.json()) as {
    ok: boolean;
    server_seq: number;
    order: { status: string; void_reason: string; voided_at: string; version: number };
  };
  assert.equal(voidBody.order.status, "VOID");
  assert.equal(voidBody.order.void_reason, "Khách đổi ý");
  assert.ok(voidBody.order.voided_at);
  assert.equal(voidBody.order.version, 2);

  // Void replay is idempotent
  const voidDupRes = await call("/api/pos-mini/orders/void", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-void-001",
      order_id: toVoid.order.id,
      void_reason: "Khách đổi ý",
    }),
  });
  const voidDup = (await voidDupRes.json()) as { duplicate: boolean; server_seq: number };
  assert.equal(voidDup.duplicate, true);
  assert.equal(voidDup.server_seq, voidBody.server_seq);

  // 9. POS PC pulls MOBILE_POS_ORDER_UPSERT events from sync_oplog
  const pullRes = await call("/api/cloud-sync/pull?since_seq=0&limit=50", { headers: posHeaders });
  assert.equal(pullRes.status, 200);
  const pull = (await pullRes.json()) as { events: Array<{ op_type: string }> };
  const mobileOps = pull.events.filter((e) => e.op_type === "MOBILE_POS_ORDER_UPSERT");
  assert.equal(mobileOps.length, 8); // save1, upd1, pay1, saveDebt, payDebt, oneStep, saveVoid, void
});

test("pos_sync: hard_error flag on FK/constraint errors & getValidTableColumns caching", async () => {
  resetQuotaStateForTest();
  const { d1, pragmaCalls } = createPosMiniMockD1({ enableForeignKeys: true });
  const env: Env = {
    DB: d1,
    STORE_NAME: "Quán Ốc 11",
    BOOTSTRAP_ADMIN_SECRET: "hard-err-secret-1234567890",
  };
  const { ctx } = makeCtx();
  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://oc11-sync-api.trungtn87.workers.dev${path}`, init), env, ctx);

  // Verify WeakMap cache: calling getValidTableColumns twice on same DB runs PRAGMA only once
  const cols1 = await getValidTableColumns(d1, "sales_orders");
  const cols2 = await getValidTableColumns(d1, "sales_orders");
  assert.equal(cols1, cols2);
  assert.ok(cols1.has("order_code"));
  assert.equal(pragmaCalls.filter((s) => s.includes('"sales_orders"')).length, 1);

  const posReg = (await (
    await call("/api/admin/devices/register-pos", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OC11-Bootstrap-Secret": env.BOOTSTRAP_ADMIN_SECRET! },
      body: JSON.stringify({ name: "POS PC", device_id: "pos-pc" }),
    })
  ).json()) as { token: string };
  const posHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${posReg.token}` };

  // Push a PURCHASE_RECEIPT_SYNC with non-existent supplier_id -> FK constraint failure -> hard_error: true
  // Plus a SALE_ORDER_SYNC missing order_code -> ApiError 422 -> hard_error: true
  const pushRes = await call("/api/cloud-sync/push", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      operations: [
        {
          client_sync_id: "op-fk-fail",
          op_type: "PURCHASE_RECEIPT_SYNC",
          entity_type: "PURCHASE_RECEIPT",
          entity_uid: "pr-fk-fail",
          payload: {
            action: "CREATE",
            receipt: {
              receipt_code: "NK-BAD-FK",
              supplier_id: 99999,
              receipt_time: "2026-12-30T09:00:00",
              goods_total: 100000,
              total_amount: 100000,
              payment_status: "DEBT",
            },
            items: [],
          },
        },
        {
          client_sync_id: "op-422-fail",
          op_type: "SALE_ORDER_SYNC",
          entity_type: "SALES_ORDER",
          entity_uid: "so-422-fail",
          payload: { status: "OPEN" },
        },
      ],
    }),
  });
  assert.equal(pushRes.status, 200);
  const pushBody = (await pushRes.json()) as {
    results: Array<{ client_sync_id: string; status: string; error?: string; hard_error?: boolean }>;
  };
  assert.equal(pushBody.results[0].status, "ERROR");
  assert.equal(pushBody.results[0].hard_error, true);
  assert.match(pushBody.results[0].error ?? "", /FOREIGN KEY/i);

  assert.equal(pushBody.results[1].status, "ERROR");
  assert.equal(pushBody.results[1].hard_error, true);
});

test("pos-mini: graceful fallback without migration 005 discount columns or menu_item_ingredients table", async () => {
  resetQuotaStateForTest();
  const { d1 } = createPosMiniMockD1({ withDiscountCols: false, withIngredients: false });
  const env: Env = {
    DB: d1,
    STORE_NAME: "Quán Ốc 11",
    BOOTSTRAP_ADMIN_SECRET: "compat-secret-1234567890",
  };
  const { ctx } = makeCtx();
  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://oc11-sync-api.trungtn87.workers.dev${path}`, init), env, ctx);

  const posReg = (await (
    await call("/api/admin/devices/register-pos", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OC11-Bootstrap-Secret": env.BOOTSTRAP_ADMIN_SECRET! },
      body: JSON.stringify({ name: "POS PC", device_id: "pos-pc" }),
    })
  ).json()) as { token: string };
  const posHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${posReg.token}` };

  const payRes = await call("/api/pos-mini/orders/pay", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-compat-pay",
      order_type: "TAKEAWAY",
      items: [{ menu_item_id: 2, quantity: 2 }],
      settlement_status: "PAID",
      fund_account_id: 1,
    }),
  });
  assert.equal(payRes.status, 200);
  const body = (await payRes.json()) as { order: { status: string; total_amount: number } };
  assert.equal(body.order.status, "PAID");
  assert.equal(body.order.total_amount, 40000);
});

test("pos-sync: catalog sync handles menu_item_options without sync_uid and order sync applies relative fund delta", async () => {
  resetQuotaStateForTest();
  const { d1, sqlite } = createPosMiniMockD1();
  const env: Env = {
    DB: d1,
    STORE_NAME: "Quán Ốc 11",
    BOOTSTRAP_ADMIN_SECRET: "delta-secret-1234567890",
  };
  const { ctx } = makeCtx();
  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://oc11-sync-api.trungtn87.workers.dev${path}`, init), env, ctx);

  const posReg = (await (
    await call("/api/admin/devices/register-pos", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OC11-Bootstrap-Secret": env.BOOTSTRAP_ADMIN_SECRET! },
      body: JSON.stringify({ name: "POS PC", device_id: "pos-pc" }),
    })
  ).json()) as { token: string };
  const posHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${posReg.token}` };

  // 1. Catalog sync for table without sync_uid/row_version (menu_item_options)
  const catRes = await call("/api/cloud-sync/push", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      operations: [
        {
          client_sync_id: "cat-opt-98",
          op_type: "CATALOG_SYNC",
          entity_type: "MENU_ITEM_OPTIONS",
          entity_uid: "menu_item_options-98",
          payload: {
            table: "menu_item_options",
            local_id: 98,
            record: {
              menu_item_id: 1,
              service_option_id: 1,
              extra_price: 20000,
              display_order: 5,
              is_active: 1,
            },
          },
        },
      ],
    }),
  });
  assert.equal(catRes.status, 200);
  const catBody = (await catRes.json()) as { results: Array<{ status: string }> };
  assert.equal(catBody.results[0].status, "APPLIED");
  const optRow = sqlite.prepare("SELECT id, extra_price FROM menu_item_options WHERE id = 98").get() as {
    id: number;
    extra_price: number;
  };
  assert.equal(optRow.extra_price, 20000);

  // 2. POS Mini collects 500k into fund 1 (starts at 0 -> 500k)
  const beforeBal = Number(
    (sqlite.prepare("SELECT current_balance FROM fund_accounts WHERE id = 1").get() as { current_balance: number })
      .current_balance,
  );
  const miniPay = await call("/api/pos-mini/orders/pay", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-delta-1",
      order_type: "TAKEAWAY",
      items: [{ menu_item_id: 2, quantity: 1 }],
      settlement_status: "PAID",
      fund_account_id: 1,
    }),
  });
  assert.equal(miniPay.status, 200);
  const afterMiniBal = Number(
    (sqlite.prepare("SELECT current_balance FROM fund_accounts WHERE id = 1").get() as { current_balance: number })
      .current_balance,
  );
  assert.equal(afterMiniBal, beforeBal + 20000);

  // 3. PC order sync arrives with a stale fund_balance_after (ignoring POS Mini's 20k)
  // Relative delta MUST add +100000 to afterMiniBal rather than overwriting with 100000!
  const pcOrder = await call("/api/cloud-sync/push", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      operations: [
        {
          client_sync_id: "pc-delta-1",
          op_type: "SALE_ORDER_SYNC",
          entity_type: "SALES_ORDER",
          entity_uid: "sales_orders-delta-1",
          payload: {
            order_code: "BH999001",
            order_time: "2027-01-02T18:00:00",
            business_day: "2027-01-02",
            status: "PAID",
            settlement_status: "PAID",
            order_type: "TAKEAWAY",
            total_amount: 100000,
            actual_received_amount: 100000,
            fund_account_id: 1,
            version: 1,
            items: [
              {
                menu_item_id: 1,
                item_name_snapshot: "Ốc hương",
                unit_name_snapshot: "Đĩa",
                quantity: 1,
                unit_price: 100000,
                line_total: 100000,
              },
            ],
            fund_transactions: [
              {
                sync_uid: "sale-ft-BH999001-1",
                fund_account_id: 1,
                transaction_time: "2027-01-02T18:00:00",
                business_day: "2027-01-02",
                direction: "IN",
                amount: 100000,
                reference_code: "PT-20270102-999",
                fund_balance_after: 100000, // stale absolute balance!
              },
            ],
          },
        },
      ],
    }),
  });
  assert.equal(pcOrder.status, 200);
  const finalBal = Number(
    (sqlite.prepare("SELECT current_balance FROM fund_accounts WHERE id = 1").get() as { current_balance: number })
      .current_balance,
  );
  assert.equal(finalBal, afterMiniBal + 100000);
});

async function setupPushPc() {
  resetQuotaStateForTest();
  const { d1, sqlite } = createPosMiniMockD1();
  // Same rules as the real schema, which the shared mock leaves out.
  sqlite.exec(`
    UPDATE service_options SET sync_uid = 'legacy-service_options-' || id;
    UPDATE fund_accounts SET sync_uid = 'legacy-fund_accounts-' || id;
    UPDATE menu_items SET sync_uid = 'legacy-menu_items-' || id;
    CREATE UNIQUE INDEX ux_test_option_pair ON menu_item_options(menu_item_id, service_option_id);
  `);
  const env: Env = { DB: d1, STORE_NAME: "Quán Ốc 11", BOOTSTRAP_ADMIN_SECRET: "delta-secret-1234567890" };
  const { ctx } = makeCtx();
  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://oc11-sync-api.trungtn87.workers.dev${path}`, init), env, ctx);
  const reg = (await (
    await call("/api/admin/devices/register-pos", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OC11-Bootstrap-Secret": env.BOOTSTRAP_ADMIN_SECRET! },
      body: JSON.stringify({ name: "POS PC", device_id: "pos-pc" }),
    })
  ).json()) as { token: string };
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${reg.token}` };
  const post = async (path: string, body: unknown) =>
    (await (await call(path, { method: "POST", headers, body: JSON.stringify(body) })).json()) as any;
  let seq = 0;
  const push = async (op_type: string, entity_uid: string, payload: unknown, expected_version: number | null = null) => {
    const res = await post("/api/cloud-sync/push", {
      operations: [
        { client_sync_id: `t-${++seq}`, op_type, entity_type: op_type, entity_uid, payload, expected_version },
      ],
    });
    return res.results[0].status as string;
  };
  const balance = (id = 1) =>
    Number((sqlite.prepare("SELECT current_balance AS b FROM fund_accounts WHERE id = ?").get(id) as any).b);
  return { sqlite, post, push, balance };
}

const pcSale = (version: number, fundId = 1, code = "BH000001") => ({
  order_code: code,
  order_time: "2027-01-02T18:00:00",
  business_day: "2027-01-02",
  status: "PAID",
  settlement_status: "PAID",
  order_type: "TAKEAWAY",
  total_amount: 100000,
  actual_received_amount: 100000,
  fund_account_id: fundId,
  version,
  items: [],
  fund_transactions: [
    {
      sync_uid: `pc-ft-${code}`,
      fund_account_id: fundId,
      direction: "IN",
      amount: 100000,
      reference_code: `PT-${code}`,
      fund_balance_after: 1100000,
    },
  ],
});

const pcVoucher = (over: Record<string, unknown> = {}, balanceAfter = 1050000) => ({
  action: "UPSERT",
  transaction: {
    sync_uid: "pc-voucher-1",
    fund_account_id: 1,
    transaction_time: "2027-01-02T18:05:00",
    business_day: "2027-01-02",
    transaction_type: "NORMAL",
    direction: "OUT",
    amount: 50000,
    reference_code: "PC-20270102-001",
    ...over,
  },
  fund_balance_after: balanceAfter,
});

test("fund balances: vouchers, receipts and account edits never overwrite or double count a sale", async () => {
  const { push, balance } = await setupPushPc();
  // The voucher snapshot already includes a sale whose push is delayed.
  assert.equal(await push("FUND_TX_SYNC", "pc-voucher-1", pcVoucher()), "APPLIED");
  assert.equal(
    await push("CATALOG_SYNC", "legacy-fund_accounts-1", {
      table: "fund_accounts",
      local_id: 1,
      record: { name: "Tiền mặt", type: "CASH", current_balance: 1050000, is_active: 1 },
    }),
    "APPLIED",
  );
  assert.equal(await push("SALE_ORDER_SYNC", "so-1", pcSale(1)), "APPLIED");
  assert.equal(balance(), 1050000);

  const receipt = (amount: number, is_void: number) => ({
    receipt: { receipt_code: "NK000900", supplier_id: 1, receipt_time: "2027-01-02T08:00:00", goods_total: amount, total_amount: amount, actual_paid_amount: amount, payment_status: "PAID", is_void },
    items: [],
    fund_transactions: [
      { sync_uid: "pr-1", fund_account_id: 1, direction: "OUT", amount, reference_code: "PC-20270102-002", is_void, fund_balance_after: 5 },
    ],
  });
  assert.equal(await push("PURCHASE_RECEIPT_SYNC", "pr-900", receipt(30000, 0)), "APPLIED");
  assert.equal(balance(), 1020000);
  assert.equal(await push("PURCHASE_RECEIPT_SYNC", "pr-900", receipt(40000, 0)), "APPLIED");
  assert.equal(balance(), 1010000);
  assert.equal(await push("PURCHASE_RECEIPT_SYNC", "pr-900", receipt(40000, 1)), "APPLIED");
  assert.equal(balance(), 1050000);

  // Moving the voucher to another fund refunds the first one.
  assert.equal(await push("FUND_TX_SYNC", "pc-voucher-1", pcVoucher({ fund_account_id: 2 }, 1950000)), "APPLIED");
  assert.deepEqual([balance(1), balance(2)], [1100000, 1950000]);
});

test("align-funds: sets the PC balances unless another device has an event the PC has not pulled", async () => {
  const { sqlite, post, balance } = await setupPushPc();
  const seq = () => Number((sqlite.prepare("SELECT COALESCE(MAX(server_seq), 0) AS s FROM sync_oplog").get() as any).s);
  assert.deepEqual(await post("/api/cloud-sync/align-funds", { since_seq: seq(), fund_balances: { 1: 999000 } }), { aligned: true });
  assert.equal(balance(), 999000);
  const before = seq();
  sqlite.exec(`INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, payload_json)
               VALUES ('mini-1', 'mini', 'SALES_ORDER', 'MOBILE_POS_ORDER_UPSERT', '{}')`);
  assert.deepEqual(await post("/api/cloud-sync/align-funds", { since_seq: before, fund_balances: { 1: 1 } }), { aligned: false });
  assert.equal(balance(), 999000);
});

test("an order POS Mini already collected is a conflict even when the PC version is higher", async () => {
  const { sqlite, post, push, balance } = await setupPushPc();
  const open = { ...pcSale(1, 1, "BH000002"), status: "OPEN", settlement_status: "DEBT", actual_received_amount: null, fund_account_id: null, fund_transactions: [], items: [{ menu_item_id: 2, item_name_snapshot: "Bia", unit_name_snapshot: "Lon", quantity: 1, unit_price: 20000, line_total: 20000 }] };
  assert.equal(await push("SALE_ORDER_SYNC", "so-2", open, 0), "APPLIED");
  const paid = await post("/api/pos-mini/orders/pay", {
    client_sync_id: "mini-pay-1",
    order_code: "BH000002",
    expected_version: 1,
    settlement_status: "PAID",
    fund_account_id: 2,
  });
  assert.equal(paid.order.status, "PAID");
  const funds = [balance(1), balance(2)];
  assert.equal(await push("SALE_ORDER_SYNC", "so-2", pcSale(4, 1, "BH000002"), 3), "CONFLICT");
  assert.deepEqual([balance(1), balance(2)], funds);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS c FROM sync_conflicts WHERE status = 'OPEN'").get() as any).c, 1);
});

test("catalog: cooking options resave, remove, re-add and respect manager edits", async () => {
  const { sqlite, push } = await setupPushPc();
  const svc = (name: string) => ({ table: "service_options", local_id: 1, record: { name, display_order: 1, is_active: 1 } });
  for (const name of ["Xào me", "Xào me", "Xào me cay"]) {
    assert.equal(await push("CATALOG_SYNC", "legacy-service_options-1", svc(name), 1), "APPLIED");
  }
  assert.equal((sqlite.prepare("SELECT name FROM service_options WHERE id = 1").get() as any).name, "Xào me cay");

  const option = (id: number, price: number, known_seq: number) => ({
    table: "menu_item_options",
    local_id: id,
    known_seq,
    record: { menu_item_id: 1, service_option_id: 1, extra_price: price, display_order: 1, is_active: 1 },
  });
  const rows = () =>
    (sqlite.prepare("SELECT id, extra_price FROM menu_item_options WHERE menu_item_id = 1 AND service_option_id = 1").all() as any[])
      .map((r) => [r.id, r.extra_price]);
  assert.equal(await push("CATALOG_SYNC", "menu_item_options-1", { table: "menu_item_options", local_id: 1, deleted: true }), "APPLIED");
  assert.deepEqual(rows(), []);
  assert.equal(await push("CATALOG_SYNC", "menu_item_options-120", option(120, 10000, 0)), "APPLIED");
  // A removal that was never synced leaves a stale row with the same dish and option.
  assert.equal(await push("CATALOG_SYNC", "menu_item_options-121", option(121, 11000, 0)), "APPLIED");
  assert.deepEqual(rows(), [[121, 11000]]);

  sqlite.exec(`INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, payload_json)
               VALUES ('mgr-1', 'manager-web', 'MENU_ITEM', 'MANAGER_MENU_UPDATE', '{"menu_item_id":1}')`);
  const mgrSeq = Number((sqlite.prepare("SELECT MAX(server_seq) AS s FROM sync_oplog").get() as any).s);
  assert.equal(await push("CATALOG_SYNC", "menu_item_options-121", option(121, 9000, mgrSeq - 1)), "CONFLICT");
  assert.deepEqual(rows(), [[121, 11000]]);
  assert.equal(await push("CATALOG_SYNC", "menu_item_options-121", option(121, 9000, mgrSeq)), "APPLIED");
  assert.deepEqual(rows(), [[121, 9000]]);
});
