import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import worker from "../src/index";
import { purchaseHash, sha256Hex, stocktakeFingerprint, transferHash } from "../src/hash";
import type { Env } from "../src/types";

/**
 * Lightweight D1Database adapter backed by Node 22 built-in SQLite (node:sqlite)
 * to exercise real SQL constraints, batch atomicity, idempotency & conflicts.
 */
function createMockD1(): { d1: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO app_meta VALUES ('database_id', 'e16879c1-9397-480b-ab27-8b100504963a');
    CREATE TABLE item_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, note TEXT, is_active INTEGER NOT NULL DEFAULT 1, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE units (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, item_group_id INTEGER NOT NULL, default_unit_id INTEGER NOT NULL, smallest_unit_id INTEGER NOT NULL, note TEXT, is_active INTEGER NOT NULL DEFAULT 1, is_stock_tracked INTEGER NOT NULL DEFAULT 1, min_stock_quantity REAL, target_stock_quantity REAL, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE item_unit_conversions (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, unit_id INTEGER NOT NULL, quantity_in_smallest_unit REAL NOT NULL, is_active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE suppliers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, phone TEXT, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE fund_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, type TEXT NOT NULL, current_balance INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE fund_transaction_categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, direction TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE fund_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, fund_account_id INTEGER NOT NULL, transaction_time TEXT NOT NULL, business_day TEXT, transaction_type TEXT NOT NULL, category_id INTEGER, direction TEXT NOT NULL, amount INTEGER NOT NULL, source_type TEXT, source_id TEXT, source_component TEXT, reference_code TEXT, group_id TEXT, counterparty_name TEXT, description TEXT, note TEXT, employee_id TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, is_void INTEGER NOT NULL DEFAULT 0, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE fund_transaction_requests (client_sync_id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, result_json TEXT NOT NULL);
    CREATE TABLE purchase_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_code TEXT NOT NULL UNIQUE, supplier_id INTEGER NOT NULL, receipt_time TEXT NOT NULL, business_day TEXT, description TEXT, goods_total INTEGER NOT NULL, goods_rounding_amount INTEGER NOT NULL DEFAULT 0, shipping_fee INTEGER NOT NULL DEFAULT 0, total_amount INTEGER NOT NULL, actual_paid_amount INTEGER, payment_status TEXT NOT NULL, payment_reference_code TEXT, replaces_receipt_id INTEGER, is_void INTEGER NOT NULL DEFAULT 0, voided_at TEXT, client_sync_id TEXT UNIQUE, client_payload_hash TEXT, batch_payment_id INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT, version INTEGER NOT NULL DEFAULT 0, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE purchase_receipt_items (id INTEGER PRIMARY KEY AUTOINCREMENT, purchase_receipt_id INTEGER NOT NULL, item_id INTEGER NOT NULL, unit_id INTEGER NOT NULL, quantity REAL NOT NULL, conversion_factor REAL NOT NULL, quantity_in_smallest_unit REAL NOT NULL, unit_price INTEGER NOT NULL, line_total INTEGER NOT NULL, note TEXT);
    CREATE TABLE stock_adjustments (id INTEGER PRIMARY KEY AUTOINCREMENT, adjustment_code TEXT NOT NULL UNIQUE, adjustment_time TEXT NOT NULL, reason TEXT, note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, client_sync_id TEXT UNIQUE, client_payload_hash TEXT, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT);
    CREATE TABLE stock_adjustment_items (id INTEGER PRIMARY KEY AUTOINCREMENT, stock_adjustment_id INTEGER NOT NULL, item_id INTEGER NOT NULL, system_quantity REAL NOT NULL, actual_quantity REAL NOT NULL, quantity_delta REAL NOT NULL, note TEXT);
    CREATE TABLE inventory_movements (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, movement_time TEXT NOT NULL, quantity_delta REAL NOT NULL, source_type TEXT NOT NULL, source_id TEXT, source_line_id TEXT, note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE sales_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, order_code TEXT NOT NULL UNIQUE, order_time TEXT NOT NULL, status TEXT NOT NULL, customer_id INTEGER, fund_account_id INTEGER, total_amount INTEGER NOT NULL, actual_received_amount INTEGER, payment_reference_code TEXT, paid_at TEXT, note TEXT, void_reason TEXT, voided_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT, order_type TEXT NOT NULL DEFAULT 'DINE_IN', table_id INTEGER, guest_count INTEGER, kitchen_sent_at TEXT, settlement_status TEXT NOT NULL DEFAULT 'DEBT' CHECK (settlement_status IN ('DEBT', 'PAID')), version INTEGER NOT NULL DEFAULT 0, received_difference INTEGER NOT NULL DEFAULT 0, business_day TEXT, stock_processed_at TEXT, sync_uid TEXT, row_version INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE sales_order_items (id INTEGER PRIMARY KEY AUTOINCREMENT, sales_order_id INTEGER NOT NULL, menu_item_id INTEGER NOT NULL, menu_item_option_id INTEGER, item_name_snapshot TEXT NOT NULL, option_name_snapshot TEXT, unit_name_snapshot TEXT NOT NULL, quantity REAL NOT NULL, unit_price INTEGER NOT NULL, line_total INTEGER NOT NULL, unit_cost_snapshot INTEGER, cost_total_snapshot INTEGER, note TEXT, print_to_kitchen INTEGER NOT NULL DEFAULT 1, stock_skipped INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE daily_reconciliations (id INTEGER PRIMARY KEY AUTOINCREMENT, business_day TEXT NOT NULL, recorded_at TEXT NOT NULL, snapshot TEXT NOT NULL, counts TEXT NOT NULL, note TEXT NOT NULL);
    CREATE TABLE daily_reopenings (id INTEGER PRIMARY KEY AUTOINCREMENT, business_day TEXT NOT NULL, reconciliation_id INTEGER NOT NULL UNIQUE, reason TEXT NOT NULL, reopened_at TEXT NOT NULL);
    CREATE TABLE closed_day_overrides (id INTEGER PRIMARY KEY AUTOINCREMENT, business_day TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT, reason TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);

    INSERT INTO item_groups(id, name) VALUES (1, 'Hải sản');
    INSERT INTO units(id, name) VALUES (1, 'kg'), (2, 'g');
    INSERT INTO items(id, name, item_group_id, default_unit_id, smallest_unit_id, is_stock_tracked, sync_uid)
      VALUES (1, 'Ốc hương', 1, 1, 2, 1, 'legacy-items-1');
    INSERT INTO item_unit_conversions(item_id, unit_id, quantity_in_smallest_unit, is_active) VALUES (1, 1, 1000, 1), (1, 2, 1, 1);
    INSERT INTO suppliers(id, name, sync_uid) VALUES (1, 'Chợ hải sản', 'legacy-suppliers-1');
    INSERT INTO fund_accounts(id, name, type, current_balance, is_active, is_default) VALUES (1, 'Tiền mặt', 'CASH', 5000000, 1, 1), (2, 'Ngân hàng', 'BANK', 10000000, 1, 1), (3, 'Đi chợ', 'CASH', 1000000, 1, 0);
  `);

  sqlite.exec(readFileSync(new URL("../migrations/001_v15_to_v17_auth.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/002_v18_cloud_sync.sql", import.meta.url), "utf8"));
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
          meta: {
            changes: Number(info.changes),
            last_row_id: Number(info.lastInsertRowid),
          },
        };
      },
    };
    return stmtObj;
  };

  const d1 = {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(stmts: Array<ReturnType<typeof makeStmt>>) {
      const out = [];
      sqlite.exec("BEGIN");
      try {
        for (const s of stmts) {
          const isSelect = /^\s*(SELECT|WITH|PRAGMA)/i.test(s.sql);
          if (isSelect) {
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

function makeCtx(): ExecutionContext {
  const tasks: Promise<unknown>[] = [];
  return {
    waitUntil(p: Promise<unknown>) {
      tasks.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
}

test("hash parity with Python purchase_hash and stocktake fingerprint", async () => {
  const purchase = {
    supplier_id: 1,
    receipt_time: "2026-12-29T10:30",
    description: "Ốc hương tươi",
    shipping_fee: 30000,
    actual_paid_amount: null,
    goods_paid_amount: null,
    goods_payable_amount: 450000,
    payment_status: "DEBT",
    payment: null,
    shipping_payment: null,
    replaces_receipt_id: null,
    items: [{ item_id: 1, unit_id: 1, quantity: 2, unit_price: 225500, note: "Loại 1" }],
  };
  const tsPurchaseHash = await purchaseHash(purchase);

  const stocktake = {
    client_sync_id: "stk-parity-001",
    reason: "Kiểm kho cuối ngày",
    note: "Cân lại",
    items: [
      { item_id: 2, expected_quantity: 500, expected_revision: 3, actual_quantity: 480.5 },
      { item_id: 1, expected_quantity: 1000, expected_revision: 7, actual_quantity: 1000 },
    ],
  };
  const tsStockHash = await stocktakeFingerprint(stocktake);

  const pyCmd = process.platform === "win32" ? "python" : "python3";
  const pyOut = execFileSync(
    pyCmd,
    [
      "-",
    ],
    {
      input: `
import hashlib, json
p = json.loads(${JSON.stringify(
        JSON.stringify({
          supplier_id: 1,
          receipt_time: "2026-12-29T10:30",
          description: "Ốc hương tươi",
          shipping_fee: 30000,
          actual_paid_amount: null,
          goods_paid_amount: null,
          goods_payable_amount: 450000,
          payment_status: "DEBT",
          payment: null,
          shipping_payment: null,
          replaces_receipt_id: null,
          items: [{ item_id: 1, unit_id: 1, quantity: 2.0, unit_price: 225500, note: "Loại 1" }],
        }),
      )})
p["items"][0]["quantity"] = float(p["items"][0]["quantity"])
ph = hashlib.sha256(json.dumps(p, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

s = {
  "reason": "Kiểm kho cuối ngày",
  "note": "Cân lại",
  "items": [
    {"item_id": 1, "expected_quantity": 1000.0, "expected_revision": 7, "actual_quantity": 1000.0},
    {"item_id": 2, "expected_quantity": 500.0, "expected_revision": 3, "actual_quantity": 480.5},
  ]
}
sh = hashlib.sha256(json.dumps(s, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()
print(ph)
print(sh)
`,
      encoding: "utf8",
    },
  )
    .trim()
    .split(/\r?\n/);

  assert.equal(tsPurchaseHash, pyOut[0]);
  assert.equal(tsStockHash, pyOut[1]);

  const trfPayload = {
    client_sync_id: "trf-parity-001",
    from_fund_account_id: 1,
    to_fund_account_id: 3,
    amount: 1000000,
    transaction_time: "2026-12-30T15:15:00",
    description: "Chuyển tiền đi chợ từ Android",
    note: "Ứng chiều",
  };
  const tsTrfHash = await transferHash(trfPayload);
  const pyTrfOut = execFileSync(
    pyCmd,
    ["-"],
    {
      input: `
import hashlib, json
t = {
  "amount": 1000000,
  "description": "Chuyển tiền đi chợ từ Android",
  "from_fund_account_id": 1,
  "note": "Ứng chiều",
  "to_fund_account_id": 3,
  "transaction_time": "2026-12-30T15:15:00",
}
print(hashlib.sha256(json.dumps(t, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest())
`,
      encoding: "utf8",
    },
  ).trim();
  assert.equal(tsTrfHash, pyTrfOut);
});

test("end-to-end: bootstrap POS, pair Android, purchase + rounding, idempotency, stocktake conflict, POS pull & late-sale conflicts", async () => {
  const { d1, sqlite } = createMockD1();
  const env: Env = {
    DB: d1,
    STORE_NAME: "Quán Ốc 11",
    BOOTSTRAP_ADMIN_SECRET: "test-bootstrap-secret-1234567890",
  };
  const ctx = makeCtx();

  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://oc11-sync-api.trungtn87.workers.dev${path}`, init), env, ctx);

  // 1. Health
  const healthRes = await call("/api/health");
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as Record<string, unknown>;
  assert.equal(health.schema_version, 20);

  // 2. Register POS node
  const posRegRes = await call("/api/admin/devices/register-pos", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-OC11-Bootstrap-Secret": env.BOOTSTRAP_ADMIN_SECRET!,
    },
    body: JSON.stringify({ name: "POS Chính", device_id: "pos-main" }),
  });
  assert.equal(posRegRes.status, 201);
  const posReg = (await posRegRes.json()) as { token: string; store_id: string };
  const posHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${posReg.token}`,
  };

  // 3. Create QR ticket -> Android pair -> POS approve
  const qrRes = await call("/api/admin/devices/new", { method: "POST", headers: posHeaders });
  assert.equal(qrRes.status, 200);
  const qrState = (await qrRes.json()) as { qr: { ticket: string; mode: string; url: string } };
  assert.equal(qrState.qr.mode, "cloud");

  const androidToken = "a".repeat(64);
  const pair1 = await call("/api/sync/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket: qrState.qr.ticket, token: androidToken, model: "Pixel 8" }),
  });
  assert.deepEqual(await pair1.json(), { approved: false });

  const statusAfterPair = (await (
    await call("/api/admin/devices/status", { method: "POST", headers: posHeaders })
  ).json()) as { pending: { id: string } };
  assert.ok(statusAfterPair.pending?.id);

  const approveRes = await call(
    `/api/admin/devices/approve?identifier=${encodeURIComponent(statusAfterPair.pending.id)}`,
    { method: "POST", headers: posHeaders },
  );
  assert.equal(approveRes.status, 200);

  const pair2 = await call("/api/sync/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket: qrState.qr.ticket, token: androidToken, model: "Pixel 8" }),
  });
  assert.deepEqual(await pair2.json(), { approved: true });

  const androidHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${androidToken}`,
    "X-OC11-Run": "0123456789abcdef",
  };

  // 4. Snapshot + ETag 304
  const snapRes = await call("/api/sync/snapshot", { headers: androidHeaders });
  assert.equal(snapRes.status, 200);
  const etag = snapRes.headers.get("etag")!;
  assert.equal(snapRes.headers.get("x-oc11-pc"), posReg.store_id);
  const snap = (await snapRes.json()) as {
    inventory: Array<{ item_id: number; stock_quantity: number; stock_revision: number }>;
  };
  const snap304 = await call("/api/sync/snapshot", {
    headers: { ...androidHeaders, "If-None-Match": etag },
  });
  assert.equal(snap304.status, 304);

  // 5. Android creates DEBT purchase receipt with rounding
  const purchasePayload = {
    client_sync_id: "mb-pr-001",
    supplier_id: 1,
    receipt_time: "2026-12-29T10:00",
    payment_status: "DEBT",
    shipping_fee: 30000,
    goods_payable_amount: 450000,
    items: [{ item_id: 1, unit_id: 1, quantity: 2, unit_price: 225500 }],
  };
  const sendPr = await call("/api/sync/purchase/send", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify(purchasePayload),
  });
  assert.equal(sendPr.status, 200);
  const prOut = (await sendPr.json()) as { received: boolean; code: string };
  assert.equal(prOut.received, true);
  assert.ok(prOut.code.startsWith("NK-MB-20261229-"));

  // Verify rounding saved properly (-1000 VND)
  const prRow = sqlite
    .prepare("SELECT goods_total, goods_rounding_amount, total_amount, actual_paid_amount FROM purchase_receipts WHERE client_sync_id = ?")
    .get("mb-pr-001") as Record<string, unknown>;
  assert.equal(prRow.goods_total, 451000);
  assert.equal(prRow.goods_rounding_amount, -1000);
  assert.equal(prRow.total_amount, 481000);
  assert.equal(prRow.actual_paid_amount, null);

  // Idempotent retry
  const retryPr = await call("/api/sync/purchase/send", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify(purchasePayload),
  });
  assert.equal(retryPr.status, 200);
  assert.equal(((await retryPr.json()) as { code: string }).code, prOut.code);

  // Reused ID with different content -> 409 SYNC_ID_REUSED
  const badRetry = await call("/api/sync/purchase/send", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({ ...purchasePayload, shipping_fee: 50000 }),
  });
  assert.equal(badRetry.status, 409);

  // 6. Android stocktake with stale revision -> 409 STOCK_CHANGED
  const staleStocktake = await call("/api/sync/stocktake/send", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-stk-stale-1",
      items: [{ item_id: 1, expected_quantity: 0, expected_revision: 0, actual_quantity: 1900 }],
    }),
  });
  assert.equal(staleStocktake.status, 409);
  const staleDetail = (await staleStocktake.json()) as { detail: { code: string } };
  assert.equal(staleDetail.detail.code, "STOCK_CHANGED");

  // Reload snapshot & send valid stocktake
  const snap2 = (await (await call("/api/sync/snapshot", { headers: androidHeaders })).json()) as typeof snap;
  const oc = snap2.inventory.find((x) => x.item_id === 1)!;
  assert.equal(oc.stock_quantity, 2000);
  const okStk = await call("/api/sync/stocktake/send", {
    method: "POST",
    headers: androidHeaders,
    body: JSON.stringify({
      client_sync_id: "mb-stk-ok-001",
      items: [
        {
          item_id: 1,
          expected_quantity: oc.stock_quantity,
          expected_revision: oc.stock_revision,
          actual_quantity: 1950,
        },
      ],
    }),
  });
  assert.equal(okStk.status, 200);
  assert.ok(((await okStk.json()) as { code: string }).code.startsWith("KK-MB-"));

  // 7. POS pulls Android events
  const pullRes = await call("/api/cloud-sync/pull?since_seq=0", { headers: posHeaders });
  assert.equal(pullRes.status, 200);
  const pulled = (await pullRes.json()) as { latest_seq: number; events: Array<{ op_type: string }> };
  assert.equal(pulled.events.length, 2);
  assert.equal(pulled.events[0].op_type, "ANDROID_PURCHASE_CREATE");
  assert.equal(pulled.events[1].op_type, "ANDROID_STOCKTAKE_CREATE");

  // 8. POS pushes late offline sale before stocktake AND on a closed day
  sqlite
    .prepare("INSERT INTO daily_reconciliations(business_day, recorded_at, snapshot, counts, note) VALUES (?, ?, '{}', '{}', '')")
    .run("2026-12-28", "2026-12-28T23:59:00");

  const pushRes = await call("/api/cloud-sync/push", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      operations: [
        {
          client_sync_id: "pos-sale-late-1",
          op_type: "SALE_ORDER_SYNC",
          entity_type: "SALES_ORDER",
          entity_uid: "uid-sale-late-1",
          expected_version: 0,
          payload: {
            order_code: "BH01-LATE-001",
            order_time: "2026-12-28T20:00:00",
            business_day: "2026-12-28",
            status: "PAID",
            total_amount: 120000,
            actual_received_amount: 120000,
            version: 1,
            items: [
              {
                menu_item_id: 1,
                item_name_snapshot: "Ốc hương rang muối",
                unit_name_snapshot: "Đĩa",
                quantity: 1,
                unit_price: 120000,
                line_total: 120000,
              },
            ],
            inventory_deltas: [{ item_id: 1, quantity_delta: -250 }],
          },
        },
      ],
    }),
  });
  assert.equal(pushRes.status, 200);
  const pushed = (await pushRes.json()) as { applied: number; results: Array<{ status: string }> };
  assert.equal(pushed.applied, 1);
  assert.equal(pushed.results[0].status, "APPLIED");

  const conflictsRes = await (await call("/api/cloud-sync/conflicts?status=OPEN", { headers: posHeaders })).json() as {
    conflicts: Array<{ conflict_type: string }>;
  };
  const types = new Set(conflictsRes.conflicts.map((c) => c.conflict_type));
  assert.ok(types.has("LATE_SALE_BEFORE_STOCKTAKE"));
  assert.ok(types.has("LATE_OP_ON_CLOSED_DAY"));

  // Check closed_day_overrides logged
  const ov = sqlite
    .prepare("SELECT reason FROM closed_day_overrides WHERE entity_id = ?")
    .get("BH01-LATE-001") as { reason: string };
  assert.equal(ov.reason, "OFFLINE_SYNC_LATE_ARRIVAL");

  // Pull from POS must NOT echo back POS's own pushed event
  const pullSelf = (await (
    await call(`/api/cloud-sync/pull?since_seq=${pulled.latest_seq}`, { headers: posHeaders })
  ).json()) as { events: unknown[] };
  assert.equal(pullSelf.events.length, 0);

  // Also test POS cannot overwrite wrong hash on duplicate client_sync_id
  const dupHash = (await (
    await call("/api/cloud-sync/push", {
      method: "POST",
      headers: posHeaders,
      body: JSON.stringify({
        operations: [
          {
            client_sync_id: "pos-sale-late-1",
            op_type: "SALE_ORDER_SYNC",
            entity_type: "SALES_ORDER",
            entity_uid: "uid-sale-late-1",
            payload: { order_code: "BH01-LATE-001", total_amount: 999999 },
          },
        ],
      }),
    })
  ).json()) as { results: Array<{ status: string; code?: string }> };
  assert.equal(dupHash.results[0].status, "CONFLICT");
  assert.equal(dupHash.results[0].code, "SYNC_ID_REUSED");

  // Verify existing tokens work and revoked Android token is rejected
  const revokeRes = await call(`/api/admin/devices/revoke?identifier=${encodeURIComponent(await sha256Hex(androidToken))}`, {
    method: "POST",
    headers: posHeaders,
  });
  assert.equal(revokeRes.status, 200);
  const afterRevoke = await call("/api/sync/snapshot", { headers: androidHeaders });
  assert.equal(afterRevoke.status, 401);
});

