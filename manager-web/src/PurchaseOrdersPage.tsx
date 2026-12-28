import { useRef, useEffect, useMemo, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Form,
  Input,
  InputNumber,
  message,
  Modal,
  Radio,
  Select,
  Space,
  Table,
  Tag,
  Typography
} from "antd";
import type { TableProps } from "antd";
import { DongInput, parseDong } from "./DongInput";
import { addDong, purchaseLineTotal, purchaseQuantity } from "./purchaseAmounts";
import { parseQuantity } from "./quantity";
import { purchaseSyncId } from "./purchaseSyncId";
import VoidPurchaseBatchButton from "./VoidPurchaseBatchButton";

import {
  ApiError,
  createInventoryItem,
  createPurchaseReceipt,
  createSupplier,
  getFundAccounts,
  getInventoryItems,
  getInventoryStock,
  getItemGroups,
  getPurchaseReceipt,
  getPurchaseReceiptPage,
  getPurchaseReceipts,
  getSuppliers,
  getUnits,
  updateInventoryItem,
  updatePurchaseReceipt,
  voidPurchaseReceiptForReentry
} from "./api";
import type {
  FundAccount,
  FundAccountType,
  InventoryItem,
  InventoryStock,
  ItemGroup,
  PurchasePaymentStatus,
  PurchaseReceipt,
  PurchaseReceiptInput,
  Supplier,
  Unit,
  VoucherPrefill
} from "./types";

const { Title, Text } = Typography;

type PurchaseOrdersPageProps = {
  onPayDebt: (prefill: VoucherPrefill) => void;
  initialReceiptId?: number | null;
  onInitialReceiptConsumed?: () => void;
};

type ReceiptLineDraft = {
  key: string;
  item_id?: number;
  unit_id?: number;
  quantity?: number | string;
  priceText?: string;
  note?: string;
};

type ReceiptForm = {
  supplier_id: number;
  receipt_time: string;
  description?: string;
  payment_status: PurchasePaymentStatus;
  account_type?: FundAccountType;
  fund_account_id?: number;
  shipping_account_type?: FundAccountType;
  shipping_fund_account_id?: number;
};

type QuickSupplierForm = {
  name: string;
};

type QuickItemForm = {
  name: string;
  item_group_id: number;
  unit_id: number;
};

type QuickConversionForm = {
  unit_id: number;
  quantity_in_smallest_unit: string;
};

const quickFactor = (text?: string) => parseQuantity(text, 0.001);

function money(value: number) {
  return new Intl.NumberFormat("vi-VN").format(value);
}

function showDong(value: number | null) {
  return value === null ? "—" : `${money(value)} đ`;
}

