import { useToday } from "./dashboardData";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLatestRequest } from "./useLatestRequest";
import {
  Alert,
  Button,
  Card,
  Input,
  InputNumber,
  message,
  Modal,
  Select,
  Space,
  Table,
  Tag,
  Typography
} from "antd";
import type { TableProps } from "antd";
import ReceiptImageButton from "./ReceiptImageButton";
import OrderRevisions from "./reports/OrderRevisions";

import { purchaseSyncId } from "./purchaseSyncId";
import {
  ApiError,
  checkoutSale,
  createSurchargePreset,
  getFundAccounts,
  getPosCustomers,
  createPosCustomer,
  getMenuItems,
  getSaleOrder,
  getSaleOrdersPage,
  type OrderTotals,
  type SaleOrderFilters,
  getSurchargePresets,
  paySaleOrder,
  updateSaleOrder,
  voidSaleOrder
} from "./api";
import type {
  FundAccount,
  FundAccountType,
  MenuItem,
  MenuItemOption,
  PosCustomer,
  PosCustomerInput,
  SaleOrder,
  SurchargePreset
} from "./types";

const { Title, Text } = Typography;

type CartSurcharge = {
  key: string;
  name: string;
  amount: number;
};

type CartLine = {
  key: string;
  id?: number;
  note?: string | null;
  menu_item_id: number;
  menu_item_option_id: number | null;
  item_name: string;
  option_name: string | null;
  unit_name: string;
  quantity: number;
  unit_price: number;
  surcharges: CartSurcharge[];
};

let surchargeSequence = 0;

function nextSurchargeKey() {
  surchargeSequence += 1;
  return `surcharge-${surchargeSequence}`;
}

function surchargeTotal(surcharges: CartSurcharge[]) {
  return surcharges.reduce((sum, surcharge) => sum + surcharge.amount, 0);
}

function money(value: number) {
  return new Intl.NumberFormat("vi-VN").format(Math.round(value));
}

function formatDateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(date);
}

function cartKey(menuItemId: number, optionId: number | null) {
  return `${menuItemId}:${optionId ?? "base"}`;
}

type SalesPeriod =
  | "TODAY"
  | "YESTERDAY"
  | "MONTH"
  | "QUARTER"
  | "YEAR"
  | "CUSTOM";

function dateKey(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function periodRange(
  day: string,
  period: SalesPeriod,
  customFrom = "",
  customTo = ""
): { from: string; to: string } {
  const today = new Date(day + "T00:00:00");

  if (period === "CUSTOM") {
    return { from: customFrom, to: customTo };
  }

  let from = new Date(today);
  let to = new Date(today);

  if (period === "YESTERDAY") {
    from.setDate(from.getDate() - 1);
    to = new Date(from);
  } else if (period === "MONTH") {
    from = new Date(today.getFullYear(), today.getMonth(), 1);
  } else if (period === "QUARTER") {
    const quarterStartMonth = Math.floor(today.getMonth() / 3) * 3;
    from = new Date(today.getFullYear(), quarterStartMonth, 1);
  } else if (period === "YEAR") {
    from = new Date(today.getFullYear(), 0, 1);
  }

  return { from: dateKey(from), to: dateKey(to) };
}

function toLocalDateTimeInput(value: string | Date) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const offsetMs = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16);
}

function periodLabel(period: SalesPeriod) {
  if (period === "TODAY") return "Hôm nay";
  if (period === "YESTERDAY") return "Hôm qua";
  if (period === "MONTH") return "Tháng này";
  if (period === "QUARTER") return "Quý này";
  if (period === "YEAR") return "Năm nay";
  return "Tùy chọn";
}

const checkoutChoices = [
  { mode: "OPEN", label: "LƯU CHỜ THANH TOÁN" },
  { mode: "DEBT", label: "GHI NỢ" },
  { mode: "PAID", label: "THANH TOÁN" }
] as const;
type CheckoutMode = typeof checkoutChoices[number]["mode"];

