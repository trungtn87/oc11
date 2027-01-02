import { useEffect, useState } from "react";
import { Alert, Button, Card, Input, Modal, Select, Space, Table, Tag, message } from "antd";
import { CheckCircleOutlined, EditOutlined, ReloadOutlined, SyncOutlined } from "@ant-design/icons";
import { MatBaoTest } from "./MatBaoTest";
import { ApiError, apiFetch, clientHeaders, request } from "./api";
import { DEFAULT_WALKIN_LABEL, InvoiceBuyer, buyerError, defaultWalkinBuyer } from "./InvoiceBuyer";
import { ExternalInvoiceModal, type ExternalTarget } from "./ExternalInvoiceModal";
import type { PosCustomerInput, SaleOrderItem, SaleSurcharge } from "./types";
import "./EinvoicePage.css";

type DemoRun = {
  ref: string; day: string; phase: "READY" | "UNKNOWN" | "DRAFT" | "NUMBERED";
  number: number | null; tax_status: number | null; tax_code: string | null;
};
type RecordRow = {
  id: number; sales_order_id: number; order_code: string; status: string; created_at: string;
  environment?: string | null; seller_tax_code?: string | null; template_code?: string | null; invoice_series?: string | null;
  tax_authority_code?: string | null; tax_status?: number | null; lookup_code?: string | null;
  issued_at?: string | null;
  sale_status?: string; settlement_status?: "PAID" | "DEBT"; order_version?: number;
  demo_ref?: string | null; demo_phase?: DemoRun["phase"] | null;
  demo_number?: number | null; demo_tax_status?: number | null; demo_tax_code?: string | null;
  provider: string; invoice_number: string | null; needs_review: number; buyer: string;
  tax_code: string; total_amount: number;
};
type Result = { rows: RecordRow[]; total: number; providers: string[] };
type CustomerSnapshot = Partial<PosCustomerInput> & { type?: "PERSON" | "ORGANIZATION" };
type Preview = {
  sales_order_id: number; order_code: string; total_amount: number; warnings: string[];
  discount_amount?: number; discount_reason?: string | null;
  customer: CustomerSnapshot; seller?: { name: string; address: string; tax_code: string };
  payment_method: string; actual_received_amount: number | null;
  current_sale_status?: string | null; current_settlement_status?: "PAID" | "DEBT" | null;
  current_order_version?: number | null; current_payment_method?: string | null;
  demo_run?: DemoRun | null;
  connection?: { name: string; invoice_series: string; template: string; provider: string };
  items: Pick<SaleOrderItem, "id" | "quantity" | "item_name_snapshot" | "option_name_snapshot" |
    "unit_name_snapshot" | "unit_price" | "surcharges" | "line_total" | "surcharge_total">[];
  order_surcharges: Pick<SaleSurcharge, "name" | "amount">[];
  invoice: {
    status: string; id: number; provider?: string | null; invoice_series: string | null; invoice_number: string | null;
    issued_at: string | null; environment?: string | null; seller_tax_code?: string | null; template_code?: string | null;
    tax_authority_code?: string | null; tax_status?: number | null; lookup_code?: string | null;
    external_id?: string | null; needs_review?: number;
  };
};
type Paid = {
  sales_order_id: number; order_code: string; total_amount: number;
  invoice_status: string;
  customer_id?: number | null;
  customer_type?: "PERSON" | "ORGANIZATION" | null;
  customer_name: string | null;
  customer_tax_code?: string | null;
  customer_address?: string | null;
  customer_phone?: string | null;
  customer_email?: string | null;
  customer_contact_name?: string | null;
};
type MatBaoEnvStatus = {
  mode: "DEMO" | "PRODUCTION";
  api_url: string;
  tax_code?: string;
  seller_name?: string;
  seller_tax_code?: string;
  template_code: string;
  invoice_series: string;
  ready: boolean;
  warning?: string | null;
  notice?: string | null;
  read_error?: string | null;
  preserved_backup?: string | null;
  legacy_2c26mtt_active?: boolean;
};
type DirectIssueResult = {
  id: number;
  status: string;
  invoice_series: string | null;
  invoice_number: string | null;
  tax_status: number | null;
  tax_authority_code: string | null;
  lookup_code: string | null;
};
type DirectBatchRow = {
  invoiceId: number;
  orderCode: string;
  buyer: string;
  totalAmount: number;
  status: "pending" | "issuing" | "sent" | "issued" | "error";
  number?: string | null;
  taxCode?: string | null;
  note?: string;
};

function isMatBaoEnvStatus(value: unknown): value is MatBaoEnvStatus {
  return Boolean(
    value && typeof value === "object" && !Array.isArray(value) &&
    typeof (value as MatBaoEnvStatus).mode === "string"
  );
}

const labels: Record<string, string> = {
  DRAFT: "Chờ phát hành", CANCELLED: "Đã hủy", ISSUED: "Đã phát hành",
  ADJUSTED: "Đã điều chỉnh", REPLACED: "Đã thay thế"
};
// Once sent, a draft is no longer "waiting to be issued": show what Mắt Bão or the tax office said.
function statusTag(status: string, lookupCode?: string | null, taxStatus?: number | null) {
  if (status === "DRAFT" && lookupCode) {
    if (taxStatus === 6) return { color: "red", label: "Bị từ chối cấp mã" };
    if (taxStatus === 2) return { color: "red", label: "Lỗi ký" };
    return { color: "blue", label: "Đã gửi, chờ mã" };
  }
  return {
    color: status === "DRAFT" ? "orange" : status === "ISSUED" ? "green" : undefined,
    label: labels[status] ?? status,
  };
}
const paymentLabels: Record<string, string> = {
  CASH: "Tiền mặt", BANK: "Chuyển khoản", DEBT: "Ghi nợ"
};
const demoPhases: Record<DemoRun["phase"], string> = {
  READY: "Chưa gửi", UNKNOWN: "Chưa rõ kết quả", DRAFT: "Nháp", NUMBERED: "Đã có số"
};
const money = (n: number) => n.toLocaleString("vi-VN") + " đ";
const errorText = (err: unknown) => err instanceof Error ? err.message : "Không tải được dữ liệu.";
const formatCreatedParts = (raw: string) => {
  const dt = new Date(raw.replace(" ", "T") + "Z");
  return {
    date: dt.toLocaleDateString("vi-VN", {
      timeZone: "Asia/Ho_Chi_Minh",
      day: "2-digit", month: "2-digit", year: "numeric",
    }),
    time: dt.toLocaleTimeString("vi-VN", {
      timeZone: "Asia/Ho_Chi_Minh",
      hour: "2-digit", minute: "2-digit",
    }),
  };
};

const vnDate = (offsetDays = 0) => {
  const shifted = new Date(Date.now() + 7 * 3600 * 1000 + offsetDays * 86400 * 1000);
  return shifted.toISOString().slice(0, 10);
};
const vnMonthStart = () => vnDate(0).slice(0, 8) + "01";
const vnPrevMonthRange = () => {
  const todayIso = vnDate(0);
  const year = Number(todayIso.slice(0, 4));
  const month = Number(todayIso.slice(5, 7)); // 1..12
  const firstPrev = new Date(Date.UTC(year, month - 2, 1));
  const lastPrev = new Date(Date.UTC(year, month - 1, 0));
  return {
    from: firstPrev.toISOString().slice(0, 10),
    to: lastPrev.toISOString().slice(0, 10),
  };
};
const shortDate = (iso: string) => {
  const [y, m, d] = iso.split("-");
  return y && m && d ? `${d}/${m}/${y}` : iso;
};

type DatePreset = "all" | "today" | "yesterday" | "last7" | "last30" | "this_month" | "last_month" | "custom";
const datePresetOptions: { value: DatePreset; label: string }[] = [
  { value: "all", label: "Tất cả thời gian" },
  { value: "today", label: "Hôm nay" },
  { value: "yesterday", label: "Hôm qua" },
  { value: "last7", label: "7 ngày qua" },
  { value: "last30", label: "30 ngày qua" },
  { value: "this_month", label: "Tháng này" },
  { value: "last_month", label: "Tháng trước" },
  { value: "custom", label: "Tùy chọn khoảng ngày" },
];

