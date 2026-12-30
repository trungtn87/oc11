import type { MarketTransferInput, PurchaseReceiptInput, StocktakeBatchInput } from "./types";

const encoder = new TextEncoder();

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function randomTokenUrlSafe(byteCount = 24): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Constant-time equality comparison to avoid timing leaks on secrets/hashes.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Hash a password with Web Crypto PBKDF2-SHA256 (Workers Free compatible, no native deps).
 * Format: pbkdf2_sha256$<iterations>$<saltHex>$<hashHex>
 */
export async function hashPasswordPbkdf2(password: string, iterations = 100_000): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256,
  );
  return `pbkdf2_sha256$${iterations}$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(derived))}`;
}

export async function verifyPasswordPbkdf2(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 300_000) return false;
  const salt = hexToBytes(parts[2]);
  const expectedHex = parts[3].toLowerCase();
  if (!salt || expectedHex.length !== 64) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    key,
    256,
  );
  return timingSafeEqualStr(bytesToHex(new Uint8Array(derived)), expectedHex);
}

function escapeNonAscii(jsonStr: string): string {
  return jsonStr.replace(/[^\x00-\x7F]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return "\\u" + code.toString(16).padStart(4, "0");
  });
}

function normalizeForJson(value: unknown, floatKeys?: ReadonlySet<string>, currentKey?: string): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForJson(item, floatKeys));
  }
  if (typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) {
        sorted[key] = normalizeForJson(val, floatKeys, key);
      }
    }
    return sorted;
  }
  if (typeof value === "number" && currentKey && floatKeys?.has(currentKey) && Number.isInteger(value)) {
    // Sentinel object handled in stringifyWithFloats
    return { __py_float__: value };
  }
  return value;
}

function stringifyWithFloats(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if ("__py_float__" in obj && Object.keys(obj).length === 1) {
      return `${obj.__py_float__}.0`;
    }
    const parts = Object.keys(obj).map(
      (k) => `${JSON.stringify(k)}:${stringifyWithFloats(obj[k])}`,
    );
    return `{${parts.join(",")}}`;
  }
  if (Array.isArray(value)) {
    return `[${value.map(stringifyWithFloats).join(",")}]`;
  }
  return JSON.stringify(value);
}

/**
 * Canonical JSON matching Python's `json.dumps(obj, sort_keys=True, separators=(",", ":"))`.
 */
export function canonicalJson(
  value: unknown,
  options?: { ensureAscii?: boolean; floatKeys?: ReadonlySet<string> },
): string {
  const normalized = normalizeForJson(value, options?.floatKeys);
  const raw = options?.floatKeys ? stringifyWithFloats(normalized) : JSON.stringify(normalized);
  return options?.ensureAscii ? escapeNonAscii(raw) : raw;
}

const PURCHASE_FLOAT_KEYS = new Set(["quantity"]);
const STOCKTAKE_FLOAT_KEYS = new Set(["expected_quantity", "actual_quantity"]);

/**
 * Matches backend/app/purchase_receipts.py:purchase_hash() byte-for-byte.
 */
export async function purchaseHash(payload: PurchaseReceiptInput): Promise<string> {
  const data: Record<string, unknown> = {
    supplier_id: payload.supplier_id,
    receipt_time: payload.receipt_time,
    description: payload.description ?? null,
    shipping_fee: payload.shipping_fee ?? 0,
    actual_paid_amount: payload.actual_paid_amount ?? null,
    goods_paid_amount: payload.goods_paid_amount ?? null,
    payment_status: payload.payment_status,
    payment: payload.payment
      ? {
          account_type: payload.payment.account_type,
          fund_account_id: payload.payment.fund_account_id,
        }
      : null,
    shipping_payment: payload.shipping_payment
      ? {
          account_type: payload.shipping_payment.account_type,
          fund_account_id: payload.shipping_payment.fund_account_id,
        }
      : null,
    replaces_receipt_id: payload.replaces_receipt_id ?? null,
    items: payload.items.map((line) => ({
      item_id: line.item_id,
      unit_id: line.unit_id,
      quantity: line.quantity,
      unit_price: line.unit_price,
      note: line.note ?? null,
    })),
  };
  if (payload.goods_payable_amount !== undefined && payload.goods_payable_amount !== null) {
    data.goods_payable_amount = payload.goods_payable_amount;
  }
  const encoded = canonicalJson(data, { ensureAscii: true, floatKeys: PURCHASE_FLOAT_KEYS });
  return sha256Hex(encoded);
}

/**
 * Matches backend/app/stocktake.py:fingerprint() byte-for-byte.
 */
export async function stocktakeFingerprint(payload: StocktakeBatchInput): Promise<string> {
  const cleanText = (v: string | null | undefined): string | null => {
    if (v === null || v === undefined) return null;
    const t = v.trim();
    return t.length > 0 ? t : null;
  };
  const normalized = {
    reason: cleanText(payload.reason) ?? "Kiểm kho",
    note: cleanText(payload.note),
    items: [...payload.items]
      .sort((a, b) => a.item_id - b.item_id)
      .map((row) => ({
        item_id: row.item_id,
        expected_quantity: row.expected_quantity,
        expected_revision: row.expected_revision,
        actual_quantity: row.actual_quantity,
      })),
  };
  const encoded = canonicalJson(normalized, {
    ensureAscii: false,
    floatKeys: STOCKTAKE_FLOAT_KEYS,
  });
  return sha256Hex(encoded);
}

/**
 * Matches backend/app/sync_data.py:transfer_hash() byte-for-byte.
 */
export async function transferHash(payload: MarketTransferInput): Promise<string> {
  const cleanText = (v: string | null | undefined): string | null => {
    if (v === null || v === undefined) return null;
    const t = v.trim();
    return t.length > 0 ? t : null;
  };
  const normalized = {
    amount: Math.trunc(payload.amount),
    description: cleanText(payload.description) ?? "Chuyển tiền đi chợ từ Android",
    from_fund_account_id: Math.trunc(payload.from_fund_account_id),
    note: cleanText(payload.note),
    to_fund_account_id: Math.trunc(payload.to_fund_account_id),
    transaction_time: payload.transaction_time.trim(),
  };
  const encoded = canonicalJson(normalized, { ensureAscii: false });
  return sha256Hex(encoded);
}
