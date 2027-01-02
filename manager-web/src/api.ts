import type {
  AttendanceEdit, AttendanceRow, Employee, EmployeeInput, PayrollMonth,
  PosAttendanceDay, PosDayEntry, PosSalaryAdvanceCreateInput, PosSalaryAdvanceDay
} from "./employeeTypes";
import type {
  DashboardSummary,
  BackupFile,
  BackupStatus,
  FundAccount,
  FundAccountInput,
  FundAccountType,
  PaymentBank,
  PaymentQr,
  PaymentQrInput,
  PaymentQrPrintInput,
  FundTransactionCreateInput,
  PurchaseBatchDetail,
  FundTransactionCreateOutput,
  FundTransactionUpdateInput,
  FundTransactionList,
  FundTransactionCategory,
  FundTransactionCategoryInput,
  InventoryItem,
  InventoryItemInput,
  ItemPurchaseDefault,
  InventoryItemHistory,
  InventoryStock,
  StockAdjustment,
  StockAdjustmentInput,
  StocktakeBatchInput,
  StocktakeBatchOutput,
  ItemGroup,
  ItemGroupInput,
  PurchaseReceipt,
  PurchaseReceiptInput,
  ConsumptionPreview,
  ConsumptionSummary,
  MenuCostAlert,
  MenuGroup,
  MenuGroupInput,
  MenuItem,
  KitchenPrintMenuItem,
  MenuItemInput,
  CostAlert,
  CostIngredientPrice,
  CostRecipe,
  ServiceOptionCost,
  ServiceOptionCostInput,
  Supplier,
  SupplierInput,
  Unit,
  UnitInput,
  SaleOrder,
  SaleOrderInput,
  SalePaymentInput,
  SurchargePreset,
  SurchargePresetInput,
  RestaurantArea,
  RestaurantAreaInput,
  RestaurantTable,
  RestaurantTableInput,
  PosSettings,
  KitchenSendResult,
  PosPrintResult,
  PosCustomer,
  PosCustomerInput,
  PrinterRole,
  PosPrintTemplate,
  PosPrintTemplateKind
} from "./types";

type ApiErrorPayload = {
  detail?: string | Array<{ loc?: (string | number)[]; msg?: string }> | {
    code?: string;
    message?: string;
    current_balance?: number;
    items?: Array<{ item_name?: string }>;
  };
};

export class ApiError extends Error {
  readonly detail;
  readonly status?: number;

  constructor(payload: ApiErrorPayload | null, status?: number) {
    super(errorMessage(payload));
    this.status = status;
    const detail = payload?.detail;
    this.detail = detail && typeof detail === "object" && !Array.isArray(detail) ? detail : undefined;
  }
}

function errorMessage(payload: ApiErrorPayload | null): string {
  const fallback = "Có lỗi xảy ra.";
  const detail = payload?.detail;
  if (typeof detail === "string") return detail || fallback;
  if (Array.isArray(detail)) {
    return detail.map((issue) => {
      if (typeof issue?.msg !== "string") return "";
      const loc = Array.isArray(issue.loc) ? issue.loc : [];
      const field = (loc[0] === "body" ? loc.slice(1) : loc).join(".");
      return field ? `${field}: ${issue.msg}` : issue.msg;
    }).filter(Boolean).join("; ") || "Dữ liệu không hợp lệ.";
  }
  if (detail?.code === "STOCK_CHANGED") {
    const names = detail.items?.map((item) => item.item_name).filter(Boolean);
    const message = detail.message || "Dữ liệu kho đã thay đổi.";
    return names?.length ? `${message} Mặt hàng: ${names.join(", ")}.` : message;
  }
  return detail?.message || fallback;
}

export const clientHeaders = {
  "X-OC11-Local": "1",
  "X-OC11-Channel": typeof window !== "undefined" && new URLSearchParams(window.location.search).get("mode") === "pos"
    ? "POS" : "MANAGER",
};

// Separate e-invoice test sessions (e.g. Mắt Bão DEMO) can also expire without ending the OC11 session.
export async function apiFetch(url: string, init: RequestInit) {
  const response = await fetch(url, init);
  if (response.status === 401 && response.headers.get("WWW-Authenticate") === "OC11") {
    window.dispatchEvent(new Event("oc11-session-ended"));
  }
  return response;
}

