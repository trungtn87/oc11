import { purchaseHash, randomHex, sha256Hex, stocktakeFingerprint, transferHash } from "./hash";
import { getStoreId, jsonResponse, readJsonBody } from "./http";
import { refreshStockCacheForItems } from "./stock_cache";
import { businessDayFromTimestamp, dayKeyYmd, normalizeVietnamTime, unixSeconds, vietnamNow } from "./time";
import {
  ApiError,
  type Env,
  type MarketTransferInput,
  type PurchaseReceiptInput,
  type StocktakeBatchInput,
  type SyncDevice,
} from "./types";

const MAX_MONEY = Number.MAX_SAFE_INTEGER;

function cleanText(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  const trimmed = String(v).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function roundHalfUp(value: number): number {
  return Math.floor(value + 0.5);
}

async function nextCodeWithPrefix(
  db: D1Database,
  table: "purchase_receipts" | "stock_adjustments",
  column: "receipt_code" | "adjustment_code",
  prefix: string,
): Promise<string> {
  const row = await db
    .prepare(
      `SELECT COALESCE(MAX(CAST(substr(${column}, ?) AS INTEGER)), 0) + 1 AS next_num
       FROM ${table}
       WHERE ${column} LIKE ?`,
    )
    .bind(prefix.length + 1, `${prefix}%`)
    .first<{ next_num: number }>();
  return `${prefix}${String(row?.next_num ?? 1).padStart(3, "0")}`;
}

async function nextFundReferenceCodeByDirection(
  db: D1Database,
  direction: "IN" | "OUT",
  timestamp: string,
): Promise<string> {
  const dayKey = dayKeyYmd(timestamp);
  const prefix = `${direction === "IN" ? "PT" : "PC"}-${dayKey}-`;
  const row = await db
    .prepare(
      `SELECT COALESCE(MAX(CAST(substr(reference_code, ?) AS INTEGER)), 0) + 1 AS next_num
       FROM fund_transactions
       WHERE direction = ? AND reference_code LIKE ?`,
    )
    .bind(prefix.length + 1, direction, `${prefix}%`)
    .first<{ next_num: number }>();
  return `${prefix}${String(row?.next_num ?? 1).padStart(3, "0")}`;
}

async function nextFundReferenceCode(db: D1Database, timestamp: string): Promise<string> {
  return nextFundReferenceCodeByDirection(db, "OUT", timestamp);
}

export async function handleAndroidPair(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody<{ ticket?: string; token?: string; model?: string }>(request, 16_384);
  const ticket = cleanText(body.ticket);
  const token = cleanText(body.token);
  const model = cleanText(body.model)?.slice(0, 64);

  if (!ticket || !token || !/^[0-9a-f]{64}$/.test(token) || !model) {
    throw new ApiError(422, "Thông tin ghép thiết bị không hợp lệ.");
  }

  const tokenHash = await sha256Hex(token);
  const existingDevice = await env.DB.prepare(
    "SELECT device_id, status FROM sync_devices WHERE token_hash = ?",
  )
    .bind(tokenHash)
    .first<{ device_id: string; status: string }>();

  if (existingDevice && existingDevice.status === "ACTIVE") {
    await env.DB.prepare("UPDATE sync_pair_tickets SET approved = 1 WHERE ticket = ?")
      .bind(ticket)
      .run();
    return jsonResponse({ approved: true });
  }

  const now = unixSeconds();
  const row = await env.DB.prepare(
    "SELECT ticket, pending_token_hash, approved, expires_at FROM sync_pair_tickets WHERE ticket = ?",
  )
    .bind(ticket)
    .first<{
      ticket: string;
      pending_token_hash: string | null;
      approved: number;
      expires_at: number;
    }>();

  if (!row || row.expires_at <= now) {
    throw new ApiError(410, "Mã ghép đã hết hạn.");
  }

  if (row.approved === 1 && row.pending_token_hash === tokenHash) {
    return jsonResponse({ approved: true });
  }

  if (!row.pending_token_hash) {
    const deviceId = `and-${tokenHash.slice(0, 12)}`;
    await env.DB.prepare(
      `UPDATE sync_pair_tickets
       SET pending_device_id = ?, pending_model = ?, pending_token_hash = ?
       WHERE ticket = ? AND pending_token_hash IS NULL`,
    )
      .bind(deviceId, model, tokenHash, ticket)
      .run();
    return jsonResponse({ approved: false });
  }

  if (row.pending_token_hash !== tokenHash) {
    throw new ApiError(403, "Hãy quét mã QR mới trên màn hình quản lý.");
  }
  return jsonResponse({ approved: false });
}

function validatePurchasePayload(raw: Record<string, unknown>): PurchaseReceiptInput {
  const clientSyncId = cleanText(raw.client_sync_id as string | null);
  if (!clientSyncId || clientSyncId.length > 80) {
    throw new ApiError(422, "Thiếu mã đồng bộ hợp lệ.");
  }
  const supplierId = Number(raw.supplier_id);
  if (!Number.isInteger(supplierId) || supplierId <= 0) {
    throw new ApiError(422, "Nhà cung cấp không hợp lệ.");
  }
  const receiptTimeRaw = String(raw.receipt_time ?? "");
  const normalizedTime = normalizeVietnamTime(receiptTimeRaw);
  if (!normalizedTime) {
    throw new ApiError(422, "Ngày nhập không hợp lệ.");
  }
  const paymentStatus = String(raw.payment_status ?? "").trim().toUpperCase();
  if (paymentStatus !== "PAID" && paymentStatus !== "DEBT") {
    throw new ApiError(422, "Trạng thái thanh toán không hợp lệ.");
  }
  const itemsRaw = raw.items;
  if (!Array.isArray(itemsRaw) || itemsRaw.length === 0) {
    throw new ApiError(422, "Phiếu nhập phải có ít nhất 1 mặt hàng.");
  }
  const items = itemsRaw.map((entry) => {
    const row = entry as Record<string, unknown>;
    const itemId = Number(row.item_id);
    const unitId = Number(row.unit_id);
    const quantity = Number(row.quantity);
    const unitPrice = Number(row.unit_price);
    if (
      !Number.isInteger(itemId) ||
      itemId <= 0 ||
      !Number.isInteger(unitId) ||
      unitId <= 0 ||
      !Number.isFinite(quantity) ||
      quantity <= 0 ||
      !Number.isInteger(unitPrice) ||
      unitPrice < 0 ||
      unitPrice > MAX_MONEY
    ) {
      throw new ApiError(422, "Nội dung dòng hàng không hợp lệ.");
    }
    return {
      item_id: itemId,
      unit_id: unitId,
      quantity,
      unit_price: unitPrice,
      note: (row.note as string | null | undefined) ?? null,
    };
  });

  const parseMoneyOpt = (v: unknown): number | null => {
    if (v === null || v === undefined) return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > MAX_MONEY) {
      throw new ApiError(422, "Số tiền không hợp lệ.");
    }
    return n;
  };
  const parsePayment = (v: unknown) => {
    if (v === null || v === undefined) return null;
    const o = v as Record<string, unknown>;
    const accountType = String(o.account_type ?? "").trim().toUpperCase();
    const fundAccountId = Number(o.fund_account_id);
    if ((accountType !== "CASH" && accountType !== "BANK") || !Number.isInteger(fundAccountId) || fundAccountId <= 0) {
      throw new ApiError(422, "Quỹ/tài khoản thanh toán không hợp lệ.");
    }
    return { account_type: accountType, fund_account_id: fundAccountId };
  };

  return {
    allow_closed_day: Boolean(raw.allow_closed_day),
    closed_day_reason: (raw.closed_day_reason as string | null | undefined) ?? null,
    client_sync_id: clientSyncId,
    supplier_id: supplierId,
    receipt_time: normalizedTime,
    description: (raw.description as string | null | undefined) ?? null,
    shipping_fee: parseMoneyOpt(raw.shipping_fee) ?? 0,
    actual_paid_amount: parseMoneyOpt(raw.actual_paid_amount),
    goods_paid_amount: parseMoneyOpt(raw.goods_paid_amount),
    goods_payable_amount: parseMoneyOpt(raw.goods_payable_amount),
    payment_status: paymentStatus,
    payment: parsePayment(raw.payment),
    shipping_payment: parsePayment(raw.shipping_payment),
    replaces_receipt_id: raw.replaces_receipt_id ? Number(raw.replaces_receipt_id) : null,
    items,
  };
}