function buyerFromSnapshot(customer: CustomerSnapshot): PosCustomerInput {
  return {
    customer_type: customer.customer_type ?? customer.type ?? "PERSON",
    name: customer.name ?? "",
    phone: customer.phone ?? null,
    tax_code: customer.tax_code ?? null,
    address: customer.address ?? null,
    email: customer.email ?? null,
    contact_name: customer.contact_name ?? null,
  };
}

function buyerFromPaidOrder(order?: Paid): PosCustomerInput {
  if (!order?.customer_name?.trim()) return defaultWalkinBuyer;
  return {
    customer_type: order.customer_type === "ORGANIZATION" ? "ORGANIZATION" : "PERSON",
    name: order.customer_name,
    tax_code: order.customer_tax_code ?? null,
    address: order.customer_address ?? null,
    phone: order.customer_phone ?? null,
    email: order.customer_email ?? null,
    contact_name: order.customer_contact_name ?? null,
  };
}

function configChanged(before: MatBaoEnvStatus, after: MatBaoEnvStatus | null): boolean {
  if (!after) return true;
  return (
    before.mode !== after.mode ||
    before.template_code !== after.template_code ||
    before.invoice_series !== after.invoice_series ||
    (before.tax_code ?? "") !== (after.tax_code ?? "") ||
    before.ready !== after.ready ||
    (before.warning ?? "") !== (after.warning ?? "")
  );
}

function isConfirmConflict(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  return /thay đổi|xác nhận lại|cấu hình|tổng tiền|chế độ|mẫu số|ký hiệu|MST/i.test(err.message);
}

