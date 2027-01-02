import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AutoComplete,
  Button,
  Checkbox,
  ConfigProvider,
  Input,
  InputNumber,
  message,
  Modal,
  Radio,
  Select,
  Tabs,
  Tag,
  theme
} from "antd";
import { AppstoreOutlined, DashboardOutlined, OrderedListOutlined } from "@ant-design/icons";

import {
  request,
  createSaleOrder,
  createPosCustomer,
  createSurchargePreset,
  getFundAccounts,
  getPosCustomers,
  getInstalledPrinters,
  getMenuItems,
  getRestaurantAreas,
  getRestaurantTables,
  getSaleOrder,
  getSaleOrders,
  getSurchargePresets,
  getPosSettings,
  getPosKitchenStatus,
  paySaleOrder,
  printSaleOrderCancellation,
  printSaleOrderEstimate,
  printSaleOrderReceipt,
  sendSaleOrderToKitchen,
  testPosPrinter,
  updatePosSettings,
  updateSaleOrder,
  updateSaleOrderDiscount,
  voidSaleOrder
} from "./api";
import type { PosKitchenStatus, TableSplitResult } from "./api";
import type {
  FundAccount,
  FundAccountType,
  MenuItem,
  MenuItemOption,
  PosSettings,
  PosCustomer,
  PosCustomerInput,
  PrinterRole,
  PrinterTarget,
  RestaurantArea,
  RestaurantTable,
  SaleOrder,
  SaleOrderInput,
  SaleSurchargeInput,
  SurchargePreset
} from "./types";
import "./PosApp.css";
import "./PosOrder.css";
import PosOrderIcon from "./PosOrderIcon";
import PosTableMap from "./PosTableMap";
import PosTableSplit from "./PosTableSplit";
import { oc11LogoDataUri } from "./oc11LogoData";
import PosDashboard from "./PosDashboard";
import PosPrintTemplateEditor from "./PosPrintTemplateEditor";
import MenuKitchenPrintSettings from "./MenuKitchenPrintSettings";
import { useAccess } from "./SessionGate";
import PosUtilityMenu from "./PosUtilityMenu";
import PosQuickActions from "./PosQuickActions";
import PosAttendance from "./PosAttendance";
import type { PosQuickAction } from "./PosQuickActions";
import ReceiptImageButton from "./ReceiptImageButton";
import PaymentQrPanel from "./PaymentQrPanel";
import CloudSyncBadge from "./CloudSyncBadge";
import { groupOrderItems } from "./orderAmounts";

type PosAccount = Pick<FundAccount, "id" | "name" | "type" | "account_number" | "is_active" | "is_default">;
type PosOption = Pick<MenuItemOption, "id" | "service_option_name" | "is_active" | "sale_price">;
type PosItem = Pick<MenuItem, "id" | "name" | "menu_group_id" | "menu_group_name" | "is_active" | "base_price">
  & { options: PosOption[] };

type PosView = "DASHBOARD" | "MAP" | "ORDERS" | "SALE" | "CHECKOUT";

type CartLine = {
  key: string;
  menuItemId: number;
  optionId: number | null;
  name: string;
  optionName: string | null;
  unitPrice: number;
  quantity: number;
  note: string;
  surcharges: SaleSurchargeInput[];
};

const money = (value: number) =>
  new Intl.NumberFormat("vi-VN").format(Math.round(value));

// Search with or without Vietnamese accents (including đ/d).
const normalizeMenuSearch = (value: string) =>
  value.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d").replace(/Đ/g, "D").toLocaleLowerCase("vi");

function rowTotal(line: CartLine): number {
  return (
    line.quantity * line.unitPrice +
    line.surcharges.reduce((total, extra) => total + extra.amount, 0)
  );
}