export function SalesPosPage({
  onOpenOrders,
  editingOrder,
  onEditDone
}: {
  onOpenOrders?: () => void;
  editingOrder?: SaleOrder | null;
  onEditDone?: () => void;
}) {
  const [menuItems, setMenuItems] = useState<MenuItem[]>([]);
  const [accounts, setAccounts] = useState<FundAccount[]>([]);
  const [surchargePresets, setSurchargePresets] = useState<SurchargePreset[]>([]);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [search, setSearch] = useState("");
  const [group, setGroup] = useState<string>("ALL");
  const [accountType, setAccountType] = useState<FundAccountType>("CASH");
  const [fundAccountId, setFundAccountId] = useState<number>();
  const [actualReceived, setActualReceived] = useState<number>(0);
  const [actualTouched, setActualTouched] = useState(false);
  const [editPaymentStatus, setEditPaymentStatus] =
    useState<"OPEN" | "DEBT" | "PAID">("OPEN");
  const [optionItem, setOptionItem] = useState<MenuItem | null>(null);
  const [orderSurcharges, setOrderSurcharges] = useState<CartSurcharge[]>([]);
  const [surchargeTarget, setSurchargeTarget] = useState<
    { type: "ITEM"; lineKey: string } | { type: "ORDER" } | null
  >(null);
  const [surchargeName, setSurchargeName] = useState("");
  const [surchargeAmount, setSurchargeAmount] = useState<number>(0);
  const [surchargePresetId, setSurchargePresetId] = useState<number>();
  const [lastReceipt, setLastReceipt] = useState<SaleOrder | null>(null);
  const [saving, setSaving] = useState<CheckoutMode | null>(null);
  const checkoutId = useRef<string | null>(null);
  const checkoutButtons = useRef<HTMLDivElement>(null);
  const [checkoutWarning, setCheckoutWarning] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadedEditOrderId, setLoadedEditOrderId] = useState<number | null>(null);
  const [orderTimeLocal, setOrderTimeLocal] = useState(() =>
    toLocalDateTimeInput(new Date())
  );
  const [customers, setCustomers] = useState<PosCustomer[]>([]);
  const [customerId, setCustomerId] = useState<number | undefined>();
  const [creatingCustomer, setCreatingCustomer] = useState(false);
  const [customerSaving, setCustomerSaving] = useState(false);
  const [customerDraft, setCustomerDraft] = useState<PosCustomerInput>({
    customer_type: "PERSON", name: "", phone: null, tax_code: null,
    address: null, email: null, contact_name: null
  });
  const [messageApi, messageContext] = message.useMessage();
  const [modal, modalContext] = Modal.useModal();
  const beginCustomers = useLatestRequest();

  useEffect(() => {
    if (checkoutWarning) checkoutButtons.current?.scrollIntoView({ block: "nearest" });
  }, [checkoutWarning]);

  useEffect(() => {
    let cancelled = false;
    const customersCurrent = beginCustomers();
    async function load() {
      setLoading(true);
      try {
        const [menu, funds, presets, customersList] = await Promise.all([
          getMenuItems(),
          getFundAccounts(),
          getSurchargePresets(),
          getPosCustomers()
        ]);
        if (cancelled) return;
        setMenuItems(menu.filter((item) => item.is_active));
        setAccounts(funds);
        setSurchargePresets(presets);
        if (customersCurrent()) setCustomers(customersList);
        const preferred =
          funds.find(
            (account) =>
              account.is_active &&
              account.type === "CASH" &&
              account.is_default
          ) ??
          funds.find(
            (account) => account.is_active && account.type === "CASH"
          ) ??
          funds.find((account) => account.is_active);
        if (preferred) {
          setAccountType(preferred.type);
          setFundAccountId(preferred.id);
        }
      } catch (error) {
        if (cancelled) return;
        messageApi.error(
          error instanceof Error ? error.message : "Không tải được dữ liệu bán hàng."
        );
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (
      !editingOrder ||
      accounts.length === 0 ||
      loadedEditOrderId === editingOrder.id
    ) {
      return;
    }

    if (!editingOrder.can_edit) {
      messageApi.error("Đơn đã phát hành hóa đơn điện tử hoặc đã xóa.");
      onEditDone?.();
      return;
    }

    const missingMenuItem = editingOrder.items.find(
      (item) => item.menu_item_id === null
    );
    if (missingMenuItem) {
      messageApi.error(
        "Đơn có món đã bị xóa khỏi thực đơn nên không thể sửa trực tiếp."
      );
      onEditDone?.();
      return;
    }

    setCart(
      editingOrder.items.map((item) => ({
        key: `saved-${item.id}`,
        id: item.id,
        note: item.note,
        menu_item_id: item.menu_item_id as number,
        menu_item_option_id: item.menu_item_option_id,
        item_name: item.item_name_snapshot,
        option_name: item.option_name_snapshot,
        unit_name: item.unit_name_snapshot,
        quantity: item.quantity,
        unit_price: item.unit_price,
        surcharges: item.surcharges.map((surcharge) => ({
          key: `saved-item-surcharge-${surcharge.id}`,
          name: surcharge.name,
          amount: surcharge.amount
        }))
      }))
    );
    setOrderSurcharges(
      editingOrder.surcharges.map((surcharge) => ({
        key: `saved-order-surcharge-${surcharge.id}`,
        name: surcharge.name,
        amount: surcharge.amount
      }))
    );

    const paidAccount = accounts.find(
      (account) => account.id === editingOrder.fund_account_id
    );
    if (paidAccount) {
      setAccountType(paidAccount.type);
      setFundAccountId(paidAccount.id);
    }

    setEditPaymentStatus(
      editingOrder.status === "OPEN" ? "OPEN" :
        editingOrder.settlement_status === "DEBT" ? "DEBT" : "PAID"
    );
    setCustomerId(editingOrder.customer_id ?? undefined);
    setActualReceived(
      editingOrder.actual_received_amount ?? editingOrder.total_amount
    );
    setActualTouched(editingOrder.status === "PAID" && editingOrder.settlement_status === "PAID");
    setOrderTimeLocal(toLocalDateTimeInput(editingOrder.order_time));
    setLoadedEditOrderId(editingOrder.id);
  }, [
    accounts,
    editingOrder,
    loadedEditOrderId,
    messageApi,
    onEditDone
  ]);

  useEffect(() => {
    if (editingOrder || loadedEditOrderId === null) return;

    setCart([]);
    setOrderSurcharges([]);
    setSurchargeTarget(null);
    setSurchargePresetId(undefined);
    setSurchargeName("");
    setSurchargeAmount(0);
    setActualTouched(false);
    setActualReceived(0);
    setEditPaymentStatus("OPEN");
    setCustomerId(undefined);
    setOrderTimeLocal(toLocalDateTimeInput(new Date()));

    const preferred =
      accounts.find(
        (account) =>
          account.is_active &&
          account.type === "CASH" &&
          account.is_default
      ) ??
      accounts.find(
        (account) => account.is_active && account.type === "CASH"
      ) ??
      accounts.find((account) => account.is_active);
    if (preferred) {
      setAccountType(preferred.type);
      setFundAccountId(preferred.id);
    } else {
      setFundAccountId(undefined);
    }

    setLoadedEditOrderId(null);
  }, [accounts, editingOrder, loadedEditOrderId]);

  const groups = useMemo(
    () =>
      Array.from(
        new Set(menuItems.map((item) => item.menu_group_name))
      ).sort((a, b) => a.localeCompare(b, "vi")),
    [menuItems]
  );

  const visibleMenu = useMemo(() => {
    const keyword = search.trim().toLocaleLowerCase("vi");
    return menuItems.filter((item) => {
      if (group !== "ALL" && item.menu_group_name !== group) return false;
      if (!keyword) return true;
      return (
        item.name.toLocaleLowerCase("vi").includes(keyword) ||
        item.menu_group_name.toLocaleLowerCase("vi").includes(keyword)
      );
    });
  }, [menuItems, group, search]);

  const activeAccounts = useMemo(
    () =>
      accounts.filter(
        (account) => account.is_active && account.type === accountType
      ),
    [accounts, accountType]
  );

  const total = useMemo(
    () =>
      cart.reduce(
        (sum, line) =>
          sum +
          Math.round(line.quantity * line.unit_price) +
          surchargeTotal(line.surcharges),
        0
      ) + surchargeTotal(orderSurcharges),
    [cart, orderSurcharges]
  );

  const editingDebt = editingOrder?.status === "PAID" && editingOrder.settlement_status === "DEBT";
  const due = Math.round(total) - (editingDebt ? editingOrder.actual_received_amount ?? 0 : 0);
  useEffect(() => {
    if (!actualTouched) setActualReceived(Math.max(0, due));
  }, [due, actualTouched]);

  const addLine = (item: MenuItem, option: MenuItemOption | null) => {
    const key = cartKey(item.id, option?.id ?? null);
    setCart((current) => {
      const existing = current.find((line) =>
        line.menu_item_id === item.id && line.menu_item_option_id === (option?.id ?? null)
      );
      if (existing) {
        return current.map((line) =>
          line.key === existing.key
            ? { ...line, quantity: line.quantity + 1 }
            : line
        );
      }
      return [
        ...current,
        {
          key,
          menu_item_id: item.id,
          menu_item_option_id: option?.id ?? null,
          item_name: item.name,
          option_name: option?.service_option_name ?? null,
          unit_name: item.sale_unit_name,
          quantity: 1,
          unit_price: option?.sale_price ?? item.base_price,
          surcharges: []
        }
      ];
    });
    setOptionItem(null);
  };

  const chooseItem = (item: MenuItem) => {
    const options = item.options.filter((option) => option.is_active);
    if (options.length) {
      setOptionItem(item);
      return;
    }
    addLine(item, null);
  };

  const changeQuantity = (key: string, quantity: number) => {
    if (quantity <= 0) {
      setCart((current) => current.filter((line) => line.key !== key));
      return;
    }
    setCart((current) =>
      current.map((line) =>
        line.key === key ? { ...line, quantity } : line
      )
    );
  };

  const openItemSurcharge = (lineKey: string) => {
    setSurchargePresetId(undefined);
    setSurchargeName("");
    setSurchargeAmount(0);
    setSurchargeTarget({ type: "ITEM", lineKey });
  };

  const openOrderSurcharge = () => {
    setSurchargePresetId(undefined);
    setSurchargeName("");
    setSurchargeAmount(0);
    setSurchargeTarget({ type: "ORDER" });
  };

  const selectSurchargePreset = (presetId: number | undefined) => {
    setSurchargePresetId(presetId);
    const preset = surchargePresets.find((item) => item.id === presetId);
    if (preset) {
      setSurchargeName(preset.name);
      setSurchargeAmount(preset.amount);
    }
  };

  const startNewSurcharge = () => {
    setSurchargePresetId(undefined);
    setSurchargeName("");
    setSurchargeAmount(0);
  };

  const addSurcharge = async () => {
    const name = surchargeName.trim();
    const amount = Math.round(Number(surchargeAmount || 0));
    if (!name) {
      messageApi.warning("Nhập tên phụ thu.");
      return;
    }
    if (amount <= 0) {
      messageApi.warning("Số tiền phụ thu phải lớn hơn 0.");
      return;
    }

    const knownPreset = surchargePresets.find(
      (item) => item.name.trim().toLocaleLowerCase("vi") === name.toLocaleLowerCase("vi")
    );
    if (!knownPreset) {
      try {
        const saved = await createSurchargePreset({ name, amount });
        setSurchargePresets((current) => {
          const exists = current.some((item) => item.id === saved.id);
          return exists ? current : [...current, saved].sort((a, b) =>
            a.name.localeCompare(b.name, "vi")
          );
        });
      } catch (error) {
        messageApi.error(
          error instanceof Error ? error.message : "Không lưu được phụ thu dùng nhanh."
        );
        return;
      }
    }

    const surcharge: CartSurcharge = {
      key: nextSurchargeKey(),
      name,
      amount
    };

    if (surchargeTarget?.type === "ITEM") {
      setCart((current) =>
        current.map((line) =>
          line.key === surchargeTarget.lineKey
            ? { ...line, surcharges: [...line.surcharges, surcharge] }
            : line
        )
      );
    } else if (surchargeTarget?.type === "ORDER") {
      setOrderSurcharges((current) => [...current, surcharge]);
    }

    setSurchargeTarget(null);
    setSurchargePresetId(undefined);
    setSurchargeName("");
    setSurchargeAmount(0);
  };

  const removeItemSurcharge = (lineKey: string, surchargeKey: string) => {
    setCart((current) =>
      current.map((line) =>
        line.key === lineKey
          ? {
              ...line,
              surcharges: line.surcharges.filter(
                (surcharge) => surcharge.key !== surchargeKey
              )
            }
          : line
      )
    );
  };

  const removeOrderSurcharge = (surchargeKey: string) => {
    setOrderSurcharges((current) =>
      current.filter((surcharge) => surcharge.key !== surchargeKey)
    );
  };

  const changeAccountType = (nextType: FundAccountType) => {
    setAccountType(nextType);
    const preferred =
      accounts.find(
        (account) =>
          account.is_active &&
          account.type === nextType &&
          account.is_default
      ) ??
      accounts.find(
        (account) => account.is_active && account.type === nextType
      );
    setFundAccountId(preferred?.id);
  };

  const searchCustomers = async (term: string) => {
    const isCurrent = beginCustomers();
    try {
      const result = await getPosCustomers(term);
      if (isCurrent()) setCustomers(result);
    } catch (error) {
      if (!isCurrent()) return;
      messageApi.error(error instanceof Error ? error.message : "Không tìm được khách hàng.");
    }
  };

  const saveCustomer = async () => {
    if (!customerDraft.name.trim()) {
      messageApi.warning("Nhập tên khách hàng.");
      return;
    }
    if (customerDraft.tax_code?.trim() && !customerDraft.address?.trim()) {
      messageApi.warning("Nhập địa chỉ khi có mã số thuế.");
      return;
    }
    setCustomerSaving(true);
    try {
      const added = await createPosCustomer(customerDraft);
      beginCustomers(); // Ignore any search started before the customer was added.
      setCustomers((current) => [added, ...current.filter((row) => row.id !== added.id)]);
      setCustomerId(added.id);
      setCreatingCustomer(false);
      setCustomerDraft({
        customer_type: "PERSON", name: "", phone: null, tax_code: null,
        address: null, email: null, contact_name: null
      });
      messageApi.success("Đã thêm khách hàng.");
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không thêm được khách hàng.");
    } finally {
      setCustomerSaving(false);
    }
  };

  const checkout = async (mode: CheckoutMode) => {
    if (saving) return;
    if (!cart.length) {
      messageApi.warning("Chưa có món trong đơn.");
      return;
    }

    const target = editingOrder ? editPaymentStatus : mode;
    if (target === "DEBT" && !customerId) {
      messageApi.warning("Ghi nợ phải chọn khách hàng để theo dõi công nợ.");
      return;
    }
    if (target === "PAID" && !fundAccountId) {
      messageApi.warning("Chọn quỹ/tài khoản nhận tiền.");
      return;
    }

    if (target === "PAID" && total > 0 && actualReceived <= 0) {
      messageApi.warning("Tiền thực thu phải lớn hơn 0.");
      return;
    }

    const parsedOrderTime = new Date(orderTimeLocal);
    if (!orderTimeLocal || Number.isNaN(parsedOrderTime.getTime())) {
      messageApi.warning("Chọn thời gian hóa đơn hợp lệ.");
      return;
    }

    const orderTime = orderTimeLocal.length === 16 ? `${orderTimeLocal}:00` : orderTimeLocal;
    const orderPayload = {
      customer_id: customerId ?? null,
      items: cart.map((line) => ({
        id: line.id,
        note: line.note,
        menu_item_id: line.menu_item_id,
        menu_item_option_id: line.menu_item_option_id,
        quantity: line.quantity,
        surcharges: line.surcharges.map((surcharge) => ({
          name: surcharge.name,
          amount: surcharge.amount
        }))
      })),
      surcharges: orderSurcharges.map((surcharge) => ({
        name: surcharge.name,
        amount: surcharge.amount
      })),
      fund_account_id: target === "PAID" ? fundAccountId ?? null : null,
      actual_received_amount: target === "PAID" ? Math.round(actualReceived) : null
    };

    setSaving(mode);
    try {
      if (editingOrder) {
        const reopening = editingOrder.status === "PAID" && target === "OPEN";
        if (reopening) {
          const received = editingOrder.actual_received_amount ?? (editingDebt ? 0 : editingOrder.total_amount);
          const effect = (editingDebt ? "Đơn sẽ được gỡ khỏi công nợ của khách hàng. " : "") +
            (received > 0 ? `Hủy toàn bộ phiếu thu và trừ tổng cộng ${money(received)} đ khỏi các quỹ đã nhận. ` : "");
          const confirmed = await modal.confirm({
            title: `Mở lại đơn ${editingOrder.order_code}?`,
            content: `${effect}Đơn sẽ trở về trạng thái chờ thanh toán.`,
            okText: "Mở lại đơn",
            cancelText: "Giữ nguyên",
            okButtonProps: { danger: true },
            autoFocusButton: "cancel"
          });
          if (!confirmed) return;
        }
        const updated = await updateSaleOrder(editingOrder.id, {
          ...orderPayload,
          // Preserve the exact timestamp when the minute-precision input was untouched.
          order_time: orderTimeLocal === toLocalDateTimeInput(editingOrder.order_time) ? undefined : orderTime,
          note: editingOrder.note ?? null,
          settlement_target: target,
          expected_version: editingOrder.version,
          allow_reopen_paid: reopening || undefined
        });
        if (updated.receipt_image_saved === false)
          messageApi.warning("Đã sửa đơn nhưng chưa cập nhật được ảnh trong thư mục hóa đơn.", 7);
        messageApi.success(
          updated.status === "OPEN"
            ? `Đã lưu ${updated.order_code} chờ thanh toán.`
            : updated.settlement_status === "DEBT"
              ? `Đơn ${updated.order_code} còn nợ ${money(updated.debt_remaining)} đ.`
              : `Đã cập nhật thanh toán ${updated.order_code}. Quỹ và kho đã cân lại.`
        );
        onEditDone?.();
        return;
      }

      // Keep the same key on retries, even if someone edits the cart after a lost response.
      checkoutId.current ??= purchaseSyncId();
      const created = await checkoutSale({
        ...orderPayload,
        client_sync_id: checkoutId.current,
        order_time: orderTime,
        settlement: target === "PAID" ? accountType : target,
        expected_total_amount: total
      });
      checkoutId.current = null;
      setCheckoutWarning("");
      if (created.status === "OPEN") {
        messageApi.success(`Đã lưu ${created.order_code} chờ thanh toán. Chưa ghi nợ.`);
      } else if (created.settlement_status === "DEBT") {
        messageApi.success(`Đã ghi nợ ${created.order_code}. Chưa thu tiền vào quỹ.`);
      } else {
        setLastReceipt(created);
        if (created.receipt_image_saved === false)
          messageApi.warning("Đã thu tiền nhưng chưa tự lưu được ảnh. Chọn Ảnh hóa đơn để tải lại.", 7);
        messageApi.success(`Đã thanh toán ${created.order_code}.`);
      }

      setCart([]);
      setOrderSurcharges([]);
      setCustomerId(undefined);
      setActualTouched(false);
      setActualReceived(0);
      setOrderTimeLocal(toLocalDateTimeInput(new Date()));
    } catch (error) {
      if (!editingOrder && error instanceof ApiError && error.detail?.code === "SALE_CHECKOUT_CONFLICT") {
        setCheckoutWarning(error.message);
      } else if (!editingOrder && (!(error instanceof ApiError) || error.status === 408 || (error.status ?? 500) >= 500)) {
        const label = checkoutChoices.find((choice) => choice.mode === mode)?.label;
        setCheckoutWarning(
          `Chưa rõ kết quả. Giữ nguyên đơn và bấm lại “${label}”. Nếu rời trang, hãy kiểm tra danh sách trước khi lập lại.`
        );
      } else {
        setCheckoutWarning("");
        messageApi.error(error instanceof Error ? error.message : "Không sửa được đơn bán.");
      }
    } finally {
      setSaving(null);
    }
  };

  return (
    <>
      {messageContext}
      {modalContext}
      <div className="page-heading sales-heading">
        <div>
          <Title level={2}>
            {editingOrder ? `Sửa đơn ${editingOrder.order_code}` : "Bán hàng"}
          </Title>
          <Text type="secondary">
            {editingOrder
              ? "Đơn chưa xuất hóa đơn điện tử: có thể sửa món, số lượng, phụ thu và tiền thực thu."
              : "Lưu chờ thanh toán, ghi nợ có khách hàng, hoặc thanh toán ngay. Tất cả cùng hệ thống đơn bán và kho."}
          </Text>
        </div>
        <Space wrap>
          <ReceiptImageButton order={lastReceipt} latest />
          {onOpenOrders && <Button onClick={onOpenOrders}>Đơn bán hàng</Button>}
        </Space>
      </div>

      <div className="sales-pos-layout" inert={Boolean(saving && !editingOrder)}>
        <Card className="sales-menu-panel" loading={loading}>
          <div className="sales-menu-toolbar">
            <Input.Search
              allowClear
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Tìm món..."
            />
            <Select
              value={group}
              onChange={setGroup}
              options={[
                { value: "ALL", label: "Tất cả nhóm" },
                ...groups.map((name) => ({ value: name, label: name }))
              ]}
            />
          </div>

          <div className="sales-menu-grid">
            {visibleMenu.map((item) => {
              const activeOptions = item.options.filter(
                (option) => option.is_active
              );
              const fromPrice = activeOptions.length
                ? Math.min(...activeOptions.map((option) => option.sale_price))
                : item.base_price;
              return (
                <button
                  className="sales-menu-card"
                  type="button"
                  key={item.id}
                  onClick={() => chooseItem(item)}
                >
                  <strong>{item.name}</strong>
                  <span>{item.menu_group_name}</span>
                  <b>{money(fromPrice)} đ</b>
                  {activeOptions.length > 0 && (
                    <small>{activeOptions.length} kiểu chế biến</small>
                  )}
                </button>
              );
            })}
            {!visibleMenu.length && (
              <div className="sales-empty-menu">Không có món phù hợp.</div>
            )}
          </div>
        </Card>

        <Card
          className="sales-cart-panel"
          title={editingOrder ? `Đang sửa ${editingOrder.order_code}` : "Đơn hiện tại"}
        >
          <div style={{ marginBottom: 12 }}>
            <Text type="secondary">Thời gian hóa đơn</Text>
            <Input
              type="datetime-local"
              value={orderTimeLocal}
              onChange={(event) => setOrderTimeLocal(event.target.value)}
              disabled={Boolean(editingOrder?.has_einvoice)}
            />
          </div>
          <div className="sales-cart-lines">
            {cart.map((line) => (
              <div className="sales-cart-line" key={line.key}>
                <div className="sales-cart-name">
                  <strong>{line.item_name}</strong>
                  <Text type="secondary">
                    {line.option_name ?? line.unit_name}
                  </Text>
                  <div className="sales-line-surcharge-list">
                    {line.surcharges.map((surcharge) => (
                      <span
                        className="sales-surcharge-chip"
                        key={surcharge.key}
                      >
                        + {surcharge.name}: {money(surcharge.amount)} đ
                        <button
                          type="button"
                          aria-label={`Xóa phụ thu ${surcharge.name}`}
                          onClick={() =>
                            removeItemSurcharge(line.key, surcharge.key)
                          }
                        >
                          ×
                        </button>
                      </span>
                    ))}
                    <Button
                      type="link"
                      size="small"
                      className="sales-add-surcharge"
                      onClick={() => openItemSurcharge(line.key)}
                    >
                      + Phụ thu
                    </Button>
                  </div>
                </div>
                <div className="sales-cart-qty">
                  <Button
                    onClick={() =>
                      changeQuantity(line.key, line.quantity - 1)
                    }
                  >
                    −
                  </Button>
                  <InputNumber<number>
                    min={0.001}
                    value={line.quantity}
                    onChange={(value) =>
                      changeQuantity(line.key, Number(value ?? 1))
                    }
                  />
                  <Button
                    onClick={() =>
                      changeQuantity(line.key, line.quantity + 1)
                    }
                  >
                    +
                  </Button>
                </div>
                <div className="sales-cart-price">
                  <span>{money(line.unit_price)} đ</span>
                  {line.surcharges.length > 0 && (
                    <span>
                      + phụ thu {money(surchargeTotal(line.surcharges))} đ
                    </span>
                  )}
                  <strong>
                    {money(
                      Math.round(line.quantity * line.unit_price) +
                        surchargeTotal(line.surcharges)
                    )}{" "}
                    đ
                  </strong>
                </div>
                <Button
                  danger
                  type="text"
                  onClick={() =>
                    setCart((current) =>
                      current.filter((row) => row.key !== line.key)
                    )
                  }
                >
                  ×
                </Button>
              </div>
            ))}
            {!cart.length && (
              <div className="sales-cart-empty">Chọn món để bắt đầu đơn.</div>
            )}
          </div>

          <div className="sales-payment-box">
            <div className="sales-order-surcharge-box">
              <div className="sales-order-surcharge-head">
                <Text type="secondary">Phụ thu đơn hàng</Text>
                <Button
                  type="link"
                  size="small"
                  onClick={openOrderSurcharge}
                >
                  + Thêm phụ thu
                </Button>
              </div>
              {orderSurcharges.map((surcharge) => (
                <div
                  className="sales-order-surcharge-row"
                  key={surcharge.key}
                >
                  <span>{surcharge.name}</span>
                  <strong>+{money(surcharge.amount)} đ</strong>
                  <Button
                    type="text"
                    danger
                    size="small"
                    onClick={() => removeOrderSurcharge(surcharge.key)}
                  >
                    ×
                  </Button>
                </div>
              ))}
            </div>

            <div className="sales-total">
              <span>Tổng thanh toán</span>
              <strong>{money(total)} đ</strong>
            </div>

            <div className="sales-customer-selection">
              <div className="sales-customer-heading">
                <Text type="secondary">
                  Khách hàng {(editingOrder ? editPaymentStatus : "OPEN") === "DEBT"
                    ? "(bắt buộc khi ghi nợ)" : "(tùy chọn)"}
                </Text>
                <Button type="link" size="small" onClick={() => setCreatingCustomer(true)}>
                  + Thêm khách hàng
                </Button>
              </div>
              <Select<number>
                showSearch
                allowClear
                style={{ width: "100%" }}
                placeholder="Tìm tên khách, số điện thoại hoặc MST"
                optionFilterProp="label"
                value={customerId}
                onChange={(value) => setCustomerId(value)}
                onSearch={(query) => void searchCustomers(query)}
                options={[
                  ...customers.map((row) => ({
                    value: row.id,
                    label: `${row.name} · ${row.phone || row.tax_code || row.customer_code}`
                  })),
                  ...(editingOrder?.customer_id &&
                    !customers.some((row) => row.id === editingOrder.customer_id)
                      ? [{ value: editingOrder.customer_id,
                           label: editingOrder.customer_name ?? "Khách đã chọn" }]
                      : [])
                ]}
              />
              {(!editingOrder || editPaymentStatus === "OPEN") &&
                <Text type="secondary">Lưu chờ thanh toán không tự tạo công nợ.</Text>}
            </div>

            {editingOrder && (
              <label>
                <span>Trạng thái đơn</span>
                <Select
                  value={editPaymentStatus}
                  onChange={(value: "OPEN" | "DEBT" | "PAID") => {
                    setEditPaymentStatus(value);
                    if (value === "PAID" && actualReceived <= 0) {
                      setActualReceived(Math.max(0, due));
                    }
                  }}
                  options={[
                    { value: "OPEN", label: "Chờ thanh toán (đơn còn mở)" },
                    { value: "DEBT", label: "Ghi nợ (đã kết thúc đơn)" },
                    { value: "PAID", label: "Đã thanh toán" }
                  ]}
                />
              </label>
            )}

            {(!editingOrder || editPaymentStatus === "PAID") ? (
              <>
                <div className="sales-payment-grid">
                  <label>
                    <span>Loại tiền</span>
                    <Select
                      value={accountType}
                      onChange={changeAccountType}
                      options={[
                        { value: "CASH", label: "Tiền mặt" },
                        { value: "BANK", label: "Chuyển khoản" }
                      ]}
                    />
                  </label>
                  <label>
                    <span>Quỹ / tài khoản</span>
                    <Select
                      value={fundAccountId}
                      onChange={setFundAccountId}
                      placeholder="Chọn quỹ"
                      options={activeAccounts.map((account) => ({
                        value: account.id,
                        label: account.name
                      }))}
                    />
                  </label>
                </div>

                <div className="sales-actual-row">
                  <span>{editingDebt ? "Thu thêm lần này" : "Tiền thực thu"}</span>
                  <InputNumber<number>
                    min={0}
                    precision={0}
                    value={actualReceived}
                    onChange={(value) => {
                      setActualTouched(true);
                      setActualReceived(Number(value ?? 0));
                    }}
                    formatter={(value) =>
                      value === undefined || value === null
                        ? ""
                        : money(Number(value))
                    }
                    parser={(value) =>
                      Number((value ?? "").replace(/[^0-9]/g, ""))
                    }
                  />
                </div>

                <div className="sales-rounding-row">
                  <Text type="secondary">{editingDebt ? "Còn nợ sau lần thu" : "Chênh lệch làm tròn"}</Text>
                  <Text>
                    {!editingDebt && actualReceived > total ? "+" : ""}
                    {money(editingDebt ? due - actualReceived : actualReceived - total)} đ
                  </Text>
                </div>
              </>
            ) : (
              <Text type="secondary">
                {editingOrder && editPaymentStatus === "DEBT"
                  ? editingDebt && editingOrder.actual_received_amount
                    ? `Đã thu ${money(editingOrder.actual_received_amount)} đ. Còn nợ ${money(due)} đ.`
                    : "Ghi nợ kết thúc đơn bán, chưa thu tiền và không tăng quỹ."
                  : "Đơn chờ thanh toán chưa kết thúc, không phải công nợ."}
              </Text>
            )}

            {!editingOrder && checkoutWarning && (
              <Alert type="warning" showIcon message={checkoutWarning}
                action={onOpenOrders && <Button size="small" onClick={onOpenOrders}>Xem đơn</Button>} />
            )}
            {editingOrder ? (
              <Button
                type="primary"
                size="large"
                block
                loading={Boolean(saving)}
                disabled={!cart.length}
                onClick={() => void checkout("OPEN")}
              >
                LƯU THAY ĐỔI
              </Button>
            ) : (
              <div className="sales-checkout-choices" ref={checkoutButtons}>
                {checkoutChoices.map(({ mode, label }) => (
                  <Button
                    key={mode}
                    type={mode === "PAID" ? "primary" : "default"}
                    size="large"
                    disabled={!cart.length || Boolean(saving)}
                    onClick={() => void checkout(mode)}
                  >
                    {saving === mode ? "ĐANG LƯU…" : label}
                  </Button>
                ))}
              </div>
            )}
          </div>
        </Card>
      </div>

      <Modal
        open={creatingCustomer}
        title="Thêm khách hàng"
        onCancel={() => { if (!customerSaving) setCreatingCustomer(false); }}
        onOk={() => void saveCustomer()}
        okText="Lưu và chọn khách"
        okButtonProps={{ loading: customerSaving }}
        destroyOnClose
      >
        <div className="sales-customer-create">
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
          ] as const).map(([key, label]) => (
            <label key={key}>{label}
              <Input value={customerDraft[key] ?? ""}
                onChange={(event) => setCustomerDraft((prev) =>
                  ({ ...prev, [key]: event.target.value }))}
                placeholder={label} />
            </label>
          ))}
        </div>
      </Modal>

      <Modal
        open={optionItem !== null}
        title={
          optionItem ? `Chọn kiểu chế biến - ${optionItem.name}` : ""
        }
        footer={null}
        onCancel={() => setOptionItem(null)}
      >
        <div className="sales-option-list">
          {optionItem?.options
            .filter((option) => option.is_active)
            .map((option) => (
              <Button
                key={option.id}
                className="sales-option-button"
                onClick={() => addLine(optionItem, option)}
              >
                <span>{option.service_option_name}</span>
                <strong>{money(option.sale_price)} đ</strong>
              </Button>
            ))}
        </div>
      </Modal>

      <Modal
        open={surchargeTarget !== null}
        title={
          surchargeTarget?.type === "ITEM"
            ? "Thêm phụ thu cho món"
            : "Thêm phụ thu đơn hàng"
        }
        okText="Thêm phụ thu"
        cancelText="Hủy"
        onOk={() => void addSurcharge()}
        onCancel={() => setSurchargeTarget(null)}
      >
        <div className="sales-surcharge-form">
          <label>
            <span>Phụ thu đã lưu</span>
            <Space.Compact style={{ width: "100%" }}>
              <Select
                style={{ width: "100%" }}
                allowClear
                showSearch
                optionFilterProp="label"
                placeholder="Chọn phụ thu đã dùng"
                value={surchargePresetId}
                onChange={selectSurchargePreset}
                options={surchargePresets.map((preset) => ({
                  value: preset.id,
                  label: `${preset.name} - ${money(preset.amount)} đ`
                }))}
              />
              <Button
                aria-label="Tạo phụ thu mới"
                title="Tạo phụ thu mới"
                onClick={startNewSurcharge}
              >
                +
              </Button>
            </Space.Compact>
          </label>
          <label>
            <span>Tên phụ thu</span>
            <Input
              autoFocus
              value={surchargeName}
              maxLength={120}
              placeholder="VD: Thêm sốt, thêm phô mai..."
              onChange={(event) => setSurchargeName(event.target.value)}
              onPressEnter={() => void addSurcharge()}
            />
          </label>
          <label>
            <span>Số tiền</span>
            <InputNumber<number>
              min={1}
              precision={0}
              value={surchargeAmount}
              onChange={(value) => setSurchargeAmount(Number(value ?? 0))}
              formatter={(value) =>
                value === undefined || value === null
                  ? ""
                  : money(Number(value))
              }
              parser={(value) =>
                Number((value ?? "").replace(/[^0-9]/g, ""))
              }
              addonAfter="đ"
            />
          </label>
          <Text type="secondary">
            Phụ thu chỉ cộng vào tiền thanh toán, không tự trừ nguyên liệu trong kho.
          </Text>
        </div>
      </Modal>
    </>
  );
}