export async function handleAndroidPurchase(
  operation: "check" | "send",
  request: Request,
  env: Env,
  device: SyncDevice,
): Promise<{ response: Response; receivedCount: number }> {
  const storeId = await getStoreId(env.DB);
  const raw = await readJsonBody<Record<string, unknown>>(request);
  const doc = validatePurchasePayload(raw);
  const syncId = doc.client_sync_id!;
  const digest = await purchaseHash(doc);

  const existing = await env.DB.prepare(
    "SELECT id, receipt_code, client_payload_hash FROM purchase_receipts WHERE client_sync_id = ? LIMIT 1",
  )
    .bind(syncId)
    .first<{ id: number; receipt_code: string; client_payload_hash: string | null }>();

  if (existing) {
    if (existing.client_payload_hash !== digest) {
      throw new ApiError(409, {
        code: "SYNC_ID_REUSED",
        server_code: existing.receipt_code,
        message: `Đối chiếu ${existing.receipt_code} trên hệ thống. Phiếu khác nội dung hoặc thiếu dấu kiểm tra.`,
      });
    }
    return {
      response: jsonResponse(
        { received: true, client_sync_id: syncId, code: existing.receipt_code },
        200,
        { "X-OC11-PC": storeId },
      ),
      receivedCount: 1,
    };
  }

  if (operation === "check") {
    return {
      response: jsonResponse({ received: false, client_sync_id: syncId }, 200, {
        "X-OC11-PC": storeId,
      }),
      receivedCount: 0,
    };
  }

  if (doc.payment_status === "DEBT" && (doc.payment || doc.shipping_payment)) {
    throw new ApiError(422, "Phiếu trả nợ chưa được chọn quỹ/tài khoản thanh toán.");
  }

  const supplier = await env.DB.prepare("SELECT id, name FROM suppliers WHERE id = ?")
    .bind(doc.supplier_id)
    .first<{ id: number; name: string }>();
  if (!supplier) {
    throw new ApiError(404, "Không tìm thấy nhà cung cấp.");
  }

  // Validate items and unit conversions
  const preparedLines: Array<{
    itemId: number;
    unitId: number;
    quantity: number;
    factor: number;
    qtyInSmallest: number;
    unitPrice: number;
    lineTotal: number;
    note: string | null;
  }> = [];
  let goodsTotal = 0;

  for (const line of doc.items) {
    const conv = await env.DB.prepare(
      `SELECT i.id, i.name, i.is_active, c.quantity_in_smallest_unit, c.is_active AS conversion_active, u.name AS unit_name
       FROM items i
       LEFT JOIN item_unit_conversions c ON c.item_id = i.id AND c.unit_id = ?
       LEFT JOIN units u ON u.id = c.unit_id
       WHERE i.id = ?`,
    )
      .bind(line.unit_id, line.item_id)
      .first<{
        id: number;
        name: string;
        is_active: number;
        quantity_in_smallest_unit: number | null;
        conversion_active: number | null;
        unit_name: string | null;
      }>();
    if (!conv) throw new ApiError(404, `Không tìm thấy hàng hóa #${line.item_id}.`);
    if (conv.quantity_in_smallest_unit === null) {
      throw new ApiError(422, `Đơn vị nhập chưa có quy đổi cho ${conv.name}.`);
    }
    if (!conv.is_active) throw new ApiError(409, `Hàng hóa ${conv.name} đang ngừng sử dụng.`);
    if (!conv.conversion_active) {
      throw new ApiError(409, `Đơn vị ${conv.unit_name ?? ""} đang ngừng sử dụng cho ${conv.name}.`);
    }
    const lineTotal = roundHalfUp(line.quantity * line.unit_price);
    const qtyInSmallest = line.quantity * Number(conv.quantity_in_smallest_unit);
    if (!Number.isFinite(lineTotal) || lineTotal > MAX_MONEY || !Number.isFinite(qtyInSmallest)) {
      throw new ApiError(422, "Số lượng hoặc thành tiền vượt giới hạn.");
    }
    goodsTotal += lineTotal;
    preparedLines.push({
      itemId: line.item_id,
      unitId: line.unit_id,
      quantity: line.quantity,
      factor: Number(conv.quantity_in_smallest_unit),
      qtyInSmallest,
      unitPrice: line.unit_price,
      lineTotal,
      note: cleanText(line.note),
    });
  }

  const shippingFee = doc.shipping_fee ?? 0;
  const totalAmount = goodsTotal + shippingFee;

  let goodsRoundingAmount = 0;
  if (doc.payment_status === "DEBT") {
    if (doc.goods_payable_amount !== null && doc.goods_payable_amount !== undefined) {
      if (goodsTotal > 0 && doc.goods_payable_amount <= 0) {
        throw new ApiError(422, "Tiền thực trả cho hàng phải lớn hơn 0.");
      }
      goodsRoundingAmount = doc.goods_payable_amount - goodsTotal;
    }
  } else if (doc.goods_payable_amount !== null && doc.goods_payable_amount !== undefined) {
    throw new ApiError(422, "Phiếu đã thanh toán dùng tiền thực trả cho hàng.");
  }

  let actualPaidAmount: number | null = null;
  if (doc.payment_status === "PAID") {
    if (doc.actual_paid_amount != null && doc.goods_paid_amount != null) {
      throw new ApiError(422, "Chỉ nhập một trong tiền thực trả tổng hoặc tiền thực trả hàng.");
    }
    actualPaidAmount =
      doc.goods_paid_amount != null
        ? doc.goods_paid_amount + shippingFee
        : doc.actual_paid_amount != null
          ? doc.actual_paid_amount
          : totalAmount;
    if (actualPaidAmount < shippingFee) {
      throw new ApiError(422, "Tiền thực trả không thể nhỏ hơn phí vận chuyển.");
    }
    if (totalAmount > 0 && actualPaidAmount <= 0) {
      throw new ApiError(422, "Tiền thực trả phải lớn hơn 0 với phiếu đã thanh toán.");
    }
  } else if (doc.actual_paid_amount != null || doc.goods_paid_amount != null) {
    throw new ApiError(422, "Phiếu chưa thanh toán không có tiền thực trả.");
  }

  // Validate payment accounts before batch write
  const paymentParts: Array<{
    component: "GOODS" | "SHIPPING" | null;
    accountId: number;
    accountType: string;
    amount: number;
  }> = [];
  if (actualPaidAmount && actualPaidAmount > 0) {
    if (!doc.payment) {
      throw new ApiError(422, "Phiếu đã thanh toán cần chọn quỹ/tài khoản tiền hàng.");
    }
    if (shippingFee > 0 && doc.shipping_payment) {
      const goodsPaid = actualPaidAmount - shippingFee;
      if (goodsTotal > 0 && goodsPaid <= 0) {
        throw new ApiError(422, "Tiền thực trả cho phần tiền hàng phải lớn hơn 0.");
      }
      if (goodsPaid > 0) {
        paymentParts.push({
          component: "GOODS",
          accountId: doc.payment.fund_account_id,
          accountType: doc.payment.account_type,
          amount: goodsPaid,
        });
      }
      paymentParts.push({
        component: "SHIPPING",
        accountId: doc.shipping_payment.fund_account_id,
        accountType: doc.shipping_payment.account_type,
        amount: shippingFee,
      });
    } else {
      paymentParts.push({
        component: shippingFee > 0 ? null : "GOODS",
        accountId: doc.payment.fund_account_id,
        accountType: doc.payment.account_type,
        amount: actualPaidAmount,
      });
    }

    for (const part of paymentParts) {
      const acc = await env.DB.prepare(
        "SELECT id, type, current_balance, is_active FROM fund_accounts WHERE id = ?",
      )
        .bind(part.accountId)
        .first<{ id: number; type: string; current_balance: number; is_active: number }>();
      if (!acc) throw new ApiError(404, "Không tìm thấy quỹ/tài khoản.");
      if (acc.type !== part.accountType) throw new ApiError(422, "Quỹ/tài khoản không đúng loại tiền.");
      if (!acc.is_active) throw new ApiError(409, "Quỹ/tài khoản đang ngừng sử dụng.");
    }
  }

  const receiptDay = businessDayFromTimestamp(doc.receipt_time);
  const receiptCode = await nextCodeWithPrefix(
    env.DB,
    "purchase_receipts",
    "receipt_code",
    `NK-MB-${dayKeyYmd(doc.receipt_time)}-`,
  );

  let categoryId: number | null = null;
  let paymentRefCode: string | null = null;
  if (paymentParts.length > 0) {
    const cat = await env.DB.prepare(
      "SELECT id FROM fund_transaction_categories WHERE name = ? COLLATE NOCASE AND direction = 'OUT'",
    )
      .bind("Thanh toán nhà cung cấp")
      .first<{ id: number }>();
    categoryId = cat?.id ?? null;
    if (!categoryId) {
      const created = await env.DB.prepare(
        "INSERT INTO fund_transaction_categories (name, direction, is_active, sort_order) VALUES (?, 'OUT', 1, 0)",
      )
        .bind("Thanh toán nhà cung cấp")
        .run();
      categoryId = Number(created.meta.last_row_id);
    }
    paymentRefCode = await nextFundReferenceCode(env.DB, doc.receipt_time);
  }

  // Insert header + lines + movements + fund transactions + oplog atomically using D1 batch
  const stmts: D1PreparedStatement[] = [];
  stmts.push(
    env.DB.prepare(
      `INSERT INTO purchase_receipts (
        receipt_code, client_sync_id, client_payload_hash, supplier_id, receipt_time,
        business_day, description, goods_total, goods_rounding_amount, shipping_fee,
        total_amount, actual_paid_amount, payment_status, payment_reference_code,
        replaces_receipt_id, sync_uid, row_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    ).bind(
      receiptCode,
      syncId,
      digest,
      doc.supplier_id,
      doc.receipt_time,
      receiptDay,
      cleanText(doc.description),
      goodsTotal,
      goodsRoundingAmount,
      shippingFee,
      totalAmount,
      actualPaidAmount,
      doc.payment_status,
      paymentRefCode,
      doc.replaces_receipt_id ?? null,
      syncId,
    ),
  );

  for (const line of preparedLines) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO purchase_receipt_items (
          purchase_receipt_id, item_id, unit_id, quantity, conversion_factor,
          quantity_in_smallest_unit, unit_price, line_total, note
        ) VALUES (
          (SELECT id FROM purchase_receipts WHERE client_sync_id = ?),
          ?, ?, ?, ?, ?, ?, ?, ?
        )`,
      ).bind(
        syncId,
        line.itemId,
        line.unitId,
        line.quantity,
        line.factor,
        line.qtyInSmallest,
        line.unitPrice,
        line.lineTotal,
        line.note,
      ),
    );
    stmts.push(
      env.DB.prepare(
        `INSERT INTO inventory_movements (
          item_id, movement_time, quantity_delta, source_type, source_id, source_line_id, note, created_at
        ) VALUES (
          ?, ?, ?, 'PURCHASE_RECEIPT',
          CAST((SELECT id FROM purchase_receipts WHERE client_sync_id = ?) AS TEXT),
          CAST(last_insert_rowid() AS TEXT),
          ?, CURRENT_TIMESTAMP
        )`,
      ).bind(line.itemId, doc.receipt_time, line.qtyInSmallest, syncId, `Nhập hàng ${receiptCode}`),
    );
  }

  let refSeq = 0;
  for (const part of paymentParts) {
    const baseRef = paymentRefCode!;
    let ref = baseRef;
    if (refSeq > 0) {
      const m = baseRef.match(/^(PC-\d{8}-)(\d+)$/);
      ref = m ? `${m[1]}${String(Number(m[2]) + refSeq).padStart(3, "0")}` : `${baseRef}-${refSeq}`;
    }
    refSeq++;
    const desc =
      part.component === "GOODS"
        ? `Tiền hàng phiếu nhập ${receiptCode} - ${supplier.name}`
        : part.component === "SHIPPING"
          ? `Phí vận chuyển phiếu nhập ${receiptCode} - ${supplier.name}`
          : `Thanh toán phiếu nhập ${receiptCode} - ${supplier.name}`;
    const ftSyncUid = `${syncId}:ft:${part.component ?? "ALL"}`;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO fund_transactions (
          fund_account_id, transaction_time, business_day, transaction_type, category_id,
          direction, amount, source_type, source_id, source_component, reference_code,
          description, sync_uid, row_version, created_at, is_void
        ) VALUES (
          ?, ?, ?, 'NORMAL', ?, 'OUT', ?, 'PURCHASE_RECEIPT',
          CAST((SELECT id FROM purchase_receipts WHERE client_sync_id = ?) AS TEXT),
          ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, 0
        )`,
      ).bind(
        part.accountId,
        doc.receipt_time,
        receiptDay,
        categoryId,
        part.amount,
        syncId,
        part.component,
        ref,
        desc,
        ftSyncUid,
      ),
    );
    stmts.push(
      env.DB.prepare(
        "UPDATE fund_accounts SET current_balance = current_balance - ? WHERE id = ?",
      ).bind(part.amount, part.accountId),
    );
  }

  // Flag late receipt on a closed business day without blocking real market purchases
  const closedDay = await env.DB.prepare(
    `SELECT r.id FROM daily_reconciliations r
     WHERE r.business_day = ?
       AND NOT EXISTS (SELECT 1 FROM daily_reopenings o WHERE o.reconciliation_id = r.id)
     ORDER BY r.id DESC LIMIT 1`,
  )
    .bind(receiptDay)
    .first<{ id: number }>();

  if (closedDay) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO closed_day_overrides (business_day, entity_type, entity_id, reason)
         VALUES (?, 'PURCHASE_RECEIPT_CREATE', ?, 'ANDROID_SYNC_LATE_ARRIVAL')`,
      ).bind(receiptDay, receiptCode),
    );
    stmts.push(
      env.DB.prepare(
        `INSERT INTO sync_conflicts (
          conflict_type, entity_type, entity_ref, device_id, client_sync_id,
          local_payload_json, server_state_json
        ) VALUES ('LATE_OP_ON_CLOSED_DAY', 'PURCHASE_RECEIPT', ?, ?, ?, ?, ?)`,
      ).bind(
        receiptCode,
        device.device_id,
        syncId,
        JSON.stringify(doc),
        JSON.stringify({ business_day: receiptDay, reconciliation_id: closedDay.id }),
      ),
    );
  }

  const oplogPayload = {
    receipt_code: receiptCode,
    payload: doc,
    payload_hash: digest,
    payment_reference_code: paymentRefCode,
    source_device_id: device.device_id,
    received_at: vietnamNow(),
  };

  stmts.push(
    env.DB.prepare(
      `INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json)
       VALUES (?, ?, 'PURCHASE_RECEIPT', 'ANDROID_PURCHASE_CREATE', ?, ?)`,
    ).bind(syncId, device.device_id, syncId, JSON.stringify(oplogPayload)),
  );
  const resultPayload = { received: true, client_sync_id: syncId, code: receiptCode };
  stmts.push(
    env.DB.prepare(
      `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
       VALUES (?, ?, 'ANDROID_PURCHASE_CREATE', ?, (SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?), ?)`,
    ).bind(syncId, device.device_id, digest, syncId, JSON.stringify(resultPayload)),
  );

  await env.DB.batch(stmts);
  await refreshStockCacheForItems(
    env.DB,
    preparedLines.map((l) => l.itemId),
  ).catch(() => {});
  return {
    response: jsonResponse(resultPayload, 200, { "X-OC11-PC": storeId }),
    receivedCount: 1,
  };
}