function timeSince(value: string) {
  const elapsed = Date.now() - new Date(value).getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0) return "";
  const minutes = Math.floor(elapsed / 60_000);
  return minutes < 60
    ? `${minutes} phút`
    : `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
}

let newLineSequence = 0;

type PosTheme = "light" | "dark";
const themeKey = "oc11.pos.theme";

function readPosTheme(): PosTheme {
  try {
    return localStorage.getItem(themeKey) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

export default function PosApp() {
  const [posTheme, setPosTheme] = useState<PosTheme>(readPosTheme);
  const dark = posTheme === "dark";

  useLayoutEffect(() => {
    const { body } = document;
    if (!body.classList.contains("oc11-pos-mode")) return;
    body.dataset.posTheme = posTheme;
    return () => { delete body.dataset.posTheme; };
  }, [posTheme]);

  function toggleTheme() {
    const next = dark ? "light" : "dark";
    setPosTheme(next);
    try {
      localStorage.setItem(themeKey, next);
    } catch {
      // Storage may be disabled. Keep the active session usable.
    }
  }

  const field = { colorBgContainer: "var(--field)" };
  return (
    <ConfigProvider theme={{
      algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
      token: {
        colorPrimary: dark ? "#38bdf8" : "#0369a1",
        colorBgBase: dark ? "#0b1220" : "#fff",
        colorTextBase: dark ? "#f8fafc" : "#0f172a",
        colorBgContainer: "var(--panel)",
        colorBgElevated: "var(--panel)",
        colorBgLayout: "var(--surface)",
        colorBorder: "var(--line)",
        colorBorderSecondary: "var(--line)",
        colorText: "var(--ink)",
        colorTextHeading: "var(--ink)",
        colorTextSecondary: "var(--secondary)",
        colorTextTertiary: "var(--muted)",
        colorTextQuaternary: "var(--muted)",
        colorTextPlaceholder: "var(--placeholder)",
        colorTextDisabled: "var(--muted)",
        colorBgContainerDisabled: "var(--disabled)",
        colorPrimaryText: "var(--accent)",
        colorPrimaryHover: "var(--accent)",
        colorErrorText: "var(--danger)",
        colorWarningText: "var(--warning)",
        colorSuccessText: "var(--success)",
      },
      components: {
        Input: field,
        InputNumber: field,
        Select: {
          ...field,
          optionSelectedBg: "var(--selected)",
          optionSelectedColor: "var(--ink)",
          optionActiveBg: "var(--hover)",
        },
        Button: {
          colorPrimary: "var(--primary)",
          colorPrimaryHover: "var(--primary-hover)",
          colorPrimaryActive: "var(--primary-hover)",
          colorError: "var(--danger-solid)",
          colorErrorHover: "var(--danger-solid)",
          colorErrorActive: "var(--danger-solid)",
          defaultHoverColor: "var(--accent)",
          defaultActiveColor: "var(--accent)",
          borderColorDisabled: "var(--line)",
        },
        Table: { headerBg: "var(--subtle)", headerColor: "var(--muted)", rowHoverBg: "var(--hover)" },
        Tabs: { itemColor: "var(--muted)", itemSelectedColor: "var(--accent)", itemHoverColor: "var(--accent)" },
      },
    }}>
      <PosWorkspace posTheme={posTheme} onToggleTheme={toggleTheme} />
    </ConfigProvider>
  );
}

function PosWorkspace({ posTheme, onToggleTheme }: { posTheme: PosTheme; onToggleTheme: () => void }) {
  const { user } = useAccess();
  const manager = user.role === "MANAGER";
  const getPaymentAccounts = () => manager ? getFundAccounts() : request<PosAccount[]>("/api/pos/payment-accounts");
  const [view, setView] = useState<PosView>(manager ? "DASHBOARD" : "MAP");
  const [salesRequested, setSalesRequested] = useState(!manager);
  const [areas, setAreas] = useState<RestaurantArea[]>([]);
  const [tables, setTables] = useState<RestaurantTable[]>([]);
  const [orders, setOrders] = useState<SaleOrder[]>([]);
  const [menuItems, setMenuItems] = useState<PosItem[]>([]);
  const [accounts, setAccounts] = useState<PosAccount[]>([]);
  const [surchargePresets, setSurchargePresets] = useState<SurchargePreset[]>([]);
  const menuGridRef = useRef<HTMLDivElement | null>(null);
  const cartLinesRef = useRef<HTMLDivElement | null>(null);
  const lastAddedLineKeyRef = useRef<string | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const optionPickedRef = useRef(false);
  const [flashLineKey, setFlashLineKey] = useState<string | null>(null);
  const [selectedAreaId, setSelectedAreaId] = useState<number | null>(null);
  const [groupId, setGroupId] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const [attendanceTab, setAttendanceTab] = useState<"attendance" | "advance" | null>(null);
  const [quickAction, setQuickAction] = useState<PosQuickAction>(null);
  const [dashboardRevision, setDashboardRevision] = useState(0);
  const [printerModalOpen, setPrinterModalOpen] = useState(false);
  const [printerTab, setPrinterTab] = useState("devices");
  const [kitchenSettingsOpen, setKitchenSettingsOpen] = useState(false);
  const [printerLoading, setPrinterLoading] = useState(false);
  const [printerSaving, setPrinterSaving] = useState(false);
  const [printerTesting, setPrinterTesting] = useState<PrinterRole | null>(null);
  const [installedPrinters, setInstalledPrinters] = useState<string[]>([]);
  const [printerSettings, setPrinterSettings] = useState<PosSettings>({
    kitchen_printer_name: "",
    cashier_printer_name: "",
    send_kitchen_targets: "BOTH",
    print_receipt_targets: "CASHIER"
  });
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [editingOrder, setEditingOrder] = useState<SaleOrder | null>(null);
  const [guestCount, setGuestCount] = useState(0);
  const [tableId, setTableId] = useState<number | null>(null);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [kitchenStatus, setKitchenStatus] = useState<PosKitchenStatus | null>(null);
  const [dirty, setDirty] = useState(false);
  const [optionItem, setOptionItem] = useState<PosItem | null>(null);
  const [noteLineKey, setNoteLineKey] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [kitchenNote, setKitchenNote] = useState("");
  const kitchenNoteDrafts = useRef<Map<number, string>>(new Map());
  const [selectedLineKey, setSelectedLineKey] = useState<string | null>(null);
  const [surchargeLineKey, setSurchargeLineKey] = useState<string | null>(null);
  const [surchargePresetId, setSurchargePresetId] = useState<number | undefined>();
  const [surchargeName, setSurchargeName] = useState("");
  const [surchargeAmount, setSurchargeAmount] = useState(0);
  const [surchargeSaving, setSurchargeSaving] = useState(false);
  const [moving, setMoving] = useState<SaleOrder | null>(null);
  const [splitting, setSplitting] = useState<{ order: SaleOrder; kitchen: PosKitchenStatus } | null>(null);
  const [lastSplit, setLastSplit] = useState<TableSplitResult | null>(null);
  const [tableActions, setTableActions] = useState<RestaurantTable | null>(null);
  const [cancelOrder, setCancelOrder] = useState<SaleOrder | null>(null);
  const [cancelReason, setCancelReason] = useState("Khách hủy Order");
  const [cancelLoading, setCancelLoading] = useState(false);
  const [cancelSaving, setCancelSaving] = useState(false);
  const [checkoutOrder, setCheckoutOrder] = useState<SaleOrder | null>(null);
  const [estimateOpen, setEstimateOpen] = useState(false);
  const [estimateWithQr, setEstimateWithQr] = useState(false);
  const [estimateFundAccountId, setEstimateFundAccountId] = useState<number>();
  const [qrPrinting, setQrPrinting] = useState(false);
  const [lastReceipt, setLastReceipt] = useState<SaleOrder | null>(null);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [paymentStep, setPaymentStep] = useState<"CHOICE" | "CUSTOMER" | "CONFIRM">("CHOICE");
  const [requestInvoice, setRequestInvoice] = useState(false);
  const [invoiceEnabled, setInvoiceEnabled] = useState(false);
  const invoiceRequestId = useRef("");
  // Availability never blocks ordinary payment, including when the endpoint is unavailable.
  useEffect(() => {
    if (!paymentOpen) return;
    const controller = new AbortController();
    request<{ enabled: boolean }>("/api/einvoice/availability", {
      signal: controller.signal, cache: "no-store", timeoutMs: 5000
    }).then(result => {
      if (!controller.signal.aborted) setInvoiceEnabled(result.enabled === true);
    }).catch(() => {});
    return () => controller.abort();
  }, [paymentOpen]);
  const [paymentMethod, setPaymentMethod] = useState<"CASH" | "BANK" | "DEBT">("CASH");
  const [customers, setCustomers] = useState<PosCustomer[]>([]);
  const [customerId, setCustomerId] = useState<number>();
  const [customerCreating, setCustomerCreating] = useState(false);
  const [customerDraft, setCustomerDraft] = useState<PosCustomerInput>({
    customer_type: "PERSON", name: "", phone: null, tax_code: null,
    address: null, email: null, contact_name: null
  });
  const [paymentAccountType, setPaymentAccountType] = useState<FundAccountType>("CASH");
  const [paymentFundAccountId, setPaymentFundAccountId] = useState<number>();
  const [paymentAmount, setPaymentAmount] = useState(0);
  const [discountOpen, setDiscountOpen] = useState(false);
  const [discountMode, setDiscountMode] = useState<"AMOUNT" | "PERCENT">("AMOUNT");
  const [discountInput, setDiscountInput] = useState(0);
  const [discountReason, setDiscountReason] = useState("");
  const [discountSaving, setDiscountSaving] = useState(false);
  const [messageApi, contextHolder] = message.useMessage();
  const [navigationModal, navigationModalHolder] = Modal.useModal();

  const refreshRevision = useRef(0);
  async function refresh() {
    const revision = ++refreshRevision.current;
    const [areaRows, tableRows, openOrders] = await Promise.all([
      getRestaurantAreas(true),
      getRestaurantTables({ active_only: true }),
      getSaleOrders({ status: "OPEN" })
    ]);

    if (revision !== refreshRevision.current) return;
    setAreas(areaRows);
    setTables(tableRows);
    setOrders(openOrders.filter((order) => order.order_type === "DINE_IN"));
    setSelectedAreaId((current) =>
      current !== null && areaRows.some((area) => area.id === current)
        ? current
        : areaRows[0]?.id ?? null
    );
  }

  useEffect(() => {
    if (!salesRequested) return;
    let cancelled = false;
    async function initialize() {
      try {
        const [menu, funds, presets] = await Promise.all([
          manager ? getMenuItems() : request<PosItem[]>("/api/pos/menu"),
          getPaymentAccounts(), getSurchargePresets()
        ]);
        if (cancelled) return;
        setMenuItems(menu.filter((item) => item.is_active));
        setAccounts(funds);
        setSurchargePresets(presets);
        await refresh();
      } catch (error) {
        if (!cancelled) {
          messageApi.error(
            error instanceof Error ? error.message : "Không tải được dữ liệu POS."
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void initialize();
    return () => {
      cancelled = true;
    };
  }, [salesRequested]);

  const groups = useMemo(() => {
    const unique = new Map<number, string>();
    menuItems.forEach((item) => unique.set(item.menu_group_id, item.menu_group_name));
    return Array.from(unique, ([id, name]) => ({ id, name }));
  }, [menuItems]);

  const filteredMenu = useMemo(() => {
    const term = normalizeMenuSearch(search.trim());
    return menuItems.filter(
      (item) =>
        (groupId === null || item.menu_group_id === groupId) &&
        (!term || normalizeMenuSearch(item.name).includes(term))
    );
  }, [menuItems, groupId, search]);

  const total = useMemo(
    () =>
      cart.reduce((sum, item) => sum + rowTotal(item), 0) +
      (editingOrder?.surcharges.reduce((sum, item) => sum + item.amount, 0) ?? 0),
    [cart, editingOrder]
  );

  // Derive unsent servings from acknowledged tickets, not volatile row IDs.
  const hasKitchenPending = useMemo(() => {
    if (!cart.length || kitchenStatus === null) return false;
    if (kitchenStatus.retry_pending) return true;
    const sent = new Map<string, number>();
    const keyFor = (id: number | null | undefined, optionId: number | null | undefined,
                    name: string, option: string | null) =>
      JSON.stringify(id == null ? [name.trim(), (option ?? "").trim()] : [id, optionId ?? null]);
    for (const item of kitchenStatus.sent_items) {
      const key = keyFor(item.menu_item_id, item.menu_item_option_id, item.name, item.option);
      sent.set(key, (sent.get(key) ?? 0) + item.quantity);
    }
    return cart.some((item) => {
      let remaining = item.quantity;
      // Match the server's allocation of exact IDs, then legacy name-only tickets.
      for (const key of [
        keyFor(item.menuItemId, item.optionId, item.name, item.optionName),
        keyFor(null, null, item.name, item.optionName),
      ]) {
        const available = sent.get(key) ?? 0;
        const used = Math.min(available, remaining);
        sent.set(key, available - used);
        remaining -= used;
      }
      return remaining > 0.0000005;
    });
  }, [cart, kitchenStatus]);

  const checkoutItems = useMemo(() => {
    return checkoutOrder ? groupOrderItems(checkoutOrder.items) : [];
  }, [checkoutOrder]);

  const selectedTable = tables.find((table) => table.id === tableId);

  function changeKitchenNote(value: string) {
    setKitchenNote(value);
    if (editingOrder) {
      if (value.trim()) kitchenNoteDrafts.current.set(editingOrder.id, value);
      else kitchenNoteDrafts.current.delete(editingOrder.id);
    }
  }

  function newOrder(table: RestaurantTable) {
    setEditingOrder(null);
    setTableId(table.id);
    setGuestCount(0);
    setCart([]);
    setKitchenStatus({ sent_items: [], retry_pending: false });
    setKitchenNote("");
    lastAddedLineKeyRef.current = null;
    setFlashLineKey(null);
    setSelectedLineKey(null);
    setDirty(false);
    setSearch("");
    setGroupId(null);
    setView("SALE");
  }

  async function openExisting(orderId: number) {
    setBusy(true);
    try {
      const [order, status] = await Promise.all([
        getSaleOrder(orderId), getPosKitchenStatus(orderId)
      ]);
      if (order.status !== "OPEN" || order.order_type !== "DINE_IN" ||
          (tableActions && tableActions.id !== order.table_id)) {
        setTableActions(null);
        messageApi.warning("Order này không còn đang phục vụ.");
        await refresh();
        return;
      }
      // Keep the entire existing order, including notes and surcharges, on edit.
      if (order.items.some((item) => item.menu_item_id === null)) {
        messageApi.warning("Order có món ngoài thực đơn, hãy sửa trên Web quản lý.");
        return;
      }

      setEditingOrder(order);
      setKitchenStatus(status);
      setTableId(order.table_id);
      setGuestCount(order.guest_count);
      setCart(
        order.items.map((item) => ({
          key: `saved-${item.id}`,
          menuItemId: item.menu_item_id as number,
          optionId: item.menu_item_option_id,
          name: item.item_name_snapshot,
          optionName: item.option_name_snapshot,
          unitPrice: item.unit_price,
          quantity: item.quantity,
          note: item.note ?? "",
          surcharges: item.surcharges.map((extra) => ({
            name: extra.name,
            amount: extra.amount
          }))
        }))
      );
      setKitchenNote(kitchenNoteDrafts.current.get(order.id) ?? "");
      lastAddedLineKeyRef.current = null;
      setFlashLineKey(null);
      setSelectedLineKey(null);
      setDirty(false);
      setSearch("");
      setGroupId(null);
      setCheckoutOrder(null);
      setView("SALE");
    } catch (error) {
      messageApi.error(
        error instanceof Error ? error.message : "Không mở được Order."
      );
    } finally {
      setBusy(false);
    }
  }

  async function startTableMove() {
    if (busy || cancelLoading || !tableActions?.open_order_id) return;
    setBusy(true);
    try {
      const [order, kitchen] = await Promise.all([
        getSaleOrder(tableActions.open_order_id),
        getPosKitchenStatus(tableActions.open_order_id),
        refresh()
      ]);
      if (order.status !== "OPEN" || order.order_type !== "DINE_IN" ||
          order.table_id !== tableActions.id) {
        setTableActions(null);
        messageApi.warning("Đơn đã thay đổi. Hãy chọn lại bàn trên sơ đồ.");
        return;
      }
      if (kitchen.retry_pending) {
        messageApi.warning("Chọn Tiếp tục order và gửi lại phần phiếu còn thiếu trước khi chuyển bàn.");
        return;
      }
      setTableActions(null);
      setSplitting(null);
      setLastSplit(null);
      setMoving(order);
    } catch (error) {
      setTableActions(null);
      messageApi.error(error instanceof Error ? error.message : "Không mở được đơn.");
    } finally {
      setBusy(false);
    }
  }

  async function startTableSplit() {
    if (busy || cancelLoading || !tableActions?.open_order_id) return;
    setBusy(true);
    try {
      const [order, kitchen] = await Promise.all([
        getSaleOrder(tableActions.open_order_id),
        getPosKitchenStatus(tableActions.open_order_id),
        refresh()
      ]);
      if (order.status !== "OPEN" || order.order_type !== "DINE_IN" ||
          order.table_id !== tableActions.id) {
        setTableActions(null);
        messageApi.warning("Đơn đã thay đổi. Hãy chọn lại bàn trên sơ đồ.");
        return;
      }
      if (order.items.length === 0) {
        setTableActions(null);
        messageApi.warning("Đơn không có món để tách.");
        return;
      }
      if (kitchen.retry_pending) {
        messageApi.warning("Chọn Tiếp tục order và gửi lại phần phiếu còn thiếu trước khi tách bàn.");
        return;
      }
      setTableActions(null);
      setMoving(null);
      setLastSplit(null);
      setSplitting({ order, kitchen });
    } catch (error) {
      setTableActions(null);
      messageApi.error(error instanceof Error ? error.message : "Không mở được đơn.");
    } finally {
      setBusy(false);
    }
  }

  function openTable(table: RestaurantTable) {
    if (busy) return;
    if (table.open_order_id !== null) {
      setTableActions(table);
    } else {
      newOrder(table);
    }
  }

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const addedKey = lastAddedLineKeyRef.current;
    if (!addedKey || view !== "SALE") return;
    const container = cartLinesRef.current;
    if (!container) return;
    const target = [...container.querySelectorAll<HTMLElement>(".pos-cart-line")].find(
      (el) => el.dataset.lineKey === addedKey
    );
    if (!target) return;
    lastAddedLineKeyRef.current = null;
    if (cart[cart.length - 1]?.key === addedKey) {
      container.scrollTop = container.scrollHeight;
    } else {
      target.scrollIntoView({ block: "nearest" });
    }
  }, [cart, view]);

  function addItem(item: PosItem, option: PosOption | null = null) {
    const unitPrice = option?.sale_price ?? item.base_price;
    const optionId = option?.id ?? null;
    const matchesPlainLine = (line: CartLine) =>
      line.menuItemId === item.id &&
      line.optionId === optionId &&
      line.unitPrice === unitPrice &&
      !line.note.trim() &&
      line.surcharges.length === 0;
    const existingLine = cart.find(matchesPlainLine);
    const lineKey = existingLine?.key ?? `new-${++newLineSequence}`;
    lastAddedLineKeyRef.current = lineKey;
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    setFlashLineKey(lineKey);
    flashTimerRef.current = window.setTimeout(() => {
      setFlashLineKey((current) => (current === lineKey ? null : current));
    }, 1000);
    setCart((current) => {
      const existing = current.find(matchesPlainLine);
      if (existing) {
        const nextQty = Number((existing.quantity + 1).toFixed(6));
        return current.map((line) =>
          line.key === existing.key ? { ...line, quantity: nextQty } : line
        );
      }
      return [
        ...current,
        {
          key: lineKey,
          menuItemId: item.id,
          optionId,
          name: item.name,
          optionName: option?.service_option_name ?? null,
          unitPrice,
          quantity: 1,
          note: "",
          surcharges: []
        }
      ];
    });
    setDirty(true);
    setOptionItem(null);
  }

  function selectMenuItem(item: PosItem) {
    const options = item.options.filter((option) => option.is_active);
    if (options.length) {
      optionPickedRef.current = false;
      setOptionItem(item);
    } else {
      addItem(item);
    }
  }

  function updateQuantity(key: string, quantity: number) {
    if (!Number.isFinite(quantity)) return;
    setCart((current) =>
      quantity <= 0
        ? current.filter((line) => line.key !== key)
        : current.map((line) =>
            line.key === key ? { ...line, quantity } : line
          )
    );
    if (quantity <= 0) setSelectedLineKey((current) => current === key ? null : current);
    setDirty(true);
  }

  function openSurcharge(key: string) {
    setSurchargeLineKey(key);
    setSurchargePresetId(undefined);
    setSurchargeName("");
    setSurchargeAmount(0);
  }

  async function addLineSurcharge() {
    const name = surchargeName.trim();
    const amount = Math.round(Number(surchargeAmount));
    if (!surchargeLineKey || !cart.some((line) => line.key === surchargeLineKey)) {
      messageApi.warning("Món này không còn trong Order.");
      return;
    }
    if (!name || name.length > 120 || !Number.isFinite(amount) || amount <= 0) {
      messageApi.warning("Nhập tên phụ thu và số tiền lớn hơn 0.");
      return;
    }
    setSurchargeSaving(true);
    try {
      const known = surchargePresets.some(
        (preset) => preset.name.toLocaleLowerCase("vi") === name.toLocaleLowerCase("vi")
      );
      if (manager && !known) {
        const preset = await createSurchargePreset({ name, amount });
        setSurchargePresets((current) => [...current, preset].sort(
          (a, b) => a.name.localeCompare(b.name, "vi")
        ));
      }
      setCart((current) => current.map((line) => line.key === surchargeLineKey
        ? { ...line, surcharges: [...line.surcharges, { name, amount }] }
        : line
      ));
      setDirty(true);
      setSurchargeLineKey(null);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không lưu được phụ thu.");
    } finally {
      setSurchargeSaving(false);
    }
  }

  function removeLineSurcharge(key: string, index: number) {
    setCart((current) => current.map((line) => line.key === key
      ? { ...line, surcharges: line.surcharges.filter((_, i) => i !== index) }
      : line
    ));
    setDirty(true);
  }

  // Save before kitchen / payment so the backend receives the latest detail.
  async function saveOrder(returnToMap = true): Promise<SaleOrder | null> {
    if (busy) return null;
    if (tableId === null) {
      messageApi.error("Chưa chọn bàn.");
      return null;
    }
    if (!cart.length) {
      messageApi.warning("Chọn ít nhất một món trước khi lưu Order.");
      return null;
    }
    if (cart.some((line) => !Number.isFinite(line.quantity) || line.quantity <= 0)) {
      messageApi.warning("Số lượng món phải lớn hơn 0.");
      return null;
    }
    if (editingOrder && !dirty) {
      if (returnToMap) {
        setView("MAP");
        await refresh().catch(() => messageApi.warning("Không tải lại được sơ đồ."));
      }
      return editingOrder;
    }

    const payload: SaleOrderInput = {
      order_type: "DINE_IN",
      table_id: tableId,
      expected_version: editingOrder?.version,
      guest_count: guestCount,
      customer_id: editingOrder?.customer_id ?? null,
      note: editingOrder?.note ?? null,
      payment_status: "DEBT", // compatibility with old installed POS
      settlement_target: "OPEN", // saving an order never creates a debt
      items: cart.map((line) => ({
        menu_item_id: line.menuItemId,
        menu_item_option_id: line.optionId,
        quantity: line.quantity,
        note: line.note || null,
        surcharges: line.surcharges
      })),
      surcharges: editingOrder?.surcharges.map((extra) => ({
        name: extra.name,
        amount: extra.amount
      })) ?? []
    };

    setBusy(true);
    try {
      const saved = editingOrder
        ? await updateSaleOrder(editingOrder.id, payload)
        : await createSaleOrder(payload);
      setDirty(false);
      if (kitchenNote.trim()) kitchenNoteDrafts.current.set(saved.id, kitchenNote);
      setEditingOrder(saved);
      if (returnToMap) setView("MAP");
      messageApi.success(`Đã lưu ${saved.order_code}.`);
      await refresh().catch(() => messageApi.warning(
        "Order đã lưu nhưng chưa tải lại được sơ đồ."
      ));
      return saved;
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không lưu được Order.");
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function openPrinterConfig() {
    setPrinterTab("devices");
    setPrinterModalOpen(true);
    setPrinterLoading(true);
    try {
      const [settings, printers] = await Promise.all([
        getPosSettings(), getInstalledPrinters()
      ]);
      setPrinterSettings(settings);
      setInstalledPrinters(printers);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không đọc được cấu hình máy in.");
    } finally {
      setPrinterLoading(false);
    }
  }

  async function savePrinterConfig() {
    setPrinterSaving(true);
    try {
      const saved = await updatePosSettings(printerSettings);
      setPrinterSettings(saved);
      messageApi.success("Đã lưu cấu hình máy in và vị trí in phiếu thanh toán.");
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không lưu được máy in.");
    } finally {
      setPrinterSaving(false);
    }
  }

  async function testPrinter(role: PrinterRole) {
    setPrinterTesting(role);
    try {
      const result = await testPosPrinter(role);
      if (result.ok) {
        messageApi.success("Đã gửi phiếu in thử đến " + (result.printer_name ?? "máy in") + ".");
      } else {
        messageApi.error(result.error ?? "Máy in thử không thành công.");
      }
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không in thử được.");
    } finally {
      setPrinterTesting(null);
    }
  }

  async function performSendKitchen() {
    if (!hasKitchenPending) return;
    const saved = await saveOrder(false);
    if (!saved) return;
    setBusy(true);
    const noteForThisPrint = kitchenNote;
    try {
      const ticket = await sendSaleOrderToKitchen(saved.id, noteForThisPrint, saved.version);
      if (ticket.print_status === "NO_NEW_ITEMS") {
        messageApi.info("Không có món mới cần gửi bếp.");
        return;
      }
      if (ticket.print_status !== "PRINTED") {
        messageApi.error(
          "Order đã lưu nhưng chưa in đủ phiếu: " +
          (ticket.error_message || "Kiểm tra cấu hình máy in.")
        );
        return;
      }
      setKitchenNote("");
      kitchenNoteDrafts.current.delete(saved.id);
      setEditingOrder({ ...saved, kitchen_sent_at: ticket.sent_at });
      const printedKitchen = ticket.printer_results.some(
        (row) => row.role === "KITCHEN" && !!row.printer_name && row.ok
      );
      messageApi.success(
        (printedKitchen ? "Đã gửi bếp và in kiểm đồ " : "Đã in phiếu kiểm đồ ")
        + saved.order_code + "."
      );
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không gửi được bếp.");
    } finally {
      // Refresh the acknowledged quantities even after a partial printer error.
      try {
        setKitchenStatus(await getPosKitchenStatus(saved.id));
      } catch {
        setKitchenStatus(null);
        messageApi.warning("Không kiểm tra được trạng thái gửi bếp. Hãy mở lại Order.");
      }
      setBusy(false);
    }
  }

  function sendKitchen() {
    if (!busy) void performSendKitchen();
  }

  async function tryPrintPaidReceipt(orderId: number) {
    let failure: string | null = null;
    try {
      const result = await printSaleOrderReceipt(orderId);
      if (result.print_status === "PRINTED") {
        messageApi.success("Đã in phiếu thanh toán.");
        return;
      }
      failure = result.error_message ?? "Một số máy in không nhận được phiếu.";
    } catch (error) {
      failure = error instanceof Error ? error.message : "Lỗi in phiếu thanh toán.";
    }
    // Never attempt payment again when only the printer failed.
    navigationModal.confirm({
      title: "Đơn đã thanh toán, nhưng in phiếu chưa thành công",
      content: <>{failure}<p>Chọn Để sau rồi mở Ảnh hóa đơn để gửi cho khách.</p></>,
      okText: "Thử in lại",
      cancelText: "Để sau",
      onOk: () => tryPrintPaidReceipt(orderId)
    });
  }

  async function startCheckout(orderId: number) {
    if (busy) return;
    setBusy(true);
    try {
      const order = await getSaleOrder(orderId);
      if (order.status !== "OPEN" || order.order_type !== "DINE_IN" ||
          (tableActions && tableActions.id !== order.table_id)) {
        setTableActions(null);
        messageApi.warning("Order không còn đang phục vụ.");
        await refresh();
        return;
      }
      setTableActions(null);
      setCheckoutOrder(order);
      setView("CHECKOUT");
      setDirty(false);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không mở được thanh toán.");
    } finally {
      setBusy(false);
    }
  }

  async function checkoutFromSale() {
    const saved = await saveOrder(false);
    if (!saved) return;
    await startCheckout(saved.id);
  }

  async function tryPrintCancelSlip(orderId: number) {
    try {
      const printed = await printSaleOrderCancellation(orderId);
      if (printed.print_status === "PRINTED") {
        messageApi.success("Đã in phiếu hủy ở máy bếp.");
        return;
      }
      throw new Error(printed.error_message || "Máy bếp chưa nhận được phiếu hủy.");
    } catch (error) {
      navigationModal.confirm({
        title: "Order đã hủy, nhưng phiếu hủy bếp chưa được in",
        content: error instanceof Error ? error.message : "Kiểm tra máy in bếp.",
        okText: "Thử in lại",
        cancelText: "Để sau",
        onOk: () => tryPrintCancelSlip(orderId)
      });
    }
  }

  async function refreshCheckoutDetails() {
    if (!checkoutOrder) return null;
    const [order, funds] = await Promise.all([
      getSaleOrder(checkoutOrder.id), getPaymentAccounts()
    ]);
    if (order.status !== "OPEN" || order.table_id !== checkoutOrder.table_id) {
      messageApi.warning("Đơn đã thay đổi. Đã cập nhật lại sơ đồ bàn.");
      setEstimateOpen(false);
      setPaymentOpen(false);
      setCheckoutOrder(null);
      setView("MAP");
      await refresh();
      return null;
    }
    setCheckoutOrder(order);
    setAccounts(funds);
    return { order, funds };
  }

  async function refreshPaymentQrDetails() {
    const previousTotal = checkoutOrder?.total_amount;
    const latest = await refreshCheckoutDetails();
    if (!latest) return;
    const keepActiveBank = (id: number | undefined) => latest.funds.some((account) =>
      account.id === id && account.type === "BANK" && account.is_active
    ) ? id : undefined;
    setEstimateFundAccountId(keepActiveBank);
    setPaymentFundAccountId(keepActiveBank);
    // Follow a changed total only when the cashier has not entered a different
    // received amount. A deliberate manual entry must never be overwritten.
    setPaymentAmount((amount) => amount === previousTotal ? latest.order.total_amount : amount);
  }

  async function openEstimate() {
    if (!checkoutOrder || busy) return;
    setBusy(true);
    try {
      const latest = await refreshCheckoutDetails();
      if (!latest) return;
      const banks = latest.funds.filter((account) => account.is_active && account.type === "BANK");
      setEstimateFundAccountId((banks.find((account) => account.is_default) ?? banks[0])?.id);
      setEstimateWithQr(false);
      setEstimateOpen(true);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không tải được phiếu tạm tính.");
    } finally {
      setBusy(false);
    }
  }

  function setQrPrintBusy(value: boolean) {
    setQrPrinting(value);
    setBusy(value);
  }

  async function printEstimate() {
    if (!checkoutOrder || busy) return;
    setBusy(true);
    try {
      const printed = await printSaleOrderEstimate(checkoutOrder.id);
      if (printed.print_status === "PRINTED")
        messageApi.success("Đã in phiếu tạm tính ở máy thu ngân.");
      else messageApi.error(printed.error_message || "Không in được phiếu tạm tính.");
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không in được tạm tính.");
    } finally {
      setBusy(false);
    }
  }

  // Controlled confirmation works from both the map and checkout. Unlike a
  // static Modal.confirm, it cannot be lost while the table popup closes.
  function confirmCancelOrder(order: SaleOrder | null | undefined) {
    if (!order || busy || cancelSaving) return;
    if (order.status !== "OPEN") {
      messageApi.warning("Order không còn đang phục vụ.");
      void refresh();
      return;
    }
    setCancelReason("Khách hủy Order");
    setTableActions(null);
    setCancelOrder(order);
  }

  async function openCancelFromTable() {
    const orderId = tableActions?.open_order_id;
    if (!orderId || busy || cancelLoading) return;
    setCancelLoading(true);
    try {
      const order = await getSaleOrder(orderId);
      if (order.status !== "OPEN" || order.table_id !== tableActions?.id) {
        setTableActions(null);
        messageApi.warning("Order đã thay đổi. Đang làm mới sơ đồ bàn.");
        await refresh();
        return;
      }
      confirmCancelOrder(order);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không tải được Order cần hủy.");
    } finally {
      setCancelLoading(false);
    }
  }

  async function submitCancelOrder() {
    const order = cancelOrder;
    if (!order || busy || cancelSaving) return;
    const reason = cancelReason.trim();
    if (!reason) {
      messageApi.warning("Nhập lý do hủy.");
      return;
    }
    setCancelSaving(true);
    setBusy(true);
    try {
      const canceled = await voidSaleOrder(order.id, reason, order.version);
      setCancelOrder(null);
      setTableActions(null);
      setCheckoutOrder(null);
      setEditingOrder(null);
      setTableId(null);
      setCart([]);
      setDirty(false);
      setView("MAP");
      kitchenNoteDrafts.current.delete(canceled.id);
      setKitchenNote("");
      await refresh().catch(() =>
        messageApi.warning("Đã hủy Order nhưng chưa cập nhật được sơ đồ."));
      messageApi.success(`Đã hủy ${canceled.order_code} và giải phóng bàn.`);
      if (canceled.kitchen_sent_at) await tryPrintCancelSlip(canceled.id);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không hủy được Order.");
    } finally {
      setBusy(false);
      setCancelSaving(false);
    }
  }

  async function loadCustomers(query = "") {
    try { setCustomers(await getPosCustomers(query)); }
    catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không tải được khách hàng.");
    }
  }

  function choosePayment(method: "CASH" | "BANK" | "DEBT") {
    setPaymentMethod(method);
    if (method !== "DEBT") {
      setPaymentAccountType(method);
      const matching = accounts.filter((account) =>
        account.is_active && account.type === method
      );
      setPaymentFundAccountId(
        (matching.find((account) => account.is_default) ?? matching[0])?.id
      );
    } else {
      setPaymentFundAccountId(undefined);
    }
    setPaymentStep(method === "DEBT" ? "CUSTOMER" : "CONFIRM");
  }

  async function openPayment() {
    if (!checkoutOrder || busy) return;
    setBusy(true);
    try {
      const latest = await refreshCheckoutDetails();
      if (!latest) return;
      setInvoiceEnabled(false);
      invoiceRequestId.current = "";
      setPaymentOpen(true);
      setPaymentStep("CHOICE");
      setRequestInvoice(false);
      setCustomerCreating(false);
      setCustomerId(latest.order.customer_id ?? undefined);
      setPaymentAmount(latest.order.total_amount);
      void loadCustomers();
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không mở được thanh toán.");
    } finally {
      setBusy(false);
    }
  }

  function openDiscount() {
    if (!checkoutOrder || busy) return;
    const currentDiscount = checkoutOrder.discount_amount ?? 0;
    setDiscountMode("AMOUNT");
    setDiscountInput(currentDiscount);
    setDiscountReason(checkoutOrder.discount_reason ?? "");
    setDiscountOpen(true);
  }

  async function saveDiscount(overrideAmount?: number, overrideReason?: string | null) {
    if (!checkoutOrder || discountSaving || busy) return;
    const subtotal = checkoutOrder.subtotal_amount ?? (checkoutOrder.total_amount + (checkoutOrder.discount_amount ?? 0));
    const computed = overrideAmount !== undefined
      ? Math.max(0, Math.round(overrideAmount))
      : discountMode === "PERCENT"
        ? Math.round((subtotal * Math.min(100, Math.max(0, Number(discountInput) || 0))) / 100)
        : Math.max(0, Math.round(Number(discountInput) || 0));
    if (computed > subtotal) {
      messageApi.warning("Giảm giá không được vượt quá tổng tiền món.");
      return;
    }
    const reasonText = overrideReason !== undefined
      ? overrideReason
      : (discountReason.trim() || null);
    setDiscountSaving(true);
    setBusy(true);
    try {
      const updated = await updateSaleOrderDiscount(checkoutOrder.id, {
        expected_version: checkoutOrder.version,
        discount_amount: computed,
        discount_reason: computed > 0 ? reasonText : null
      });
      setCheckoutOrder(updated);
      setPaymentAmount(updated.total_amount);
      setDiscountOpen(false);
      messageApi.success(computed > 0
        ? `Đã áp dụng giảm giá ${money(computed)} đ.`
        : "Đã bỏ giảm giá.");
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không cập nhật được giảm giá.");
    } finally {
      setDiscountSaving(false);
      setBusy(false);
    }
  }

  async function saveCustomer() {
    if (!customerDraft.name.trim()) {
      messageApi.warning("Nhập tên khách hàng.");
      return;
    }
    if (customerDraft.tax_code?.trim() && !customerDraft.address?.trim()) {
      messageApi.warning("Khách có mã số thuế cần nhập địa chỉ.");
      return;
    }
    setBusy(true);
    try {
      const saved = await createPosCustomer(customerDraft);
      setCustomers((current) => [saved, ...current]);
      setCustomerId(saved.id);
      setCustomerCreating(false);
      setCustomerDraft({
        customer_type: "PERSON", name: "", phone: null, tax_code: null,
        address: null, email: null, contact_name: null
      });
      messageApi.success("Đã thêm khách hàng.");
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không tạo được khách hàng.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmPayment() {
    if (!checkoutOrder || busy) return;
    if (paymentMethod === "DEBT" && !customerId) {
      messageApi.warning("Chọn khách hàng trước khi xác nhận.");
      return;
    }
    if (paymentMethod !== "DEBT" && !paymentFundAccountId) {
      messageApi.warning("Chọn quỹ hoặc tài khoản nhận tiền.");
      return;
    }
    if (paymentMethod !== "DEBT" &&
      (!Number.isFinite(paymentAmount) ||
        (checkoutOrder.total_amount > 0 && paymentAmount <= 0))) {
      messageApi.warning("Tiền thực thu phải lớn hơn 0.");
      return;
    }
    if (requestInvoice && !invoiceRequestId.current) {
      invoiceRequestId.current = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
    }
    setBusy(true);
    try {
      const paid = await paySaleOrder(checkoutOrder.id, {
        payment_method: paymentMethod,
        expected_version: checkoutOrder.version,
        expected_total_amount: checkoutOrder.total_amount,
        fund_account_id: paymentMethod === "DEBT" ? null : paymentFundAccountId,
        actual_received_amount: paymentMethod === "DEBT" ? null : Math.round(paymentAmount),
        customer_id: customerId ?? null,
        request_einvoice: requestInvoice,
        ...(requestInvoice ? { invoice_request_id: invoiceRequestId.current } : {})
      });
      setPaymentOpen(false);
      if (paid.settlement_status === "PAID") {
        setLastReceipt(paid);
        if (paid.receipt_image_saved === false)
          messageApi.warning("Đã thu tiền nhưng chưa tự lưu được ảnh. Chọn Ảnh hóa đơn để tải lại.", 7);
      }
      kitchenNoteDrafts.current.delete(paid.id);
      setKitchenNote("");
      setTableActions(null);
      setCheckoutOrder(null);
      setEditingOrder(null);
      setCart([]);
      setTableId(null);
      setSelectedLineKey(null);
      setDirty(false);
      setView("MAP");
      messageApi.success(paymentMethod === "DEBT"
        ? `Đã ghi nợ ${paid.order_code}; bàn đã được giải phóng.`
        : `Đã thanh toán ${paid.order_code} và ghi vào quỹ.`);
      if (requestInvoice)
        messageApi.info("Đã lưu yêu cầu xuất HĐĐT — xử lý trên Web quản lý.");
      await refresh().catch(() => messageApi.warning(
        "Đơn đã kết thúc nhưng chưa cập nhật được sơ đồ."
      ));
      if (paymentMethod !== "DEBT") await tryPrintPaidReceipt(paid.id);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Thanh toán thất bại.");
    } finally {
      setBusy(false);
    }
  }

  function setViewSafely(next: "DASHBOARD" | "MAP" | "ORDERS") {
    if (busy) return;

    function navigate() {
      setMoving(null);
      setSplitting(null);
      setLastSplit(null);
      setDirty(false);
      setView(next);
      if (next === "DASHBOARD") {
        if (view === next) setDashboardRevision((current) => current + 1);
      } else if (!salesRequested) {
        setSalesRequested(true);
      } else {
        void refresh().catch((error) => messageApi.error(error.message));
      }
    }
    if (view === "SALE" && dirty && (editingOrder !== null || cart.length > 0)) {
      navigationModal.confirm({
        title: "Chưa lưu thay đổi",
        content: "Những thay đổi trong Order chưa được lưu. Bạn muốn bỏ thay đổi?",
        okText: "Bỏ thay đổi",
        okButtonProps: { danger: true },
        cancelText: "Ở lại",
        onOk: navigate
      });
    } else {
      navigate();
    }
  }

  return (
    <div
      className={view === "MAP" ? "oc11-pos pos-map-mode"
        : view === "ORDERS" || view === "SALE" ? "oc11-pos pos-order-mode" : "oc11-pos"}
    >
      {contextHolder}
      {navigationModalHolder}
      <header className="pos-topbar">
        <button className="pos-home" type="button" aria-label="Trang chủ Ốc 11"
          onClick={() => setViewSafely(manager ? "DASHBOARD" : "MAP")}>
          {(view === "MAP" || view === "ORDERS" || view === "SALE") && <img src={oc11LogoDataUri} alt="" />}
          <span aria-hidden="true">Ốc 11</span>
        </button>
        <nav className="pos-primary-nav" aria-label="Điều hướng POS">
          {manager && <button type="button" aria-current={view === "DASHBOARD" ? "page" : undefined}
            onClick={() => setViewSafely("DASHBOARD")}>
            <DashboardOutlined aria-hidden="true" /> Tổng quan
          </button>}
          <button type="button"
            aria-current={view === "ORDERS" || view === "SALE" || view === "CHECKOUT" ? "page" : undefined}
            onClick={() => setViewSafely("ORDERS")}>
            <OrderedListOutlined aria-hidden="true" /> Order
          </button>
          <button type="button" aria-current={view === "MAP" ? "page" : undefined}
            onClick={() => setViewSafely("MAP")}>
            <AppstoreOutlined aria-hidden="true" /> Sơ đồ
          </button>
        </nav>
        <div className="pos-topbar-spacer" />
        <CloudSyncBadge />
        <ReceiptImageButton order={lastReceipt} latest pos />
        <PosUtilityMenu
          dark={posTheme === "dark"}
          onToggleTheme={onToggleTheme}
          onAttendance={() => setAttendanceTab("attendance")}
          onAdvance={() => setAttendanceTab("advance")}
          onTransfer={() => setQuickAction("TRANSFER")}
          onPurchase={() => setQuickAction("PURCHASE")}
          onKitchen={() => setKitchenSettingsOpen(true)}
          onPrinters={() => void openPrinterConfig()}
        />
      </header>

      {manager && view === "DASHBOARD" && <PosDashboard key={dashboardRevision} />}

      {view === "MAP" && splitting && (
        <PosTableSplit
          sourceOrder={splitting.order}
          kitchenStatus={splitting.kitchen}
          areas={areas}
          tables={tables}
          initialAreaId={selectedAreaId}
          busy={busy}
          setBusy={setBusy}
          refresh={refresh}
          onCancel={() => {
            if (splitting.order.area_id) setSelectedAreaId(splitting.order.area_id);
            setSplitting(null);
          }}
          onSuccess={(result) => {
            setSplitting(null);
            setLastSplit(result);
            if (result.new_order.area_id) setSelectedAreaId(result.new_order.area_id);
            messageApi.success(
              `Đã tách món sang ${result.new_order.table_name} (${result.new_order.order_code}) — không in bếp.`
            );
            void refresh().catch(() =>
              messageApi.warning("Đã tách bàn. Hãy làm mới sơ đồ để xem trạng thái mới nhất.")
            );
          }}
        />
      )}

      {view === "MAP" && !splitting && (
        <>
          {lastSplit && !moving && (
            <div className="pos-split-banner" role="status">
              <div className="pos-split-banner-text">
                <strong>
                  Đã tách món từ {lastSplit.split.from_table_name} sang {lastSplit.split.to_table_name} ({lastSplit.split.new_order_code}) · {money(lastSplit.split.split_amount)} đ
                </strong>
                <span>Không in phiếu bếp và không in phiếu giảm món.</span>
              </div>
              <div className="pos-split-banner-actions">
                <Button size="small" disabled={busy} onClick={() => {
                  const id = lastSplit.new_order.id;
                  setLastSplit(null);
                  void openExisting(id);
                }}>Mở {lastSplit.split.to_table_name}</Button>
                <Button size="small" type="primary" disabled={busy} onClick={() => {
                  const id = lastSplit.new_order.id;
                  setLastSplit(null);
                  void startCheckout(id);
                }}>Thanh toán {lastSplit.split.to_table_name}</Button>
                <Button size="small" type="text" aria-label="Đóng thông báo tách bàn"
                  onClick={() => setLastSplit(null)}>×</Button>
              </div>
            </div>
          )}
          <PosTableMap
            areas={areas} tables={tables} areaId={selectedAreaId} setArea={setSelectedAreaId}
            moving={moving} setMoving={setMoving} openTable={openTable}
            loading={loading} busy={busy} setBusy={setBusy} refresh={refresh}
          />
        </>
      )}

      {view === "ORDERS" && (
        <main className="pos-order-view">
          <div className="pos-order-toolbar">
            <b>Chờ thanh toán ({orders.length})</b>
            <Button icon={<PosOrderIcon name="reload" />} onClick={() => void refresh()}>Làm mới</Button>
          </div>
          <div className="pos-active-orders">
            {orders.map((order) => (
              <button
                key={order.id}
                type="button"
                disabled={busy}
                className="pos-active-order-card"
                onClick={() => void openExisting(order.id)}
              >
                <div>
                  <strong><PosOrderIcon name="pin" size={19} />{order.area_name} · {order.table_name}</strong>
                  <span>{order.order_code}</span>
                </div>
                <div className="pos-active-order-total">
                  <b>{money(order.total_amount)} đ</b>
                  <span><PosOrderIcon name="time" size={16} />{timeSince(order.order_time)}</span>
                </div>
              </button>
            ))}
            {!orders.length && (
              <div className="pos-empty">
                Chưa có Order nào. Vào Sơ đồ và chọn bàn trống để tạo Order.
              </div>
            )}
          </div>
        </main>
      )}

      {view === "SALE" && (
        <main className="pos-sale-view">
          <section className="pos-menu-side">
            <div className="pos-group-tabs" role="group" aria-label="Nhóm món">
              <button type="button"
                aria-pressed={groupId === null}
                onClick={() => setGroupId(null)}
              >
                Tất cả
              </button>
              {groups.map((group) => (
                <button
                  key={group.id}
                  type="button"
                  aria-pressed={groupId === group.id}
                  onClick={() => setGroupId(group.id)}
                >
                  {group.name}
                </button>
              ))}
            </div>
            <div className="pos-search">
              <h2>Thực đơn</h2>
              <Input
                prefix={<PosOrderIcon name="search" size={19} />}
                allowClear
                placeholder="Tìm món trong thực đơn..."
                value={search}
                onFocus={() => setSearch("")}
                onClick={() => setSearch("")}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <div className="pos-menu-grid" ref={menuGridRef}>
              {filteredMenu.map((item) => {
                const activeOptions = item.options.filter((option) => option.is_active);
                return (
                  <button
                    type="button"
                    key={item.id}
                    className="pos-menu-item"
                    onClick={() => selectMenuItem(item)}
                  >
                    <span className="item-price">
                      {activeOptions.length
                        ? `Từ ${money(Math.min(...activeOptions.map((option) => option.sale_price)))}`
                        : money(item.base_price)}
                    </span>
                    <strong>{item.name}</strong>
                  </button>
                );
              })}
              {!filteredMenu.length && (
                <div className="pos-empty">Không có món phù hợp.</div>
              )}
            </div>
            <div className="pos-menu-scroll-controls">
              <button type="button" aria-label="Cuộn danh sách món lên"
                onClick={() => menuGridRef.current?.scrollBy({ top: -320, behavior: "smooth" })}>
                ▲ Lên
              </button>
              <button type="button" aria-label="Cuộn danh sách món xuống"
                onClick={() => menuGridRef.current?.scrollBy({ top: 320, behavior: "smooth" })}>
                ▼ Xuống
              </button>
            </div>
          </section>

          <section className="pos-cart-side">
            <div className="pos-cart-head">
              <div>
                <strong>
                  {selectedTable
                    ? `${selectedTable.area_name} · ${selectedTable.name}`
                    : "Chọn bàn"}
                </strong>
                <small>
                  <PosOrderIcon name="receipt" size={15} />
                  {editingOrder
                    ? `${editingOrder.order_code} · Đang phục vụ`
                    : "Order mới"}
                </small>
              </div>
              <label className="pos-guest">Khách
                <InputNumber min={0} precision={0} placeholder="—" aria-label="Số khách"
                  disabled={busy} value={guestCount || null} onChange={(value) => {
                    setGuestCount(value ?? 0);
                    setDirty(true);
                  }} />
              </label>
              <span className="pos-cart-status">Chưa thanh toán</span>
            </div>
            <div className="pos-cart-columns">
              <b>Tên món</b>
              <b>SL</b>
              <b>Thành tiền</b>
            </div>
            <div className="pos-cart-lines" ref={cartLinesRef}>
              {cart.map((line) => {
                const expanded = selectedLineKey === line.key;
                return (
                  <div className={`pos-cart-line${expanded ? " expanded" : ""}${flashLineKey === line.key ? " just-added" : ""}`} data-line-key={line.key} key={line.key}>
                    <div className="pos-line-name">
                      <button
                        type="button"
                        className="pos-line-toggle"
                        aria-expanded={expanded}
                        onClick={() => setSelectedLineKey((current) =>
                          current === line.key ? null : line.key
                        )}
                      >
                        <strong>{line.name}</strong>
                        {line.optionName && <em>+ {line.optionName}</em>}
                      </button>
                      {expanded && (
                        <div className="pos-line-details">
                          {line.surcharges.map((extra, index) => (
                            <div className="pos-line-extra" key={index}>
                              <span>+ {extra.name}: {money(extra.amount)} đ</span>
                              <button
                                type="button"
                                aria-label={`Bỏ phụ thu ${extra.name}`}
                                onClick={() => removeLineSurcharge(line.key, index)}
                              >×</button>
                            </div>
                          ))}
                          {line.note && <small className="pos-line-note">{line.note}</small>}
                          <div className="pos-line-tools">
                            <button type="button" onClick={() => openSurcharge(line.key)}>
                              + Phụ thu
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setNoteLineKey(line.key);
                                setNoteDraft(line.note);
                              }}
                            >
                              {line.note ? "Sửa ghi chú" : "+ Ghi chú"}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                    <div className="pos-line-qty">
                      <button type="button" aria-label="Giảm số lượng"
                        onClick={() => updateQuantity(line.key, line.quantity - 1)}>−</button>
                      <InputNumber<number> min={0.01} step={1} controls={false} value={line.quantity}
                        onChange={(value) => {
                          if (value !== null) updateQuantity(line.key, value);
                        }}
                      />
                      <button type="button" aria-label="Tăng số lượng"
                        onClick={() => updateQuantity(line.key, line.quantity + 1)}>+</button>
                    </div>
                    <strong>{money(rowTotal(line))}</strong>
                    <button type="button" className="pos-line-remove" title="Bỏ món"
                      onClick={() => updateQuantity(line.key, 0)}>×</button>
                  </div>
                );
              })}
              {!cart.length && (
                <div className="pos-empty">
                  Chọn món ở phần thực đơn bên trái để lập Order.
                </div>
              )}
            </div>
            <div className="pos-cart-bottom">
              <div className="pos-kitchen-note">
                <label htmlFor="pos-kitchen-note">
                  <PosOrderIcon name="edit" size={17} />Ghi chú gửi bếp (không lưu vào đơn)
                </label>
                <Input.TextArea
                  id="pos-kitchen-note"
                  value={kitchenNote}
                  maxLength={500}
                  autoSize={{ minRows: 1, maxRows: 2 }}
                  onChange={(event) => changeKitchenNote(event.target.value)}
                  placeholder="Ví dụ: bàn cần ra đồ cùng lúc..."
                />
              </div>
              <div className="pos-total">
                <span>Tổng tiền</span>
                <strong>{money(total)} đ</strong>
              </div>
              <div className="pos-create-actions">
                <Button className="pos-kitchen-button" icon={<PosOrderIcon name="chef" size={20} />}
                  disabled={busy || !hasKitchenPending}
                  loading={busy} onClick={sendKitchen}>Gửi bếp</Button>
                <Button danger icon={<PosOrderIcon name="close" />} disabled={busy}
                  onClick={() => setViewSafely("MAP")}>Huỷ</Button>
                <Button className="pos-save-order" icon={<PosOrderIcon name="save" size={19} />}
                  disabled={!cart.length} loading={busy}
                  onClick={() => void saveOrder()}>Lưu</Button>
                <Button className="pos-pay-button" icon={<PosOrderIcon name="wallet" size={19} />}
                  type="primary" disabled={!cart.length || busy}
                  onClick={() => void checkoutFromSale()}>Tính tiền</Button>
              </div>
            </div>
          </section>
        </main>
      )}

      <Modal
        open={optionItem !== null}
        title={optionItem ? `Chọn kiểu chế biến · ${optionItem.name}` : ""}
        width={740}
        footer={null}
        onCancel={() => { optionPickedRef.current = false; setOptionItem(null); }}
        destroyOnClose
      >
        <div className="pos-option-list">
          {optionItem?.options
            .filter((option) => option.is_active)
            .map((option) => (
              <button
                type="button"
                className="pos-option-button"
                key={option.id}
                onClick={() => {
                  if (optionPickedRef.current) return;
                  optionPickedRef.current = true;
                  addItem(optionItem, option);
                }}
              >
                <span className="pos-option-name">{option.service_option_name}</span>
                <strong className="pos-option-price">{money(option.sale_price)} đ</strong>
              </button>
            ))}
        </div>
      </Modal>

      <Modal
        open={noteLineKey !== null}
        title="Ghi chú món"
        okText="Xong"
        cancelText="Hủy"
        onCancel={() => setNoteLineKey(null)}
        onOk={() => {
          setCart((current) =>
            current.map((line) =>
              line.key === noteLineKey
                ? { ...line, note: noteDraft.trim() }
                : line
            )
          );
          setDirty(true);
          setNoteLineKey(null);
        }}
      >
        <Input.TextArea
          rows={3}
          maxLength={300}
          value={noteDraft}
          onChange={(event) => setNoteDraft(event.target.value)}
          placeholder="Ví dụ: ít cay, không hành..."
        />
      </Modal>

      <Modal
        open={surchargeLineKey !== null}
        title="Phụ thu theo món"
        okText="Thêm phụ thu"
        okButtonProps={{ loading: surchargeSaving }}
        cancelText="Đóng"
        onCancel={() => { if (!surchargeSaving) setSurchargeLineKey(null); }}
        onOk={() => void addLineSurcharge()}
        destroyOnClose
      >
        <div className="pos-surcharge-form">
          <label>Phụ thu đã sử dụng</label>
          <Select
            allowClear
            placeholder="Chọn phụ thu cũ hoặc nhập mới"
            value={surchargePresetId}
            onChange={(value: number | undefined) => {
              setSurchargePresetId(value);
              const preset = surchargePresets.find((item) => item.id === value);
              if (preset) {
                setSurchargeName(preset.name);
                setSurchargeAmount(preset.amount);
              }
            }}
            options={surchargePresets.map((preset) => ({
              value: preset.id, label: `${preset.name} – ${money(preset.amount)} đ`
            }))}
          />
          <label>Tên phụ thu</label>
          <Input
            value={surchargeName}
            maxLength={120}
            placeholder="Ví dụ: Thêm sốt, thêm phô mai..."
            onChange={(event) => {
              setSurchargePresetId(undefined);
              setSurchargeName(event.target.value);
            }}
          />
          <label>Số tiền (đ)</label>
          <InputNumber<number>
            min={1}
            step={1000}
            precision={0}
            value={surchargeAmount}
            onChange={(value) => setSurchargeAmount(Number(value ?? 0))}
            style={{ width: "100%" }}
          />
        </div>
      </Modal>

      {attendanceTab && (
        <PosAttendance
          initialTab={attendanceTab}
          onClose={() => setAttendanceTab(null)}
          onAdvanceChanged={() => setDashboardRevision((current) => current + 1)}
        />
      )}
      <PosQuickActions
        action={quickAction}
        onClose={() => setQuickAction(null)}
        onSaved={async () => {
          setDashboardRevision((current) => current + 1);
          if (salesRequested) setAccounts(await getPaymentAccounts());
        }}
      />

      <Modal
        open={kitchenSettingsOpen}
        title="Cấu hình in bếp"
        width={660}
        footer={null}
        destroyOnClose
        onCancel={() => setKitchenSettingsOpen(false)}
      >
        <MenuKitchenPrintSettings inPos />
      </Modal>

      <Modal
        open={printerModalOpen}
        title="Cài đặt máy in POS"
        width={1040}
        onCancel={() => { if (!printerSaving) setPrinterModalOpen(false); }}
        footer={printerTab === "devices" ? [
          <Button key="close" onClick={() => setPrinterModalOpen(false)} disabled={printerSaving}>
            Đóng
          </Button>,
          <Button key="save" type="primary" loading={printerSaving}
            disabled={printerLoading} onClick={() => void savePrinterConfig()}>
            Lưu cấu hình
          </Button>
        ] : [<Button key="close" onClick={() => setPrinterModalOpen(false)}>Đóng</Button>]}
      >
        <Tabs activeKey={printerTab} onChange={setPrinterTab} items={[
          { key: "devices", label: "Máy in", children: <div className="pos-printer-settings">
          <div className="pos-printer-info">Chọn máy in đã cài trên Windows hoặc gõ tên máy in.
            Lưu cấu hình trước khi in thử.</div>
          <label>Máy in bếp</label>
          <div className="pos-printer-picker">
            <AutoComplete
              value={printerSettings.kitchen_printer_name}
              disabled={printerLoading}
              onChange={(name) => setPrinterSettings((current) =>
                ({ ...current, kitchen_printer_name: name }))}
              options={installedPrinters.map((name) => ({ value: name }))}
              placeholder="Chọn hoặc nhập tên máy in bếp"
              allowClear
            />
            <Button onClick={() => void testPrinter("KITCHEN")}
              loading={printerTesting === "KITCHEN"} disabled={printerLoading || printerSaving}>
              In thử
            </Button>
          </div>
          <label>Máy in thu ngân</label>
          <div className="pos-printer-picker">
            <AutoComplete
              value={printerSettings.cashier_printer_name}
              disabled={printerLoading}
              onChange={(name) => setPrinterSettings((current) =>
                ({ ...current, cashier_printer_name: name }))}
              options={installedPrinters.map((name) => ({ value: name }))}
              placeholder="Chọn hoặc nhập tên máy in thu ngân"
              allowClear
            />
            <Button onClick={() => void testPrinter("CASHIER")}
              loading={printerTesting === "CASHIER"} disabled={printerLoading || printerSaving}>
              In thử
            </Button>
          </div>
          <div className="pos-printer-info">
            Gửi bếp luôn in 2 phiếu 80 mm: chế biến ở máy bếp và kiểm đồ
            (có ô tick) ở máy thu ngân. Mỗi lần chỉ in món mới.
            Nếu lỗi sẽ chỉ in bù tại máy chưa in thành công.
          </div>
          <label>Chức năng In phiếu thanh toán in tại</label>
          <Select
            value={printerSettings.print_receipt_targets}
            disabled={printerLoading}
            onChange={(value: PrinterTarget) => setPrinterSettings((current) =>
              ({ ...current, print_receipt_targets: value }))}
            options={[
              { value: "CASHIER", label: "Chỉ máy in thu ngân" },
              { value: "KITCHEN", label: "Chỉ máy in bếp" },
              { value: "BOTH", label: "Cả hai máy" }
            ]}
          />
          <div className="pos-printer-info">
            Chỉ áp dụng khi mẫu Thanh toán chưa chọn máy in riêng ở tab Mẫu in.
            Máy in riêng của từng mẫu được ưu tiên hơn cấu hình chung.
            Khi in lỗi, đơn vẫn được thanh toán và có thể chọn in lại.
          </div>
        </div> },
          { key: "templates", label: "Mẫu in (4 phiếu)", children: <PosPrintTemplateEditor open={printerModalOpen && printerTab === "templates"} /> }
        ]} />
      </Modal>

      <Modal
        open={tableActions !== null}
        title={`${tableActions?.area_name ?? ""} · ${tableActions?.name ?? ""} · Đang phục vụ`}
        onCancel={() => { if (!busy && !cancelLoading) setTableActions(null); }}
        footer={null}
        destroyOnClose
      >
        <div className={`pos-table-actions${manager ? " has-cancel" : ""}`}>
          <strong>{money(tableActions?.open_order_total ?? 0)} đ</strong>
          <Button block className="pos-table-actions-continue" disabled={busy || cancelLoading} onClick={() => {
            const id = tableActions?.open_order_id;
            setTableActions(null);
            if (id) void openExisting(id);
          }}>Tiếp tục order</Button>
          <Button block className="pos-table-actions-move" loading={busy}
            disabled={cancelLoading} onClick={() => void startTableMove()}>
            Chuyển bàn
          </Button>
          <Button block className="pos-table-actions-split" loading={busy}
            disabled={cancelLoading} onClick={() => void startTableSplit()}>
            Tách bàn
          </Button>
          {manager && <Button block danger className="pos-table-actions-cancel"
            disabled={busy || cancelLoading} loading={cancelLoading}
            onClick={() => void openCancelFromTable()}>
            Hủy order
          </Button>}
          <Button block type="primary" className="pos-table-actions-payment" disabled={busy || cancelLoading} onClick={() => {
            const id = tableActions?.open_order_id;
            setTableActions(null);
            if (id) void startCheckout(id);
          }}>Thanh toán</Button>
        </div>
      </Modal>

      <Modal
        open={cancelOrder !== null}
        title={`Hủy toàn bộ ${cancelOrder?.order_code ?? "Order"}?`}
        width={520}
        destroyOnClose
        maskClosable={!cancelSaving}
        closable={!cancelSaving}
        onCancel={() => { if (!cancelSaving) setCancelOrder(null); }}
        footer={[
          <Button key="back" disabled={cancelSaving} onClick={() => setCancelOrder(null)}>
            Không hủy
          </Button>,
          <Button key="confirm" type="primary" danger loading={cancelSaving}
            disabled={!cancelReason.trim()} onClick={() => void submitCancelOrder()}>
            Xác nhận hủy
          </Button>
        ]}
      >
        <div className="pos-cancel-form">
          <p>Order {cancelOrder?.table_name ?? ""} sẽ được lưu lịch sử hủy; bàn trở về trạng thái trống.</p>
          <label htmlFor="pos-cancel-reason">Lý do hủy</label>
          <Input.TextArea id="pos-cancel-reason" value={cancelReason}
            onChange={(event) => setCancelReason(event.target.value)}
            disabled={cancelSaving} maxLength={200} rows={3} />
          {cancelOrder?.kitchen_sent_at && <p className="pos-warning">
            Đơn đã gửi bếp. Hệ thống sẽ in phiếu hủy ở máy bếp.
          </p>}
        </div>
      </Modal>

      {view === "CHECKOUT" && checkoutOrder && (
        <main className="pos-checkout-view">
          <div className="pos-checkout-card">
            <header>
              <div>
                <h2>Thanh toán · {checkoutOrder.area_name} / {checkoutOrder.table_name}</h2>
                <span>{checkoutOrder.order_code}</span>
              </div>
              <Button disabled={busy} onClick={() => { setView("MAP"); setCheckoutOrder(null); }}>← Sơ đồ bàn</Button>
            </header>
            <div className="pos-checkout-items">
              <div className="pos-checkout-heading"><b>Món</b><b>SL</b><b>Thành tiền</b></div>
              {checkoutItems.map((line) => (
                <div className="pos-checkout-item" key={line.id}>
                  <div>
                    <strong>{line.item_name_snapshot}</strong>
                    {line.option_name_snapshot && <small>{line.option_name_snapshot}</small>}
                    {line.note && <small>{line.note}</small>}
                    {line.surcharges.map((extra) =>
                      <small key={extra.id}>+ {extra.name}: {money(extra.amount)} đ</small>)}
                  </div>
                  <b>{line.quantity}</b>
                  <strong>{money(line.total_with_surcharges)} đ</strong>
                </div>
              ))}
              {checkoutOrder.surcharges.map((extra) => (
                <div className="pos-checkout-item" key={`extra-${extra.id}`}>
                  <div>Phụ thu · {extra.name}</div><b>1</b>
                  <strong>{money(extra.amount)} đ</strong>
                </div>
              ))}
            </div>
            <div className="pos-checkout-bottom">
              {(() => {
                const subtotal = checkoutOrder.subtotal_amount ?? (checkoutOrder.total_amount + (checkoutOrder.discount_amount ?? 0));
                const discount = checkoutOrder.discount_amount ?? 0;
                return (
                  <div className="pos-checkout-discount-row">
                    <div className="pos-checkout-discount-info">
                      {discount > 0 && (
                        <>
                          <span>Tiền hàng: <b>{money(subtotal)} đ</b></span>
                          <span className="pos-checkout-discount-amount">
                            Giảm giá{checkoutOrder.discount_reason ? ` (${checkoutOrder.discount_reason})` : ""}: -{money(discount)} đ
                          </span>
                        </>
                      )}
                    </div>
                    <Button size="small" disabled={busy} onClick={openDiscount}>
                      {discount > 0 ? "Sửa giảm giá" : "Giảm giá"}
                    </Button>
                  </div>
                );
              })()}
              <div className="pos-checkout-total"><b>Tổng tiền</b>
                <strong>{money(checkoutOrder.total_amount)} đ</strong></div>
              <div className="pos-checkout-actions">
                <Button disabled={busy} loading={busy}
                  onClick={() => void openExisting(checkoutOrder.id)}>Quay lại Order</Button>
                <Button disabled={busy} loading={busy} onClick={openEstimate}>
                  In tạm tính
                </Button>
                <Button type="primary" disabled={busy} onClick={openPayment}>Thanh toán</Button>
              </div>
            </div>
          </div>
        </main>
      )}

      <Modal
        open={estimateOpen}
        title={`In phiếu tạm tính · ${checkoutOrder?.order_code ?? ""}`}
        width={590}
        onCancel={() => { if (!busy) setEstimateOpen(false); }}
        footer={<Button disabled={busy} onClick={() => setEstimateOpen(false)}>Đóng</Button>}
        destroyOnClose
      >
        <div className="pos-estimate-options">
          <div className="pos-checkout-total"><b>Tổng tiền</b>
            <strong>{money(checkoutOrder?.total_amount ?? 0)} đ</strong></div>
          <Checkbox checked={estimateWithQr} disabled={busy}
            onChange={(event) => setEstimateWithQr(event.target.checked)}>
            In QR chuyển khoản trên phiếu tạm tính
          </Checkbox>
          {estimateWithQr ? <>
            <label htmlFor="pos-estimate-bank">Tài khoản ngân hàng nhận tiền</label>
            <Select<number> id="pos-estimate-bank" value={estimateFundAccountId}
              disabled={busy} placeholder="Chọn tài khoản ngân hàng"
              onChange={setEstimateFundAccountId}
              options={accounts.filter((account) => account.is_active && account.type === "BANK")
                .map((account) => ({ value: account.id,
                  label: `${account.name}${account.account_number ? ` · ${account.account_number}` : ""}` }))} />
            {estimateOpen && checkoutOrder && <PaymentQrPanel
              orderId={checkoutOrder.id} totalAmount={checkoutOrder.total_amount}
              fundAccountId={estimateFundAccountId} busy={busy} onBusyChange={setQrPrintBusy}
              onRefresh={refreshPaymentQrDetails} />}
          </> : <Button type="primary" loading={busy}
            onClick={() => void printEstimate()}>In tạm tính</Button>}
        </div>
      </Modal>

      <Modal
        open={paymentOpen}
        title={`Thanh toán · ${checkoutOrder?.order_code ?? ""}`}
        width={620}
        onCancel={() => { if (!busy) setPaymentOpen(false); }}
        footer={[
          <Button key="back" disabled={busy} onClick={() => {
            if (paymentStep === "CHOICE") setPaymentOpen(false);
            else setPaymentStep("CHOICE");
          }}>{paymentStep === "CHOICE" ? "Đóng" : "Quay lại"}</Button>,
          paymentStep === "CONFIRM" &&
            <Button key="confirm" type="primary" loading={busy && !qrPrinting} disabled={busy}
              onClick={() => void confirmPayment()}>{requestInvoice
                ? paymentMethod === "DEBT" ? "Ghi nợ & lưu yêu cầu HĐĐT"
                  : paymentMethod === "BANK" ? "Xác nhận đã nhận tiền & lưu HĐĐT"
                  : "Thanh toán & lưu yêu cầu HĐĐT"
                : paymentMethod === "BANK" ? "Xác nhận đã nhận tiền"
                : `Xác nhận ${paymentMethod === "DEBT" ? "ghi nợ" : "thanh toán"}`}</Button>,
          paymentStep === "CUSTOMER" && customerId && !customerCreating &&
            <Button key="next" type="primary" onClick={() => setPaymentStep("CONFIRM")}>Tiếp tục</Button>
        ]}
        destroyOnClose
      >
        <div className="pos-checkout-payment">
          <div className="pos-checkout-total"><b>Tổng tiền</b>
            <strong>{money(checkoutOrder?.total_amount ?? 0)} đ</strong></div>
          {paymentStep === "CHOICE" && (
            <>
              <div className="pos-payment-discount-link">
                <Button type="link" size="small" disabled={busy} onClick={openDiscount}>
                  {(checkoutOrder?.discount_amount ?? 0) > 0
                    ? `Giảm -${money(checkoutOrder?.discount_amount ?? 0)} đ · Sửa`
                    : "Giảm giá"}
                </Button>
              </div>
              <div className="pos-payment-method-grid">
                <button type="button" onClick={() => choosePayment("CASH")}>💵<b>Tiền mặt</b></button>
                <button type="button" onClick={() => choosePayment("BANK")}>🏦<b>Chuyển khoản</b></button>
                <button type="button" onClick={() => choosePayment("DEBT")}>📝<b>Ghi nợ</b></button>
              </div>
              {invoiceEnabled && (
                <Checkbox className="invoice-choice" checked={requestInvoice} disabled={busy}
                  onChange={event => setRequestInvoice(event.target.checked)}>
                  Xuất hóa đơn điện tử
                </Checkbox>
              )}
            </>
          )}
          {paymentStep === "CUSTOMER" && (
            <div className="pos-customer-form">
              <strong>Khách hàng ghi nợ</strong>
              <Select<number>
                showSearch allowClear placeholder="Tìm tên, số điện thoại hoặc MST"
                optionFilterProp="label"
                value={customerId}
                onChange={(value) => setCustomerId(value)}
                onSearch={(value) => void loadCustomers(value)}
                options={customers.map((customer) => ({
                  value: customer.id,
                  label: `${customer.name} · ${customer.phone || customer.tax_code || customer.customer_code}`
                }))}
              />
              <Button onClick={() => setCustomerCreating((open) => !open)}>
                {customerCreating ? "Đóng form" : "+ Thêm khách hàng"}
              </Button>
              {customerCreating && (
                <div className="pos-customer-fields">
                  <Select value={customerDraft.customer_type}
                    onChange={(value: PosCustomerInput["customer_type"]) =>
                      setCustomerDraft((prev) => ({ ...prev, customer_type: value }))}
                    options={[{ value: "PERSON", label: "Cá nhân" },
                      { value: "ORGANIZATION", label: "Doanh nghiệp" }]} />
                  {([
                    ["name", "Tên khách hàng / công ty"],
                    ["phone", "Số điện thoại"],
                    ["tax_code", "Mã số thuế"],
                    ["address", "Địa chỉ"],
                    ["email", "Email"],
                    ["contact_name", "Người liên hệ"]
                  ] as const).map(([field, placeholder]) => (
                    <Input key={field} placeholder={placeholder}
                      value={customerDraft[field] ?? ""}
                      onChange={(event) => setCustomerDraft((prev) =>
                        ({ ...prev, [field]: event.target.value }))} />
                  ))}
                  <Button type="primary" loading={busy} onClick={() => void saveCustomer()}>
                    Lưu khách hàng
                  </Button>
                </div>
              )}
            </div>
          )}
          {paymentStep === "CONFIRM" && (
            <div className="pos-payment-fields">
              <strong>{paymentMethod === "CASH" ? "Tiền mặt" :
                paymentMethod === "BANK" ? "Chuyển khoản" : "Ghi nợ"}</strong>
              {paymentMethod === "DEBT" && <div>
                Khách: {customers.find((customer) => customer.id === customerId)?.name
                  ?? checkoutOrder?.customer_name ?? "Chưa chọn"}
              </div>}
              {paymentMethod !== "DEBT" && (
                <>
                  <label htmlFor="pos-payment-fund">Quỹ / tài khoản nhận tiền</label>
                  <Select id="pos-payment-fund" value={paymentFundAccountId} disabled={busy}
                    onChange={setPaymentFundAccountId}
                    options={accounts.filter((account) => account.is_active &&
                      account.type === paymentAccountType).map((account) =>
                      ({ value: account.id, label: `${account.name}${account.type === "BANK" && account.account_number ? ` · ${account.account_number}` : ""}` }))} />
                  {paymentOpen && paymentMethod === "BANK" && checkoutOrder && <PaymentQrPanel
                    orderId={checkoutOrder.id} totalAmount={checkoutOrder.total_amount}
                    fundAccountId={paymentFundAccountId} busy={busy} onBusyChange={setQrPrintBusy}
                    onRefresh={refreshPaymentQrDetails} />}
                  <label htmlFor="pos-payment-received">Tiền thực thu (đ)</label>
                  <InputNumber<number> id="pos-payment-received" min={0} precision={0} value={paymentAmount} disabled={busy}
                    onChange={(value) => setPaymentAmount(Number(value ?? 0))} />
                  <small>Chênh lệch: {money(paymentAmount - (checkoutOrder?.total_amount ?? 0))} đ</small>
                  {paymentMethod === "BANK" && <small>
                    Nhập số tiền thực tế đã nhận sau khi kiểm tra ngân hàng. Số tiền trong QR luôn là tổng hóa đơn.
                  </small>}
                </>
              )}
              {requestInvoice && (
                <div className="pos-invoice-draft-notice">
                  Sẽ đánh dấu chờ xuất HĐĐT để xử lý trên Web quản lý.
                </div>
              )}
            </div>
          )}
        </div>
      </Modal>

      {(() => {
        const subtotal = checkoutOrder
          ? (checkoutOrder.subtotal_amount ?? (checkoutOrder.total_amount + (checkoutOrder.discount_amount ?? 0)))
          : 0;
        const currentDiscount = checkoutOrder?.discount_amount ?? 0;
        const previewDiscount = discountMode === "PERCENT"
          ? Math.round((subtotal * Math.min(100, Math.max(0, Number(discountInput) || 0))) / 100)
          : Math.min(subtotal, Math.max(0, Math.round(Number(discountInput) || 0)));
        const rem1k = subtotal % 1000;
        const rem10k = subtotal % 10000;
        return (
          <Modal
            open={discountOpen}
            title={`Giảm giá · ${checkoutOrder?.order_code ?? ""}`}
            width={460}
            onCancel={() => { if (!discountSaving) setDiscountOpen(false); }}
            destroyOnClose
            footer={[
              currentDiscount > 0 && (
                <Button key="clear" danger disabled={discountSaving}
                  onClick={() => void saveDiscount(0, null)}>
                  Bỏ giảm giá
                </Button>
              ),
              <Button key="cancel" disabled={discountSaving} onClick={() => setDiscountOpen(false)}>
                Hủy bỏ
              </Button>,
              <Button key="ok" type="primary" loading={discountSaving}
                onClick={() => void saveDiscount()}>
                Đồng ý
              </Button>
            ]}
          >
            <div className="pos-discount-form">
              <div className="pos-discount-radio-row">
                <label>Khuyến mại theo</label>
                <Radio.Group
                  value={discountMode}
                  disabled={discountSaving}
                  onChange={(event) => {
                    const next = event.target.value as "AMOUNT" | "PERCENT";
                    setDiscountMode(next);
                    setDiscountInput(0);
                  }}
                >
                  <Radio value="AMOUNT">Số tiền</Radio>
                  <Radio value="PERCENT">Phần trăm</Radio>
                </Radio.Group>
              </div>
              <div className="pos-discount-input-stack">
                <div className="pos-discount-input-line">
                  <label htmlFor="pos-discount-value">
                    {discountMode === "AMOUNT" ? "Số tiền (đ)" : "Phần trăm (%)"}
                  </label>
                  <InputNumber<number>
                    id="pos-discount-value"
                    autoFocus
                    min={0}
                    max={discountMode === "PERCENT" ? 100 : subtotal}
                    precision={discountMode === "AMOUNT" ? 0 : 2}
                    value={discountInput}
                    disabled={discountSaving}
                    onChange={(value) => setDiscountInput(Number(value ?? 0))}
                  />
                </div>
                {discountMode === "AMOUNT" && (rem1k > 0 || rem10k > 0) && (
                  <div className="pos-discount-chips">
                    {rem1k > 0 && (
                      <Button size="small" disabled={discountSaving} onClick={() => {
                        setDiscountMode("AMOUNT");
                        setDiscountInput(rem1k);
                        if (!discountReason.trim()) setDiscountReason("Làm tròn");
                      }}>
                        Làm tròn {money(subtotal - rem1k)} (-{money(rem1k)} đ)
                      </Button>
                    )}
                    {rem10k > 0 && rem10k !== rem1k && (
                      <Button size="small" disabled={discountSaving} onClick={() => {
                        setDiscountMode("AMOUNT");
                        setDiscountInput(rem10k);
                        if (!discountReason.trim()) setDiscountReason("Làm tròn");
                      }}>
                        Làm tròn {money(subtotal - rem10k)} (-{money(rem10k)} đ)
                      </Button>
                    )}
                  </div>
                )}
              </div>
              <div className="pos-discount-input-stack">
                <div className="pos-discount-row">
                  <label htmlFor="pos-discount-reason">Lý do</label>
                  <Input
                    id="pos-discount-reason"
                    maxLength={200}
                    placeholder="Ví dụ: Làm tròn, Khách quen..."
                    value={discountReason}
                    disabled={discountSaving}
                    onChange={(event) => setDiscountReason(event.target.value)}
                  />
                </div>
                <div className="pos-discount-chips">
                  {["Làm tròn", "Khách quen", "Ưu đãi"].map((label) => (
                    <Tag key={label} style={{ cursor: "pointer" }}
                      onClick={() => { if (!discountSaving) setDiscountReason(label); }}>
                      {label}
                    </Tag>
                  ))}
                </div>
              </div>
              <div className="pos-discount-summary">
                <div><span>Thành tiền</span><b>{money(subtotal)} đ</b></div>
                <div><span>Giảm giá</span><span className="pos-checkout-discount-amount">-{money(previewDiscount)} đ</span></div>
                <div className="pos-discount-summary-total">
                  <b>Còn phải thu</b>
                  <strong>{money(Math.max(0, subtotal - previewDiscount))} đ</strong>
                </div>
              </div>
            </div>
          </Modal>
        );
      })()}
    </div>
  );
}