const ORDER_PAGE_SIZE = 30;

export function SalesOrdersPage({
  onEditOrder,
  initialOrderId,
  onInitialOrderConsumed
}: {
  onEditOrder?: (order: SaleOrder) => void;
  initialOrderId?: number | null;
  onInitialOrderConsumed?: () => void;
}) {
  const [orders, setOrders] = useState<SaleOrder[]>([]);
  const [page, setPage] = useState(1);
  const [totals, setTotals] = useState<OrderTotals>();
  const [nextPage, setNextPage] = useState<{ filters: SaleOrderFilters; beforeId: number }>();
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("ALL");
  const [fundAccountFilter, setFundAccountFilter] = useState<string>("ALL");
  const today = useToday();
  const [period, setPeriod] = useState<SalesPeriod>("TODAY");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [selected, setSelected] = useState<SaleOrder | null>(null);
  const [accounts, setAccounts] = useState<FundAccount[]>([]);
  const [paymentOrder, setPaymentOrder] = useState<SaleOrder | null>(null);
  const [paymentAccountType, setPaymentAccountType] =
    useState<FundAccountType>("CASH");
  const [paymentFundAccountId, setPaymentFundAccountId] = useState<number>();
  const [paymentAmount, setPaymentAmount] = useState<number | null>(null);
  const collectingDebt = paymentOrder?.status === "PAID" && paymentOrder.settlement_status === "DEBT";
  const remaining = paymentOrder?.debt_remaining ?? paymentOrder?.total_amount ?? 0;
  const amountToCollect = paymentAmount ?? (collectingDebt ? remaining : 0);
  const [paying, setPaying] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const [messageApi, messageContext] = message.useMessage();
  const [modal, modalContext] = Modal.useModal();

  const beginOrders = useLatestRequest();
  const beginOrderDetail = useLatestRequest();

  const load = async (cursor?: typeof nextPage) => {
    setLoading(true);
    const isCurrent = beginOrders();
    if (!cursor) setNextPage(undefined);
    try {
      const range = periodRange(today, period, customFrom, customTo);
      // A typed but unsubmitted search must not affect the next page.
      const filters: SaleOrderFilters = cursor?.filters ?? {
        search: search.trim() || undefined,
        status: statusFilter === "ALL" ? undefined : statusFilter as SaleOrderFilters["status"],
        from_date: range.from || undefined,
        to_date: range.to || undefined,
        fund_account_id: fundAccountFilter === "ALL" ? undefined : Number(fundAccountFilter)
      };
      const [result, nextAccounts] = await Promise.all([
        getSaleOrdersPage(filters, ORDER_PAGE_SIZE, cursor?.beforeId),
        cursor ? accounts : getFundAccounts()
      ]);
      if (!isCurrent()) return;
      const last = result.orders.at(-1);
      setNextPage(result.hasMore && last ? { filters, beforeId: last.id } : undefined);
      setPage(cursor ? Math.floor(orders.length / ORDER_PAGE_SIZE) + 1 : 1);
      setOrders(cursor ? [...orders, ...result.orders] : result.orders);
      if (!cursor) {
        setTotals(result.totals);
        setAccounts(nextAccounts);
      }
    } catch (error) {
      if (!isCurrent()) return;
      messageApi.error(
        error instanceof Error ? error.message : "Không tải được đơn bán."
      );
    } finally {
      if (isCurrent()) setLoading(false);
    }
  };

  useEffect(() => {
    if (period === "CUSTOM" && (!customFrom || !customTo)) {
      beginOrders();
      setNextPage(undefined);
      setLoading(false);
      return;
    }
    void load();
  }, [statusFilter, fundAccountFilter, today, period, customFrom, customTo]);

  // Mở trực tiếp đơn bán được liên kết từ sổ tiền, kể cả khi nằm ngoài
  // khoảng thời gian hoặc bộ lọc hiện tại của danh sách đơn bán.
  useEffect(() => {
    if (!initialOrderId) return;
    const isCurrent = beginOrderDetail();

    let cancelled = false;
    void (async () => {
      try {
        const order = await getSaleOrder(initialOrderId);
        if (!cancelled && isCurrent()) setSelected(order);
      } catch (error) {
        if (!cancelled && isCurrent()) {
          messageApi.error(
            error instanceof Error ? error.message : "Không mở được đơn bán liên quan."
          );
        }
      } finally {
        if (!cancelled) onInitialOrderConsumed?.();
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [initialOrderId]);

  const statusTag = (order: SaleOrder) => {
    if (order.status === "VOID") return <Tag>Đã hủy</Tag>;
    if (order.status === "OPEN") return <Tag color="warning">Chưa thanh toán</Tag>;
    if (order.settlement_status === "DEBT") return <Tag color="orange">Ghi nợ</Tag>;
    return <Tag color="success">Đã thanh toán</Tag>;
  };

  const activePaymentAccounts = useMemo(
    () =>
      accounts.filter(
        (account) =>
          account.is_active && account.type === paymentAccountType
      ),
    [accounts, paymentAccountType]
  );

  const defaultPaymentAccount = (
    type: FundAccountType,
    source = accounts
  ) =>
    source.find(
      (account) =>
        account.is_active &&
        account.type === type &&
        account.is_default
    ) ??
    source.find(
      (account) => account.is_active && account.type === type
    );

  const openPayment = (order: SaleOrder) => {
    const preferred =
      defaultPaymentAccount("CASH") ??
      accounts.find((account) => account.is_active);

    setPaymentOrder(order);
    setPaymentAmount(order.status === "PAID" ? order.debt_remaining ?? order.total_amount : order.total_amount);
    if (preferred) {
      setPaymentAccountType(preferred.type);
      setPaymentFundAccountId(preferred.id);
    } else {
      setPaymentAccountType("CASH");
      setPaymentFundAccountId(undefined);
    }
  };

  const changePaymentAccountType = (nextType: FundAccountType) => {
    setPaymentAccountType(nextType);
    setPaymentFundAccountId(defaultPaymentAccount(nextType)?.id);
  };

  const confirmPayment = async () => {
    if (!paymentOrder) return;
    if (!paymentFundAccountId) {
      messageApi.warning("Chọn quỹ/tài khoản nhận tiền.");
      return;
    }
    if (collectingDebt && amountToCollect > remaining) {
      messageApi.warning("Số tiền thu vượt quá số còn nợ.");
      return;
    }
    if (paymentOrder.total_amount > 0 && amountToCollect <= 0) {
      messageApi.warning("Tiền thực thu phải lớn hơn 0.");
      return;
    }

    setPaying(true);
    try {
      const paid = await paySaleOrder(paymentOrder.id, {
        expected_version: paymentOrder.version,
        expected_total_amount: paymentOrder.total_amount,
        payment_method: paymentAccountType,
        fund_account_id: paymentFundAccountId,
        actual_received_amount: Math.round(amountToCollect)
      });
      if (paid.receipt_image_saved === false)
        messageApi.warning("Đã thu tiền nhưng chưa tự lưu được ảnh. Mở đơn để tải ảnh hóa đơn.", 7);
      setSelected((current) => (current?.id === paid.id ? paid : current));
      setPaymentOrder(null);
      await load();
      messageApi.success(
        paid.settlement_status === "DEBT"
          ? `Đã thu ${money(amountToCollect)} đ. Còn nợ ${money(paid.debt_remaining)} đ.`
          : `Đã thanh toán ${paid.order_code}. Tiền đã ghi vào quỹ/tài khoản.`
      );
    } catch (error) {
      messageApi.error(
        error instanceof Error ? error.message : "Không thanh toán được đơn."
      );
    } finally {
      setPaying(false);
    }
  };

  const confirmDelete = (order: SaleOrder) => {
    // The confirmation only covers the version the manager actually saw.
    const { id, version } = order;
    if (!Number.isSafeInteger(version) || version < 0) {
      messageApi.error("Thiếu phiên bản đơn bán. Vui lòng tải lại và kiểm tra trước khi xóa.");
      setSelected(null);
      void load();
      return;
    }
    const receipts = order.payments ?? [];
    const received = receipts.reduce((sum, receipt) => sum + receipt.amount, 0);
    modal.confirm({
      title: `Xóa ${order.order_code}?`,
      content: (
        <Space direction="vertical" size="small">
          <div>{statusTag(order)} Tổng đơn <strong>{money(order.total_amount)} đ</strong></div>
          {received > 0 && (
            <div>
              Đảo {receipts.length} phiếu thu, trừ <strong>{money(received)} đ</strong> khỏi các quỹ đã nhận.
              OC11 chỉ ghi nhận việc hoàn tiền trên sổ.
            </div>
          )}
          {order.debt_remaining > 0 && (
            <div>Giảm công nợ của khách <strong>{money(order.debt_remaining)} đ</strong>.</div>
          )}
          <div>{order.stock_deducted ? "Hoàn kho phần nguyên liệu đã trừ." : "Đơn chưa trừ kho."}</div>
        </Space>
      ),
      okText: "Xóa đơn",
      cancelText: "Không",
      okButtonProps: { danger: true },
      autoFocusButton: "cancel",
      onOk: async () => {
        setVoiding(true);
        try {
          const updated = await voidSaleOrder(id, undefined, version);
          setSelected((current) => (current?.id === updated.id ? updated : current));
          if (updated.receipt_image_saved === false)
            messageApi.warning("Đơn đã hủy. Kiểm tra và bỏ ảnh cũ trong thư mục hóa đơn.", 7);
          messageApi.success(received > 0
            ? `Đã xóa đơn và đảo ${receipts.length} phiếu thu.`
            : order.stock_deducted ? "Đã xóa đơn và hoàn kho." : "Đã xóa đơn.");
        } catch (error) {
          messageApi.error(
            error instanceof Error ? error.message : "Không xóa được đơn.", 6
          );
          // A linked order may be outside the current list filters. Only read it
          // again after failure, never retry the void with a newer version.
          if (selected?.id === id) {
            const latest = await getSaleOrder(id).catch(() => null);
            setSelected(current => current?.id === id ? latest : current);
          }
        } finally {
          await load();
          setVoiding(false);
        }
      }
    });
  };

  const activeOrders = useMemo(
    () => orders.filter((order) => order.status !== "VOID"),
    [orders]
  );
  const filteredTotal = useMemo(
    () => activeOrders.reduce((sum, order) => sum + order.total_amount, 0),
    [activeOrders]
  );
  const filteredActualReceived = useMemo(
    () =>
      activeOrders.reduce(
        (sum, order) => {
          if (fundAccountFilter !== "ALL" && order.payments?.length) {
            return sum + order.payments.reduce(
              (value, p) => value + (p.fund_account_id === Number(fundAccountFilter) ? p.amount : 0), 0
            );
          }
          const paid = order.status === "PAID" && order.settlement_status === "PAID";
          return sum + (order.actual_received_amount ?? (paid ? order.total_amount : 0));
        },
        0
      ),
    [activeOrders, fundAccountFilter]
  );

  const columns: TableProps<SaleOrder>["columns"] = [
    {
      title: "Mã đơn",
      dataIndex: "order_code",
      width: 100,
      render: (value: string, row) => (
        <Button type="link" className="sales-order-code" title={value}
          onClick={() => {
            beginOrderDetail();
            setSelected(row);
          }}>
          {value}
        </Button>
      )
    },
    {
      title: "Thời gian",
      dataIndex: "order_time",
      width: 125,
      render: formatDateTime
    },
    {
      title: "Khách hàng",
      dataIndex: "customer_name",
      width: 120,
      responsive: ["xl"],
      render: (value: string | null) => (
        <span className="sales-order-ellipsis" title={value ?? "Khách lẻ"}>
          {value ?? "Khách lẻ"}
        </span>
      )
    },
    {
      title: "Tổng tiền",
      dataIndex: "total_amount",
      align: "right",
      width: 114,
      render: (value: number) => `${money(value)} đ`
    },
    {
      title: "Thực thu",
      dataIndex: "actual_received_amount",
      align: "right",
      width: 110,
      responsive: ["xxl"],
      render: (value: number | null) =>
        value === null ? "—" : `${money(value)} đ`
    },
    {
      title: "Thanh toán",
      dataIndex: "fund_account_name",
      width: 155,
      render: (_value: string | null, row) => (
        <div className="sales-order-account">
          {row.status !== "PAID" ? <span>—</span>
            : row.settlement_status === "DEBT" ? <Tag color="orange">Nợ {money(row.debt_remaining ?? row.total_amount)} đ</Tag>
            : row.payments?.length > 1 ? <Tag>{row.payments.length} lần thu</Tag>
            : row.fund_account_type === "CASH" ? <Tag color="green">Tiền mặt</Tag>
            : row.fund_account_type === "BANK" ? <Tag color="blue">Chuyển khoản</Tag>
            : <Tag>Chưa xác định</Tag>}
          {row.status === "PAID" && row.settlement_status !== "DEBT" && !(row.payments?.length > 1) && (
            <span className="sales-order-ellipsis" title={row.fund_account_name ?? ""}>
              {row.fund_account_name ?? "—"}
            </span>
          )}
        </div>
      )
    },
    {
      title: "Trạng thái",
      dataIndex: "status",
      width: 125,
      render: (_, row) => statusTag(row)
    },
    {
      title: "Kho",
      dataIndex: "stock_deducted",
      width: 80,
      responsive: ["xxl"],
      render: (value: boolean, row) =>
        row.status === "VOID" ? (
          <Tag>Đã hoàn</Tag>
        ) : value ? (
          <Tag color="blue">Đã trừ</Tag>
        ) : (
          <Tag>Chưa trừ</Tag>
        )
    },
    {
      title: "HĐĐT",
      dataIndex: "has_einvoice",
      width: 145,
      responsive: ["xl"],
      render: (value: boolean, row) =>
        value ? (
          <Tag color="blue">Đã xuất</Tag>
        ) : row.einvoice_requested ? (
          <Tag color="processing">Chờ phát hành</Tag>
        ) : (
          <Tag>Chưa ghi nhận</Tag>
        )
    },
    {
      title: "Thao tác",
      width: 151,
      render: (_, row) => (
        <div className="sales-order-actions">
          {(row.status === "OPEN" ||
            (row.status === "PAID" && row.settlement_status === "DEBT")) && (
            <Button type="link" size="small" onClick={() => openPayment(row)}>
              {row.settlement_status === "DEBT" && row.status === "PAID" ? "Thu nợ" : "Thanh toán"}
            </Button>
          )}
          <Button type="link" size="small" disabled={!row.can_edit}
            onClick={() => onEditOrder?.(row)}>Sửa</Button>
          <Button type="link" danger size="small" disabled={!row.can_delete}
            onClick={() => confirmDelete(row)}>Xóa</Button>
        </div>
      )
    }
  ];
  return (
    <>
      {messageContext}
      {modalContext}
      <div className="page-heading">
        <div>
          <Title level={2}>Đơn bán hàng</Title>
          <Text type="secondary">
            Theo dõi đơn, tiền thu và trạng thái trừ kho.
          </Text>
        </div>
      </div>

      <div className="toolbar sales-orders-toolbar">
        <Input.Search
          allowClear
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onSearch={() => void load()}
          placeholder="Tìm mã đơn / khách hàng..."
          className="search-box"
        />
        <Select
          value={period}
          onChange={(value) => setPeriod(value as SalesPeriod)}
          style={{ minWidth: 130 }}
          options={[
            { value: "TODAY", label: "Hôm nay" },
            { value: "YESTERDAY", label: "Hôm qua" },
            { value: "MONTH", label: "Tháng này" },
            { value: "QUARTER", label: "Quý này" },
            { value: "YEAR", label: "Năm nay" },
            { value: "CUSTOM", label: "Tùy chọn" }
          ]}
        />
        {period === "CUSTOM" && (
          <>
            <Input
              type="date"
              value={customFrom}
              onChange={(event) => setCustomFrom(event.target.value)}
              style={{ width: 145 }}
              aria-label="Từ ngày"
            />
            <Input
              type="date"
              value={customTo}
              min={customFrom || undefined}
              onChange={(event) => setCustomTo(event.target.value)}
              style={{ width: 145 }}
              aria-label="Đến ngày"
            />
          </>
        )}
        <Select
          value={statusFilter}
          onChange={setStatusFilter}
          options={[
            { value: "ALL", label: "Tất cả trạng thái" },
            { value: "PAID", label: "Đã thanh toán" },
            { value: "DEBT", label: "Ghi nợ" },
            { value: "OPEN", label: "Chưa thanh toán" },
            { value: "VOID", label: "Đã hủy" }
          ]}
        />
        <Select
          value={fundAccountFilter}
          onChange={setFundAccountFilter}
          style={{ minWidth: 170 }}
          options={[
            { value: "ALL", label: "Tất cả tài khoản" },
            ...accounts.map((account) => ({
              value: String(account.id),
              label: account.name
            }))
          ]}
        />
        <Button onClick={() => void load()}>Làm mới</Button>
      </div>

      <dl className="sales-order-summary">
        <div><dt>Khoảng thời gian</dt><dd>{periodLabel(period)}</dd></div>
        <div><dt>Số đơn</dt><dd>{totals?.count ?? activeOrders.length}</dd></div>
        <div><dt>Tổng tiền</dt><dd>{money(totals?.total ?? filteredTotal)} đ</dd></div>
        <div><dt>{fundAccountFilter === "ALL" ? "Thực thu" : "Thu vào quỹ đã chọn"}</dt><dd>{money(totals?.received ?? filteredActualReceived)} đ</dd></div>
      </dl>

      <div className="table-card sales-orders-table">
        <Table<SaleOrder>
          rowKey="id"
          loading={loading}
          size="small"
          columns={columns}
          dataSource={orders}
          scroll={{ x: "max-content" }}
          pagination={{ pageSize: ORDER_PAGE_SIZE, current: page, onChange: setPage, showSizeChanger: false }}
          rowClassName={(row) =>
            row.status === "VOID" ? "sales-row-void" : ""
          }
        />
        {nextPage && (
          <Button block loading={loading} onClick={() => void load(nextPage)}>
            Tải thêm đơn hàng
          </Button>
        )}
      </div>

      <Modal
        open={selected !== null}
        className="manager-order-detail"
        width={900}
        title={selected ? `Đơn bán ${selected.order_code}` : "Đơn bán"}
        onCancel={() => setSelected(null)}
        footer={
          selected ? (
            <div className="manager-order-actions">
              {selected.status !== "VOID" && <Button danger disabled={!selected.can_delete}
                loading={voiding} onClick={() => confirmDelete(selected)}>Xóa đơn</Button>}
              <Space wrap className="manager-order-main-actions">
                <Button onClick={() => setSelected(null)}>Đóng</Button>
                <ReceiptImageButton order={selected} />
                {selected.status !== "VOID" && <Button disabled={!selected.can_edit}
                  onClick={() => onEditOrder?.(selected)}>Sửa</Button>}
                {(selected.status === "OPEN" ||
                  (selected.status === "PAID" && selected.settlement_status === "DEBT")) && (
                  <Button type="primary" onClick={() => openPayment(selected)}>
                    {selected.status === "PAID" ? "Thu nợ" : "Thanh toán"}
                  </Button>
                )}
              </Space>
            </div>
          ) : null
        }
      >
        {selected && (
          <>
            <div className="sales-order-meta">
              <div>
                <Text type="secondary">Thời gian</Text>
                <strong>{formatDateTime(selected.order_time)}</strong>
              </div>
              <div>
                <Text type="secondary">Khách hàng</Text>
                <strong>{selected.customer_name ?? "Khách lẻ"}</strong>
              </div>
              <div>
                <Text type="secondary">Tổng tiền</Text>
                <strong>{money(selected.total_amount)} đ</strong>
              </div>
              <div>
                <Text type="secondary">Tổng phụ thu</Text>
                <strong>{money(selected.surcharge_total)} đ</strong>
              </div>
              <div>
                <Text type="secondary">Hóa đơn điện tử</Text>
                <strong>
                  {selected.has_einvoice ? "Đã phát hành" :
                    selected.einvoice_requested ? "Chờ phát hành" : "Chưa ghi nhận"}
                </strong>
              </div>
              <div>
                <Text type="secondary">Tiền thực thu</Text>
                <strong>
                  {selected.actual_received_amount === null
                    ? "—"
                    : `${money(selected.actual_received_amount)} đ`}
                </strong>
              </div>
              <div>
                <Text type="secondary">{selected.debt_remaining ? "Còn nợ" : "Quỹ / tài khoản"}</Text>
                <strong>{selected.debt_remaining ? `${money(selected.debt_remaining)} đ`
                  : selected.payments?.length > 1 ? `${selected.payments.length} lần thu` : selected.fund_account_name ?? "—"}</strong>
              </div>
              <div>
                <Text type="secondary">Kho</Text>
                <strong>
                  {selected.status === "VOID"
                    ? "Đã hoàn kho"
                    : selected.stock_deducted
                      ? "Đã trừ kho"
                      : "Chưa trừ"}
                </strong>
              </div>
            </div>

            {!!selected.payments?.length && (
              <Table
                size="small"
                rowKey="id"
                pagination={false}
                title={() => <strong>Lịch sử thu tiền</strong>}
                dataSource={selected.payments}
                columns={[
                  { title: "Phiếu thu", dataIndex: "reference_code" },
                  { title: "Thời gian", dataIndex: "transaction_time", render: formatDateTime },
                  { title: "Quỹ / tài khoản", dataIndex: "fund_account_name" },
                  { title: "Số tiền", dataIndex: "amount", align: "right", render: (v: number) => `${money(v)} đ` }
                ]}
              />
            )}

            <Table
              size="small"
              rowKey="id"
              pagination={false}
              dataSource={selected.items}
              columns={[
                {
                  title: "Món",
                  dataIndex: "item_name_snapshot",
                  render: (value: string, row) => (
                    <div>
                      <strong>{value}</strong>
                      {row.option_name_snapshot && (
                        <div>
                          <Text type="secondary">
                            {row.option_name_snapshot}
                          </Text>
                        </div>
                      )}
                      {row.surcharges.map((surcharge) => (
                        <div
                          className="sales-order-line-surcharge"
                          key={surcharge.id}
                        >
                          + {surcharge.name}: {money(surcharge.amount)} đ
                        </div>
                      ))}
                    </div>
                  )
                },
                {
                  title: "ĐVT",
                  dataIndex: "unit_name_snapshot",
                  width: 90
                },
                {
                  title: "SL",
                  dataIndex: "quantity",
                  align: "right",
                  width: 80
                },
                {
                  title: "Đơn giá",
                  dataIndex: "unit_price",
                  align: "right",
                  width: 130,
                  render: (value: number) => money(value)
                },
                {
                  title: "Phụ thu",
                  dataIndex: "surcharge_total",
                  align: "right",
                  width: 110,
                  render: (value: number) =>
                    value > 0 ? `+${money(value)}` : "—"
                },
                {
                  title: "Thành tiền",
                  dataIndex: "total_with_surcharges",
                  align: "right",
                  width: 140,
                  render: (value: number) => money(value)
                }
              ]}
            />

            {selected.surcharges.length > 0 && (
              <div className="sales-order-extra-surcharges">
                <Text strong>Phụ thu đơn hàng</Text>
                {selected.surcharges.map((surcharge) => (
                  <div key={surcharge.id}>
                    <span>{surcharge.name}</span>
                    <strong>+{money(surcharge.amount)} đ</strong>
                  </div>
                ))}
              </div>
            )}

            <OrderRevisions orderId={selected.id} revision={selected.version} />

            {selected.status === "VOID" && selected.void_reason && (
              <div className="sales-void-note">
                <Text type="secondary">Lý do hủy: </Text>
                <Text>{selected.void_reason}</Text>
              </div>
            )}
          </>
        )}
      </Modal>

      <Modal
        open={paymentOrder !== null}
        title={
          paymentOrder
            ? `${collectingDebt ? "Thu nợ" : "Thanh toán"} ${paymentOrder.order_code}`
            : "Thanh toán đơn"
        }
        okText={collectingDebt ? "Xác nhận thu nợ" : "Xác nhận thanh toán"}
        cancelText="Hủy"
        confirmLoading={paying}
        onOk={() => void confirmPayment()}
        onCancel={() => {
          if (!paying) setPaymentOrder(null);
        }}
      >
        {paymentOrder && (
          <div className="sales-payment-box">
            <div className="sales-total">
              <span>Tổng thanh toán</span>
              <strong>{money(paymentOrder.total_amount)} đ</strong>
            </div>
            {collectingDebt && (
              <>
                <div className="sales-rounding-row">
                  <span>Đã thu</span><strong>{money(paymentOrder.actual_received_amount ?? 0)} đ</strong>
                </div>
                <div className="sales-rounding-row">
                  <span>Còn nợ</span><strong>{money(remaining)} đ</strong>
                </div>
              </>
            )}

            <div className="sales-payment-grid">
              <label>
                <span>Loại tiền</span>
                <Select
                  value={paymentAccountType}
                  onChange={changePaymentAccountType}
                  options={[
                    { value: "CASH", label: "Tiền mặt" },
                    { value: "BANK", label: "Chuyển khoản" }
                  ]}
                />
              </label>
              <label>
                <span>Quỹ / tài khoản</span>
                <Select
                  value={paymentFundAccountId}
                  onChange={setPaymentFundAccountId}
                  placeholder="Chọn quỹ"
                  options={activePaymentAccounts.map((account) => ({
                    value: account.id,
                    label: account.name
                  }))}
                />
              </label>
            </div>

            <div className="sales-actual-row">
              <span>Tiền thực thu</span>
              <InputNumber<number | "">
                min={0}
                precision={0}
                value={paymentAmount}
                aria-label="Tiền thực thu"
                onChange={(v) => setPaymentAmount(v === "" ? null : v)}
                status={collectingDebt && amountToCollect > remaining ? "error" : undefined}
                formatter={(value) =>
                  value == null || value === ""
                    ? ""
                    : money(Number(value))
                }
                parser={(value) =>
                  value ? Number(value.replace(/[^0-9]/g, "")) : ""
                }
                addonAfter="đ"
              />
            </div>

            <div className="sales-rounding-row">
              {collectingDebt ? (
                amountToCollect > remaining
                  ? <Text type="danger">Số tiền thu vượt quá số còn nợ.</Text>
                  : <><Text type="secondary">Còn nợ sau lần thu</Text><Text>{money(remaining - amountToCollect)} đ</Text></>
              ) : (
                <>
                  <Text type="secondary">Chênh lệch làm tròn</Text>
                  <Text>{amountToCollect > paymentOrder.total_amount ? "+" : ""}{money(amountToCollect - paymentOrder.total_amount)} đ</Text>
                </>
              )}
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