function validateStocktakePayload(raw: Record<string, unknown>): StocktakeBatchInput {
  const clientSyncId = cleanText(raw.client_sync_id as string | null);
  if (!clientSyncId || clientSyncId.length < 8 || clientSyncId.length > 80) {
    throw new ApiError(422, "Thiếu mã đồng bộ hợp lệ.");
  }
  const itemsRaw = raw.items;
  if (!Array.isArray(itemsRaw) || itemsRaw.length === 0 || itemsRaw.length > 1000) {
    throw new ApiError(422, "Phiếu kiểm kho không hợp lệ.");
  }
  const seen = new Set<number>();
  const items = itemsRaw.map((entry) => {
    const row = entry as Record<string, unknown>;
    const itemId = Number(row.item_id);
    const expectedQuantity = Number(row.expected_quantity);
    const expectedRevision = Number(row.expected_revision);
    const actualQuantity = Number(row.actual_quantity);
    if (
      !Number.isInteger(itemId) ||
      itemId <= 0 ||
      !Number.isFinite(expectedQuantity) ||
      !Number.isInteger(expectedRevision) ||
      expectedRevision < 0 ||
      !Number.isFinite(actualQuantity) ||
      actualQuantity < 0
    ) {
      throw new ApiError(422, "Dòng kiểm kho không hợp lệ.");
    }
    if (seen.has(itemId)) {
      throw new ApiError(422, "Mỗi hàng hóa chỉ được kiểm một lần trong phiếu.");
    }
    seen.add(itemId);
    return {
      item_id: itemId,
      expected_quantity: expectedQuantity,
      expected_revision: expectedRevision,
      actual_quantity: actualQuantity,
    };
  });
  return {
    client_sync_id: clientSyncId,
    reason: (raw.reason as string | null | undefined) ?? null,
    note: (raw.note as string | null | undefined) ?? null,
    items,
  };
}