type RequestOptions = RequestInit & {
  timeoutMs?: number | null;
  responseType?: "json" | "blob";
  onHeaders?: (headers: Headers) => void;
};

export async function request<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const { timeoutMs = 30_000, signal, onHeaders, responseType, ...init } = options;
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  const timer = timeoutMs === null ? undefined : setTimeout(() => {
    controller.abort(new Error("Yêu cầu quá thời gian chờ. Vui lòng thử lại."));
  }, timeoutMs);

  try {
    const headers = new Headers(init.headers);
    if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    for (const [name, value] of Object.entries(clientHeaders)) {
      if (!headers.has(name)) headers.set(name, value);
    }
    const response = await apiFetch(url, { ...init, headers, signal: controller.signal });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new ApiError(payload, response.status);
    }
    onHeaders?.(response.headers);
    return (await (responseType === "blob" ? response.blob() : response.json())) as T;
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

export function getItemGroups(): Promise<ItemGroup[]> {
  return request<ItemGroup[]>("/api/item-groups");
}

export function createItemGroup(payload: ItemGroupInput): Promise<ItemGroup> {
  return request<ItemGroup>("/api/item-groups", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateItemGroup(
  id: number,
  payload: ItemGroupInput
): Promise<ItemGroup> {
  return request<ItemGroup>(`/api/item-groups/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function getDiagnostics(): Promise<Blob> {
  return request<Blob>("/api/backup/diagnostics", { responseType: "blob", timeoutMs: 120_000 });
}

export function getBackupStatus(signal?: AbortSignal): Promise<BackupStatus> {
  return request<BackupStatus>("/api/backup/status", { signal });
}

export function getBackupFiles(signal: AbortSignal) {
  return request<BackupFile[]>("/api/backup/files", { signal, timeoutMs: null });
}

export function requestRestore(file: string, confirm: string) {
  return request<{ message: string; pending_restore: string }>("/api/backup/restore", {
    method: "POST",
    timeoutMs: null,
    body: JSON.stringify({ file, confirm })
  });
}

export function cancelRestore() {
  return request<{ pending_restore: null }>("/api/backup/restore", { method: "DELETE" });
}

export function runBackup(): Promise<BackupStatus> {
  return request<BackupStatus>("/api/backup/run", {
    method: "POST"
  });
}

export function selectBackupFolder(): Promise<BackupStatus> {
  return request<BackupStatus>("/api/backup/select-folder", {
    timeoutMs: null, method: "POST"
  });
}

export function useLocalBackupFolder(): Promise<BackupStatus> {
  return request<BackupStatus>("/api/backup/use-local-folder", {
    method: "POST"
  });
}


export function getSuppliers(): Promise<Supplier[]> {
  return request<Supplier[]>("/api/suppliers");
}

export function createSupplier(payload: SupplierInput): Promise<Supplier> {
  return request<Supplier>("/api/suppliers", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateSupplier(
  id: number,
  payload: SupplierInput
): Promise<Supplier> {
  return request<Supplier>(`/api/suppliers/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function deleteSupplier(id: number): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/suppliers/${id}`, {
    method: "DELETE"
  });
}


export function getUnits(): Promise<Unit[]> {
  return request<Unit[]>("/api/units");
}

export function createUnit(payload: UnitInput): Promise<Unit> {
  return request<Unit>("/api/units", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateUnit(
  id: number,
  payload: UnitInput
): Promise<Unit> {
  return request<Unit>(`/api/units/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}


export function getInventoryItems(): Promise<InventoryItem[]> {
  return request<InventoryItem[]>("/api/items");
}

export function getItemPurchaseDefaults(): Promise<ItemPurchaseDefault[]> {
  return request<ItemPurchaseDefault[]>("/api/items/purchase-defaults");
}

export function createInventoryItem(
  payload: InventoryItemInput
): Promise<InventoryItem> {
  return request<InventoryItem>("/api/items", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateInventoryItem(
  id: number,
  payload: InventoryItemInput
): Promise<InventoryItem> {
  return request<InventoryItem>(`/api/items/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}


export function setItemStockTracking(
  id: number,
  isStockTracked: boolean
): Promise<InventoryItem> {
  return request<InventoryItem>(`/api/items/${id}/stock-tracking`, {
    method: "PATCH",
    body: JSON.stringify({ is_stock_tracked: isStockTracked })
  });
}

export function getFundAccounts(type?: FundAccountType): Promise<FundAccount[]> {
  const query = type ? `?type=${type}` : "";
  return request<FundAccount[]>(`/api/fund-accounts${query}`);
}

export function getPaymentBanks(): Promise<PaymentBank[]> {
  return request<PaymentBank[]>("/api/fund-accounts/banks");
}

export function createFundAccount(
  payload: FundAccountInput
): Promise<FundAccount> {
  return request<FundAccount>("/api/fund-accounts", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateFundAccount(
  id: number,
  payload: FundAccountInput
): Promise<FundAccount> {
  return request<FundAccount>(`/api/fund-accounts/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function deleteFundAccount(
  id: number
): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/fund-accounts/${id}`, {
    method: "DELETE"
  });
}


export function getFundTransactions(params: {
  account_type: FundAccountType;
  fund_account_id?: number;
  from_date?: string;
  to_date?: string;
}, signal?: AbortSignal): Promise<FundTransactionList> {
  const search = new URLSearchParams();
  search.set("account_type", params.account_type);

  if (params.fund_account_id !== undefined) {
    search.set("fund_account_id", String(params.fund_account_id));
  }
  if (params.from_date) {
    search.set("from_date", params.from_date);
  }
  if (params.to_date) {
    search.set("to_date", params.to_date);
  }

  return request<FundTransactionList>(
    `/api/fund-transactions?${search.toString()}`, { signal }
  );
}


export function createFundTransaction(
  payload: FundTransactionCreateInput
): Promise<FundTransactionCreateOutput> {
  return request<FundTransactionCreateOutput>("/api/fund-transactions", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}


export function updateFundTransaction(
  id: number,
  payload: FundTransactionUpdateInput
): Promise<{ updated: boolean }> {
  return request<{ updated: boolean }>(`/api/fund-transactions/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function getPurchaseBatch(id: number) {
  return request<PurchaseBatchDetail>(`/api/fund-transactions/${id}/purchase-batch`);
}

export function voidPurchaseBatch(id: number) {
  return request<PurchaseBatchDetail>(`/api/fund-transactions/${id}/void-purchase-batch`, { method: "POST" });
}

export function deleteFundTransaction(id: number): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/fund-transactions/${id}`, {
    method: "DELETE"
  });
}


export function getFundTransactionCategories(
  direction?: "IN" | "OUT"
): Promise<FundTransactionCategory[]> {
  const query = direction ? `?direction=${direction}` : "";
  return request<FundTransactionCategory[]>(
    `/api/fund-transaction-categories${query}`
  );
}

export function createFundTransactionCategory(
  payload: FundTransactionCategoryInput
): Promise<FundTransactionCategory> {
  return request<FundTransactionCategory>("/api/fund-transaction-categories", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateFundTransactionCategory(
  id: number,
  payload: FundTransactionCategoryInput
): Promise<FundTransactionCategory> {
  return request<FundTransactionCategory>(
    `/api/fund-transaction-categories/${id}`,
    {
      method: "PUT",
      body: JSON.stringify(payload)
    }
  );
}


type ReceiptFilters = {
  supplier_id?: number;
  payment_status?: "PAID" | "DEBT";
  search?: string;
};

function receiptQuery(params?: ReceiptFilters) {
  const query = new URLSearchParams();
  if (params?.supplier_id !== undefined) {
    query.set("supplier_id", String(params.supplier_id));
  }
  if (params?.payment_status) {
    query.set("payment_status", params.payment_status);
  }
  if (params?.search?.trim()) {
    query.set("search", params.search.trim());
  }
  return query;
}

export function getPurchaseReceipts(params?: ReceiptFilters, signal?: AbortSignal) {
  return request<PurchaseReceipt[]>(`/api/purchase-receipts?${receiptQuery(params)}`, { signal });
}

export function getPurchaseReceiptPage(params: ReceiptFilters, page: number) {
  const query = receiptQuery(params);
  query.set("page", String(page));
  return request<{ items: PurchaseReceipt[]; total_count: number; page: number }>(
    `/api/purchase-receipts/page?${query}`
  );
}

export function getPurchaseReceipt(id: number): Promise<PurchaseReceipt> {
  return request<PurchaseReceipt>(`/api/purchase-receipts/${id}`);
}

export function createPurchaseReceipt(
  payload: PurchaseReceiptInput
): Promise<PurchaseReceipt> {
  return request<PurchaseReceipt>("/api/purchase-receipts", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}


export function updatePurchaseReceipt(
  id: number,
  payload: PurchaseReceiptInput & { expected_version: number }
): Promise<PurchaseReceipt> {
  return request<PurchaseReceipt>(`/api/purchase-receipts/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function voidPurchaseReceiptForReentry(
  id: number,
  expectedVersion: number
): Promise<PurchaseReceipt> {
  return request<PurchaseReceipt>(
    `/api/purchase-receipts/${id}/void-for-reentry?expected_version=${expectedVersion}`,
    { method: "POST" }
  );
}


export function getInventoryStock(params?: {
  search?: string;
  group_id?: number;
  as_of?: string;
  tracking?: "ALL" | "TRACKED" | "UNTRACKED";
}, signal?: AbortSignal): Promise<InventoryStock[]> {
  const query = new URLSearchParams();

  if (params?.search?.trim()) {
    query.set("search", params.search.trim());
  }
  if (params?.group_id !== undefined) {
    query.set("group_id", String(params.group_id));
  }
  if (params?.as_of) {
    query.set("as_of", params.as_of);
  }
  if (params?.tracking) {
    query.set("tracking", params.tracking);
  }

  const suffix = query.toString() ? `?${query.toString()}` : "";
  return request<InventoryStock[]>(`/api/inventory/stock${suffix}`, { signal });
}

export function getInventoryItemHistory(
  itemId: number,
  params: {
    from: string;
    to: string;
    type?: "ALL" | "PURCHASE" | "SALE" | "ADJUSTMENT" | "OTHER";
  }
): Promise<InventoryItemHistory> {
  const query = new URLSearchParams();
  query.set("from", params.from);
  query.set("to", params.to);
  query.set("type", params.type ?? "ALL");

  return request<InventoryItemHistory>(
    `/api/inventory/items/${itemId}/history?${query.toString()}`
  );
}

export function createStockAdjustment(
  payload: StockAdjustmentInput
): Promise<StockAdjustment> {
  return request<StockAdjustment>("/api/inventory/adjustments", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}


export function createStocktakeBatch(
  payload: StocktakeBatchInput
): Promise<StocktakeBatchOutput> {
  return request<StocktakeBatchOutput>("/api/inventory/adjustments/batch", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function getServiceOptionCosts(): Promise<ServiceOptionCost[]> {
  return request<ServiceOptionCost[]>("/api/cost/service-options");
}

export function createServiceOptionCost(
  payload: ServiceOptionCostInput
): Promise<ServiceOptionCost> {
  return request<ServiceOptionCost>("/api/cost/service-options", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateServiceOptionCost(
  id: number,
  payload: ServiceOptionCostInput
): Promise<ServiceOptionCost> {
  return request<ServiceOptionCost>(`/api/cost/service-options/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function getCostIngredientPrices(): Promise<CostIngredientPrice[]> {
  return request<CostIngredientPrice[]>("/api/cost/ingredient-prices");
}

export function getCostAlerts(includeResolved = false): Promise<CostAlert[]> {
  const query = includeResolved ? "?include_resolved=true" : "";
  return request<CostAlert[]>(`/api/cost/alerts${query}`);
}

export function acceptCurrentRecipeCost(recipeId: number): Promise<CostRecipe> {
  return request<CostRecipe>(
    `/api/cost/recipes/${recipeId}/accept-current-cost`,
    { method: "POST" }
  );
}


export function getMenuGroups(): Promise<MenuGroup[]> {
  return request<MenuGroup[]>("/api/menu/groups");
}

export function createMenuGroup(payload: MenuGroupInput): Promise<MenuGroup> {
  return request<MenuGroup>("/api/menu/groups", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateMenuGroup(
  id: number,
  payload: MenuGroupInput
): Promise<MenuGroup> {
  return request<MenuGroup>(`/api/menu/groups/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function getKitchenPrintMenuItems(): Promise<KitchenPrintMenuItem[]> {
  return request<KitchenPrintMenuItem[]>("/api/menu/kitchen-print-items");
}

export function saveKitchenPrintMenuItems(
  items: Array<{ menu_item_id: number; print_to_kitchen: boolean }>
): Promise<KitchenPrintMenuItem[]> {
  return request<KitchenPrintMenuItem[]>("/api/menu/kitchen-print-items", {
    method: "PUT",
    body: JSON.stringify({ items })
  });
}

export function getMenuItems(): Promise<MenuItem[]> {
  return request<MenuItem[]>("/api/menu/items");
}

export function getMenuItem(id: number): Promise<MenuItem> {
  return request<MenuItem>(`/api/menu/items/${id}`);
}

export function createMenuItem(payload: MenuItemInput): Promise<MenuItem> {
  return request<MenuItem>("/api/menu/items", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateMenuItem(
  id: number,
  payload: MenuItemInput
): Promise<MenuItem> {
  return request<MenuItem>(`/api/menu/items/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function getMenuCostAlerts(
  includeResolved = false
): Promise<MenuCostAlert[]> {
  const query = includeResolved ? "?include_resolved=true" : "";
  return request<MenuCostAlert[]>(`/api/menu/alerts${query}`);
}

export function acceptMenuItemCurrentCost(
  menuItemId: number
): Promise<MenuItem> {
  return request<MenuItem>(
    `/api/menu/items/${menuItemId}/accept-current-cost`,
    { method: "POST" }
  );
}


export function previewConsumption(payload: {
  menu_item_option_id: number;
  quantity: number;
}): Promise<ConsumptionPreview> {
  return request<ConsumptionPreview>("/api/inventory/consumption/preview", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function getConsumptionSummary(params: {
  from: string;
  to: string;
  search?: string;
  group_id?: number;
}): Promise<ConsumptionSummary> {
  const query = new URLSearchParams({
    from: params.from,
    to: params.to
  });
  if (params.search?.trim()) {
    query.set("search", params.search.trim());
  }
  if (params.group_id) {
    query.set("group_id", String(params.group_id));
  }
  return request<ConsumptionSummary>(
    `/api/inventory/consumption?${query.toString()}`
  );
}


export type SaleOrderFilters = {
  status?: "OPEN" | "PAID" | "DEBT" | "VOID";
  search?: string;
  from_date?: string;
  to_date?: string;
  fund_account_id?: number;
};

function saleOrderQuery(params?: SaleOrderFilters) {
  const query = new URLSearchParams();
  if (params?.status) query.set("status", params.status);
  if (params?.search?.trim()) query.set("search", params.search.trim());
  if (params?.from_date) query.set("from_date", params.from_date);
  if (params?.to_date) query.set("to_date", params.to_date);
  if (params?.fund_account_id !== undefined)
    query.set("fund_account_id", String(params.fund_account_id));
  return query;
}

export function getSaleOrders(params?: SaleOrderFilters, signal?: AbortSignal): Promise<SaleOrder[]> {
  const query = saleOrderQuery(params);
  const suffix = query.toString() ? `?${query}` : "";
  return request<SaleOrder[]>(`/api/sales/orders${suffix}`, { signal });
}

export type OrderTotals = { count: number; total: number; received: number };

export async function getSaleOrdersPage(filters: SaleOrderFilters, limit: number, beforeId?: number) {
  const query = saleOrderQuery(filters);
  query.set("limit", String(limit));
  if (beforeId !== undefined) query.set("before_id", String(beforeId));
  else query.set("include_totals", "true");
  let hasMore = false;
  let totals: OrderTotals | undefined;
  const orders = await request<SaleOrder[]>(`/api/sales/orders?${query}`, {
    onHeaders(headers) {
      hasMore = headers.get("X-Has-More") === "1";
      const value = headers.get("X-Order-Totals");
      if (value) totals = JSON.parse(value);
    }
  });
  return { orders, totals, hasMore };
}

export type TableMove = {
  id: number;
  order_id: number;
  order_code: string;
  order_version: number;
  from_table_id: number;
  from_table_name: string;
  from_area_name: string;
  to_table_id: number;
  to_table_name: string;
  to_area_name: string;
  to_area_id: number;
  moved_at: string;
  undo_of: number | null;
};

export type TableMoveInput = {
  request_id: string;
  expected_version: number;
  from_table_id: number;
  to_table_id: number;
  undo_of?: number;
};

export function moveSaleOrder(id: number, payload: TableMoveInput) {
  return request<{ move: TableMove; order: SaleOrder }>(`/api/sales/orders/${id}/move-table`, {
    method: "POST", body: JSON.stringify(payload)
  });
}

export function getTableMoves() {
  return request<TableMove[]>("/api/sales/table-moves");
}

export type SplitItemInput = {
  sales_order_item_id: number;
  quantity: number;
};

export type TableSplitInput = {
  request_id: string;
  expected_version: number;
  from_table_id: number;
  to_table_id: number;
  guest_count: number;
  items: SplitItemInput[];
};

export type TableSplit = {
  id: number;
  source_order_id: number;
  source_order_code: string;
  source_order_version: number;
  new_order_id: number;
  new_order_code: string;
  from_table_id: number;
  from_table_name: string;
  from_area_name: string;
  to_table_id: number;
  to_table_name: string;
  to_area_id: number;
  to_area_name: string;
  split_items_json: string;
  split_amount: number;
  split_at: string;
};

export type TableSplitResult = {
  split: TableSplit;
  source_order: SaleOrder;
  new_order: SaleOrder;
};

export function splitSaleOrder(id: number, payload: TableSplitInput) {
  return request<TableSplitResult>(`/api/sales/orders/${id}/split-table`, {
    method: "POST", body: JSON.stringify(payload)
  });
}

export function getTableSplits(limit = 50) {
  return request<TableSplit[]>(`/api/sales/table-splits?limit=${limit}`);
}

export function getSaleOrder(id: number): Promise<SaleOrder> {
  return request<SaleOrder>(`/api/sales/orders/${id}`);
}

export function createSaleOrder(payload: SaleOrderInput): Promise<SaleOrder> {
  return request<SaleOrder>("/api/sales/orders", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function checkoutSale(payload: Pick<SaleOrderInput, "items" | "surcharges" | "customer_id"> & {
  client_sync_id: string;
  order_time: string;
  expected_total_amount: number;
  settlement: "OPEN" | "DEBT" | FundAccountType;
  fund_account_id: number | null;
  actual_received_amount: number | null;
}): Promise<SaleOrder> {
  return request<SaleOrder>("/api/sales/checkout", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateSaleOrder(
  id: number,
  payload: SaleOrderInput
): Promise<SaleOrder> {
  return request<SaleOrder>(`/api/sales/orders/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function updateSaleOrderDiscount(
  id: number,
  payload: {
    expected_version?: number;
    discount_amount: number;
    discount_reason?: string | null;
  }
): Promise<SaleOrder> {
  return request<SaleOrder>(`/api/sales/orders/${id}/discount`, {
    method: "PATCH",
    body: JSON.stringify(payload)
  });
}

export function paySaleOrder(
  id: number,
  payload: SalePaymentInput
): Promise<SaleOrder> {
  return request<SaleOrder>(`/api/sales/orders/${id}/pay`, {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function voidSaleOrder(
  id: number,
  reason: string | undefined,
  expectedVersion: number
): Promise<SaleOrder> {
  const params = new URLSearchParams();
  if (reason?.trim()) params.set("reason", reason.trim());
  params.set("expected_version", String(expectedVersion));
  return request<SaleOrder>(`/api/sales/orders/${id}/void?${params}`, {
    method: "POST"
  });
}


export function getSurchargePresets(): Promise<SurchargePreset[]> {
  return request<SurchargePreset[]>("/api/sales/surcharges");
}

export function createSurchargePreset(
  payload: SurchargePresetInput
): Promise<SurchargePreset> {
  return request<SurchargePreset>("/api/sales/surcharges", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateSurchargePreset(
  id: number,
  payload: SurchargePresetInput
): Promise<SurchargePreset> {
  return request<SurchargePreset>(`/api/sales/surcharges/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function deleteSurchargePreset(id: number): Promise<{ deleted: boolean }> {
  return request<{ deleted: boolean }>(`/api/sales/surcharges/${id}`, {
    method: "DELETE"
  });
}


export function getRestaurantAreas(activeOnly = false): Promise<RestaurantArea[]> {
  const suffix = activeOnly ? "?active_only=true" : "";
  return request<RestaurantArea[]>(`/api/pos/areas${suffix}`);
}

export function createRestaurantArea(
  payload: RestaurantAreaInput
): Promise<RestaurantArea> {
  return request<RestaurantArea>("/api/pos/areas", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function updateRestaurantArea(
  id: number,
  payload: RestaurantAreaInput
): Promise<RestaurantArea> {
  return request<RestaurantArea>(`/api/pos/areas/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function getRestaurantTables(params?: {
  area_id?: number;
  active_only?: boolean;
}): Promise<RestaurantTable[]> {
  const query = new URLSearchParams();
  if (params?.area_id !== undefined) query.set("area_id", String(params.area_id));
  if (params?.active_only) query.set("active_only", "true");
  const suffix = query.toString() ? `?${query.toString()}` : "";
  return request<RestaurantTable[]>(`/api/pos/tables${suffix}`);
}

export function createRestaurantTable(
  payload: RestaurantTableInput
): Promise<RestaurantTable> {
  return request<RestaurantTable>("/api/pos/tables", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function createRestaurantTablesBulk(
  areaId: number,
  quantity: number
): Promise<RestaurantTable[]> {
  return request<RestaurantTable[]>("/api/pos/tables/bulk", {
    method: "POST",
    body: JSON.stringify({
      area_id: areaId,
      quantity
    })
  });
}

export function updateRestaurantTable(
  id: number,
  payload: RestaurantTableInput
): Promise<RestaurantTable> {
  return request<RestaurantTable>(`/api/pos/tables/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function getPosSettings(): Promise<PosSettings> {
  return request<PosSettings>("/api/pos/settings");
}

export function updatePosSettings(payload: PosSettings): Promise<PosSettings> {
  return request<PosSettings>("/api/pos/settings", {
    method: "PUT",
    body: JSON.stringify(payload)
  });
}

export function getPosPrintTemplates(): Promise<Record<PosPrintTemplateKind, PosPrintTemplate>> {
  return request("/api/pos/print-templates");
}
export function savePosPrintTemplate(kind: PosPrintTemplateKind, payload: PosPrintTemplate): Promise<PosPrintTemplate> {
  return request("/api/pos/print-templates/" + kind, { method: "PUT", body: JSON.stringify(payload) });
}
export function resetPosPrintTemplate(kind: PosPrintTemplateKind): Promise<PosPrintTemplate> {
  return request("/api/pos/print-templates/" + kind, { method: "DELETE" });
}
export function previewPosPrintTemplate(kind: PosPrintTemplateKind, payload: PosPrintTemplate): Promise<{text: string}> {
  return request("/api/pos/print-templates/preview", { method: "POST", body: JSON.stringify({kind, template: payload}) });
}
export function testPosPrintTemplate(kind: PosPrintTemplateKind, payload: PosPrintTemplate): Promise<{ok: boolean; printer_name: string | null; error: string | null}> {
  return request("/api/pos/print-templates/" + kind + "/test", { timeoutMs: null, method: "POST", body: JSON.stringify(payload) });
}
export function getInstalledPrinters(): Promise<string[]> {
  return request<string[]>("/api/pos/printers");
}

export function testPosPrinter(role: PrinterRole): Promise<{
  ok: boolean;
  printer_name: string | null;
  error: string | null;
}> {
  return request(`/api/pos/printer/test?role=${role}`, { timeoutMs: null, method: "POST" });
}

export type PosKitchenStatus = {
  sent_items: Array<{
    menu_item_id?: number | null;
    menu_item_option_id?: number | null;
    name: string;
    option: string | null;
    quantity: number;
  }>;
  retry_pending: boolean;
};

export function getPosKitchenStatus(orderId: number): Promise<PosKitchenStatus> {
  return request<PosKitchenStatus>(`/api/pos/orders/${orderId}/kitchen-status`);
}

export function sendSaleOrderToKitchen(
  orderId: number,
  temporaryNote = "",
  expectedVersion?: number
): Promise<KitchenSendResult> {
  return request<KitchenSendResult>(
    `/api/pos/orders/${orderId}/send-kitchen`,
    { timeoutMs: null, method: "POST", body: JSON.stringify({ temporary_note: temporaryNote, expected_version: expectedVersion }) }
  );
}

export function printSaleOrderReceipt(orderId: number): Promise<PosPrintResult> {
  return request<PosPrintResult>(
    `/api/pos/orders/${orderId}/print-receipt`,
    { timeoutMs: null, method: "POST" }
  );
}

export function getSaleOrderPaymentQr(orderId: number, payload: PaymentQrInput): Promise<PaymentQr> {
  return request<PaymentQr>(`/api/pos/orders/${orderId}/payment-qr`, {
    method: "POST", body: JSON.stringify(payload)
  });
}

export function printSaleOrderPaymentQr(orderId: number, payload: PaymentQrPrintInput): Promise<PosPrintResult> {
  return request<PosPrintResult>(`/api/pos/orders/${orderId}/print-payment-qr`, {
    timeoutMs: null, method: "POST", body: JSON.stringify(payload)
  });
}

export function getPosCustomers(query = ""): Promise<PosCustomer[]> {
  return request<PosCustomer[]>(
    `/api/pos/customers?q=${encodeURIComponent(query)}`
  );
}

export function createPosCustomer(payload: PosCustomerInput): Promise<PosCustomer> {
  return request<PosCustomer>("/api/pos/customers", {
    method: "POST", body: JSON.stringify(payload)
  });
}

export function printSaleOrderEstimate(orderId: number): Promise<PosPrintResult> {
  return request<PosPrintResult>(`/api/pos/orders/${orderId}/print-estimate`, {
    timeoutMs: null, method: "POST"
  });
}

export function printSaleOrderCancellation(orderId: number): Promise<PosPrintResult> {
  return request<PosPrintResult>(`/api/pos/orders/${orderId}/print-cancel`, {
    timeoutMs: null, method: "POST"
  });
}

export function getDashboardSummary(
  from: string, to: string, signal: AbortSignal, includeAllAccounts = false
) {
  const query = new URLSearchParams({ from_date: from, to_date: to });
  if (includeAllAccounts) query.set("include_all_accounts", "true");
  return request<DashboardSummary>(`/api/dashboard/summary?${query}`, { signal });
}

export function getEmployees() {
  return request<Employee[]>("/api/employees");
}

export function createEmployee(input: EmployeeInput & { code: string; start_date: string }) {
  return request<Employee>("/api/employees", { method: "POST", body: JSON.stringify(input) });
}

export function updateEmployee(id: string, input: EmployeeInput) {
  return request<Employee>("/api/employees/" + encodeURIComponent(id), {
    method: "PUT", body: JSON.stringify(input)
  });
}

export function stopEmployee(id: string) {
  return request<Employee>("/api/employees/" + encodeURIComponent(id) + "/stop", { method: "POST" });
}

export function updateAttendanceShift(shift_start: string) {
  return request<{ shift_start: string }>("/api/attendance/settings", {
    method: "PUT", body: JSON.stringify({ shift_start })
  });
}

export function saveAttendanceDay(workDate: string, entries: (AttendanceEdit & { employee_id: string })[]) {
  return request<{ rows: AttendanceRow[] }>(`/api/attendance/${encodeURIComponent(workDate)}`, {
    method: "PUT", body: JSON.stringify({ entries })
  });
}

export function getPosAttendanceDay() {
  return request<PosAttendanceDay>("/api/pos/attendance/day");
}

export function savePosAttendanceDay(work_date: string, shift_start: string, entries: PosDayEntry[]) {
  return request<PosAttendanceDay>("/api/pos/attendance/day", {
    method: "PUT",
    body: JSON.stringify({ work_date, shift_start, entries })
  });
}

export function getPosSalaryAdvancesToday() {
  return request<PosSalaryAdvanceDay>("/api/pos/salary-advances/today");
}

export function createPosSalaryAdvance(payload: PosSalaryAdvanceCreateInput) {
  return request<FundTransactionCreateOutput>("/api/pos/salary-advances", {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

export function voidPosSalaryAdvance(id: number) {
  return request<{ deleted: boolean }>(`/api/pos/salary-advances/${id}`, {
    method: "DELETE"
  });
}

export function getPayroll(month: string) {
  return request<PayrollMonth>("/api/payroll?month=" + encodeURIComponent(month));
}
