export type DeviceRole = "POS_NODE" | "ANDROID_PURCHASE" | "MANAGER_WEB";

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  STORE_NAME?: string;
  BOOTSTRAP_ADMIN_SECRET?: string;
}

export interface CloudManagerUser {
  id: number;
  username: string;
  display_name: string;
  role: "OWNER" | "MANAGER";
}

export interface SyncDevice {
  device_id: string;
  role: DeviceRole;
  name: string;
  token_hash: string;
  status: "ACTIVE" | "REVOKED";
  created_at: string;
  last_seen_at: string | null;
}

export interface PurchasePaymentInput {
  account_type: string;
  fund_account_id: number;
}

export interface PurchaseReceiptItemInput {
  item_id: number;
  unit_id: number;
  quantity: number;
  unit_price: number;
  note?: string | null;
}

export interface PurchaseReceiptInput {
  allow_closed_day?: boolean;
  closed_day_reason?: string | null;
  client_sync_id?: string | null;
  supplier_id: number;
  receipt_time: string;
  description?: string | null;
  shipping_fee?: number;
  actual_paid_amount?: number | null;
  goods_paid_amount?: number | null;
  goods_payable_amount?: number | null;
  payment_status: string;
  payment?: PurchasePaymentInput | null;
  shipping_payment?: PurchasePaymentInput | null;
  replaces_receipt_id?: number | null;
  items: PurchaseReceiptItemInput[];
}

export interface StocktakeLineInput {
  item_id: number;
  expected_quantity: number;
  expected_revision: number;
  actual_quantity: number;
}

export interface StocktakeBatchInput {
  client_sync_id: string;
  reason?: string | null;
  note?: string | null;
  items: StocktakeLineInput[];
}

export interface MarketTransferInput {
  client_sync_id: string;
  from_fund_account_id: number;
  to_fund_account_id: number;
  amount: number;
  transaction_time: string;
  description?: string | null;
  note?: string | null;
}

export interface PosPushOperation {
  client_sync_id: string;
  op_type: string;
  entity_type: string;
  entity_uid: string;
  payload: Record<string, unknown>;
  payload_hash?: string;
  expected_version?: number | null;
  occurred_at?: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly detail: string | Record<string, unknown>,
  ) {
    super(typeof detail === "string" ? detail : String(detail.message ?? "API Error"));
  }
}