export async function handleAndroidStocktake(
  operation: "check" | "send",
  request: Request,
  env: Env,
  device: SyncDevice,
): Promise<{ response: Response; receivedCount: number }> {
  const storeId = await getStoreId(env.DB);
  const raw = await readJsonBody<Record<string, unknown>>(request);
  const doc = validateStocktakePayload(raw);
  const syncId = doc.client_sync_id;
  const digest = await stocktakeFingerprint(doc);

  const existing = await env.DB.prepare(
    "SELECT id, adjustment_code, client_payload_hash FROM stock_adjustments WHERE client_sync_id = ? LIMIT 1",
  )
    .bind(syncId)
    .first<{ id: number; adjustment_code: string; client_payload_hash: string | null }>();

  if (existing) {
    if (existing.client_payload_hash !== digest) {
      throw new ApiError(409, {
        code: "SYNC_ID_REUSED",
        server_code: existing.adjustment_code,
        message: `Đối chiếu ${existing.adjustment_code} trên hệ thống. Phiếu khác nội dung hoặc thiếu dấu kiểm tra.`,
      });
    }
    return {
      response: jsonResponse(
        { received: true, client_sync_id: syncId, code: existing.adjustment_code },
        200,
        { "X-OC11-PC": storeId },
      ),
      receivedCount: 1,
    };
  }

  if (operation === "check") {
    return {
      response: jsonResponse({ received: false, client_sync_id: syncId }, 200, {
        "X-OC11-PC": storeId,
      }),
      receivedCount: 0,
    };
  }

  const recordedAt = vietnamNow();
  const prepared: Array<{ itemId: number; currentQty: number; actualQty: number; delta: number }> = [];
  const conflicts: Array<Record<string, unknown>> = [];

  for (const row of doc.items) {
    const item = await env.DB.prepare(
      "SELECT id, name, is_stock_tracked FROM items WHERE id = ?",
    )
      .bind(row.item_id)
      .first<{ id: number; name: string; is_stock_tracked: number }>();
    if (!item) {
      throw new ApiError(404, `Không tìm thấy mặt hàng #${row.item_id}.`);
    }
    let stats: { qty: number; rev: number } | null = null;
    try {
      const cached = await env.DB.prepare(
        "SELECT stock_quantity AS qty, stock_revision AS rev FROM item_stock_cache WHERE item_id = ?",
      )
        .bind(row.item_id)
        .first<{ qty: number; rev: number }>();
      if (cached) stats = cached;
    } catch {
      stats = null;
    }
    if (!stats) {
      stats = await env.DB.prepare(
        `SELECT COALESCE(SUM(quantity_delta), 0) AS qty,
                COALESCE(MAX(id), 0) AS rev
         FROM inventory_movements
         WHERE item_id = ? AND movement_time <= ?`,
      )
        .bind(row.item_id, recordedAt)
        .first<{ qty: number; rev: number }>();
    }
    const currentQty = Number(stats?.qty ?? 0);
    const currentRev = Number(stats?.rev ?? 0);
    if (
      !item.is_stock_tracked ||
      currentRev !== row.expected_revision ||
      Math.abs(currentQty - row.expected_quantity) > 0.000001
    ) {
      conflicts.push({
        item_id: row.item_id,
        item_name: item.name,
        expected_revision: row.expected_revision,
        current_revision: currentRev,
        expected_quantity: row.expected_quantity,
        current_quantity: currentQty,
        is_stock_tracked: Boolean(item.is_stock_tracked),
      });
    }
    prepared.push({
      itemId: row.item_id,
      currentQty,
      actualQty: row.actual_quantity,
      delta: row.actual_quantity - currentQty,
    });
  }

  if (conflicts.length > 0) {
    throw new ApiError(409, {
      code: "STOCK_CHANGED",
      message: "Tồn kho hoặc trạng thái theo dõi đã thay đổi. Tải lại số tồn và đối chiếu trước khi đồng bộ.",
      items: conflicts,
    });
  }

  const reason = cleanText(doc.reason) ?? "Kiểm kho";
  const note = cleanText(doc.note);
  const adjustmentCode = await nextCodeWithPrefix(
    env.DB,
    "stock_adjustments",
    "adjustment_code",
    `KK-MB-${dayKeyYmd(recordedAt)}-`,
  );
  const movementNote = note ? `${reason} - ${note}` : reason;

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO stock_adjustments (
        adjustment_code, adjustment_time, reason, note, client_sync_id, client_payload_hash,
        sync_uid, row_version, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP)`,
    ).bind(adjustmentCode, recordedAt, reason, note, syncId, digest, syncId),
  ];

  for (const row of prepared) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO stock_adjustment_items (
          stock_adjustment_id, item_id, system_quantity, actual_quantity, quantity_delta, note
        ) VALUES (
          (SELECT id FROM stock_adjustments WHERE client_sync_id = ?),
          ?, ?, ?, ?, ?
        )`,
      ).bind(syncId, row.itemId, row.currentQty, row.actualQty, row.delta, note),
    );
    stmts.push(
      env.DB.prepare(
        `INSERT INTO inventory_movements (
          item_id, movement_time, quantity_delta, source_type, source_id, source_line_id, note, created_at
        ) VALUES (
          ?, ?, ?, 'STOCK_ADJUSTMENT',
          CAST((SELECT id FROM stock_adjustments WHERE client_sync_id = ?) AS TEXT),
          CAST(last_insert_rowid() AS TEXT),
          ?, CURRENT_TIMESTAMP
        )`,
      ).bind(row.itemId, recordedAt, row.delta, syncId, movementNote),
    );
  }

  const oplogPayload = {
    adjustment_code: adjustmentCode,
    adjustment_time: recordedAt,
    payload: doc,
    payload_hash: digest,
    items_resolved: prepared.map((r) => ({
      item_id: r.itemId,
      itemId: r.itemId,
      system_quantity: r.currentQty,
      currentQty: r.currentQty,
      actual_quantity: r.actualQty,
      actualQty: r.actualQty,
      quantity_delta: r.delta,
      delta: r.delta,
    })),
    source_device_id: device.device_id,
  };
  stmts.push(
    env.DB.prepare(
      `INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json)
       VALUES (?, ?, 'STOCKTAKE', 'ANDROID_STOCKTAKE_CREATE', ?, ?)`,
    ).bind(syncId, device.device_id, syncId, JSON.stringify(oplogPayload)),
  );
  const resultPayload = { received: true, client_sync_id: syncId, code: adjustmentCode };
  stmts.push(
    env.DB.prepare(
      `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
       VALUES (?, ?, 'ANDROID_STOCKTAKE_CREATE', ?, (SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?), ?)`,
    ).bind(syncId, device.device_id, digest, syncId, JSON.stringify(resultPayload)),
  );

  await env.DB.batch(stmts);
  await refreshStockCacheForItems(
    env.DB,
    prepared.map((r) => r.itemId),
  ).catch(() => {});
  return {
    response: jsonResponse(resultPayload, 200, { "X-OC11-PC": storeId }),
    receivedCount: 1,
  };
}

