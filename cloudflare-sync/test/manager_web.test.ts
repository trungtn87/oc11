import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/index";
import type { Env } from "../src/types";

function createManagerMockD1(): { d1: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO app_meta VALUES ('database_id', 'e16879c1-9397-480b-ab27-8b100504963a');

    CREATE TABLE item_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, note TEXT, is_active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE units (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, item_group_id INTEGER NOT NULL, default_unit_id INTEGER NOT NULL, smallest_unit_id INTEGER NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, is_stock_tracked INTEGER NOT NULL DEFAULT 1, min_stock_quantity REAL, target_stock_quantity REAL);
    CREATE TABLE item_unit_conversions (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, unit_id INTEGER NOT NULL, quantity_in_smallest_unit REAL NOT NULL, is_active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE suppliers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    CREATE TABLE restaurant_tables (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    CREATE TABLE fund_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, type TEXT NOT NULL, bank_name TEXT, current_balance INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE fund_transaction_categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, direction TEXT NOT NULL);
    CREATE TABLE fund_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, fund_account_id INTEGER NOT NULL, transaction_time TEXT NOT NULL, business_day TEXT, transaction_type TEXT NOT NULL, category_id INTEGER, direction TEXT NOT NULL, amount INTEGER NOT NULL, source_type TEXT, source_id TEXT, source_component TEXT, reference_code TEXT, description TEXT, is_void INTEGER NOT NULL DEFAULT 0, batch_payment_id INTEGER);
    CREATE TABLE purchase_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_code TEXT NOT NULL UNIQUE, supplier_id INTEGER NOT NULL, receipt_time TEXT NOT NULL, business_day TEXT, description TEXT, goods_total INTEGER NOT NULL, goods_rounding_amount INTEGER NOT NULL DEFAULT 0, shipping_fee INTEGER NOT NULL DEFAULT 0, total_amount INTEGER NOT NULL, actual_paid_amount INTEGER, payment_status TEXT NOT NULL, payment_reference_code TEXT, batch_payment_id INTEGER, is_void INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE purchase_receipt_items (id INTEGER PRIMARY KEY AUTOINCREMENT, purchase_receipt_id INTEGER NOT NULL, item_id INTEGER NOT NULL, unit_id INTEGER NOT NULL, quantity REAL NOT NULL, conversion_factor REAL NOT NULL, quantity_in_smallest_unit REAL NOT NULL, unit_price INTEGER NOT NULL, line_total INTEGER NOT NULL, note TEXT);
    CREATE TABLE stock_adjustments (id INTEGER PRIMARY KEY AUTOINCREMENT, adjustment_code TEXT NOT NULL UNIQUE, adjustment_time TEXT NOT NULL, reason TEXT, note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, client_sync_id TEXT UNIQUE, client_payload_hash TEXT, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE stock_adjustment_items (id INTEGER PRIMARY KEY AUTOINCREMENT, stock_adjustment_id INTEGER NOT NULL, item_id INTEGER NOT NULL, system_quantity REAL NOT NULL, actual_quantity REAL NOT NULL, quantity_delta REAL NOT NULL, note TEXT);
    CREATE TABLE inventory_movements (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, movement_time TEXT NOT NULL, quantity_delta REAL NOT NULL, source_type TEXT NOT NULL, source_id TEXT, source_line_id TEXT, note TEXT);
    CREATE TABLE sales_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, order_code TEXT NOT NULL UNIQUE, order_time TEXT NOT NULL, business_day TEXT, status TEXT NOT NULL, customer_id INTEGER, fund_account_id INTEGER, table_id INTEGER, guest_count INTEGER, order_type TEXT NOT NULL DEFAULT 'DINE_IN', total_amount INTEGER NOT NULL, actual_received_amount INTEGER, settlement_status TEXT NOT NULL DEFAULT 'DEBT', note TEXT);
    CREATE TABLE sales_order_items (id INTEGER PRIMARY KEY AUTOINCREMENT, sales_order_id INTEGER NOT NULL, menu_item_id INTEGER NOT NULL, menu_item_option_id INTEGER, item_name_snapshot TEXT NOT NULL, option_name_snapshot TEXT, unit_name_snapshot TEXT NOT NULL, quantity REAL NOT NULL, unit_price INTEGER NOT NULL, line_total INTEGER NOT NULL, cost_total_snapshot INTEGER, note TEXT);
    CREATE TABLE menu_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, display_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, note TEXT);
    CREATE TABLE service_options (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, display_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE menu_items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, menu_group_id INTEGER NOT NULL, sale_unit_id INTEGER NOT NULL, base_price INTEGER NOT NULL, display_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, note TEXT, reference_cost REAL, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE menu_item_options (id INTEGER PRIMARY KEY AUTOINCREMENT, menu_item_id INTEGER NOT NULL, service_option_id INTEGER NOT NULL, extra_price INTEGER NOT NULL DEFAULT 0, reference_cost REAL, display_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1);

    INSERT INTO item_groups(id, name) VALUES (1, 'Hải sản');
    INSERT INTO units(id, name) VALUES (1, 'kg'), (2, 'g'), (3, 'Phần');
    INSERT INTO items(id, name, item_group_id, default_unit_id, smallest_unit_id, is_stock_tracked, min_stock_quantity)
      VALUES (1, 'Ốc hương', 1, 1, 2, 1, 1000);
    INSERT INTO item_unit_conversions(item_id, unit_id, quantity_in_smallest_unit) VALUES (1, 1, 1000), (1, 2, 1);
    INSERT INTO suppliers(id, name) VALUES (1, 'Chợ Hải Sản');
    INSERT INTO fund_accounts(id, name, type, current_balance, is_active, is_default)
      VALUES (1, 'Tiền mặt', 'CASH', 2000000, 1, 1), (2, 'Vietcombank', 'BANK', 8000000, 1, 0);
    INSERT INTO fund_transaction_categories(id, name, direction) VALUES (1, 'Tiền điện', 'OUT');
    INSERT INTO menu_groups(id, name, display_order) VALUES (1, 'Ốc xào', 1);
    INSERT INTO service_options(id, name, display_order) VALUES (1, 'Sốt bơ tỏi', 1);
    INSERT INTO menu_items(id, name, menu_group_id, sale_unit_id, base_price, sync_uid, row_version)
      VALUES (1, 'Ốc hương', 1, 3, 75000, 'legacy-menu_items-1', 1);
    INSERT INTO menu_item_options(id, menu_item_id, service_option_id, extra_price, is_active)
      VALUES (1, 1, 1, 10000, 1);

    -- Sale order PAID 250,000 with cost 100,000
    INSERT INTO sales_orders(id, order_code, order_time, business_day, status, fund_account_id, total_amount, actual_received_amount, settlement_status)
      VALUES (1, 'BH000100', '2026-12-29T18:30:00', '2026-12-29', 'PAID', 1, 250000, 250000, 'PAID');
    INSERT INTO sales_order_items(sales_order_id, menu_item_id, item_name_snapshot, unit_name_snapshot, quantity, unit_price, line_total, cost_total_snapshot)
      VALUES (1, 1, 'Ốc hương', 'Phần', 2, 125000, 250000, 100000);
    INSERT INTO fund_transactions(fund_account_id, transaction_time, business_day, transaction_type, direction, amount, source_type, source_id, reference_code)
      VALUES (1, '2026-12-29T18:30:00', '2026-12-29', 'NORMAL', 'IN', 250000, 'SALE', '1', 'BH000100');
    -- Operating expense 30,000
    INSERT INTO fund_transactions(fund_account_id, transaction_time, business_day, transaction_type, category_id, direction, amount, description)
      VALUES (1, '2026-12-29T19:00:00', '2026-12-29', 'NORMAL', 1, 'OUT', 30000, 'Tiền điện ngày');
    -- DEBT purchase receipt with goods_rounding_amount = -1000 (payable = 480,000 instead of 481,000)
    INSERT INTO purchase_receipts(id, receipt_code, supplier_id, receipt_time, business_day, goods_total, goods_rounding_amount, shipping_fee, total_amount, actual_paid_amount, payment_status)
      VALUES (1, 'NK-MB-20261229-001', 1, '2026-12-29T08:00:00', '2026-12-29', 451000, -1000, 30000, 481000, NULL, 'DEBT');
    INSERT INTO purchase_receipt_items(purchase_receipt_id, item_id, unit_id, quantity, conversion_factor, quantity_in_smallest_unit, unit_price, line_total)
      VALUES (1, 1, 1, 2, 1000, 2000, 225500, 451000);
    INSERT INTO inventory_movements(item_id, movement_time, quantity_delta, source_type, source_id)
      VALUES (1, '2026-12-29T08:00:00', -500, 'SALE', '1');
  `);

  sqlite.exec(readFileSync(new URL("../migrations/001_v15_to_v17_auth.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/002_v18_cloud_sync.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/003_cloud_manager_auth.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/004_phase5_quota_and_stock_cache.sql", import.meta.url), "utf8"));

  const makeStmt = (sql: string, params: unknown[] = []) => ({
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
  });

  const d1 = {
    prepare: (sql: string) => makeStmt(sql),
    async batch(stmts: Array<ReturnType<typeof makeStmt>>) {
      const out = [];
      sqlite.exec("BEGIN");
      try {
        for (const s of stmts) {
          if (/^\s*(SELECT|WITH|PRAGMA)/i.test(s.sql)) out.push(await s.all());
          else out.push(await s.run());
        }
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;

  return { d1, sqlite };
}

function makeCtx(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
}

test("Manager Web auth, CSRF, dashboard rounding debt, menu optimistic lock, Android QR & SPA assets", async () => {
  const { d1, sqlite } = createManagerMockD1();
  const assetsFetcher = {
    async fetch(req: Request) {
      const path = new URL(req.url).pathname;
      return new Response(`<html>SPA:${path}</html>`, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    },
  } as unknown as Fetcher;

  const env: Env = {
    DB: d1,
    ASSETS: assetsFetcher,
    STORE_NAME: "Quán Ốc 11",
    BOOTSTRAP_ADMIN_SECRET: "test-bootstrap-secret-123456",
  };

  // 1. Static asset fallback for SPA route & JSON 404 for unknown API
  const spaRes = await worker.fetch(new Request("https://oc11.test/menu"), env, makeCtx());
  assert.equal(spaRes.status, 200);
  assert.equal(await spaRes.text(), "<html>SPA:/menu</html>");

  const api404 = await worker.fetch(new Request("https://oc11.test/api/unknown"), env, makeCtx());
  assert.equal(api404.status, 404);

  // 2. Bootstrap owner account
  const bootRes = await worker.fetch(
    new Request("https://oc11.test/api/manager/auth/bootstrap", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-OC11-Bootstrap-Secret": "test-bootstrap-secret-123456",
      },
      body: JSON.stringify({
        username: "admin",
        display_name: "Chủ quán",
        password: "StrongPassword123!",
        role: "OWNER",
      }),
    }),
    env,
    makeCtx(),
  );
  assert.equal(bootRes.status, 201);

  // 3. Unauthenticated dashboard returns 401
  const unauthRes = await worker.fetch(
    new Request("https://oc11.test/api/manager/dashboard?from=2026-12-29&to=2026-12-29"),
    env,
    makeCtx(),
  );
  assert.equal(unauthRes.status, 401);

  // 4. Login returns HttpOnly; Secure; SameSite=Strict cookie
  const loginRes = await worker.fetch(
    new Request("https://oc11.test/api/manager/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "StrongPassword123!" }),
    }),
    env,
    makeCtx(),
  );
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /oc11_mgr_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Secure/);
  const cookiePair = setCookie.split(";")[0];

  // 5. Dashboard matches OC11 rules (supplier debt includes goods_rounding_amount -1000)
  const dashRes = await worker.fetch(
    new Request("https://oc11.test/api/manager/dashboard?from=2026-12-29&to=2026-12-29", {
      headers: { Cookie: cookiePair },
    }),
    env,
    makeCtx(),
  );
  assert.equal(dashRes.status, 200);
  const dash = (await dashRes.json()) as Record<string, any>;
  assert.equal(dash.sales.revenue, 250000);
  assert.equal(dash.cash.income, 250000);
  assert.equal(dash.cash.expense, 30000);
  assert.equal(dash.profit_summary.cost, 100000);
  assert.equal(dash.profit_summary.gross, 150000);
  assert.equal(dash.profit_summary.profit, 120000);
  assert.equal(dash.funds.total_balance, 10000000);
  assert.equal(dash.outstanding.supplier_debt, 480000);
  assert.equal(dash.stock.negative, 1);

  // 6. CSRF check rejects mutating request without X-OC11-Manager header
  const csrfFail = await worker.fetch(
    new Request("https://oc11.test/api/manager/menu/items/1", {
      method: "PATCH",
      headers: { Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ expected_version: 1, base_price: 85000 }),
    }),
    env,
    makeCtx(),
  );
  assert.equal(csrfFail.status, 403);

  // 7. PATCH menu item updates price + options + oplog, bumps row_version
  const patchOk = await worker.fetch(
    new Request("https://oc11.test/api/manager/menu/items/1", {
      method: "PATCH",
      headers: {
        Cookie: cookiePair,
        "Content-Type": "application/json",
        "X-OC11-Manager": "1",
      },
      body: JSON.stringify({
        expected_version: 1,
        base_price: 85000,
        options: [{ id: 1, extra_price: 15000, is_active: true }],
      }),
    }),
    env,
    makeCtx(),
  );
  assert.equal(patchOk.status, 200);
  const patched = (await patchOk.json()) as { item: { row_version: number; base_price: number; options: Array<{ extra_price: number }> }; server_seq: number };
  assert.equal(patched.item.row_version, 2);
  assert.equal(patched.item.base_price, 85000);
  assert.equal(patched.item.options[0].extra_price, 15000);
  assert.ok(patched.server_seq > 0);

  const oplogRow = sqlite
    .prepare("SELECT op_type, device_id, entity_uid FROM sync_oplog WHERE server_seq = ?")
    .get(patched.server_seq) as { op_type: string; device_id: string; entity_uid: string };
  assert.equal(oplogRow.op_type, "MANAGER_MENU_UPDATE");
  assert.equal(oplogRow.device_id, "manager-web");
  assert.equal(oplogRow.entity_uid, "legacy-menu_items-1");

  // 8. Stale expected_version returns 409 MENU_VERSION_CONFLICT
  const conflictRes = await worker.fetch(
    new Request("https://oc11.test/api/manager/menu/items/1", {
      method: "PATCH",
      headers: {
        Cookie: cookiePair,
        "Content-Type": "application/json",
        "X-OC11-Manager": "1",
      },
      body: JSON.stringify({ expected_version: 1, base_price: 90000 }),
    }),
    env,
    makeCtx(),
  );
  assert.equal(conflictRes.status, 409);
  const conflictBody = (await conflictRes.json()) as { code: string; server_item: { row_version: number } };
  assert.equal(conflictBody.code, "MENU_VERSION_CONFLICT");
  assert.equal(conflictBody.server_item.row_version, 2);

  // 9. Manager creates Android Cloud pairing QR ticket
  const qrRes = await worker.fetch(
    new Request("https://oc11.test/api/manager/sync/android/new", {
      method: "POST",
      headers: { Cookie: cookiePair, "X-OC11-Manager": "1" },
    }),
    env,
    makeCtx(),
  );
  assert.equal(qrRes.status, 200);
  const qrBody = (await qrRes.json()) as { mode: string; qr: { mode: string; ticket: string }; seconds: number };
  assert.equal(qrBody.mode, "cloud");
  assert.equal(qrBody.qr.mode, "cloud");
  assert.ok(qrBody.seconds > 60);

  // 10. Brute-force lockout after 5 wrong password attempts
  for (let i = 0; i < 5; i++) {
    const bad = await worker.fetch(
      new Request("https://oc11.test/api/manager/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
        body: JSON.stringify({ username: "admin", password: "WrongPassword!" }),
      }),
      env,
      makeCtx(),
    );
    assert.equal(bad.status, 401);
  }
  const locked = await worker.fetch(
    new Request("https://oc11.test/api/manager/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
      body: JSON.stringify({ username: "admin", password: "StrongPassword123!" }),
    }),
    env,
    makeCtx(),
  );
  assert.equal(locked.status, 429);

  // 11. Logout invalidates session
  const logoutRes = await worker.fetch(
    new Request("https://oc11.test/api/manager/auth/logout", {
      method: "POST",
      headers: { Cookie: cookiePair, "X-OC11-Manager": "1" },
    }),
    env,
    makeCtx(),
  );
  assert.equal(logoutRes.status, 200);
  const afterLogout = await worker.fetch(
    new Request("https://oc11.test/api/manager/auth/me", { headers: { Cookie: cookiePair } }),
    env,
    makeCtx(),
  );
  assert.equal(afterLogout.status, 401);
});