test("POS push mutates D1 tables for purchase, stocktake, fund_tx and sale_void; Android transfer sync works", async () => {
  const { d1, sqlite } = createMockD1();
  const env: Env = {
    DB: d1,
    STORE_NAME: "Quán Ốc 11",
    BOOTSTRAP_ADMIN_SECRET: "test-bootstrap-secret-1234567890",
  };
  const ctx = makeCtx();
  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://oc11-sync-api.trungtn87.workers.dev${path}`, init), env, ctx);

  const posReg = (await (
    await call("/api/admin/devices/register-pos", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OC11-Bootstrap-Secret": env.BOOTSTRAP_ADMIN_SECRET! },
      body: JSON.stringify({ name: "POS Chính", device_id: "pos-main" }),
    })
  ).json()) as { token: string };
  const posHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${posReg.token}` };

  // 1. Push PURCHASE_RECEIPT_SYNC, STOCKTAKE_SYNC, FUND_TX_SYNC (TRANSFER), and SALE_ORDER_SYNC (with SALE_VOID)
  const pushRes = await call("/api/cloud-sync/push", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      operations: [
        {
          client_sync_id: "op-pr-pos-1",
          op_type: "PURCHASE_RECEIPT_SYNC",
          entity_type: "PURCHASE_RECEIPT",
          entity_uid: "pr-pos-uid-1",
          payload: {
            action: "CREATE",
            receipt: {
              receipt_code: "NK000200",
              supplier_id: 1,
              receipt_time: "2026-12-30T14:00:00",
              business_day: "2026-12-30",
              goods_total: 200000,
              goods_rounding_amount: 0,
              shipping_fee: 0,
              total_amount: 200000,
              actual_paid_amount: null,
              payment_status: "DEBT",
              version: 0,
              is_void: 0,
            },
            items: [
              { item_id: 1, unit_id: 1, quantity: 1, conversion_factor: 1000, quantity_in_smallest_unit: 1000, unit_price: 200000, line_total: 200000 },
            ],
            movements: [
              { item_id: 1, movement_time: "2026-12-30T14:00:00", quantity_delta: 1000, source_type: "PURCHASE_RECEIPT", note: "Nhập hàng NK000200" },
            ],
          },
        },
        {
          client_sync_id: "op-stk-pos-1",
          op_type: "STOCKTAKE_SYNC",
          entity_type: "STOCKTAKE",
          entity_uid: "stk-pos-uid-1",
          payload: {
            adjustment: {
              adjustment_code: "DC-20261230-001",
              adjustment_time: "2026-12-30T14:10:00",
              reason: "Đối chiếu tồn",
              note: null,
            },
            items: [{ item_id: 1, system_quantity: 1000, actual_quantity: 950, quantity_delta: -50, note: null }],
          },
        },
        {
          client_sync_id: "op-ft-out-1",
          op_type: "FUND_TX_SYNC",
          entity_type: "FUND_TRANSACTION",
          entity_uid: "ft-out-uid-1",
          payload: {
            action: "CREATE",
            transaction: {
              fund_account_id: 1,
              transaction_time: "2026-12-30T14:20:00",
              business_day: "2026-12-30",
              transaction_type: "TRANSFER",
              direction: "OUT",
              amount: 1000000,
              reference_code: "PC-20261230-001",
              group_id: "TRF-1",
              description: "Chuyển tiền đi chợ từ POS",
              is_void: 0,
              sync_uid: "ft-out-uid-1",
            },
          },
        },
        {
          client_sync_id: "op-ft-in-1",
          op_type: "FUND_TX_SYNC",
          entity_type: "FUND_TRANSACTION",
          entity_uid: "ft-in-uid-1",
          payload: {
            action: "CREATE",
            transaction: {
              fund_account_id: 3,
              transaction_time: "2026-12-30T14:20:00",
              business_day: "2026-12-30",
              transaction_type: "TRANSFER",
              direction: "IN",
              amount: 1000000,
              reference_code: "PT-20261230-001",
              group_id: "TRF-1",
              description: "Chuyển tiền đi chợ từ POS",
              is_void: 0,
              sync_uid: "ft-in-uid-1",
            },
          },
        },
        {
          client_sync_id: "op-sale-void-1",
          op_type: "SALE_ORDER_SYNC",
          entity_type: "SALES_ORDER",
          entity_uid: "sale-uid-1",
          payload: {
            order_code: "BH000300",
            order_time: "2026-12-30T14:30:00",
            business_day: "2026-12-30",
            status: "PAID",
            total_amount: 100000,
            actual_received_amount: 100000,
            settlement_status: "PAID",
            version: 2,
            items: [],
            inventory_deltas: [
              { item_id: 1, quantity_delta: -200, source_type: "SALE" },
              { item_id: 1, quantity_delta: 200, source_type: "SALE_VOID" },
              { item_id: 1, quantity_delta: -150, source_type: "SALE" },
            ],
            fund_transactions: [
              {
                fund_account_id: 1,
                transaction_time: "2026-12-30T14:30:00",
                business_day: "2026-12-30",
                transaction_type: "NORMAL",
                direction: "IN",
                amount: 100000,
                reference_code: "PT-20261230-002",
                description: "Bán hàng BH000300",
                is_void: 0,
                sync_uid: "sale-ft-uid-1",
              },
            ],
          },
        },
      ],
    }),
  });
  assert.equal(pushRes.status, 200);
  const pushJson = (await pushRes.json()) as { applied: number };
  assert.equal(pushJson.applied, 5);

  const qty = (sqlite.prepare("SELECT SUM(quantity_delta) AS q FROM inventory_movements WHERE item_id = 1").get() as { q: number }).q;
  assert.equal(qty, 800); // +1000 (purchase) -50 (adjust) -200 +200 -150 (sale)
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS c FROM stock_adjustments").get() as { c: number }).c, 1);
  assert.equal((sqlite.prepare("SELECT current_balance AS b FROM fund_accounts WHERE id = 1").get() as { b: number }).b, 4100000); // 5M - 1M + 100k
  assert.equal((sqlite.prepare("SELECT current_balance AS b FROM fund_accounts WHERE id = 3").get() as { b: number }).b, 2000000); // 1M + 1M

  // 2. Pair Android -> snapshot exposes current_balance -> transfer/check & transfer/send
  const qr = (await (await call("/api/admin/devices/new", { method: "POST", headers: posHeaders })).json()) as { qr: { ticket: string } };
  const androidToken = "b".repeat(64);
  await call("/api/sync/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket: qr.qr.ticket, token: androidToken, model: "Redmi" }),
  });
  const st = (await (await call("/api/admin/devices/status", { method: "POST", headers: posHeaders })).json()) as { pending: { id: string } };
  await call(`/api/admin/devices/approve?identifier=${encodeURIComponent(st.pending.id)}`, { method: "POST", headers: posHeaders });

  const androidHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${androidToken}`,
    "X-OC11-Run": "fedcba9876543210",
  };

  const snap = (await (await call("/api/sync/snapshot", { headers: androidHeaders })).json()) as {
    fund_accounts: Array<{ id: number; current_balance: number }>;
  };
  assert.equal(snap.fund_accounts.find((f) => f.id === 1)?.current_balance, 4100000);
  assert.equal(snap.fund_accounts.find((f) => f.id === 3)?.current_balance, 2000000);

  const trfPayload = {
    client_sync_id: "and-trf-0001",
    from_fund_account_id: 1,
    to_fund_account_id: 3,
    amount: 500000,
    transaction_time: "2026-12-30T15:00:00",
    note: "Ứng thêm",
  };
  const chk = (await (await call("/api/sync/transfer/check", { method: "POST", headers: androidHeaders, body: JSON.stringify(trfPayload) })).json()) as { received: boolean };
  assert.equal(chk.received, false);

  const sent = await call("/api/sync/transfer/send", { method: "POST", headers: androidHeaders, body: JSON.stringify(trfPayload) });
  assert.equal(sent.status, 200);
  const sentBody = (await sent.json()) as { received: boolean; code: string };
  assert.equal(sentBody.received, true);
  assert.ok(sentBody.code.includes("PC-") && sentBody.code.includes("PT-"));

  // Replay is idempotent; changed payload returns 409; insufficient balance returns 409
  const replay = (await (await call("/api/sync/transfer/send", { method: "POST", headers: androidHeaders, body: JSON.stringify(trfPayload) })).json()) as { code: string };
  assert.equal(replay.code, sentBody.code);
  assert.equal((await call("/api/sync/transfer/send", { method: "POST", headers: androidHeaders, body: JSON.stringify({ ...trfPayload, amount: 900000 }) })).status, 409);
  assert.equal((await call("/api/sync/transfer/send", { method: "POST", headers: androidHeaders, body: JSON.stringify({ ...trfPayload, client_sync_id: "and-trf-over", amount: 99000000 }) })).status, 409);

  assert.equal((sqlite.prepare("SELECT current_balance AS b FROM fund_accounts WHERE id = 1").get() as { b: number }).b, 3600000);
  assert.equal((sqlite.prepare("SELECT current_balance AS b FROM fund_accounts WHERE id = 3").get() as { b: number }).b, 2500000);

  const pull = (await (await call("/api/cloud-sync/pull?since_seq=0", { headers: posHeaders })).json()) as { events: Array<{ op_type: string }> };
  assert.ok(pull.events.some((e) => e.op_type === "ANDROID_TRANSFER_CREATE"));
});