function validateTransferPayload(raw: Record<string, unknown>): MarketTransferInput {
  const clientSyncId = cleanText(raw.client_sync_id as string | null);
  if (!clientSyncId || clientSyncId.length < 8 || clientSyncId.length > 80) {
    throw new ApiError(422, "Thiếu mã đồng bộ hợp lệ.");
  }
  const fromId = Number(raw.from_fund_account_id);
  const toId = Number(raw.to_fund_account_id);
  const amount = Number(raw.amount);
  if (!Number.isInteger(fromId) || fromId <= 0 || !Number.isInteger(toId) || toId <= 0) {
    throw new ApiError(422, "Quỹ chuyển hoặc quỹ nhận không hợp lệ.");
  }
  if (fromId === toId) {
    throw new ApiError(422, "Không thể chuyển tiền trong cùng một quỹ.");
  }
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_MONEY) {
    throw new ApiError(422, "Số tiền chuyển không hợp lệ.");
  }
  const normalizedTime = normalizeVietnamTime(String(raw.transaction_time ?? ""));
  if (!normalizedTime) {
    throw new ApiError(422, "Thời gian chuyển tiền không hợp lệ.");
  }
  return {
    client_sync_id: clientSyncId,
    from_fund_account_id: fromId,
    to_fund_account_id: toId,
    amount,
    transaction_time: normalizedTime,
    description: cleanText(raw.description as string | null) ?? "Chuyển tiền đi chợ từ Android",
    note: cleanText(raw.note as string | null),
  };
}