export function EinvoiceRequestsPage({
  onOpenOrder,
  onOpenEinvoiceSettings,
}: {
  onOpenOrder: (id: number) => void;
  onOpenEinvoiceSettings?: () => void;
}) {
  const [filters, setFilters] = useState({ page: 1, q: "", status: "", day_from: "", day_to: "" });
  const [datePreset, setDatePreset] = useState<DatePreset>("all");
  const [result, setResult] = useState<Result>({ rows: [], providers: [], total: 0 });
  const [matBaoOrderId, setMatBaoOrderId] = useState<number | "open">();
  const [matBaoBatchIds, setMatBaoBatchIds] = useState<number[]>();
  const [matbaoConfig, setMatbaoConfig] = useState<MatBaoEnvStatus | null>(null);
  const [directBatch, setDirectBatch] = useState<DirectBatchRow[] | null>(null);
  const [directBatchBusy, setDirectBatchBusy] = useState(false);
  const [batchNotice, setBatchNotice] = useState("");
  const [reconfirmNotice, setReconfirmNotice] = useState("");
  const [actionInvoiceId, setActionInvoiceId] = useState<number | null>(null);
  const [selectedRowKeys, setSelectedRowKeys] = useState<number[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [editingBuyer, setEditingBuyer] = useState(false);
  const [editBuyer, setEditBuyer] = useState<PosCustomerInput>(defaultWalkinBuyer);
  const [orders, setOrders] = useState<Paid[]>();
  const [orderId, setOrderId] = useState<number>();
  const [buyer, setBuyer] = useState<PosCustomerInput>(defaultWalkinBuyer);
  const [saving, setSaving] = useState(false);
  const [external, setExternal] = useState<ExternalTarget>();
  const [modal, modalContext] = Modal.useModal();
  const [api, holder] = message.useMessage();

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const query = new URLSearchParams({ ...filters, page: String(filters.page) });
    setLoading(true);
    setSelectedRowKeys([]);
    Promise.all([
      request<Result>("/api/einvoice/records?" + query, options),
      request<{ enabled: boolean }>("/api/einvoice/availability", options),
      request<unknown>("/api/einvoice/matbao-config", options).catch(() => null),
    ])
      .then(([data, settings, cfg]) => {
        if (controller.signal.aborted) return;
        setResult(data);
        setEnabled(settings.enabled);
        setMatbaoConfig(isMatBaoEnvStatus(cfg) ? cfg : null);
        setError("");
      }).catch(err => { if (!controller.signal.aborted) setError(errorText(err)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [filters]);

  async function show(row: RecordRow) {
    try {
      const data = await request<Preview>(`/api/einvoice/orders/${row.sales_order_id}/preview?invoice_id=${row.id}`);
      setPreview(data);
      setEditingBuyer(false);
      setEditBuyer(buyerFromSnapshot(data.customer));
    } catch (err) { api.error(errorText(err)); }
  }
  async function saveBuyer() {
    if (!preview) return;
    const errText = buyerError(editBuyer);
    if (errText) { api.warning(errText); return; }
    setSaving(true);
    try {
      await request(`/api/einvoice/records/${preview.invoice.id}/buyer`, {
        method: "PUT", body: JSON.stringify(editBuyer)
      });
      const updated = await request<Preview>(
        `/api/einvoice/orders/${preview.sales_order_id}/preview?invoice_id=${preview.invoice.id}`
      );
      setPreview(updated);
      setEditingBuyer(false);
      api.success("Đã cập nhật thông tin người mua.");
      setFilters(f => ({ ...f }));
    } catch (err) { api.error(errorText(err)); }
    finally { setSaving(false); }
  }
  async function resyncDraft() {
    if (!preview) return;
    setSaving(true);
    try {
      const { id } = preview.invoice;
      await request(`/api/einvoice/records/${id}/resync`, { method: "POST" });
      setPreview(await request<Preview>(
        `/api/einvoice/orders/${preview.sales_order_id}/preview?invoice_id=${id}`
      ));
      api.success("Đã cập nhật hồ sơ theo đơn hiện tại. Kiểm tra lại số tiền trước khi phát hành.");
      setFilters(f => ({ ...f }));
    } catch (err) { api.error(errorText(err)); }
    finally { setSaving(false); }
  }
  function confirmUndoExternal() {
    if (!preview) return;
    const { id, invoice_series, invoice_number } = preview.invoice;
    const orderId = preview.sales_order_id;
    modal.confirm({
      title: `Bỏ ghi nhận ${invoice_series}-${invoice_number}?`,
      content: "Hồ sơ trở về Chờ phát hành và đơn được mở khóa. Hóa đơn bên MISA không thay đổi.",
      okText: "Bỏ ghi nhận",
      cancelText: "Quay lại",
      async onOk() {
        try {
          await request(`/api/einvoice/records/${id}/external`, { method: "DELETE" });
          api.success("Đã bỏ ghi nhận hóa đơn MISA.");
        } catch (err) { api.error(errorText(err)); }
        await refreshPreviewIfOpen(id, orderId).catch(() => undefined);
        setFilters(f => ({ ...f }));
      },
    });
  }
  function confirmReopen() {
    if (!preview) return;
    const { id, tax_status } = preview.invoice;
    const orderId = preview.sales_order_id;
    modal.confirm({
      title: `Lập lại hóa đơn · ${preview.order_code}`,
      content: tax_status === 6
        ? "Cơ quan thuế đã từ chối cấp mã. Hồ sơ sẽ trở về Chờ phát hành để bạn sửa thông tin và gửi hóa đơn mới."
        : "OC11 sẽ hỏi lại Mắt Bão. Chỉ khi Mắt Bão không có hóa đơn này, hồ sơ mới trở về Chờ phát hành. Hãy kiểm tra thêm trên cổng Mắt Bão.",
      okText: "Xác nhận lập lại",
      cancelText: "Quay lại",
      async onOk() {
        try {
          await request(`/api/einvoice/records/${id}/reopen`, { method: "POST", timeoutMs: 80000 });
          api.success("Hồ sơ đã trở về Chờ phát hành.");
        } catch (err) { api.error(errorText(err)); }
        await refreshPreviewIfOpen(id, orderId).catch(() => undefined);
        setFilters(f => ({ ...f }));
      },
    });
  }
  async function start() {
    try {
      const data = await request<Paid[]>("/api/einvoice/orders");
      setOrderId(undefined);
      setBuyer(defaultWalkinBuyer);
      setOrders(data.filter(row => row.invoice_status === "NOT_REQUESTED"));
    } catch (err) { api.error(errorText(err)); }
  }
  async function create() {
    if (!orderId) return;
    const errText = buyerError(buyer);
    if (errText) { api.warning(errText); return; }
    setSaving(true);
    try {
      await request(`/api/einvoice/orders/${orderId}/request`, {
        method: "POST",
        body: JSON.stringify(buyer),
      });
      api.success("Đã lưu yêu cầu HĐĐT. Chưa phát hành.");
      setOrders(undefined);
      setDatePreset("all");
      setFilters({ page: 1, q: "", status: "", day_from: "", day_to: "" });
    } catch (err) { api.error(errorText(err)); }
    finally { setSaving(false); }
  }
  function applyDatePreset(preset: DatePreset) {
    setDatePreset(preset);
    if (preset === "all") {
      setFilters(f => ({ ...f, day_from: "", day_to: "", page: 1 }));
    } else if (preset === "today") {
      const today = vnDate(0);
      setFilters(f => ({ ...f, day_from: today, day_to: today, page: 1 }));
    } else if (preset === "yesterday") {
      const y = vnDate(-1);
      setFilters(f => ({ ...f, day_from: y, day_to: y, page: 1 }));
    } else if (preset === "last7") {
      setFilters(f => ({ ...f, day_from: vnDate(-6), day_to: vnDate(0), page: 1 }));
    } else if (preset === "last30") {
      setFilters(f => ({ ...f, day_from: vnDate(-29), day_to: vnDate(0), page: 1 }));
    } else if (preset === "this_month") {
      setFilters(f => ({ ...f, day_from: vnMonthStart(), day_to: vnDate(0), page: 1 }));
    } else if (preset === "last_month") {
      const prev = vnPrevMonthRange();
      setFilters(f => ({ ...f, day_from: prev.from, day_to: prev.to, page: 1 }));
    } else {
      const today = vnDate(0);
      setFilters(f => ({
        ...f,
        day_from: f.day_from || today,
        day_to: f.day_to || today,
        page: 1,
      }));
    }
  }

  function openMatBao(salesOrderId: number) {
    setPreview(undefined);
    setEditingBuyer(false);
    setMatBaoOrderId(salesOrderId);
  }

  const directReady = Boolean(matbaoConfig?.ready);
  const isLiveProd = matbaoConfig?.mode === "PRODUCTION";
  const legacyDemoActive = !matbaoConfig || matbaoConfig.legacy_2c26mtt_active === true;

  function promptConfigureMatBao() {
    modal.confirm({
      title: matbaoConfig?.read_error
        ? "File einvoice.env đang lỗi mã hóa"
        : "Chưa cấu hình API Mắt Bão (einvoice.env)",
      content: (
        <Space direction="vertical" size={8}>
          {matbaoConfig?.read_error ? (
            <div>{matbaoConfig.read_error}</div>
          ) : (
            <>
              <div>
                Để phát hành hóa đơn thử DEMO mới (với ký hiệu của năm hiện tại, VD: <strong>C27MTT</strong>),
                hãy vào <strong>Cài đặt → Kết nối HĐĐT</strong> và cấu hình chế độ <strong>DEMO</strong> trong{" "}
                <code>einvoice.env</code>.
              </div>
              <div>
                Cửa sổ 2C26MTT cũ chỉ dùng để tra cứu và tải các lượt thử năm 2026.
              </div>
            </>
          )}
        </Space>
      ),
      okText: "Mở Cài đặt → Kết nối HĐĐT",
      cancelText: "Đóng",
      onOk() {
        setPreview(undefined);
        setEditingBuyer(false);
        onOpenEinvoiceSettings?.();
      },
    });
  }

  async function refreshPreviewIfOpen(invoiceId: number, salesOrderId: number) {
    if (!preview || preview.invoice.id !== invoiceId) return;
    const updated = await request<Preview>(
      `/api/einvoice/orders/${salesOrderId}/preview?invoice_id=${invoiceId}`
    );
    setPreview(updated);
  }

  async function reloadMatbaoConfig(): Promise<MatBaoEnvStatus | null> {
    const cfg = await request<unknown>("/api/einvoice/matbao-config").catch(() => null);
    const next = isMatBaoEnvStatus(cfg) ? cfg : null;
    setMatbaoConfig(next);
    return next;
  }

  function confirmDirectIssue(
    invoiceId: number,
    orderCode: string,
    salesOrderId: number,
    buyerName: string,
    amount: number,
    sellerNameOverride?: string,
    replacingDemo = false,
  ) {
    if (!matbaoConfig) return;
    const confirmedCfg = matbaoConfig;
    const prod = confirmedCfg.mode === "PRODUCTION";
    const label = prod ? "Phát hành hóa đơn chính thức" : "Phát hành hóa đơn DEMO";
    const sellerName = confirmedCfg.seller_name || sellerNameOverride || "Chưa khai báo";
    const sellerTaxCode = confirmedCfg.tax_code || "—";
    modal.confirm({
      title: `${label} · ${orderCode}`,
      content: (
        <Space direction="vertical" size={6}>
          <div>
            Người bán: <strong>{sellerName}</strong> · MST: <strong>{sellerTaxCode}</strong>
          </div>
          <div>
            Chế độ: <strong>{prod ? "Chính thức (PRODUCTION)" : "Thử nghiệm (DEMO)"}</strong>
            {" · "}Mẫu / Ký hiệu: <strong>{confirmedCfg.template_code} / {confirmedCfg.invoice_series}</strong>
          </div>
          <div>Người mua: <strong>{buyerName || DEFAULT_WALKIN_LABEL}</strong></div>
          <div>Tổng tiền: <strong>{money(amount)}</strong></div>
          {replacingDemo && prod && (
            <Alert
              type="info"
              showIcon
              message="Đơn này mới phát hành DEMO. Phát hành chính thức sẽ tạo mã tham chiếu mới và giữ kết quả DEMO trong nhật ký."
            />
          )}
          {confirmedCfg.warning && <Alert type="error" showIcon message={confirmedCfg.warning} />}
          {prod && (
            <Alert
              type="warning"
              showIcon
              message="Hóa đơn chính thức có giá trị pháp lý và sẽ gửi lên Cơ quan Thuế. Không thể xóa sau khi cấp mã."
            />
          )}
        </Space>
      ),
      okText: prod ? "Xác nhận phát hành" : "Xác nhận phát hành DEMO",
      cancelText: "Quay lại",
      async onOk() {
        setActionInvoiceId(invoiceId);
        setReconfirmNotice("");
        try {
          const res = await request<DirectIssueResult>(`/api/einvoice/records/${invoiceId}/issue`, {
            method: "POST",
            body: JSON.stringify({
              mode: confirmedCfg.mode,
              template_code: confirmedCfg.template_code,
              invoice_series: confirmedCfg.invoice_series,
              total_amount: amount,
            }),
            timeoutMs: 80000,
          });
          if (res.status === "ISSUED") {
            api.success(`Đã phát hành ${res.invoice_series}-${res.invoice_number} (Mã CQT: ${res.tax_authority_code}).`);
          } else {
            api.info("Đã gửi sang Mắt Bão. Bấm Tra trạng thái để cập nhật mã CQT.");
          }
          await refreshPreviewIfOpen(invoiceId, salesOrderId);
          setFilters(f => ({ ...f }));
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) {
            const fresh = await reloadMatbaoConfig();
            await refreshPreviewIfOpen(invoiceId, salesOrderId).catch(() => undefined);
            setFilters(f => ({ ...f }));
            if (isConfirmConflict(err) || configChanged(confirmedCfg, fresh)) {
              const msg = `${errorText(err)} Đã tải lại cấu hình mới — vui lòng kiểm tra và xác nhận lại.`;
              setReconfirmNotice(msg);
              api.warning(msg);
            } else {
              api.error(errorText(err));
            }
          } else {
            api.error(errorText(err));
            setFilters(f => ({ ...f }));
          }
        } finally {
          setActionInvoiceId(null);
        }
      },
    });
  }

  async function refreshDirectRecord(invoiceId: number, salesOrderId: number) {
    setActionInvoiceId(invoiceId);
    try {
      const res = await request<DirectIssueResult>(`/api/einvoice/records/${invoiceId}/refresh`, {
        method: "POST",
        timeoutMs: 80000,
      });
      if (res.status === "ISSUED") {
        api.success(`Đã cấp mã CQT cho số ${res.invoice_series}-${res.invoice_number}.`);
      } else {
        api.info(`Đã cập nhật trạng thái (số: ${res.invoice_number || "chưa cấp"}, mã trạng thái CQT: ${res.tax_status ?? "—"}).`);
      }
      await refreshPreviewIfOpen(invoiceId, salesOrderId);
      setFilters(f => ({ ...f }));
    } catch (err) {
      api.error(errorText(err));
    } finally {
      setActionInvoiceId(null);
    }
  }

  async function downloadDirectFile(
    invoiceId: number,
    kind: "pdf" | "xml",
    series?: string | null,
    num?: string | null,
  ) {
    try {
      const res = await apiFetch(`/api/einvoice/records/${invoiceId}/files/${kind}`, {
        headers: clientHeaders,
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        const detail = typeof payload?.detail === "string" ? payload.detail : "";
        throw new Error(detail || `Không tải được file ${kind.toUpperCase()} hóa đơn.`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `OC11-${series || "HD"}-${num || invoiceId}.${kind}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (err) {
      api.error(errorText(err));
    }
  }

  async function runDirectBatchIssue() {
    if (!directBatch || directBatchBusy || !matbaoConfig) return;
    const confirmedCfg = matbaoConfig;
    setDirectBatchBusy(true);
    setBatchNotice("");
    const next = [...directBatch];
    let stoppedForReconfirm = false;
    for (let i = 0; i < next.length; i++) {
      if (next[i].status !== "pending") continue;
      next[i] = { ...next[i], status: "issuing", note: "Đang gửi..." };
      setDirectBatch([...next]);
      try {
        const res = await request<DirectIssueResult>(`/api/einvoice/records/${next[i].invoiceId}/issue`, {
          method: "POST",
          body: JSON.stringify({
            mode: confirmedCfg.mode,
            template_code: confirmedCfg.template_code,
            invoice_series: confirmedCfg.invoice_series,
            total_amount: next[i].totalAmount,
          }),
          timeoutMs: 80000,
        });
        next[i] = {
          ...next[i],
          status: res.status === "ISSUED" ? "issued" : "sent",
          number: res.invoice_number,
          taxCode: res.tax_authority_code,
          note: res.status === "ISSUED" ? "Đã cấp mã CQT" : "Đã gửi, chờ CQT",
        };
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          const fresh = await reloadMatbaoConfig();
          if (isConfirmConflict(err) || configChanged(confirmedCfg, fresh)) {
            next[i] = { ...next[i], status: "pending", note: "Chưa gửi — cần xác nhận lại" };
            setBatchNotice(
              `${errorText(err)} Đã dừng các hồ sơ còn lại và tải lại cấu hình mới. Vui lòng kiểm tra và xác nhận lại.`
            );
            const query = new URLSearchParams({ ...filters, page: String(filters.page) });
            const latest = await request<Result>("/api/einvoice/records?" + query).catch(() => null);
            if (latest) {
              setResult(latest);
              const byId = new Map(latest.rows.map(r => [r.id, r]));
              for (let j = i; j < next.length; j++) {
                const updatedRow = byId.get(next[j].invoiceId);
                if (updatedRow && next[j].status === "pending") {
                  next[j] = { ...next[j], totalAmount: updatedRow.total_amount };
                }
              }
            }
            setDirectBatch([...next]);
            stoppedForReconfirm = true;
            break;
          }
        }
        next[i] = { ...next[i], status: "error", note: errorText(err) };
      }
      setDirectBatch([...next]);
    }
    setDirectBatchBusy(false);
    if (!stoppedForReconfirm) {
      setFilters(f => ({ ...f }));
    }
  }

  async function runDirectBatchRefresh() {
    if (!directBatch || directBatchBusy) return;
    setDirectBatchBusy(true);
    const next = [...directBatch];
    for (let i = 0; i < next.length; i++) {
      if (next[i].status !== "sent") continue;
      try {
        const res = await request<DirectIssueResult>(`/api/einvoice/records/${next[i].invoiceId}/refresh`, {
          method: "POST",
          timeoutMs: 80000,
        });
        next[i] = {
          ...next[i],
          status: res.status === "ISSUED" ? "issued" : "sent",
          number: res.invoice_number,
          taxCode: res.tax_authority_code,
          note: res.status === "ISSUED" ? "Đã cấp mã CQT" : "Chưa có mã CQT",
        };
      } catch (err) {
        next[i] = { ...next[i], note: errorText(err) };
      }
      setDirectBatch([...next]);
    }
    setDirectBatchBusy(false);
    setFilters(f => ({ ...f }));
  }

  const isReplaceableDemoRow = (r: RecordRow) =>
    directReady && isLiveProd && r.environment === "DEMO" && (r.status === "DRAFT" || r.status === "ISSUED");
  const canDemoIssue = (r: RecordRow) =>
    r.sale_status === "PAID" && r.settlement_status === "PAID" &&
    ((r.status === "DRAFT" && !r.lookup_code) || isReplaceableDemoRow(r));
  const isReplaceableDemoPreview = Boolean(
    preview && directReady && isLiveProd && preview.invoice.environment === "DEMO" &&
    (preview.invoice.status === "DRAFT" || preview.invoice.status === "ISSUED")
  );
  const previewCanDemoIssue = Boolean(
    preview &&
    preview.current_sale_status === "PAID" &&
    preview.current_settlement_status === "PAID" &&
    ((preview.invoice.status === "DRAFT" && !preview.invoice.lookup_code) || isReplaceableDemoPreview)
  );

  const draftCount = result.rows.filter(r => r.status === "DRAFT").length;
  const issuedCount = result.rows.filter(r => r.status === "ISSUED").length;
  const selectedRows = result.rows.filter(r => selectedRowKeys.includes(r.id) && canDemoIssue(r));
  const selectedTotal = selectedRows.reduce((sum, r) => sum + r.total_amount, 0);

  const renderModalTitle = (data: Preview) => {
    const methodKey = data.current_payment_method ?? data.payment_method;
    return (
      <div className="einv-modal-header">
        <div className="einv-modal-title-left">
          <span className="einv-modal-id">HĐ-{data.invoice.id}</span>
          <Tag color="blue">{data.order_code}</Tag>
          <Tag color={statusTag(data.invoice.status, data.invoice.lookup_code, data.invoice.tax_status).color}>
            {statusTag(data.invoice.status, data.invoice.lookup_code, data.invoice.tax_status).label}
          </Tag>
          {data.invoice.environment === "DEMO" && <Tag color="cyan">DEMO</Tag>}
        </div>
        <div className="einv-modal-title-right">
          {paymentLabels[methodKey] && <Tag>{paymentLabels[methodKey]}</Tag>}
          <span className="einv-modal-total">{money(data.total_amount)}</span>
        </div>
      </div>
    );
  };

  const goodsTotal = preview
    ? preview.items.reduce((sum, item) => sum + item.line_total + item.surcharge_total, 0)
    : 0;
  const discountAmount = preview?.discount_amount ?? 0;
  const receivedDiff =
    preview && preview.actual_received_amount != null
      ? preview.actual_received_amount - preview.total_amount
      : 0;

  return (
    <Card className="einv-card">
      {holder}{modalContext}
      <div className="einv-page">
        <header className="einv-header">
          <div className="einv-title-block">
            <div className="einv-title-row">
              <h2>Hóa đơn điện tử</h2>
              <Tag color={enabled ? "green" : undefined}>
                {enabled ? "Đang nhận từ POS" : "Tạm dừng nhận mới"}
              </Tag>
              {directReady && matbaoConfig && (
                <Tag color={isLiveProd ? "green" : "blue"}>
                  {`Mắt Bão · ${isLiveProd ? "Chính thức" : "DEMO"} (${matbaoConfig.template_code}/${matbaoConfig.invoice_series})`}
                </Tag>
              )}
            </div>
            <p className="einv-subtitle">
              {enabled
                ? `Đơn tick xuất HĐĐT từ POS tự vào hàng đợi (mặc định ${DEFAULT_WALKIN_LABEL}). Mở Xử lý để cập nhật người mua và phát hành.`
                : "Đang tắt nhận yêu cầu mới. Bạn vẫn có thể tra cứu lịch sử hóa đơn."}
            </p>
          </div>
          <div className="einv-header-actions">
            <Button aria-label="Tải lại" icon={<ReloadOutlined aria-hidden="true" />} onClick={() => setFilters({ ...filters })}>Tải lại</Button>
            {legacyDemoActive ? (
              !directReady && <Button onClick={() => setMatBaoOrderId("open")}>Thử Mắt Bão từ đơn bán</Button>
            ) : (
              <Button onClick={() => setMatBaoOrderId("open")}>Tra cứu lượt thử cũ (2C26MTT)</Button>
            )}
            {!error && <Button onClick={() => setExternal({})}>Nhập hóa đơn MISA</Button>}
            {enabled && !error && (
              <Button type="primary" onClick={start}>Thêm từ đơn đã bán</Button>
            )}
          </div>
        </header>

        {error && <Alert type="error" showIcon message={error} />}
        {matbaoConfig?.read_error && (
          <Alert
            type="error"
            showIcon
            message="File einvoice.env bị lỗi mã hóa / không đọc được"
            description={matbaoConfig.read_error}
            action={onOpenEinvoiceSettings && (
              <Button size="small" onClick={onOpenEinvoiceSettings}>Mở Cài đặt → Kết nối HĐĐT</Button>
            )}
          />
        )}
        {!matbaoConfig?.read_error && directReady && matbaoConfig?.warning && (
          <Alert type="error" showIcon message={matbaoConfig.warning} />
        )}
        {!matbaoConfig?.read_error && matbaoConfig && !directReady && !legacyDemoActive && (
          <Alert
            type="info"
            showIcon
            message="Chưa cấu hình API Mắt Bão (einvoice.env)"
            description="Để phát hành hóa đơn DEMO hoặc Chính thức trong năm hiện tại, hãy vào Cài đặt → Kết nối HĐĐT để thiết lập einvoice.env."
            action={onOpenEinvoiceSettings && (
              <Button size="small" type="primary" onClick={onOpenEinvoiceSettings}>Cấu hình Mắt Bão</Button>
            )}
          />
        )}
        {reconfirmNotice && (
          <Alert
            type="warning"
            showIcon
            closable
            onClose={() => setReconfirmNotice("")}
            message={reconfirmNotice}
          />
        )}

        <div className="einv-stats">
          <div className="einv-stat-card is-total">
            <span className="einv-stat-label">Tổng hồ sơ</span>
            <span className="einv-stat-value">{result.total}</span>
          </div>
          <div className="einv-stat-card is-draft">
            <span className="einv-stat-label">Chờ phát hành</span>
            <span className="einv-stat-value">{draftCount}</span>
          </div>
          <div className="einv-stat-card is-issued">
            <span className="einv-stat-label">Đã phát hành</span>
            <span className="einv-stat-value">{issuedCount}</span>
          </div>
        </div>

        <div className="einv-filters">
          <Input.Search
            key={filters.q}
            defaultValue={filters.q}
            allowClear
            placeholder="Mã đơn, khách, MST, số HĐ"
            style={{ width: 250 }}
            maxLength={120}
            onSearch={q => setFilters({ ...filters, page: 1, q })}
          />
          <Select
            style={{ width: 170 }}
            value={filters.status}
            options={[{ value: "", label: "Tất cả trạng thái" }, ...Object.entries(labels).map(([value, label]) => ({ value, label }))]}
            onChange={status => setFilters({ ...filters, page: 1, status })}
          />
          <Select<DatePreset>
            aria-label="Khung thời gian"
            style={{ width: 185 }}
            value={datePreset}
            options={datePresetOptions}
            onChange={applyDatePreset}
          />
          {datePreset === "custom" && (
            <div className="einv-date-range">
              <span>Từ</span>
              <Input
                type="date"
                aria-label="Từ ngày"
                style={{ width: 136 }}
                value={filters.day_from}
                onChange={e => setFilters({ ...filters, day_from: e.target.value, page: 1 })}
              />
              <span>–</span>
              <Input
                type="date"
                aria-label="Đến ngày"
                style={{ width: 136 }}
                value={filters.day_to}
                onChange={e => setFilters({ ...filters, day_to: e.target.value, page: 1 })}
              />
            </div>
          )}
          {datePreset !== "all" && datePreset !== "custom" && filters.day_from && (
            <span className="einv-range-hint">
              {filters.day_from === filters.day_to
                ? shortDate(filters.day_from)
                : `${shortDate(filters.day_from)} – ${shortDate(filters.day_to)}`}
            </span>
          )}
        </div>

        {selectedRows.length > 0 && (
          <div className="einv-batch-bar">
            <span>
              Đã chọn <b>{selectedRows.length}</b> hóa đơn · Tổng <b>{money(selectedTotal)}</b>
            </span>
            <div className="einv-batch-actions">
              <Button size="small" onClick={() => setSelectedRowKeys([])}>Bỏ chọn</Button>
              <Button
                size="small"
                type="primary"
                onClick={() => {
                  if (directReady) {
                    setBatchNotice("");
                    setDirectBatch(
                      selectedRows.map(r => ({
                        invoiceId: r.id,
                        orderCode: r.order_code,
                        buyer: r.buyer || DEFAULT_WALKIN_LABEL,
                        totalAmount: r.total_amount,
                        status: "pending",
                      }))
                    );
                  } else if (!legacyDemoActive) {
                    promptConfigureMatBao();
                  } else {
                    setMatBaoBatchIds(selectedRows.map(r => r.sales_order_id));
                  }
                }}
              >
                {directReady && isLiveProd
                  ? `Phát hành (${selectedRows.length} hóa đơn)`
                  : `Phát hành DEMO (${selectedRows.length} hóa đơn)`}
              </Button>
            </div>
          </div>
        )}

        <div className="einv-table-card">
          <Table<RecordRow>
            className="einv-table"
            rowKey="id"
            loading={loading}
            dataSource={result.rows}
            size="middle"
            scroll={{ x: 880 }}
            rowSelection={{
              columnWidth: 34,
              selectedRowKeys,
              onChange: (keys) => setSelectedRowKeys(keys as number[]),
              getCheckboxProps: (r) => ({ disabled: !canDemoIssue(r) }),
            }}
            locale={{ emptyText: "Chưa có hồ sơ HĐĐT" }}
            pagination={{
              current: filters.page,
              total: result.total,
              pageSize: 25,
              showSizeChanger: false,
              onChange: page => setFilters({ ...filters, page }),
            }}
            columns={[
              {
                title: "Hồ sơ",
                width: 52,
                className: "einv-col-nowrap",
                render: (_, r) => <Button type="link" size="small" style={{ padding: 0 }} onClick={() => show(r)}>HĐ-{r.id}</Button>,
              },
              {
                title: "Đơn bán",
                width: 76,
                className: "einv-col-nowrap",
                render: (_, r) => <Button type="link" size="small" style={{ padding: 0 }} onClick={() => onOpenOrder(r.sales_order_id)}>{r.order_code}</Button>,
              },
              {
                title: "Ngày tạo",
                width: 80,
                className: "einv-col-nowrap",
                render: (_, r) => {
                  const { date, time } = formatCreatedParts(r.created_at);
                  return (
                    <>
                      <div>{date}</div>
                      <div className="einv-date-time">{time}</div>
                    </>
                  );
                },
              },
              {
                title: "Người mua",
                className: "einv-col-buyer",
                render: (_, r) => r.tax_code
                  ? <>{r.buyer || DEFAULT_WALKIN_LABEL}<div className="einv-buyer-tax">{r.tax_code}</div></>
                  : (r.buyer || DEFAULT_WALKIN_LABEL),
              },
              {
                title: "Tổng tiền",
                align: "right",
                width: 90,
                className: "einv-col-nowrap",
                render: (_, r) => <span className="einv-money">{money(r.total_amount)}</span>,
              },
              {
                title: "Trạng thái",
                width: 152,
                render: (_, r) => (
                  <Space size={[4, 4]} wrap>
                    <Tag color={statusTag(r.status, r.lookup_code, r.tax_status).color} style={{ marginInlineEnd: 0 }}>
                      {statusTag(r.status, r.lookup_code, r.tax_status).label}
                    </Tag>
                    {r.status === "ISSUED" && r.environment === "DEMO" && <Tag color="cyan" style={{ marginInlineEnd: 0 }}>DEMO</Tag>}
                    {r.status === "ISSUED" && r.provider === "MISA" && <Tag style={{ marginInlineEnd: 0 }}>MISA</Tag>}
                    {r.settlement_status === "DEBT" && <Tag color="gold" style={{ marginInlineEnd: 0 }}>Chưa thu nợ</Tag>}
                    {!!r.needs_review && <Tag color="red" style={{ marginInlineEnd: 0 }}>Cần kiểm tra</Tag>}
                    {!(r.status === "ISSUED" && r.environment === "DEMO") && (r.demo_number
                      ? <Tag color="blue" style={{ marginInlineEnd: 0 }}>{`DEMO · Số ${r.demo_number}${r.demo_tax_status === 4 ? " · Đã cấp mã" : ""}`}</Tag>
                      : r.demo_phase && <Tag color="blue" style={{ marginInlineEnd: 0 }}>{`DEMO · ${demoPhases[r.demo_phase]}`}</Tag>)}
                  </Space>
                ),
              },
              {
                title: "Số HĐ",
                width: 80,
                className: "einv-col-nowrap",
                render: (_, r) => {
                  const formatted = [r.invoice_series, r.invoice_number].filter(Boolean).join("-");
                  return formatted ? <span className="einv-mono">{formatted}</span> : "—";
                },
              },
              {
                title: "Thao tác",
                width: 154,
                className: "einv-col-actions einv-col-nowrap",
                render: (_, r) => (
                  <Space size={4}>
                    <Button size="small" onClick={() => show(r)}>Xử lý</Button>
                    {directReady && r.status === "DRAFT" && r.lookup_code && !isReplaceableDemoRow(r) ? (
                      <Button
                        key="refresh"
                        size="small"
                        aria-label="Tra trạng thái"
                        loading={actionInvoiceId === r.id}
                        onClick={() => void refreshDirectRecord(r.id, r.sales_order_id)}
                      >
                        Tra trạng thái
                      </Button>
                    ) : canDemoIssue(r) ? (
                      <Button
                        key="issue"
                        size="small"
                        type="primary"
                        ghost={!isLiveProd}
                        aria-label={directReady && isLiveProd ? "Phát hành" : "Phát hành DEMO"}
                        loading={actionInvoiceId === r.id}
                        onClick={() => {
                          if (directReady) {
                            confirmDirectIssue(
                              r.id,
                              r.order_code,
                              r.sales_order_id,
                              r.buyer,
                              r.total_amount,
                              undefined,
                              r.environment === "DEMO",
                            );
                          } else if (!legacyDemoActive) {
                            promptConfigureMatBao();
                          } else {
                            openMatBao(r.sales_order_id);
                          }
                        }}
                      >
                        {directReady && isLiveProd ? "Phát hành" : "Phát hành DEMO"}
                      </Button>
                    ) : null}
                  </Space>
                ),
              },
            ]}
          />
        </div>
      </div>

      {matBaoOrderId !== undefined && (
        <MatBaoTest
          fromOrders
          initialOrderId={typeof matBaoOrderId === "number" ? matBaoOrderId : undefined}
          onOpenSettings={onOpenEinvoiceSettings}
          onClose={() => { setMatBaoOrderId(undefined); setFilters(f => ({ ...f })); }}
        />
      )}

      {matBaoBatchIds && matBaoBatchIds.length > 0 && (
        <MatBaoTest
          fromOrders
          batchOrderIds={matBaoBatchIds}
          onOpenSettings={onOpenEinvoiceSettings}
          onClose={() => {
            setMatBaoBatchIds(undefined);
            setSelectedRowKeys([]);
            setFilters(f => ({ ...f }));
          }}
        />
      )}

      <Modal
        open={!!directBatch}
        title={isLiveProd ? "Phát hành hàng loạt hóa đơn chính thức" : "Phát hành hàng loạt DEMO"}
        width={680}
        onCancel={() => {
          if (!directBatchBusy) {
            setDirectBatch(null);
            setBatchNotice("");
            setSelectedRowKeys([]);
          }
        }}
        footer={directBatch && (
          <Space>
            <Button disabled={directBatchBusy} onClick={() => { setDirectBatch(null); setBatchNotice(""); setSelectedRowKeys([]); }}>
              Đóng
            </Button>
            {directBatch.some(r => r.status === "sent") && (
              <Button loading={directBatchBusy} onClick={() => void runDirectBatchRefresh()}>
                Tra trạng thái tất cả
              </Button>
            )}
            {directBatch.some(r => r.status === "pending") && (
              <Button
                type="primary"
                danger={isLiveProd}
                disabled={!matbaoConfig?.ready}
                loading={directBatchBusy}
                onClick={() => void runDirectBatchIssue()}
              >
                {batchNotice
                  ? `Xác nhận lại và phát hành (${directBatch.filter(r => r.status === "pending").length} đơn)`
                  : `Xác nhận phát hành (${directBatch.filter(r => r.status === "pending").length} đơn)`}
              </Button>
            )}
          </Space>
        )}
      >
        {directBatch && matbaoConfig && (
          <Space direction="vertical" size="middle" style={{ width: "100%" }}>
            <div>
              Người bán: <strong>{matbaoConfig.seller_name || "Chưa khai báo"}</strong>
              {" · "}MST: <strong>{matbaoConfig.tax_code || "—"}</strong>
              {" · "}Chế độ: <strong>{isLiveProd ? "Chính thức (PRODUCTION)" : "Thử nghiệm (DEMO)"}</strong>
              {" · "}Mẫu / Ký hiệu: <strong>{matbaoConfig.template_code} / {matbaoConfig.invoice_series}</strong>
            </div>
            {batchNotice && <Alert type="warning" showIcon message={batchNotice} />}
            {matbaoConfig.warning && <Alert type="error" showIcon message={matbaoConfig.warning} />}
            {isLiveProd && (
              <Alert
                type="warning"
                showIcon
                message={`Phát hành thật qua Mắt Bão (${matbaoConfig.template_code}/${matbaoConfig.invoice_series}). Hóa đơn đã cấp mã CQT không thể xóa.`}
              />
            )}
            <Table<DirectBatchRow>
              size="small"
              rowKey="invoiceId"
              pagination={false}
              dataSource={directBatch}
              columns={[
                { title: "Đơn bán", dataIndex: "orderCode", width: 100 },
                { title: "Người mua", dataIndex: "buyer" },
                { title: "Tổng tiền", dataIndex: "totalAmount", align: "right", width: 120, render: (v: number) => money(v) },
                {
                  title: "Kết quả",
                  width: 190,
                  render: (_, row) => {
                    const color =
                      row.status === "issued" ? "green"
                        : row.status === "sent" ? "blue"
                        : row.status === "error" ? "red"
                        : row.status === "issuing" ? "processing"
                        : undefined;
                    const label =
                      row.status === "issued" ? `Số ${row.number} · Đã cấp mã`
                        : row.status === "sent" ? `Số ${row.number || "—"} · Chờ CQT`
                        : row.status === "error" ? "Lỗi"
                        : row.status === "issuing" ? "Đang gửi"
                        : "Chờ phát hành";
                    return (
                      <div>
                        <Tag color={color} style={{ marginInlineEnd: 0 }}>{label}</Tag>
                        {row.note && (row.status === "error" || row.status === "pending") && (
                          <div style={{ fontSize: 12, color: row.status === "error" ? "#cf1322" : "#d46b08" }}>{row.note}</div>
                        )}
                      </div>
                    );
                  },
                },
              ]}
            />
          </Space>
        )}
      </Modal>

      <Modal
        open={!!orders}
        title="Thêm từ đơn đã bán"
        okText="Lưu yêu cầu"
        cancelText="Đóng"
        okButtonProps={{ disabled: !orderId }}
        confirmLoading={saving}
        onOk={create}
        onCancel={() => !saving && setOrders(undefined)}
      >
        <Select
          showSearch
          optionFilterProp="label"
          style={{ width: "100%", marginBottom: 14 }}
          placeholder="Chọn trong 500 đơn đã chốt gần nhất"
          value={orderId}
          disabled={saving}
          options={orders?.map(row => ({
            value: row.sales_order_id,
            label: [row.order_code, row.customer_name, money(row.total_amount)].filter(Boolean).join(" · "),
          }))}
          onChange={id => {
            setOrderId(id);
            setBuyer(buyerFromPaidOrder(orders?.find(r => r.sales_order_id === id)));
          }}
        />
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message={
            orders?.find(r => r.sales_order_id === orderId)?.customer_name
              ? `Đã điền sẵn khách hàng của đơn (${orders.find(r => r.sales_order_id === orderId)?.customer_name}). Hồ sơ sẽ lưu đúng người mua trong biểu mẫu — bấm "${DEFAULT_WALKIN_LABEL}" nếu muốn xuất cho khách lẻ.`
              : `Hồ sơ sẽ lưu đúng người mua trong biểu mẫu (mặc định là ${DEFAULT_WALKIN_LABEL}). Nhập MST và bấm Tra cứu MST để tự điền thông tin doanh nghiệp.`
          }
        />
        <InvoiceBuyer value={buyer} onChange={setBuyer} disabled={saving} />
      </Modal>

      {external && (
        <ExternalInvoiceModal
          target={external}
          onClose={() => setExternal(undefined)}
          onSaved={(text, invoiceId, salesOrderId) => {
            setExternal(undefined);
            api.success(text);
            void refreshPreviewIfOpen(invoiceId, salesOrderId).catch(() => undefined);
            setFilters(f => ({ ...f }));
          }}
        />
      )}

      <Modal
        className="einv-detail-modal"
        width={920}
        open={!!preview}
        title={preview ? renderModalTitle(preview) : null}
        onCancel={() => { if (!saving) { setPreview(undefined); setEditingBuyer(false); } }}
        footer={preview ? (
          <div className="einv-modal-footer">
            <Button onClick={() => onOpenOrder(preview.sales_order_id)} disabled={saving}>
              Mở đơn bán gốc
            </Button>
            <div className="einv-modal-footer-right">
              <Button disabled={saving} onClick={() => { setPreview(undefined); setEditingBuyer(false); }}>
                Đóng
              </Button>
              {((preview.invoice.status === "DRAFT" && !preview.invoice.lookup_code) ||
                (preview.invoice.environment === "DEMO" && ["DRAFT", "ISSUED"].includes(preview.invoice.status))) && (
                <Button
                  disabled={saving || preview.current_sale_status !== "PAID"}
                  onClick={() => setExternal({ orderId: preview.sales_order_id, orderCode: preview.order_code })}
                >
                  Đã xuất bên MISA
                </Button>
              )}
              {preview.invoice.status === "ISSUED" && preview.invoice.provider === "MISA" && !preview.invoice.lookup_code && (
                <Button disabled={saving} onClick={confirmUndoExternal}>Bỏ ghi nhận MISA</Button>
              )}
              {directReady && preview.invoice.invoice_number && preview.invoice.lookup_code &&
                (!preview.invoice.environment || preview.invoice.environment === matbaoConfig?.mode) && (
                <>
                  <Button
                    disabled={saving}
                    onClick={() => void downloadDirectFile(preview.invoice.id, "pdf", preview.invoice.invoice_series, preview.invoice.invoice_number)}
                  >
                    Tải PDF
                  </Button>
                  <Button
                    disabled={saving}
                    onClick={() => void downloadDirectFile(preview.invoice.id, "xml", preview.invoice.invoice_series, preview.invoice.invoice_number)}
                  >
                    Tải XML
                  </Button>
                </>
              )}
              {preview.invoice.status === "DRAFT" && directReady && preview.invoice.lookup_code && !isReplaceableDemoPreview ? (
                <Button
                  key="modal-refresh"
                  type="primary"
                  aria-label="Tra trạng thái CQT"
                  loading={actionInvoiceId === preview.invoice.id}
                  disabled={saving}
                  onClick={() => void refreshDirectRecord(preview.invoice.id, preview.sales_order_id)}
                >
                  Tra trạng thái CQT
                </Button>
              ) : (preview.invoice.status === "DRAFT" || isReplaceableDemoPreview) ? (
                <Button
                  key="modal-issue"
                  type="primary"
                  aria-label={directReady && isLiveProd ? "Phát hành Mắt Bão" : "Phát hành Mắt Bão DEMO"}
                  loading={actionInvoiceId === preview.invoice.id}
                  disabled={saving || !previewCanDemoIssue}
                  onClick={() => {
                    if (directReady) {
                      confirmDirectIssue(
                        preview.invoice.id,
                        preview.order_code,
                        preview.sales_order_id,
                        preview.customer.name || DEFAULT_WALKIN_LABEL,
                        preview.total_amount,
                        preview.seller?.name,
                        preview.invoice.environment === "DEMO",
                      );
                    } else if (!legacyDemoActive) {
                      promptConfigureMatBao();
                    } else {
                      openMatBao(preview.sales_order_id);
                    }
                  }}
                >
                  {directReady && isLiveProd ? "Phát hành Mắt Bão" : "Phát hành Mắt Bão DEMO"}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      >
        {preview && (() => {
          const methodKey = preview.current_payment_method ?? preview.payment_method;
          const invoiceNumberText = [
            preview.invoice.template_code && `Mẫu ${preview.invoice.template_code}`,
            preview.invoice.invoice_series,
            preview.invoice.invoice_number && `Số ${preview.invoice.invoice_number}`,
          ].filter(Boolean).join(" · ");
          const cqtCode = preview.invoice.tax_authority_code || preview.demo_run?.tax_code || null;
          const cqtIsDemo = !preview.invoice.tax_authority_code && Boolean(preview.demo_run?.tax_code);
          const buyerContacts = [
            preview.customer.contact_name,
            preview.customer.phone,
            preview.customer.email,
          ].filter(Boolean);
          const buyerHeadline = [
            preview.customer.name || DEFAULT_WALKIN_LABEL,
            preview.customer.tax_code && `MST: ${preview.customer.tax_code}`,
          ].filter(Boolean).join(" · ");
          const profileSummary = [
            preview.connection?.name,
            preview.connection?.provider,
            preview.connection?.template,
            preview.connection?.invoice_series,
          ].filter(Boolean).join(" · ");

          const accountMismatchMsg = (() => {
            if (!preview.invoice.lookup_code || !matbaoConfig) return null;
            const recEnv = (preview.invoice.environment || "").trim();
            const recMst = (preview.invoice.seller_tax_code || "").trim();
            const curEnv = matbaoConfig.mode;
            const curMst = (matbaoConfig.tax_code || "").trim();
            const envDiff = Boolean(recEnv && curEnv && recEnv !== curEnv);
            const mstDiff = Boolean(recMst && curMst && recMst !== curMst);
            if (envDiff && mstDiff) {
              return `Hồ sơ này đã gửi ở môi trường ${recEnv} bằng tài khoản MST ${recMst} (hiện tại đang cấu hình ${curEnv} · MST ${curMst}). Để tra cứu hoặc tải hóa đơn cũ, hãy đổi lại đúng môi trường và MST ${recMst} trong Cài đặt → Kết nối HĐĐT.`;
            }
            if (envDiff) {
              const mstNote = recMst ? ` (MST ${recMst})` : "";
              return `Hồ sơ này thuộc môi trường ${recEnv}${mstNote}, khác cấu hình hiện tại (${curEnv}). Đổi lại cấu hình tương ứng trong Cài đặt → Kết nối HĐĐT để tra cứu hoặc tải tệp.`;
            }
            if (mstDiff) {
              return `Hồ sơ này đã gửi bằng tài khoản MST ${recMst}, khác MST hiện tại (${curMst}). Đổi lại tài khoản MST ${recMst} trong Cài đặt → Kết nối HĐĐT để tra cứu, tải XML/PDF hoặc lập lại.`;
            }
            return null;
          })();

          return (
            <div className="einv-modal-body">
              {preview.warnings.map(w => <Alert key={w} type="warning" showIcon message={w} />)}
              {accountMismatchMsg && <Alert type="info" showIcon message={accountMismatchMsg} />}
              {((preview.invoice.status === "DRAFT" && !preview.invoice.lookup_code) || isReplaceableDemoPreview) && !!preview.invoice.needs_review && (
                <div><Button size="small" loading={saving} onClick={() => void resyncDraft()}>Cập nhật theo đơn</Button></div>
              )}
              {directReady && preview.invoice.status === "DRAFT" && preview.invoice.lookup_code &&
                (preview.invoice.tax_status === 6 || !preview.invoice.external_id) && (
                <div><Button size="small" danger disabled={saving} onClick={confirmReopen}>Lập lại hóa đơn</Button></div>
              )}

              {preview.demo_run && (
                <div className={`einv-demo-banner${preview.demo_run.tax_status === 4 ? " is-success" : ""}`}>
                  <div className="einv-demo-title">
                    {preview.demo_run.tax_status === 4 ? <CheckCircleOutlined /> : <SyncOutlined />}
                    <span>
                      Lượt Mắt Bão DEMO · {preview.demo_run.number ? `Số ${preview.demo_run.number}` : demoPhases[preview.demo_run.phase]}
                    </span>
                  </div>
                  <div className="einv-demo-meta">
                    <span className="einv-code-pill">{preview.demo_run.ref}</span>
                    {preview.demo_run.tax_code && (
                      <span className="einv-code-pill">Mã CQT DEMO: {preview.demo_run.tax_code}</span>
                    )}
                  </div>
                </div>
              )}

              <section className="einv-party-card einv-buyer-card">
                <div className="einv-party-header">
                  <span className="einv-party-label">Người mua hàng</span>
                  {((preview.invoice.status === "DRAFT" && !preview.invoice.lookup_code) || isReplaceableDemoPreview) && !editingBuyer && (
                    <Button
                      size="small"
                      aria-label="Sửa người mua"
                      icon={<EditOutlined aria-hidden="true" />}
                      onClick={() => { setEditBuyer(buyerFromSnapshot(preview.customer)); setEditingBuyer(true); }}
                    >
                      Sửa người mua
                    </Button>
                  )}
                </div>
                {editingBuyer && (preview.invoice.status === "DRAFT" || isReplaceableDemoPreview) ? (
                  <Space direction="vertical" size="small" style={{ width: "100%" }}>
                    <InvoiceBuyer value={editBuyer} onChange={setEditBuyer} disabled={saving} />
                    <Space>
                      <Button type="primary" size="small" loading={saving} onClick={() => void saveBuyer()}>
                        Lưu người mua
                      </Button>
                      <Button size="small" disabled={saving} onClick={() => setEditingBuyer(false)}>
                        Hủy
                      </Button>
                    </Space>
                  </Space>
                ) : (
                  <>
                    <div className="einv-party-name">{buyerHeadline}</div>
                    {preview.customer.address && (
                      <div className="einv-party-detail">{preview.customer.address}</div>
                    )}
                    {buyerContacts.length > 0 && (
                      <div className="einv-party-contact">
                        {buyerContacts.map((val, idx) => <span key={idx}>{val}</span>)}
                      </div>
                    )}
                    {profileSummary && (
                      <div className="einv-party-contact">Cấu hình khi lập: {profileSummary}</div>
                    )}
                  </>
                )}
              </section>

              <div className="einv-meta-strip">
                <div className="einv-meta-cell">
                  <span className="einv-meta-label">Thanh toán</span>
                  <span className="einv-meta-value">{paymentLabels[methodKey] || "—"}</span>
                </div>
                <div className="einv-meta-cell">
                  <span className="einv-meta-label">Số hóa đơn</span>
                  <span className={`einv-meta-value${invoiceNumberText ? " einv-mono" : " is-muted"}`}>
                    {invoiceNumberText || "Chưa cấp số"}
                  </span>
                </div>
                <div className="einv-meta-cell">
                  <span className="einv-meta-label">{cqtIsDemo ? "Mã CQT (DEMO)" : "Mã CQT"}</span>
                  <span className={`einv-meta-value${cqtCode ? " einv-mono" : " is-muted"}`}>
                    {cqtCode || "Chưa có"}
                  </span>
                </div>
                <div className="einv-meta-cell">
                  <span className="einv-meta-label">Ngày phát hành</span>
                  <span className={`einv-meta-value${preview.invoice.issued_at ? "" : " is-muted"}`}>
                    {preview.invoice.issued_at || "Chưa phát hành"}
                  </span>
                </div>
              </div>

              <div className="einv-items-wrap">
                <table className="einv-items-table">
                  <thead>
                    <tr>
                      <th className="is-center" style={{ width: 48 }}>STT</th>
                      <th>Tên hàng hóa, dịch vụ</th>
                      <th className="is-right" style={{ width: 92 }}>SL</th>
                      <th className="is-right" style={{ width: 118 }}>Đơn giá</th>
                      <th className="is-right" style={{ width: 128 }}>Thành tiền</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.items.map((item, idx) => (
                      <tr key={item.id}>
                        <td className="is-center">{idx + 1}</td>
                        <td>
                          <div>
                            <span className="einv-item-name">{item.item_name_snapshot}</span>
                            {item.option_name_snapshot && (
                              <span className="einv-item-option">· {item.option_name_snapshot}</span>
                            )}
                          </div>
                          {item.surcharges.map((s, i) => (
                            <div key={i} className="einv-item-extra">+ {s.name} ({money(s.amount)})</div>
                          ))}
                        </td>
                        <td className="is-right">{item.quantity} {item.unit_name_snapshot}</td>
                        <td className="is-right">{money(item.unit_price)}</td>
                        <td className="is-right"><strong>{money(item.line_total + item.surcharge_total)}</strong></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="einv-summary-wrap">
                <div className="einv-summary">
                  <div className="einv-summary-row">
                    <span>Tiền hàng</span>
                    <strong>{money(goodsTotal)}</strong>
                  </div>
                  {preview.order_surcharges.map((s, i) => (
                    <div key={i} className="einv-summary-row">
                      <span>Phụ thu · {s.name}</span>
                      <strong>+{money(s.amount)}</strong>
                    </div>
                  ))}
                  {discountAmount > 0 && (
                    <div className="einv-summary-row is-discount">
                      <span>Giảm giá{preview.discount_reason ? ` (${preview.discount_reason})` : ""}</span>
                      <strong>-{money(discountAmount)}</strong>
                    </div>
                  )}
                  <div className="einv-summary-total">
                    <span>Tổng thanh toán</span>
                    <strong>{money(preview.total_amount)}</strong>
                  </div>
                  {receivedDiff !== 0 && preview.actual_received_amount != null && (
                    <div className="einv-summary-note">
                      Thực thu tại POS: {money(preview.actual_received_amount)} (chênh lệch {receivedDiff > 0 ? "+" : ""}{money(receivedDiff)})
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })()}
      </Modal>
    </Card>
  );
}