test("SALE_ORDER_SYNC batches inventory_movements under D1 100-bind limit and supports (name, amount) item surcharges", async () => {
  const { d1, sqlite } = createMockD1();
  sqlite.exec(
    "CREATE TABLE sales_order_item_surcharges (id INTEGER PRIMARY KEY AUTOINCREMENT, sales_order_item_id INTEGER NOT NULL, name TEXT NOT NULL, amount INTEGER NOT NULL);",
  );
  // Track max bind params per prepared statement
  let maxBindCount = 0;
  let inventoryInsertStmts = 0;
  const origPrepare = d1.prepare.bind(d1);
  const trackedD1 = {
    ...d1,
    prepare(sql: string) {
      const wrap = (stmt: ReturnType<typeof origPrepare>) => ({
        ...stmt,
        bind(...params: unknown[]) {
          if (params.length > maxBindCount) maxBindCount = params.length;
          if (/INSERT\s+INTO\s+inventory_movements/i.test(sql)) inventoryInsertStmts += 1;
          return wrap(stmt.bind(...params));
        },
      });
      return wrap(origPrepare(sql));
    },
  } as unknown as D1Database;

  const env: Env = {
    DB: trackedD1,
    STORE_NAME: "Quán Ốc 11",
    BOOTSTRAP_ADMIN_SECRET: "test-bootstrap-secret-1234567890",
  };
  const ctx = makeCtx();
  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://oc11-sync-api.trungtn87.workers.dev${path}`, init), env, ctx);

  const posReg = (await (
    await call("/api/admin/devices/register-pos", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OC11-Bootstrap-Secret": env.BOOTSTRAP_ADMIN_SECRET! },
      body: JSON.stringify({ name: "POS Chính", device_id: "pos-main" }),
    })
  ).json()) as { token: string };
  const posHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${posReg.token}` };

  const deltas = Array.from({ length: 35 }, (_, idx) => ({
    item_id: 1,
    movement_time: "2026-12-30T21:00:00",
    quantity_delta: idx % 2 === 0 ? -10 : 10,
    source_type: idx % 2 === 0 ? "SALE" : "SALE_VOID",
    source_line_id: `line-${idx}`,
    note: `Move #${idx}`,
  }));

  const pushRes = await call("/api/cloud-sync/push", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      operations: [
        {
          client_sync_id: "op-sale-batch-moves-1",
          op_type: "SALE_ORDER_SYNC",
          entity_type: "SALES_ORDER",
          entity_uid: "sale-uid-batch-1",
          payload: {
            order_code: "BH000240",
            order_time: "2026-12-30T21:00:00",
            business_day: "2026-12-30",
            status: "PAID",
            total_amount: 360000,
            actual_received_amount: 360000,
            settlement_status: "PAID",
            version: 1,
            items: [
              {
                menu_item_id: 1,
                item_name_snapshot: "Ốc hương",
                option_name_snapshot: "Trứng muối",
                unit_name_snapshot: "Đĩa",
                quantity: 2,
                unit_price: 150000,
                line_total: 360000,
              },
            ],
            surcharges: [{ item_line_index: 0, name: "Thêm sốt", amount: 60000 }],
            inventory_deltas: deltas,
            fund_transactions: [],
          },
        },
      ],
    }),
  });
  assert.equal(pushRes.status, 200);
  const pushJson = (await pushRes.json()) as { applied: number };
  assert.equal(pushJson.applied, 1);

  assert.equal(inventoryInsertStmts, 3); // ceil(35 / 15) = 3 batched statements
  assert.ok(maxBindCount <= 100, `Expected <= 100 bind params, got ${maxBindCount}`);

  const orderRow = sqlite.prepare("SELECT id FROM sales_orders WHERE order_code = 'BH000240'").get() as { id: number };
  const moves = sqlite
    .prepare("SELECT COUNT(*) AS c, SUM(quantity_delta) AS s FROM inventory_movements WHERE source_id = ?")
    .get(String(orderRow.id)) as { c: number; s: number };
  assert.equal(moves.c, 35);
  assert.equal(moves.s, -10);

  const surcharges = (
    sqlite
      .prepare("SELECT name, amount FROM sales_order_item_surcharges")
      .all() as Array<{ name: string; amount: number }>
  ).map((r) => ({ name: r.name, amount: r.amount }));
  assert.deepEqual(surcharges, [{ name: "Thêm sốt", amount: 60000 }]);
});