export async function handleAndroidTransfer(
  operation: "check" | "send",
  request: Request,
  env: Env,
  device: SyncDevice,
): Promise<{ response: Response; receivedCount: number }> {
  const storeId = await getStoreId(env.DB);
  const raw = await readJsonBody<Record<string, unknown>>(request);
  const doc = validateTransferPayload(raw);
  const syncId = doc.client_sync_id;
  const digest = await transferHash(doc);

  const existing = await env.DB.prepare(
    "SELECT payload_hash, result_json FROM fund_transaction_requests WHERE client_sync_id = ? LIMIT 1",
  )
    .bind(syncId)
    .first<{ payload_hash: string; result_json: string }>();

  if (existing) {
    let savedCodes = "";
    try {
      const parsed = JSON.parse(existing.result_json) as { reference_codes?: string[] };
      savedCodes = (parsed.reference_codes ?? []).join(", ");
    } catch {
      savedCodes = "";
    }
    if (existing.payload_hash !== digest) {
      throw new ApiError(409, {
        code: "SYNC_ID_REUSED",
        server_code: savedCodes,
        message: `Đối chiếu ${savedCodes} trên hệ thống. Phiếu chuyển khác nội dung hoặc thiếu dấu kiểm tra.`,
      });
    }
    return {
      response: jsonResponse(
        { received: true, client_sync_id: syncId, code: savedCodes },
        200,
        { "X-OC11-PC": storeId },
      ),
      receivedCount: 1,
    };
  }

  if (operation === "check") {
    return {
      response: jsonResponse({ received: false, client_sync_id: syncId }, 200, {
        "X-OC11-PC": storeId,
      }),
      receivedCount: 0,
    };
  }

  const [sourceAcc, destAcc] = await Promise.all([
    env.DB.prepare(
      "SELECT id, name, type, current_balance, is_active FROM fund_accounts WHERE id = ?",
    )
      .bind(doc.from_fund_account_id)
      .first<{ id: number; name: string; type: string; current_balance: number; is_active: number }>(),
    env.DB.prepare(
      "SELECT id, name, type, current_balance, is_active FROM fund_accounts WHERE id = ?",
    )
      .bind(doc.to_fund_account_id)
      .first<{ id: number; name: string; type: string; current_balance: number; is_active: number }>(),
  ]);

  if (!sourceAcc) throw new ApiError(404, "Không tìm thấy quỹ chuyển.");
  if (!destAcc) throw new ApiError(404, "Không tìm thấy quỹ nhận.");
  if (!sourceAcc.is_active) throw new ApiError(409, `Quỹ ${sourceAcc.name} đang ngừng sử dụng.`);
  if (!destAcc.is_active) throw new ApiError(409, `Quỹ ${destAcc.name} đang ngừng sử dụng.`);
  if (sourceAcc.type !== "CASH" || destAcc.type !== "CASH") {
    throw new ApiError(422, "Chỉ hỗ trợ chuyển giữa hai quỹ tiền mặt.");
  }
  if (Number(sourceAcc.current_balance) < doc.amount) {
    throw new ApiError(409, `Số dư ${sourceAcc.name} không đủ.`);
  }

  const txDay = businessDayFromTimestamp(doc.transaction_time);
  const groupId = `TRF-${randomHex(6).toUpperCase()}`;
  const outRef = await nextFundReferenceCodeByDirection(env.DB, "OUT", doc.transaction_time);
  const inRef = await nextFundReferenceCodeByDirection(env.DB, "IN", doc.transaction_time);
  const code = `${outRef}, ${inRef}`;
  const description = doc.description ?? "Chuyển tiền đi chợ từ Android";
  const note = doc.note ?? null;
  const outUid = `${syncId}:out`;
  const inUid = `${syncId}:in`;

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO fund_transactions (
        fund_account_id, transaction_time, business_day, transaction_type, category_id,
        direction, amount, reference_code, group_id, description, note,
        sync_uid, row_version, created_at, is_void
      ) VALUES (?, ?, ?, 'TRANSFER', NULL, 'OUT', ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, 0)`,
    ).bind(doc.from_fund_account_id, doc.transaction_time, txDay, doc.amount, outRef, groupId, description, note, outUid),
    env.DB.prepare(
      `INSERT INTO fund_transactions (
        fund_account_id, transaction_time, business_day, transaction_type, category_id,
        direction, amount, reference_code, group_id, description, note,
        sync_uid, row_version, created_at, is_void
      ) VALUES (?, ?, ?, 'TRANSFER', NULL, 'IN', ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, 0)`,
    ).bind(doc.to_fund_account_id, doc.transaction_time, txDay, doc.amount, inRef, groupId, description, note, inUid),
    env.DB.prepare(
      "UPDATE fund_accounts SET current_balance = current_balance - ? WHERE id = ?",
    ).bind(doc.amount, doc.from_fund_account_id),
    env.DB.prepare(
      "UPDATE fund_accounts SET current_balance = current_balance + ? WHERE id = ?",
    ).bind(doc.amount, doc.to_fund_account_id),
    env.DB.prepare(
      `INSERT INTO fund_transaction_requests (client_sync_id, payload_hash, result_json)
       VALUES (?, ?, ?)`,
    ).bind(
      syncId,
      digest,
      JSON.stringify({
        created_ids: [],
        reference_codes: [outRef, inRef],
      }),
    ),
  ];

  const closedDay = await env.DB.prepare(
    `SELECT r.id FROM daily_reconciliations r
     WHERE r.business_day = ?
       AND NOT EXISTS (SELECT 1 FROM daily_reopenings o WHERE o.reconciliation_id = r.id)
     ORDER BY r.id DESC LIMIT 1`,
  )
    .bind(txDay)
    .first<{ id: number }>();

  if (closedDay) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO closed_day_overrides (business_day, entity_type, entity_id, reason)
         VALUES (?, 'FUND_TRANSACTION_CREATE', ?, 'ANDROID_SYNC_LATE_ARRIVAL')`,
      ).bind(txDay, outRef),
    );
    stmts.push(
      env.DB.prepare(
        `INSERT INTO sync_conflicts (
          conflict_type, entity_type, entity_ref, device_id, client_sync_id,
          local_payload_json, server_state_json
        ) VALUES ('LATE_OP_ON_CLOSED_DAY', 'FUND_TRANSACTION', ?, ?, ?, ?, ?)`,
      ).bind(
        outRef,
        device.device_id,
        syncId,
        JSON.stringify(doc),
        JSON.stringify({ business_day: txDay, reconciliation_id: closedDay.id }),
      ),
    );
  }

  const oplogPayload = {
    client_sync_id: syncId,
    payload: doc,
    payload_hash: digest,
    group_id: groupId,
    out_reference: outRef,
    in_reference: inRef,
    business_day: txDay,
    code,
    source_device_id: device.device_id,
    received_at: vietnamNow(),
  };
  stmts.push(
    env.DB.prepare(
      `INSERT INTO sync_oplog (client_sync_id, device_id, entity_type, op_type, entity_uid, payload_json)
       VALUES (?, ?, 'FUND_TRANSACTION', 'ANDROID_TRANSFER_CREATE', ?, ?)`,
    ).bind(syncId, device.device_id, syncId, JSON.stringify(oplogPayload)),
  );
  const resultPayload = { received: true, client_sync_id: syncId, code };
  stmts.push(
    env.DB.prepare(
      `INSERT INTO sync_applied_ops (client_sync_id, device_id, op_type, payload_hash, server_seq, result_json)
       VALUES (?, ?, 'ANDROID_TRANSFER_CREATE', ?, (SELECT server_seq FROM sync_oplog WHERE client_sync_id = ?), ?)`,
    ).bind(syncId, device.device_id, digest, syncId, JSON.stringify(resultPayload)),
  );

  await env.DB.batch(stmts);
  return {
    response: jsonResponse(resultPayload, 200, { "X-OC11-PC": storeId }),
    receivedCount: 1,
  };
}