function toLocalDateTimeInput(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}T${hour}:${minute}`;
}

function formatDateTime(value: string) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return new Intl.DateTimeFormat("vi-VN", {
    dateStyle: "short",
    timeStyle: "short"
  }).format(parsed);
}

function newLine(): ReceiptLineDraft {
  return {
    key: `line-${Date.now()}-${Math.random().toString(16).slice(2)}`
  };
}

export default function PurchaseOrdersPage({
  onPayDebt,
  initialReceiptId,
  onInitialReceiptConsumed
}: PurchaseOrdersPageProps) {
  const createSyncId = useRef<string | null>(null);
  const receiptRequest = useRef(0);
  const appliedFilters = useRef<Parameters<typeof getPurchaseReceiptPage>[0]>({});
  const [receiptPage, setReceiptPage] = useState(1);
  const [receiptCount, setReceiptCount] = useState(0);
  const [receipts, setReceipts] = useState<PurchaseReceipt[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [stockDefaults, setStockDefaults] = useState<InventoryStock[]>([]);
  const [itemGroups, setItemGroups] = useState<ItemGroup[]>([]);
  const [units, setUnits] = useState<Unit[]>([]);
  const [accounts, setAccounts] = useState<FundAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState("");
  const [supplierFilter, setSupplierFilter] = useState<number | "all">("all");
  const [statusFilter, setStatusFilter] = useState<PurchasePaymentStatus | "all">("all");
  const [modalOpen, setModalOpen] = useState(false);
  const [editingReceipt, setEditingReceipt] = useState<PurchaseReceipt | null>(null);
  const [editConflict, setEditConflict] = useState("");
  const conflictNotice = useRef<HTMLDivElement>(null);
  const [replacingReceiptId, setReplacingReceiptId] = useState<number | null>(null);
  const [lines, setLines] = useState<ReceiptLineDraft[]>([newLine()]);
  const [quickSupplierOpen, setQuickSupplierOpen] = useState(false);
  const [quickItemOpen, setQuickItemOpen] = useState(false);
  const [quickItemLineKey, setQuickItemLineKey] = useState<string | null>(null);
  const [quickConversionOpen, setQuickConversionOpen] = useState(false);
  const [conversionLineKey, setConversionLineKey] = useState<string | null>(null);
  const [conversionItem, setConversionItem] = useState<InventoryItem | null>(null);
  const [quickSaving, setQuickSaving] = useState(false);
  const [viewReceipt, setViewReceipt] = useState<PurchaseReceipt | null>(null);
  const [debtPicker, setDebtPicker] = useState<{
    choices: PurchaseReceipt[];
    selected: PurchaseReceipt[];
  } | null>(null);
  const [viewLoading, setViewLoading] = useState(false);
  const [shippingText, setShippingText] = useState("0");
  // Only null follows the goods total. Clearing a manual entry must stay blank.
  const [paidText, setPaidText] = useState<string | null>(null);
  const [debtPaidText, setDebtPaidText] = useState<string | null>(null);
  const [form] = Form.useForm<ReceiptForm>();
  const [quickSupplierForm] = Form.useForm<QuickSupplierForm>();
  const [quickItemForm] = Form.useForm<QuickItemForm>();
  const [quickConversionForm] = Form.useForm<QuickConversionForm>();
  const factorText = Form.useWatch("quantity_in_smallest_unit", quickConversionForm);
  const paymentStatus = Form.useWatch("payment_status", form);
  const accountType = Form.useWatch("account_type", form);
  const shippingAccountType = Form.useWatch("shipping_account_type", form);
  const paidEdit = editingReceipt?.payment_status === "PAID";
  const [messageApi, messageContext] = message.useMessage();
  const [modal, modalContext] = Modal.useModal();

  useEffect(() => {
    if (editConflict) conflictNotice.current?.scrollIntoView({ block: "nearest" });
  }, [editConflict]);

  const activeSuppliers = suppliers;
  const itemOptions = items.filter((item) => item.is_active).map((item) => ({
    value: item.id, label: item.name
  }));
  const activeUnits = units.filter((unit) => unit.is_active);
  const paymentAccounts = accounts.filter(
    (account) => account.is_active && account.type === accountType
  );
  const shippingPaymentAccounts = accounts.filter(
    (account) => account.is_active && account.type === shippingAccountType
  );

  const loadMasterData = async () => {
    const [nextSuppliers, nextItems, nextStock, nextGroups, nextUnits, nextAccounts] = await Promise.all([
      getSuppliers(),
      getInventoryItems(),
      getInventoryStock(),
      getItemGroups(),
      getUnits(),
      getFundAccounts()
    ]);
    setSuppliers(nextSuppliers);
    setItems(nextItems);
    setStockDefaults(nextStock);
    setItemGroups(nextGroups);
    setUnits(nextUnits);
    setAccounts(nextAccounts);
  };

  const loadReceipts = async (page = 1, filters = appliedFilters.current) => {
    const token = ++receiptRequest.current;
    try {
      setLoading(true);
      const result = await getPurchaseReceiptPage(filters, page);
      if (token !== receiptRequest.current) return;
      appliedFilters.current = filters;
      setReceipts(result.items);
      setReceiptCount(result.total_count);
      setReceiptPage(result.page);
    } catch (error) {
      if (token !== receiptRequest.current) return;
      messageApi.error(error instanceof Error ? error.message : "Không tải được phiếu nhập.");
    } finally {
      if (token === receiptRequest.current) setLoading(false);
    }
  };

  const applyReceiptFilters = () => loadReceipts(1, {
    supplier_id: supplierFilter === "all" ? undefined : supplierFilter,
    payment_status: statusFilter === "all" ? undefined : statusFilter,
    search: search || undefined
  });

  useEffect(() => {
    void loadReceipts();
    void loadMasterData().catch((error) =>
      messageApi.error(error instanceof Error ? error.message : "Không tải được dữ liệu nhập hàng.")
    );
    return () => { receiptRequest.current++; };
  }, []);

  useEffect(() => {
    if (!initialReceiptId) {
      return;
    }

    let cancelled = false;

    void (async () => {
      try {
        setViewLoading(true);
        const detail = await getPurchaseReceipt(initialReceiptId);
        if (!cancelled) {
          setViewReceipt(detail);
        }
      } catch (error) {
        if (!cancelled) {
          messageApi.error(
            error instanceof Error ? error.message : "Không mở được chứng từ liên quan."
          );
        }
      } finally {
        if (!cancelled) {
          setViewLoading(false);
          onInitialReceiptConsumed?.();
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [initialReceiptId]);

  const amounts = useMemo(() => lines.map(line => {
    const price = parseDong(line.priceText);
    const quantity = purchaseQuantity(line.quantity);
    return { price, quantity, total: purchaseLineTotal(quantity, price) };
  }), [lines]);
  const goodsTotal = amounts.reduce<number | null>((sum, line) => addDong(sum, line.total), 0);
  const shippingFee = parseDong(shippingText);
  const totalAmount = addDong(goodsTotal, shippingFee);
  const activePaidText = paymentStatus === "PAID" ? paidText : debtPaidText;
  const setActivePaidText = paymentStatus === "PAID" ? setPaidText : setDebtPaidText;
  const goodsPaidAmount = activePaidText === null ? goodsTotal : parseDong(activePaidText);
  const invalidPaid = goodsPaidAmount === null || (goodsPaidAmount === 0 && (goodsTotal ?? 0) > 0);
  const actualPaid = goodsTotal === null || invalidPaid ? null : addDong(goodsPaidAmount, shippingFee);
  const roundingDifference = goodsTotal !== null && goodsPaidAmount !== null && !invalidPaid
    ? goodsPaidAmount - goodsTotal : null;

  const getAmountError = () => {
    const index = amounts.findIndex(line => line.total === null);
    if (index !== -1) {
      if (amounts[index].price === null) return `Nhập đơn giá dòng ${index + 1}, ví dụ 50.000 đ.`;
      if (amounts[index].quantity === null) return `Nhập số lượng dòng ${index + 1}, ví dụ 1,5.`;
      return `Thành tiền dòng ${index + 1} quá lớn.`;
    }
    if (shippingFee === null) return "Nhập phí vận chuyển bằng số đồng nguyên, ví dụ 0 hoặc 30.000.";
    if (totalAmount === null) return "Tổng tiền phiếu nhập quá lớn.";
    if (goodsPaidAmount === null) return "Nhập tiền thực trả bằng số đồng nguyên.";
    if (invalidPaid) return "Tiền thực trả cho hàng phải lớn hơn 0.";
    if (actualPaid === null) return paymentStatus === "PAID" ? "Tổng thực chi quá lớn." : "Tổng thực trả quá lớn.";
    return "";
  };
  const amountError = getAmountError();

  const updateLine = (key: string, patch: Partial<ReceiptLineDraft>) => {
    setLines((current) =>
      current.map((line) => (line.key === key ? { ...line, ...patch } : line))
    );
  };

  const suggestedPurchasePrice = (
    item: InventoryItem,
    unitId: number
  ): string | undefined => {
    const stock = stockDefaults.find((row) => row.item_id === item.id);
    if (!stock || stock.last_purchase_unit_price === null) return undefined;
    // Prefer the actual last-price amount when the purchase unit matches.
    if (stock.last_purchase_unit_id === unitId) {
      return String(stock.last_purchase_unit_price);
    }
    // The snapshot's unit price is normalized by its historical conversion
    // factor. Recalculate in the unit currently selected in this receipt.
    const conversion = item.conversions.find((row) => row.unit_id === unitId && row.is_active);
    if (!conversion || stock.last_purchase_price_per_smallest_unit === null) return undefined;
    const value = stock.last_purchase_price_per_smallest_unit * conversion.quantity_in_smallest_unit;
    return Number.isFinite(value) && value >= 0 ? String(Math.round(value)) : undefined;
  };

  const chooseItem = (key: string, itemId: number) => {
    const item = items.find((candidate) => candidate.id === itemId);
    if (!item) return;
    const unitId = item.conversions.some(
      (conversion) => conversion.unit_id === item.default_unit_id && conversion.is_active
    ) ? item.default_unit_id : item.smallest_unit_id;
    updateLine(key, {
      item_id: itemId,
      unit_id: unitId,
      priceText: suggestedPurchasePrice(item, unitId)
    });
  };

  const openCreate = () => {
    createSyncId.current = purchaseSyncId();
    setEditingReceipt(null);
    setReplacingReceiptId(null);
    setShippingText("0");
    setPaidText(null);
    setDebtPaidText(null);
    form.resetFields();

    const firstCashAccount =
      accounts.find(
        (account) =>
          account.is_active &&
          account.type === "CASH" &&
          account.is_default
      ) ??
      accounts.find(
        (account) => account.is_active && account.type === "CASH"
      );

    form.setFieldsValue({
      receipt_time: toLocalDateTimeInput(new Date()),
      payment_status: "PAID",
      account_type: "CASH",
      fund_account_id: firstCashAccount?.id,
      shipping_account_type: "CASH",
      shipping_fund_account_id: firstCashAccount?.id
    });
    setLines([newLine()]);
    setModalOpen(true);
  };

  const closeCreate = () => {
    setModalOpen(false);
    setEditConflict("");
    setEditingReceipt(null);
    setReplacingReceiptId(null);
    setLines([newLine()]);
    form.resetFields();
  };

  const receiptToLines = (receipt: PurchaseReceipt): ReceiptLineDraft[] =>
    receipt.items.map((item) => ({
      key: `receipt-${receipt.id}-line-${item.id}`,
      item_id: item.item_id,
      unit_id: item.unit_id,
      quantity: item.quantity,
      priceText: String(item.unit_price),
      note: item.note ?? undefined
    }));

  const fillReceiptForm = (
    receipt: PurchaseReceipt,
    mode: "edit" | "replace"
  ) => {
    createSyncId.current = mode === "replace" ? purchaseSyncId() : null;
    setEditingReceipt(mode === "edit" ? receipt : null);
    setReplacingReceiptId(mode === "replace" ? receipt.id : null);
    setShippingText(String(receipt.shipping_fee));
    setPaidText(
      mode === "edit" && receipt.payment_status === "PAID"
        ? String(receipt.goods_paid_amount ?? (receipt.actual_paid_amount ?? receipt.total_amount) - receipt.shipping_fee)
        : null
    );
    setDebtPaidText(
      mode === "edit" && receipt.payment_status === "DEBT" && receipt.goods_rounding_amount
        ? String(receipt.payable_goods_amount ?? receipt.goods_total + receipt.goods_rounding_amount)
        : null
    );
    form.resetFields();
    form.setFieldsValue({
      supplier_id: receipt.supplier_id,
      receipt_time: receipt.receipt_time.slice(0, 16),
      description: receipt.description ?? undefined,
      payment_status: receipt.payment_status,
      account_type:
        receipt.payment_status === "PAID"
          ? (receipt.payment_account_type ?? undefined)
          : undefined,
      fund_account_id:
        receipt.payment_status === "PAID"
          ? (receipt.payment_fund_account_id ?? undefined)
          : undefined,
      shipping_account_type:
        receipt.payment_status === "PAID"
          ? (
              receipt.shipping_payment_account_type ??
              receipt.payment_account_type ??
              undefined
            )
          : undefined,
      shipping_fund_account_id:
        receipt.payment_status === "PAID"
          ? (
              receipt.shipping_payment_fund_account_id ??
              receipt.payment_fund_account_id ??
              undefined
            )
          : undefined
    });
    setLines(receiptToLines(receipt));
    setModalOpen(true);
  };

  const hasVersion = (receipt: PurchaseReceipt) => {
    if (Number.isSafeInteger(receipt.version) && receipt.version >= 0) return true;
    messageApi.error("Thiếu phiên bản phiếu nhập. Hãy tải lại trang và kiểm tra trước khi sửa hoặc hủy.");
    return false;
  };

  const refreshAfterConflict = () => {
    void loadReceipts(receiptPage);
    void loadMasterData().catch(() => messageApi.error("Không tải lại được dữ liệu nhập hàng."));
  };

  const reviewLatest = async () => {
    if (!editingReceipt || saving) return;
    setSaving(true);
    try {
      const current = await getPurchaseReceipt(editingReceipt.id);
      closeCreate();
      setViewReceipt(current);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không tải được phiếu mới nhất.");
    } finally {
      setSaving(false);
    }
  };

  const openEditReceipt = async (receipt: PurchaseReceipt) => {
    try {
      const detail = await getPurchaseReceipt(receipt.id);
      if (!hasVersion(detail)) return;
      if (detail.is_void) {
        messageApi.warning("Phiếu đã hủy không thể sửa.");
        return;
      }
      if (detail.batch_payment_id) {
        messageApi.warning("Phiếu nhập đã thanh toán gộp. Không thể sửa riêng phiếu này.");
        setViewReceipt(detail);
        return;
      }
      fillReceiptForm(detail, "edit");
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không mở được phiếu nhập.");
    }
  };

  const openReentryReceipt = async (receipt: PurchaseReceipt) => {
    try {
      const detail = receipt.items.length
        ? receipt
        : await getPurchaseReceipt(receipt.id);
      if (!detail.is_void) {
        messageApi.warning("Chỉ nhập lại từ phiếu đã hủy.");
        return;
      }
      if (detail.replacement_receipt_id) {
        messageApi.info(`Phiếu đã được thay thế bởi ${detail.replacement_receipt_code}.`);
        return;
      }
      fillReceiptForm(detail, "replace");
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không mở được phiếu nhập.");
    }
  };

  const voidAndReenter = (receipt: PurchaseReceipt) => {
    if (!hasVersion(receipt)) return;
    modal.confirm({
      title: `Hủy ${receipt.receipt_code} để nhập lại?`,
      content: (
        <Space direction="vertical">
          <div>{receipt.supplier_name} · {formatDateTime(receipt.receipt_time)}</div>
          <div>Hoàn <strong>{money(receipt.actual_paid_amount ?? receipt.total_amount)} đ</strong> vào các quỹ đã chi và trừ khỏi kho toàn bộ hàng trên phiếu.</div>
          <div>Phiếu cũ vẫn được lưu với trạng thái Đã hủy.</div>
        </Space>
      ),
      okText: "Hủy và nhập lại",
      cancelText: "Không",
      okButtonProps: { danger: true },
      autoFocusButton: "cancel",
      onOk: async () => {
        try {
          const voided = await voidPurchaseReceiptForReentry(receipt.id, receipt.version);
          setViewReceipt(null);
          await Promise.all([loadReceipts(), loadMasterData()]);
          fillReceiptForm(voided, "replace");
          messageApi.success(`Đã hủy ${receipt.receipt_code}. Hãy kiểm tra và lưu phiếu mới.`);
        } catch (error) {
          if (error instanceof ApiError && error.detail?.code === "PURCHASE_RECEIPT_CHANGED") {
            messageApi.warning(error.message, 7);
            setViewReceipt(null);
            refreshAfterConflict();
            await showReceipt(receipt);
            return;
          }
          messageApi.error(
            error instanceof Error ? error.message : "Không hủy được phiếu nhập."
          );
          throw error;
        }
      }
    });
  };

  const saveReceipt = async () => {
    if (saving || editConflict || amountError || shippingFee === null) return;
    try {
      const values = await form.validateFields();
      const items: PurchaseReceiptInput["items"] = [];
      for (const [index, line] of lines.entries()) {
        const { price, quantity } = amounts[index];
        if (!line.item_id || !line.unit_id || quantity === null || price === null) {
          messageApi.error("Điền đủ hàng hóa, đơn vị, số lượng và đơn giá.");
          return;
        }
        items.push({
          item_id: line.item_id, unit_id: line.unit_id, quantity,
          unit_price: price, note: line.note?.trim() || null
        });
      }

      const payload: PurchaseReceiptInput = {
        supplier_id: values.supplier_id,
        receipt_time: values.receipt_time,
        description: values.description?.trim() || null,
        shipping_fee: shippingFee,
        goods_paid_amount: values.payment_status === "PAID" ? goodsPaidAmount : null,
        goods_payable_amount: values.payment_status === "DEBT" ? goodsPaidAmount : null,
        payment_status: values.payment_status,
        payment:
          values.payment_status === "PAID"
            ? {
                account_type: values.account_type as FundAccountType,
                fund_account_id: values.fund_account_id as number
              }
            : null,
        shipping_payment:
          values.payment_status === "PAID" && shippingFee > 0
            ? {
                account_type: values.shipping_account_type as FundAccountType,
                fund_account_id: values.shipping_fund_account_id as number
              }
            : null,
        replaces_receipt_id: replacingReceiptId,
        items
      };

      setSaving(true);
      if (editingReceipt) {
        await updatePurchaseReceipt(editingReceipt.id, {
          ...payload,
          expected_version: editingReceipt.version,
          payment_status: editingReceipt.payment_status,
          payment:
            editingReceipt.payment_status === "PAID"
              ? payload.payment
              : null,
          replaces_receipt_id: editingReceipt.replaces_receipt_id
        });
        messageApi.success(
          editingReceipt.payment_status === "PAID"
            ? "Đã cập nhật phiếu và các quỹ/tài khoản thanh toán. Hàng hóa giữ nguyên."
            : "Đã cập nhật phiếu chưa thanh toán và đồng bộ lại tồn kho."
        );
      } else {
        payload.client_sync_id = createSyncId.current;
        const created = await createPurchaseReceipt(payload);
        createSyncId.current = null;
        messageApi.success(
          replacingReceiptId
            ? `Đã tạo ${created.receipt_code} thay thế phiếu đã hủy.`
            : "Đã lưu phiếu nhập và cập nhật tồn kho."
        );
      }
      closeCreate();
      await Promise.all([loadReceipts(), loadMasterData()]);
    } catch (error) {
      if (editingReceipt && error instanceof ApiError && error.detail?.code === "PURCHASE_RECEIPT_CHANGED") {
        setEditConflict(error.message);
        refreshAfterConflict();
      } else if (error instanceof Error) messageApi.error(error.message);
    } finally {
      setSaving(false);
    }
  };

  const openQuickItem = (lineKey: string) => {
    const firstGroup = itemGroups.find((group) => group.is_active);
    const firstUnit = units.find((unit) => unit.is_active);

    setQuickItemLineKey(lineKey);
    quickItemForm.resetFields();
    quickItemForm.setFieldsValue({
      item_group_id: firstGroup?.id,
      unit_id: firstUnit?.id
    });
    setQuickItemOpen(true);
  };

  const saveQuickItem = async () => {
    if (!quickItemLineKey) return;

    try {
      const values = await quickItemForm.validateFields();
      setQuickSaving(true);

      const created = await createInventoryItem({
        name: values.name.trim(),
        item_group_id: values.item_group_id,
        default_unit_id: values.unit_id,
        smallest_unit_id: values.unit_id,
        note: null,
        is_active: true,
        conversions: []
      });

      const nextItems = await getInventoryItems();
      setItems(nextItems);
      updateLine(quickItemLineKey, {
        item_id: created.id,
        unit_id: created.default_unit_id,
        priceText: undefined
      });
      setQuickItemOpen(false);
      setQuickItemLineKey(null);
      quickItemForm.resetFields();
      messageApi.success("Đã thêm hàng hóa và chọn vào phiếu nhập.");
    } catch (error) {
      if (error instanceof Error) messageApi.error(error.message);
    } finally {
      setQuickSaving(false);
    }
  };

  const saveQuickSupplier = async () => {
    try {
      const values = await quickSupplierForm.validateFields();
      setQuickSaving(true);
      const created = await createSupplier({
        name: values.name.trim(),
        phone: null,
        address: null,
        note: null,
        bank_name: null,
        bank_account_number: null,
        bank_account_name: null,
        payment_qr_image: null
      });
      setSuppliers(await getSuppliers());
      form.setFieldValue("supplier_id", created.id);
      setQuickSupplierOpen(false);
      quickSupplierForm.resetFields();
      messageApi.success("Đã thêm nhà cung cấp.");
    } catch (error) {
      if (error instanceof Error) messageApi.error(error.message);
    } finally {
      setQuickSaving(false);
    }
  };

  const openQuickConversion = (line: ReceiptLineDraft) => {
    if (!line.item_id) {
      messageApi.info("Chọn hàng hóa trước khi thêm quy đổi.");
      return;
    }
    const item = items.find((candidate) => candidate.id === line.item_id);
    if (!item) return;
    setConversionLineKey(line.key);
    setConversionItem(item);
    quickConversionForm.resetFields();
    setQuickConversionOpen(true);
  };

  const saveQuickConversion = async () => {
    if (!conversionItem || !conversionLineKey) return;
    try {
      const values = await quickConversionForm.validateFields();
      const factor = quickFactor(values.quantity_in_smallest_unit);
      if (factor === null) return;
      if (conversionItem.conversions.some((row) => row.unit_id === values.unit_id)) {
        messageApi.warning("Đơn vị này đã có quy đổi.");
        return;
      }
      setQuickSaving(true);
      await updateInventoryItem(conversionItem.id, {
        name: conversionItem.name,
        item_group_id: conversionItem.item_group_id,
        default_unit_id: conversionItem.default_unit_id,
        smallest_unit_id: conversionItem.smallest_unit_id,
        note: conversionItem.note,
        is_active: conversionItem.is_active,
        conversions: [
          ...conversionItem.conversions.map((row) => ({
            unit_id: row.unit_id,
            quantity_in_smallest_unit: row.quantity_in_smallest_unit,
            is_active: row.is_active
          })),
          {
            unit_id: values.unit_id,
            quantity_in_smallest_unit: factor,
            is_active: true
          }
        ]
      });
      const nextItems = await getInventoryItems();
      setItems(nextItems);
      const currentStock = stockDefaults.find((row) => row.item_id === conversionItem.id);
      const newPrice = currentStock?.last_purchase_price_per_smallest_unit == null
        ? undefined
        : Math.round(currentStock.last_purchase_price_per_smallest_unit * factor);
      updateLine(conversionLineKey, {
        unit_id: values.unit_id,
        priceText: newPrice?.toString()
      });
      setQuickConversionOpen(false);
      setConversionItem(null);
      setConversionLineKey(null);
      messageApi.success("Đã thêm quy đổi và chọn đơn vị mới.");
    } catch (error) {
      if (error instanceof Error) messageApi.error(error.message);
    } finally {
      setQuickSaving(false);
    }
  };

  const showReceipt = async (receipt: PurchaseReceipt) => {
    try {
      setViewLoading(true);
      setViewReceipt(await getPurchaseReceipt(receipt.id));
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không mở được phiếu nhập.");
    } finally {
      setViewLoading(false);
    }
  };

  const payDebt = async (receipt: PurchaseReceipt) => {
    const token = ++receiptRequest.current;
    try {
      setLoading(true);
      const debts = await getPurchaseReceipts({ supplier_id: receipt.supplier_id, payment_status: "DEBT" });
      if (token !== receiptRequest.current) return;
      const choices = debts.filter((row) => !row.is_void && row.total_amount > 0);
      const current = choices.find((row) => row.id === receipt.id);
      if (!current) {
        messageApi.warning("Phiếu nhập không còn khoản nợ cần trả. Vui lòng kiểm tra lại.");
        await loadReceipts(receiptPage);
        return;
      }
      if (choices.length === 1) {
        preparePayment([current]);
      } else {
        setDebtPicker({ choices: [current, ...choices.filter((row) => row.id !== current.id)], selected: [current] });
      }
    } catch (error) {
      if (token !== receiptRequest.current) return;
      messageApi.error(error instanceof Error ? error.message : "Không tải được công nợ nhà cung cấp.");
    } finally {
      if (token === receiptRequest.current) setLoading(false);
    }
  };

  const receiptGoodsPayable = (row: PurchaseReceipt) =>
    row.payable_goods_amount ?? row.goods_total + (row.goods_rounding_amount ?? 0);

  const receiptPayable = (row: PurchaseReceipt) =>
    row.payable_amount ?? row.total_amount + (row.goods_rounding_amount ?? 0);

  const preparePayment = (selected: PurchaseReceipt[]) => {
    if (!selected.length) return;
    const receipt = selected[0];
    if (selected.length > 1) {
      const note = "Phiếu nhập " + selected.map((row) => row.receipt_code).join(", ");
      onPayDebt({
        direction: "OUT",
        amount: selected.reduce((sum, row) => sum + receiptPayable(row), 0),
        shipping_fee: selected.reduce((sum, row) => sum + row.shipping_fee, 0),
        category_name: "Thanh toán nhà cung cấp",
        description: `Thanh toán gộp ${selected.length} phiếu nhập - ${receipt.supplier_name}`,
        note: note.length <= 1000 ? note : null,
        source_type: "PURCHASE_RECEIPT_BATCH",
        purchase_batch: {
          supplier_id: receipt.supplier_id,
          receipts: selected.map((row) => ({
            id: row.id,
            total_amount: receiptPayable(row),
            shipping_fee: row.shipping_fee
          }))
        }
      });
      return;
    }
    onPayDebt({
      direction: "OUT",
      amount: receiptPayable(receipt),
      shipping_fee: receipt.shipping_fee,
      category_name: "Thanh toán nhà cung cấp",
      description: `Thanh toán phiếu nhập ${receipt.receipt_code} - ${receipt.supplier_name}`,
      note: `Phiếu nhập ${receipt.receipt_code}`,
      source_type: "PURCHASE_RECEIPT",
      expected_supplier_id: receipt.supplier_id,
      source_id: String(receipt.id)
    });
  };

  // Cả quỹ không còn hoạt động vẫn có trong getFundAccounts, để hiển thị
  // đúng nguồn tiền của các phiếu nhập cũ.
  const accountNamesById = useMemo(
    () => new Map(accounts.map((account) => [account.id, account.name])),
    [accounts]
  );

  const fundName = (id: number | null, type: FundAccountType | null) => {
    if (id !== null) {
      return accountNamesById.get(id) ??
        (type === "BANK" ? "Tài khoản ngân hàng" : type === "CASH" ? "Quỹ tiền mặt" : "Không rõ quỹ");
    }
    return "Chưa xác định";
  };

  const columns: TableProps<PurchaseReceipt>["columns"] = [
    {
      title: "Ngày nhập",
      dataIndex: "receipt_time",
      key: "receipt_time",
      width: "11%",
      render: (value: string) => formatDateTime(value)
    },
    {
      title: "Số phiếu",
      dataIndex: "receipt_code",
      key: "receipt_code",
      width: "11%",
      render: (value: string, row) => (
        <Button type="link" className="purchase-code-link" onClick={() => void showReceipt(row)}>
          {value}
        </Button>
      )
    },
    {
      title: "Nhà cung cấp",
      dataIndex: "supplier_name",
      key: "supplier_name",
      width: "15%",
      render: (value: string) => <span title={value}>{value}</span>
    },
    {
      title: "Tiền hàng",
      dataIndex: "goods_total",
      key: "goods_total",
      width: "10%",
      align: "right",
      render: (value: number) => money(value)
    },
    {
      title: "Phí VC",
      dataIndex: "shipping_fee",
      key: "shipping_fee",
      width: "8%",
      align: "right",
      render: (value: number) => (value ? money(value) : "")
    },
    {
      title: "Tổng tiền",
      dataIndex: "total_amount",
      key: "total_amount",
      width: "11%",
      align: "right",
      render: (value: number, row) => {
        const rounding = row.goods_rounding_amount ?? 0;
        const payable = receiptPayable(row);
        if (row.payment_status === "DEBT" && rounding !== 0) {
          return (
            <div title={`Tổng tính: ${money(value)} đ (${rounding > 0 ? "+" : ""}${money(rounding)} đ)`}>
              <Text strong>{money(payable)}</Text>
            </div>
          );
        }
        return <Text strong>{money(value)}</Text>;
      }
    },
    {
      title: "Nguồn tiền",
      key: "payment_sources",
      width: "16%",
      render: (_, row) => {
        if (row.payment_status === "DEBT") {
          return <Text type="secondary">Chưa thanh toán</Text>;
        }

        const goodsId = row.payment_fund_account_id;
        const shippingId =
          row.shipping_fee > 0 ? row.shipping_payment_fund_account_id : null;
        if (goodsId === null && shippingId === null) {
          return <Text type="secondary">Chưa xác định</Text>;
        }

        const goodsName = fundName(goodsId, row.payment_account_type);
        const shippingName = fundName(shippingId, row.shipping_payment_account_type);
        if (shippingId !== null && goodsId !== shippingId) {
          return (
            <div className="purchase-source-lines">
              <span title={`Tiền hàng: ${goodsName}`}>Hàng: {goodsName}</span>
              <span title={`Phí vận chuyển: ${shippingName}`}>VC: {shippingName}</span>
            </div>
          );
        }
        const name = goodsId !== null ? goodsName : shippingName;
        return <span title={name}>{name}</span>;
      }
    },
    {
      title: "Trạng thái",
      dataIndex: "payment_status",
      key: "payment_status",
      width: "10%",
      render: (value: PurchasePaymentStatus, row) =>
        row.is_void ? (
          <Tag>Đã hủy</Tag>
        ) : value === "PAID" ? (
          <Tag color="success">Đã thanh toán</Tag>
        ) : (
          <Tag color="gold">Chưa thanh toán</Tag>
        )
    },
    {
      title: "Thao tác",
      key: "actions",
      width: "8%",
      render: (_, row) => {
        if (row.is_void) {
          return row.replacement_receipt_code ? (
            <Text type="secondary">→ {row.replacement_receipt_code}</Text>
          ) : (
            <Button type="link" onClick={() => void openReentryReceipt(row)}>
              Nhập lại
            </Button>
          );
        }

        if (row.payment_status === "DEBT") {
          return (
            <Space size={2}>
              <Button type="link" onClick={() => void openEditReceipt(row)}>
                Sửa
              </Button>
              <Button type="link" onClick={() => payDebt(row)}>
                Trả nợ
              </Button>
            </Space>
          );
        }

        if (row.batch_payment_id) {
          return <Button type="link" onClick={() => void showReceipt(row)}>Xem phiếu</Button>;
        }

        return (
          <Space size={2}>
            <Button type="link" onClick={() => void openEditReceipt(row)}>
              Sửa
            </Button>
            <Button danger type="link" onClick={() => voidAndReenter(row)}>
              Hủy
            </Button>
          </Space>
        );
      }
    }
  ];

  return (
    <>
      {messageContext}
      {modalContext}
      <div className="page-heading">
        <div>
          <Title level={2}>Nhập hàng</Title>
          <Text type="secondary">
            Lập phiếu sau khi hàng đã về quán. Lưu phiếu sẽ cập nhật tồn kho ngay.
          </Text>
        </div>
        <Button type="primary" size="large" onClick={openCreate}>
          + Thêm phiếu nhập
        </Button>
      </div>

      <div className="toolbar purchase-toolbar">
        <Input.Search
          allowClear
          placeholder="Tìm số phiếu, nhà cung cấp, diễn giải..."
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onSearch={() => void applyReceiptFilters()}
          className="search-box"
        />
        <Select<number | "all">
          value={supplierFilter}
          onChange={(value) => setSupplierFilter(value)}
          style={{ minWidth: 210 }}
          options={[
            { value: "all", label: "Tất cả nhà cung cấp" },
            ...activeSuppliers.map((supplier) => ({
              value: supplier.id,
              label: supplier.name
            }))
          ]}
        />
        <Select<PurchasePaymentStatus | "all">
          value={statusFilter}
          onChange={(value) => setStatusFilter(value)}
          style={{ width: 170 }}
          options={[
            { value: "all", label: "Tất cả trạng thái" },
            { value: "PAID", label: "Đã thanh toán" },
            { value: "DEBT", label: "Chưa thanh toán" }
          ]}
        />
        <Button type="primary" onClick={() => void applyReceiptFilters()}>
          Lấy dữ liệu
        </Button>
      </div>

      <div className="table-card">
        <Table<PurchaseReceipt>
          className="purchase-receipts-table"
          tableLayout="fixed"
          rowKey="id"
          loading={loading}
          columns={columns}
          dataSource={receipts}
          pagination={{ current: receiptPage, pageSize: 30, total: receiptCount, showSizeChanger: false,
            onChange: (page) => void loadReceipts(page) }}
          locale={{ emptyText: "Chưa có phiếu nhập." }}
          rowClassName={(row) => (row.is_void ? "purchase-row-void" : "")}
        />
      </div>

      <Modal
        forceRender
        open={modalOpen}
        width="min(1180px, 96vw)"
        title={
          editingReceipt
            ? `Sửa phiếu ${editingReceipt.receipt_code}`
            : replacingReceiptId
              ? "Nhập lại phiếu đã hủy"
              : "Thêm phiếu nhập hàng"
        }
        okText={editConflict ? "Xem phiếu mới nhất" : editingReceipt ? "Lưu thay đổi" : "Lưu"}
        cancelText="Đóng"
        okButtonProps={{ disabled: !editConflict && Boolean(amountError) }}
        confirmLoading={saving}
        onCancel={() => { if (!saving) closeCreate(); }}
        onOk={() => void (editConflict ? reviewLatest() : saveReceipt())}
        className="purchase-modal"
        footer={(buttons) => editConflict ? (
          <div ref={conflictNotice}>
            <Alert
              type="warning"
              showIcon
              style={{ textAlign: "left", marginBottom: 8 }}
              message={editConflict}
              description="Bản sửa chưa được lưu. Hãy sao chép nội dung cần giữ trước khi đóng hoặc xem phiếu mới nhất."
            />
            {buttons}
          </div>
        ) : (
          <div className="purchase-dialog-footer">
            <strong className="purchase-footer-total">
              {amountError ? <Text type="danger" role="alert">{amountError}</Text>
                : paymentStatus === "PAID" ? `Tổng thực chi ${showDong(actualPaid)}`
                : roundingDifference ? `Tổng thực trả ${showDong(actualPaid)}`
                : `Tổng phiếu ${showDong(totalAmount)}`}
            </strong>
            <div>{buttons}</div>
          </div>
        )}
      >
        <Form<ReceiptForm> form={form} layout="vertical">
          <div className="purchase-head-grid">
            <Card size="small" title="Thông tin chung">
              <Form.Item
                label="Nhà cung cấp"
                required
              >
                <Space.Compact style={{ width: "100%" }}>
                  <Form.Item
                    name="supplier_id"
                    noStyle
                    rules={[{ required: true, message: "Chọn nhà cung cấp." }]}
                  >
                    <Select
                      showSearch
                      optionFilterProp="label"
                      placeholder="Chọn nhà cung cấp"
                      options={activeSuppliers.map((supplier) => ({
                        value: supplier.id,
                        label: supplier.name
                      }))}
                    />
                  </Form.Item>
                  <Button
                    className="quick-add-button"
                    onClick={() => {
                      quickSupplierForm.resetFields();
                      setQuickSupplierOpen(true);
                    }}
                  >
                    +
                  </Button>
                </Space.Compact>
              </Form.Item>
              <Form.Item label="Diễn giải" name="description">
                <Input placeholder="Ví dụ: Nhập hải sản buổi sáng" />
              </Form.Item>
            </Card>

            <Card size="small" title="Chứng từ">
              <Form.Item
                label="Ngày nhập"
                name="receipt_time"
                rules={[{ required: true, message: "Chọn ngày nhập." }]}
              >
                <Input type="datetime-local" />
              </Form.Item>
              <Form.Item
                label="Trạng thái"
                name="payment_status"
                rules={[{ required: true }]}
              >
                <Radio.Group disabled={editingReceipt !== null}>
                  <Radio value="PAID">Đã thanh toán</Radio>
                  <Radio value="DEBT">Chưa thanh toán</Radio>
                </Radio.Group>
              </Form.Item>

              {paymentStatus === "PAID" && (
                <div className="purchase-payment-grid">
                  <Form.Item
                    label="Loại tiền hàng"
                    name="account_type"
                    rules={[{ required: true, message: "Chọn loại tiền." }]}
                  >
                    <Select
                      options={[
                        { value: "CASH", label: "Tiền mặt" },
                        { value: "BANK", label: "Tiền gửi" }
                      ]}
                      onChange={(nextType: FundAccountType) => {
                        const preferred =
                          accounts.find(
                            (account) =>
                              account.is_active &&
                              account.type === nextType &&
                              account.is_default
                          ) ??
                          accounts.find(
                            (account) =>
                              account.is_active && account.type === nextType
                          );
                        form.setFieldValue("fund_account_id", preferred?.id);
                      }}
                    />
                  </Form.Item>
                  <Form.Item
                    label="Quỹ / tài khoản tiền hàng"
                    name="fund_account_id"
                    rules={[{ required: true, message: "Chọn quỹ/tài khoản." }]}
                  >
                    <Select
                      placeholder="Chọn quỹ/tài khoản"
                      options={paymentAccounts.map((account) => ({
                        value: account.id,
                        label: account.name
                      }))}
                    />
                  </Form.Item>
                </div>
              )}
            </Card>
          </div>

          <Card size="small" title="Chi tiết hàng nhập" className="purchase-detail-card">
            <div className="purchase-line-header">
              <span>Hàng hóa</span>
              <span>ĐVT</span>
              <span>Số lượng</span>
              <span>Đơn giá</span>
              <span>Thành tiền</span>
              <span>Ghi chú</span>
              <span />
            </div>

            <div className="purchase-lines">
              {lines.map((line, index) => {
                const item = items.find((candidate) => candidate.id === line.item_id);
                const inactiveItem = !item?.is_active && editingReceipt?.items.find((row) => row.item_id === line.item_id);
                const conversions = item?.conversions.filter((row) => row.is_active) ?? [];
                return (
                  <div className="purchase-line" key={line.key}>
                    <Space.Compact style={{ width: "100%" }}>
                      <Select
                        showSearch
                        optionFilterProp="label"
                        placeholder="Chọn hàng hóa"
                        value={line.item_id}
                        disabled={paidEdit}
                        onChange={(value) => chooseItem(line.key, value)}
                        options={inactiveItem ? [
                          { value: inactiveItem.item_id, label: inactiveItem.item_name, disabled: true },
                          ...itemOptions
                        ] : itemOptions}
                      />
                      <Button
                        className="quick-add-button"
                        title="Thêm nhanh hàng hóa"
                        disabled={paidEdit}
                        onClick={() => openQuickItem(line.key)}
                      >
                        +
                      </Button>
                    </Space.Compact>

                    <Space.Compact style={{ width: "100%" }}>
                      <Select
                        value={line.unit_id}
                        placeholder="ĐVT"
                        disabled={paidEdit || !line.item_id}
                        onChange={(value) => updateLine(line.key, {
                          unit_id: value,
                          priceText: item ? suggestedPurchasePrice(item, value) : undefined
                        })}
                        options={conversions.map((conversion) => ({
                          value: conversion.unit_id,
                          label: conversion.unit_name
                        }))}
                      />
                      <Button
                        className="quick-add-button"
                        disabled={paidEdit || !line.item_id}
                        title="Thêm nhanh quy đổi"
                        onClick={() => openQuickConversion(line)}
                      >
                        +
                      </Button>
                    </Space.Compact>

                    <label className="purchase-number">
                      <span className="purchase-compact-label">Số lượng</span>
                      <InputNumber<number | "">
                        min={0.001}
                        inputMode="decimal"
                        aria-label={`Số lượng dòng ${index + 1}`}
                        placeholder="Số lượng"
                        disabled={paidEdit}
                        value={amounts[index].quantity}
                        status={line.quantity !== undefined && amounts[index].quantity === null ? "error" : undefined}
                        keyboard={amounts[index].quantity !== null}
                        controls={amounts[index].quantity !== null}
                        parser={(text) => purchaseQuantity(text) ?? ""}
                        formatter={(_, info) => info.userTyping ? info.input : String(line.quantity ?? "")}
                        onInput={(quantity) => updateLine(line.key, { quantity })}
                        onStep={(value) => updateLine(line.key, { quantity: String(value) })}
                        style={{ width: "100%" }}
                      />
                    </label>
                    <label className="purchase-number">
                      <span className="purchase-compact-label">Đơn giá (đ)</span>
                      <DongInput
                        key={`${line.item_id}-${line.unit_id}`}
                        aria-label={`Đơn giá dòng ${index + 1}`}
                        value={line.priceText}
                        disabled={paidEdit}
                        status={line.priceText !== undefined && amounts[index].price === null ? "error" : undefined}
                        onChange={(priceText) => updateLine(line.key, { priceText })}
                        style={{ width: "100%" }}
                      />
                    </label>
                    <div className="purchase-line-total">
                      <span className="purchase-compact-label">Thành tiền </span>
                      {showDong(amounts[index].total)}
                    </div>
                    <Input
                      value={line.note}
                      disabled={paidEdit}
                      onChange={(event) => updateLine(line.key, { note: event.target.value })}
                      placeholder="Ghi chú"
                    />
                    <Button
                      danger
                      type="text"
                      disabled={paidEdit || lines.length === 1}
                      onClick={() =>
                        setLines((current) => current.filter((row) => row.key !== line.key))
                      }
                    >
                      ×
                    </Button>
                  </div>
                );
              })}
            </div>

            <Button
              disabled={paidEdit}
              onClick={() => setLines((current) => [...current, newLine()])}
            >
              + Thêm dòng
            </Button>
            <div>
              <Text type="secondary">
                {paidEdit
                  ? "Phiếu đã thanh toán cho phép sửa thông tin chung, phí vận chuyển và quỹ thanh toán. Muốn đổi hàng hóa, số lượng hoặc đơn giá, hãy dùng Hủy."
                  : "Số lượng dùng dấu phẩy hoặc dấu chấm thập phân, ví dụ 1,5 kg. Nhập liền hàng nghìn, ví dụ 1500."}
              </Text>
            </div>

            <div className="purchase-summary">
              <div className="purchase-shipping">
                <Form.Item label="Phí vận chuyển">
                  <DongInput
                    aria-label="Phí vận chuyển"
                    value={shippingText}
                    status={shippingFee === null ? "error" : undefined}
                    onChange={setShippingText}
                    style={{ width: "100%" }}
                  />
                </Form.Item>
                {paymentStatus === "PAID" && shippingFee !== null && shippingFee > 0 && (
                  <div className="purchase-payment-grid">
                    <Form.Item
                      label="Loại tiền phí vận chuyển"
                      name="shipping_account_type"
                      rules={[{ required: true, message: "Chọn loại tiền phí vận chuyển." }]}
                    >
                      <Select
                        options={[
                          { value: "CASH", label: "Tiền mặt" },
                          { value: "BANK", label: "Tiền gửi" }
                        ]}
                        onChange={(nextType: FundAccountType) => {
                          const preferred =
                            accounts.find(
                              (account) =>
                                account.is_active &&
                                account.type === nextType &&
                                account.is_default
                            ) ??
                            accounts.find(
                              (account) =>
                                account.is_active && account.type === nextType
                            );
                          form.setFieldValue(
                            "shipping_fund_account_id",
                            preferred?.id
                          );
                        }}
                      />
                    </Form.Item>
                    <Form.Item
                      label="Quỹ / tài khoản phí vận chuyển"
                      name="shipping_fund_account_id"
                      rules={[
                        {
                          required: true,
                          message: "Chọn quỹ/tài khoản phí vận chuyển."
                        }
                      ]}
                    >
                      <Select
                        placeholder="Chọn quỹ/tài khoản"
                        options={shippingPaymentAccounts.map((account) => ({
                          value: account.id,
                          label: account.name
                        }))}
                      />
                    </Form.Item>
                  </div>
                )}
                <Text type="secondary">
                  Phí vận chuyển được lưu và hạch toán riêng với tiền hàng. Mặc định dùng tiền mặt nhưng có thể đổi sang tài khoản khác.
                </Text>
              </div>
              <div className="purchase-totals">
                <div><span>Tiền hàng</span><strong>{showDong(goodsTotal)}</strong></div>
                <div><span>Phí vận chuyển</span><strong>{showDong(shippingFee)}</strong></div>
                <div className="purchase-grand-total">
                  <span>Tổng thanh toán</span><strong>{showDong(totalAmount)}</strong>
                </div>
                <div className="purchase-actual-paid">
                  <span>Tiền thực trả cho hàng</span>
                  <DongInput
                    aria-label="Tiền thực trả cho hàng"
                    value={activePaidText ?? goodsTotal?.toString() ?? ""}
                    status={activePaidText !== null && invalidPaid ? "error" : undefined}
                    onChange={setActivePaidText}
                  />
                </div>
                <div className="purchase-rounding-difference">
                  <span>Chênh lệch làm tròn tiền hàng</span>
                  <strong>
                    {roundingDifference !== null && roundingDifference > 0 ? "+" : ""}
                    {showDong(roundingDifference)}
                  </strong>
                </div>
                <div className="purchase-grand-total">
                  <span>{paymentStatus === "PAID" ? "Tổng thực chi (hàng + vận chuyển)" : "Tổng thực trả (hàng + vận chuyển)"}</span>
                  <strong>{showDong(actualPaid)}</strong>
                </div>
              </div>
            </div>
          </Card>
        </Form>
      </Modal>

      <Modal
        forceRender
        open={quickItemOpen}
        title="Thêm nhanh hàng hóa"
        width={500}
        okText="Lưu và chọn"
        cancelText="Hủy"
        confirmLoading={quickSaving}
        onCancel={() => {
          setQuickItemOpen(false);
          setQuickItemLineKey(null);
        }}
        onOk={() => void saveQuickItem()}
      >
        <Form<QuickItemForm> form={quickItemForm} layout="vertical">
          <Form.Item
            name="name"
            label="Tên hàng hóa"
            rules={[
              { required: true, whitespace: true, message: "Nhập tên hàng hóa." },
              { max: 150, message: "Tên hàng hóa tối đa 150 ký tự." }
            ]}
          >
            <Input autoFocus placeholder="Ví dụ: Bia Hà Nội, Ốc hương..." />
          </Form.Item>

          <Form.Item
            name="item_group_id"
            label="Nhóm hàng hóa"
            rules={[{ required: true, message: "Chọn nhóm hàng hóa." }]}
          >
            <Select
              showSearch
              optionFilterProp="label"
              options={itemGroups
                .filter((group) => group.is_active)
                .map((group) => ({ value: group.id, label: group.name }))}
            />
          </Form.Item>

          <Form.Item
            name="unit_id"
            label="Đơn vị"
            rules={[{ required: true, message: "Chọn đơn vị." }]}
          >
            <Select
              showSearch
              optionFilterProp="label"
              options={activeUnits.map((unit) => ({
                value: unit.id,
                label: unit.name
              }))}
            />
          </Form.Item>

          <Text type="secondary">
            Thêm nhanh dùng cùng một đơn vị cho mặc định và tồn kho. Nếu hàng nhập theo
            thùng/lốc nhưng tồn theo lon/chai, tạo hàng trước rồi bấm dấu + ở cột ĐVT để
            thêm quy đổi ngay trên phiếu.
          </Text>
        </Form>
      </Modal>

      <Modal
        open={quickSupplierOpen}
        title="Thêm nhanh nhà cung cấp"
        width={430}
        okText="Lưu"
        cancelText="Hủy"
        confirmLoading={quickSaving}
        onCancel={() => setQuickSupplierOpen(false)}
        onOk={() => void saveQuickSupplier()}
      >
        <Form<QuickSupplierForm> form={quickSupplierForm} layout="vertical">
          <Form.Item
            name="name"
            label="Tên nhà cung cấp"
            rules={[{ required: true, whitespace: true, message: "Nhập tên nhà cung cấp." }]}
          >
            <Input autoFocus />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={quickConversionOpen}
        title={
          conversionItem
            ? `Thêm quy đổi - ${conversionItem.name}`
            : "Thêm quy đổi"
        }
        width={500}
        okText="Lưu quy đổi"
        okButtonProps={{ disabled: quickFactor(factorText) === null }}
        cancelText="Hủy"
        confirmLoading={quickSaving}
        onCancel={() => setQuickConversionOpen(false)}
        onOk={() => void saveQuickConversion()}
      >
        {conversionItem && (
          <Form<QuickConversionForm> form={quickConversionForm} layout="vertical">
            <Form.Item
              name="unit_id"
              label="Đơn vị nhập"
              rules={[{ required: true, message: "Chọn đơn vị." }]}
            >
              <Select
                showSearch
                optionFilterProp="label"
                options={activeUnits
                  .filter(
                    (unit) =>
                      !conversionItem.conversions.some(
                        (conversion) => conversion.unit_id === unit.id
                      )
                  )
                  .map((unit) => ({ value: unit.id, label: unit.name }))}
              />
            </Form.Item>
            <Form.Item
              name="quantity_in_smallest_unit"
              label={`1 đơn vị nhập = bao nhiêu ${conversionItem.smallest_unit_name}`}
              rules={[{
                required: true, type: "number", transform: quickFactor,
                message: "Nhập hệ số quy đổi từ 0,001 trở lên, ví dụ 1,5."
              }]}
            >
              <Input inputMode="decimal" placeholder="Ví dụ 1,5" />
            </Form.Item>
            <Text type="secondary">
              Quy đổi được lưu vào hàng hóa và sẽ dùng tự động cho các lần nhập sau.
            </Text>
          </Form>
        )}
      </Modal>

      {debtPicker && (
        <Modal
          open
          width={760}
          title={`Trả nợ · ${debtPicker.choices[0].supplier_name}`}
          okText={debtPicker.selected.length > 1 ? "Lập phiếu chi gộp" : "Tiếp tục"}
          okButtonProps={{ disabled: !debtPicker.selected.length }}
          cancelText="Hủy"
          onCancel={() => setDebtPicker(null)}
          onOk={() => preparePayment(debtPicker.selected)}
        >
          <p>Chọn các phiếu nhập cần trả. Khi chọn nhiều phiếu, bạn vẫn có thể chọn quỹ riêng cho tiền hàng và phí vận chuyển.</p>
          <Table<PurchaseReceipt>
            size="small"
            rowKey="id"
            dataSource={debtPicker.choices}
            pagination={false}
            scroll={{ x: 605, y: 310 }}
            rowSelection={{
              selectedRowKeys: debtPicker.selected.map((row) => row.id),
              onChange: (_, selected) => setDebtPicker({ ...debtPicker, selected }),
              getCheckboxProps: (row) => ({ name: row.receipt_code, "aria-label": `Chọn ${row.receipt_code}` })
            }}
            columns={[
              { title: "Số phiếu", dataIndex: "receipt_code" },
              { title: "Ngày nhập", dataIndex: "receipt_time", render: formatDateTime },
              { title: "Tiền hàng", dataIndex: "goods_total", align: "right", render: (_, row) => money(receiptGoodsPayable(row)) },
              { title: "Phí VC", dataIndex: "shipping_fee", align: "right", render: money },
              { title: "Tổng tiền", dataIndex: "total_amount", align: "right", render: (_, row) => money(receiptPayable(row)) }
            ]}
          />
          <div style={{ marginTop: 16, textAlign: "right" }} aria-live="polite">
            Đã chọn {debtPicker.selected.length}/{debtPicker.choices.length} phiếu · Tổng thanh toán{" "}
            <Text strong>{money(debtPicker.selected.reduce((sum, row) => sum + receiptPayable(row), 0))} đ</Text>
          </div>
        </Modal>
      )}

      <Modal
        open={viewReceipt !== null || viewLoading}
        title={viewReceipt ? `Phiếu nhập ${viewReceipt.receipt_code}` : "Phiếu nhập"}
        width={900}
        footer={
          !viewReceipt
            ? [<Button key="close" onClick={() => setViewReceipt(null)}>Đóng</Button>]
            : viewReceipt.is_void
              ? [
                  <Button key="close" onClick={() => setViewReceipt(null)}>Đóng</Button>,
                  ...(viewReceipt.replacement_receipt_id
                    ? []
                    : [
                        <Button key="reenter" type="primary" onClick={() => {
                          const receipt = viewReceipt;
                          setViewReceipt(null);
                          void openReentryReceipt(receipt);
                        }}>
                          Nhập lại
                        </Button>
                      ])
                ]
              : viewReceipt.batch_payment_id
                ? [
                    <VoidPurchaseBatchButton messageApi={messageApi} key="void-batch" transactionId={viewReceipt.batch_payment_id}
                      onVoided={() => {
                        setViewReceipt(null);
                        void loadReceipts(receiptPage);
                        void loadMasterData().catch(() => messageApi.error("Không tải được số dư mới."));
                      }}
                    />,
                    <Button key="close" onClick={() => setViewReceipt(null)}>Đóng</Button>
                  ]
              : viewReceipt.payment_status === "DEBT"
                ? [
                    <Button key="close" onClick={() => setViewReceipt(null)}>Đóng</Button>,
                    <Button key="edit" onClick={() => {
                      const receipt = viewReceipt;
                      setViewReceipt(null);
                      void openEditReceipt(receipt);
                    }}>
                      Sửa
                    </Button>,
                    <Button key="pay" type="primary" onClick={() => {
                      const receipt = viewReceipt;
                      setViewReceipt(null);
                      payDebt(receipt);
                    }}>
                      Trả nợ
                    </Button>
                  ]
                : [
                    <Button key="close" onClick={() => setViewReceipt(null)}>Đóng</Button>,
                    <Button key="edit" onClick={() => {
                      const receipt = viewReceipt;
                      setViewReceipt(null);
                      void openEditReceipt(receipt);
                    }}>
                      Sửa
                    </Button>,
                    <Button key="void" danger type="primary" onClick={() => voidAndReenter(viewReceipt)}>
                      Hủy
                    </Button>
                  ]
        }
        onCancel={() => setViewReceipt(null)}
      >
        {viewReceipt && (
          <>
            {viewReceipt.batch_payment_id && (
              <p>Đã thanh toán gộp theo phiếu chi <strong>{viewReceipt.payment_reference_code}</strong>. Không thể sửa hoặc hủy riêng phiếu nhập này.</p>
            )}
            <div className="purchase-view-meta">
              <div><Text type="secondary">Nhà cung cấp</Text><strong>{viewReceipt.supplier_name}</strong></div>
              <div><Text type="secondary">Ngày nhập</Text><strong>{formatDateTime(viewReceipt.receipt_time)}</strong></div>
              <div>
                <Text type="secondary">Trạng thái</Text>
                <strong>
                  {viewReceipt.is_void
                    ? "Đã hủy"
                    : viewReceipt.payment_status === "PAID"
                      ? "Đã thanh toán"
                      : "Chưa thanh toán"}
                </strong>
              </div>
              <div>
                <Text type="secondary">Tiền hàng</Text>
                <strong>{money(viewReceipt.goods_total)} đ</strong>
                {viewReceipt.payment_reference_code && (
                  <span>{fundName(viewReceipt.payment_fund_account_id, viewReceipt.payment_account_type)} · {viewReceipt.payment_reference_code}</span>
                )}
              </div>
              {viewReceipt.shipping_fee > 0 && (
                <div>
                  <Text type="secondary">Phí vận chuyển</Text>
                  <strong>{money(viewReceipt.shipping_fee)} đ</strong>
                  {viewReceipt.shipping_payment_reference_code && (
                    <span>{fundName(viewReceipt.shipping_payment_fund_account_id, viewReceipt.shipping_payment_account_type)} · {viewReceipt.shipping_payment_reference_code}</span>
                  )}
                </div>
              )}
              <div><Text type="secondary">Tổng tính</Text><strong>{money(viewReceipt.total_amount)} đ</strong></div>
              {viewReceipt.payment_status === "PAID" && (
                <div>
                  <Text type="secondary">Tổng thực chi</Text>
                  <strong>{money(viewReceipt.actual_paid_amount ?? viewReceipt.total_amount)} đ</strong>
                </div>
              )}
              {viewReceipt.payment_status === "DEBT" && (viewReceipt.goods_rounding_amount ?? 0) !== 0 && (
                <>
                  <div>
                    <Text type="secondary">Chênh lệch làm tròn</Text>
                    <strong>
                      {(viewReceipt.goods_rounding_amount ?? 0) > 0 ? "+" : ""}
                      {money(viewReceipt.goods_rounding_amount ?? 0)} đ
                    </strong>
                  </div>
                  <div>
                    <Text type="secondary">Tổng thực trả</Text>
                    <strong>{money(receiptPayable(viewReceipt))} đ</strong>
                  </div>
                </>
              )}
            </div>
            <Table
              size="small"
              rowKey="id"
              pagination={false}
              dataSource={viewReceipt.items}
              columns={[
                { title: "Hàng hóa", dataIndex: "item_name" },
                { title: "ĐVT", dataIndex: "unit_name", width: 100 },
                { title: "Số lượng", dataIndex: "quantity", width: 110, align: "right" },
                { title: "Đơn giá", dataIndex: "unit_price", width: 130, align: "right", render: (value: number) => money(value) },
                { title: "Thành tiền", dataIndex: "line_total", width: 140, align: "right", render: (value: number) => money(value) },
                { title: "Ghi chú", dataIndex: "note" }
              ]}
            />
          </>
        )}
      </Modal>
    </>
  );
}