test("SALE_ORDER_SYNC persists discount_amount and discount_reason when columns exist", async () => {
  const { d1, sqlite } = createMockD1();
  sqlite.exec("ALTER TABLE sales_orders ADD COLUMN discount_amount INTEGER NOT NULL DEFAULT 0;");
  sqlite.exec("ALTER TABLE sales_orders ADD COLUMN discount_reason TEXT;");
  const env: Env = {
    DB: d1,
    STORE_NAME: "Quán Ốc 11",
    BOOTSTRAP_ADMIN_SECRET: "test-bootstrap-secret-1234567890",
  };
  const ctx = makeCtx();
  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://oc11-sync-api.trungtn87.workers.dev${path}`, init), env, ctx);

  const posReg = (await (
    await call("/api/admin/devices/register-pos", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OC11-Bootstrap-Secret": env.BOOTSTRAP_ADMIN_SECRET! },
      body: JSON.stringify({ name: "POS Chính", device_id: "pos-main" }),
    })
  ).json()) as { token: string };
  const posHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${posReg.token}` };

  const pushRes = await call("/api/cloud-sync/push", {
    method: "POST",
    headers: posHeaders,
    body: JSON.stringify({
      operations: [
        {
          client_sync_id: "op-sale-discount-1",
          op_type: "SALE_ORDER_SYNC",
          entity_type: "SALES_ORDER",
          entity_uid: "sale-uid-discount-1",
          payload: {
            order_code: "BH000244",
            order_time: "2026-12-30T22:00:00",
            business_day: "2026-12-30",
            status: "PAID",
            total_amount: 146000,
            discount_amount: 4000,
            discount_reason: "Làm tròn",
            actual_received_amount: 146000,
            settlement_status: "PAID",
            version: 1,
            items: [],
            inventory_deltas: [],
            fund_transactions: [],
          },
        },
      ],
    }),
  });
  assert.equal(pushRes.status, 200);
  const row = sqlite
    .prepare("SELECT total_amount, discount_amount, discount_reason FROM sales_orders WHERE order_code = 'BH000244'")
    .get() as { total_amount: number; discount_amount: number; discount_reason: string };
  assert.deepEqual(
    { total_amount: row.total_amount, discount_amount: row.discount_amount, discount_reason: row.discount_reason },
    { total_amount: 146000, discount_amount: 4000, discount_reason: "Làm tròn" },
  );
});
