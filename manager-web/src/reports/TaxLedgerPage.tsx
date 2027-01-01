import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Button,
  DatePicker,
  Dropdown,
  Form,
  Input,
  InputNumber,
  Modal,
  Pagination,
  Progress,
  Segmented,
  Space,
  Spin,
  Switch,
  Table,
  Tabs,
  Tag,
  message,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import {
  CheckOutlined,
  CloseOutlined,
  DownloadOutlined,
  LockOutlined,
  PrinterOutlined,
  ReloadOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import dayjs from "dayjs";
import { apiFetch, clientHeaders, request } from "../api";
import { DongInput, positiveDong } from "../DongInput";
import { dateText, money, n } from "./model";
import "./taxLedger.css";

type GroupingMode = "DAILY" | "ORDER";
type DecisionValue = "INCLUDE" | "EXCLUDE";
type FilterKey = "all" | "included" | "uninvoiced" | "excluded" | "missing_reason";

type LedgerHeader = {
  business_name: string;
  tax_code: string;
  address: string;
  owner_name: string;
  industry_name?: string;
  vat_rate?: number;
  pit_rate?: number;
  annual_threshold: number;
  default_grouping: GroupingMode;
  show_order_selection: boolean;
};

type LedgerTax = {
  industry_name: string;
  vat_rate: number;
  pit_rate: number;
  pit_exempt_annual: number;
  vat_amount: number;
  pit_amount: number;
  total_tax: number;
  ytd_vat_amount: number;
  ytd_pit_taxable: number;
  ytd_pit_amount: number;
};

type HeaderForm = Omit<LedgerHeader, "annual_threshold"> & { annual_threshold: string };

const formatRate = (rate: number) => rate.toLocaleString("vi-VN", { maximumFractionDigits: 4 });

function parseThreshold(text?: string) {
  const amount = positiveDong(text);
  return amount !== null && amount <= 100_000_000_000 ? amount : null;
}

type LedgerRow = {
  key: string;
  date: string;
  description: string;
  order_count: number;
  amount: number;
  document_no?: string;
  einvoice_number?: string;
  einvoice_count?: number;
  order_id?: number;
  order_code?: string;
  order_time?: string;
};

type ExcludedItem = {
  id: number;
  order_code: string;
  day: string;
  order_time: string;
  amount: number;
  reason: string;
  items_summary: string;
};

type LedgerSummary = {
  book_code: string;
  legal_ref: string;
  period: { start: string; end: string };
  mode: GroupingMode;
  header: LedgerHeader;
  tax?: LedgerTax;
  totals: {
    pos_revenue: number;
    ledger_revenue: number;
    excluded_revenue: number;
    included_orders: number;
    excluded_orders: number;
    uninvoiced_revenue?: number;
    uninvoiced_orders?: number;
    total_orders: number;
    received_difference: number;
    debt_ledger_amount: number;
  };
  ytd: {
    year: number;
    through: string;
    pos_revenue: number;
    ledger_revenue: number;
    excluded_revenue: number;
    annual_threshold: number;
    ratio: number;
    status: "SAFE" | "WARNING" | "EXCEEDED";
  };
  rows: LedgerRow[];
  excluded_items: ExcludedItem[];
  snapshot_overlap_count: number;
  warnings: string[];
};

type LedgerOrder = {
  id: number;
  order_code: string;
  order_time: string;
  day: string;
  place: string;
  customer: string;
  pos_amount: number;
  collected_amount: number;
  settlement_status: string;
  payment_method: string;
  order_note: string;
  decision: DecisionValue;
  reason: string;
  decision_updated_at: string | null;
  einvoice_series?: string;
  einvoice_number?: string;
  einvoice_tax_code?: string;
  items_summary: string;
};

type OrdersPage = {
  items: LedgerOrder[];
  total: number;
  counts: Record<FilterKey, number>;
  snapshot_overlap: boolean;
};

type SnapshotMeta = {
  id: number;
  book_code: string;
  period_start: string;
  period_end: string;
  grouping_mode: GroupingMode;
  recorded_at: string;
  pos_revenue: number;
  excluded_revenue: number;
  ledger_revenue: number;
  included_orders: number;
  excluded_orders: number;
  header_info: LedgerHeader;
  note: string;
};

type SnapshotDetail = SnapshotMeta & {
  rows_snapshot: {
    rows: LedgerRow[];
    excluded_items: ExcludedItem[];
    ytd?: LedgerSummary["ytd"];
    uninvoiced?: { orders: number; revenue: number };
    tax?: LedgerTax;
  };
};

const API = "/api/reports/tax-ledger";

const validReason = (reason: string) => Array.from(reason.trim()).length >= 5;
const decisionLabel = { INCLUDE: "Vào sổ", EXCLUDE: "Loại khỏi sổ" };

type HistoryItem = {
  id: number;
  old_decision: DecisionValue | null;
  new_decision: DecisionValue;
  reason: string;
  changed_at: string;
};

function DecisionHistory({ order, onClose }: { order: LedgerOrder; onClose: () => void }) {
  const [items, setItems] = useState<HistoryItem[]>();
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    request<HistoryItem[]>(`${API}/orders/${order.id}/history`, { signal: controller.signal })
      .then((rows) => {
        if (!controller.signal.aborted) setItems(rows);
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [order.id]);

  return (
    <Modal open title={`Lịch sử chọn lọc đơn ${order.order_code}`} onCancel={onClose}
      footer={<Button onClick={onClose}>Đóng</Button>}>
      {error ? <Alert type="error" message={error} /> : !items ? <Spin /> :
        items.length === 0 ? <p>Chưa có thay đổi.</p> : items.map((item) => (
          <div key={item.id} className="tl-history-entry">
            <time>{new Date(item.changed_at.replace(" ", "T") + "Z")
              .toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })}</time>
            <strong>
              {item.old_decision === null
                ? "Trước nâng cấp"
                : decisionLabel[item.old_decision]} → {decisionLabel[item.new_decision]}
            </strong>
            <div>{item.reason || "Không có ghi chú"}</div>
          </div>
        ))}
    </Modal>
  );
}

function S2aSheet({
  bookCode,
  legalRef,
  period,
  header,
  tax,
  rows,
  totalAmount,
  excludedAmount,
  excludedCount,
  uninvoiced,
  onPickDay,
  mode,
}: {
  bookCode: string;
  legalRef: string;
  period: { start: string; end: string };
  header: LedgerHeader;
  tax?: LedgerTax;
  rows: LedgerRow[];
  totalAmount: number;
  excludedAmount: number;
  excludedCount: number;
  /** Absent for books closed while revenue still came from sales. */
  uninvoiced?: { orders: number; revenue: number };
  onPickDay?: (day: string) => void;
  mode: GroupingMode;
}) {
  const periodLabel = `${dateText(period.start)} đến ${dateText(period.end)}`;
  const vatRate = tax?.vat_rate ?? header.vat_rate ?? 3;
  const pitRate = tax?.pit_rate ?? header.pit_rate ?? 1.5;
  const industryName = tax?.industry_name ?? header.industry_name ?? "Dịch vụ ăn uống";
  const vatAmount = tax?.vat_amount ?? Math.round((totalAmount * vatRate) / 100);
  const pitAmount = tax?.pit_amount ?? Math.round((totalAmount * pitRate) / 100);
  const totalTax = tax?.total_tax ?? vatAmount + pitAmount;
  const showTaxRows = bookCode !== "S1a-HKD" || !!tax;

  return (
    <div className="tl-sheet">
      <div className="tl-sheet-top">
        <div>
          <div>
            <strong>Hộ, cá nhân kinh doanh:</strong>{" "}
            {header.business_name || "..........................."}
          </div>
          <div>
            <strong>Địa điểm kinh doanh:</strong>{" "}
            {header.address || "..........................."}
          </div>
          <div>
            <strong>Mã số thuế:</strong>{" "}
            {header.tax_code || "..........................."}
          </div>
        </div>
        <div className="tl-sheet-formcode">
          <strong>Mẫu số {bookCode}</strong>
          <span>({legalRef})</span>
        </div>
      </div>

      <div className="tl-sheet-title">
        <h3>SỔ DOANH THU BÁN HÀNG HÓA, DỊCH VỤ</h3>
        <p>Kỳ báo cáo: {periodLabel}</p>
        {showTaxRows && (
          <p>
            Nhóm ngành nghề: {industryName} (GTGT {formatRate(vatRate)}% · TNCN {formatRate(pitRate)}%)
          </p>
        )}
      </div>

      <div className="tl-sheet-meta">
        <span>Địa điểm: {header.address || "—"}</span>
        <span>Đơn vị tính: Đồng Việt Nam (đ)</span>
      </div>

      <table className="tl-book-table">
        <thead>
          <tr>
            <th colSpan={2}>Chứng từ</th>
            <th rowSpan={2}>Diễn giải</th>
            <th rowSpan={2} className="is-amount">Số tiền</th>
          </tr>
          <tr>
            <th className="is-docno">Số hiệu</th>
            <th className="is-date">Ngày, tháng</th>
          </tr>
          <tr className="is-codes">
            <th>A</th>
            <th>B</th>
            <th>C</th>
            <th style={{ textAlign: "center" }}>1</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={4} style={{ textAlign: "center", color: "#6b7280", padding: 20 }}>
                Chưa có hóa đơn nào vào sổ trong kỳ đã chọn.
              </td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr
                key={row.key}
                className={mode === "DAILY" && onPickDay ? "is-clickable" : undefined}
                title={mode === "DAILY" && onPickDay ? "Nhấn để xem và chọn lọc đơn trong ngày" : undefined}
                onClick={() => {
                  if (mode === "DAILY" && onPickDay) onPickDay(row.date);
                }}
              >
                <td className="is-docno">{row.document_no || "—"}</td>
                <td className="is-date">{dateText(row.date)}</td>
                <td>{row.description}</td>
                <td className="is-amount">{n(Math.round(row.amount))}</td>
              </tr>
            ))
          )}
          <tr className="is-total">
            <td colSpan={2} />
            <td>Tổng cộng</td>
            <td className="is-amount">{n(Math.round(totalAmount))}</td>
          </tr>
          {showTaxRows && (
            <>
              <tr className="is-tax">
                <td colSpan={2} />
                <td>Thuế GTGT phải nộp ({formatRate(vatRate)}%)</td>
                <td className="is-amount">{n(Math.round(vatAmount))}</td>
              </tr>
              <tr className="is-tax">
                <td colSpan={2} />
                <td>Thuế TNCN phải nộp ({formatRate(pitRate)}%)</td>
                <td className="is-amount">{n(Math.round(pitAmount))}</td>
              </tr>
              <tr className="is-tax-total">
                <td colSpan={2} />
                <td>Tổng thuế phải nộp (ước tính kỳ)</td>
                <td className="is-amount">{n(Math.round(totalTax))}</td>
              </tr>
            </>
          )}
        </tbody>
      </table>

      <div className="tl-reconciliation">
        Đối chiếu POS · Đã loại {n(excludedCount)} đơn · Tổng tiền đã loại {money(excludedAmount)}
        {uninvoiced && ` · Chưa có hóa đơn ${n(uninvoiced.orders)} đơn, ${money(uninvoiced.revenue)}`}
      </div>
      <div className="tl-sheet-note">
        Lưu trữ tối thiểu 05 năm (bản giấy hoặc điện tử) theo Thông tư 152/2025/TT-BTC. Dùng làm căn cứ lập tờ khai thuế (mẫu 01/CNKD).
        {tax && (
          <>
            {" "}
            Lũy kế năm (trừ mức miễn TNCN {money(tax.pit_exempt_annual)}/năm): GTGT ước tính{" "}
            <strong>{money(tax.ytd_vat_amount)}</strong> · doanh thu tính TNCN{" "}
            <strong>{money(tax.ytd_pit_taxable)}</strong> · TNCN ước tính{" "}
            <strong>{money(tax.ytd_pit_amount)}</strong>.
          </>
        )}
      </div>

      <div className="tl-sheet-sign">
        <div className="tl-sheet-sign-box">
          <div>
            <em>Ngày ..... tháng ..... năm {period.end.slice(0, 4)}</em>
          </div>
          <strong>NGƯỜI ĐẠI DIỆN HỘ KINH DOANH</strong>
          <div>
            <em>(Ký, ghi rõ họ tên)</em>
          </div>
          <div className="tl-sign-space" />
          <div>{header.owner_name || ""}</div>
        </div>
      </div>
    </div>
  );
}

export default function TaxLedgerPage({ today, cutoff }: { today: string; cutoff?: string }) {
  const base = dayjs(today);
  const [range, setRange] = useState<{ start: string; end: string }>(() => ({
    start: base.startOf("month").format("YYYY-MM-DD"),
    end: today,
  }));
  const [orderRange, setOrderRange] = useState<{ start: string; end: string } | null>(null);
  const [mode, setMode] = useState<GroupingMode>("DAILY");
  const [modeInitialized, setModeInitialized] = useState(false);
  const [tab, setTab] = useState("book");
  const [revision, setRevision] = useState(0);

  const [summary, setSummary] = useState<LedgerSummary | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);

  const [ordersData, setOrdersData] = useState<OrdersPage | null>(null);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [orderFilter, setOrderFilter] = useState<FilterKey>("all");
  const [orderSearchInput, setOrderSearchInput] = useState("");
  const [orderSearch, setOrderSearch] = useState("");
  const [orderPage, setOrderPage] = useState(1);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [reasonDrafts, setReasonDrafts] = useState<Record<number, string>>({});
  const [exclusion, setExclusion] = useState<LedgerOrder | number[] | null>(null);
  const [reason, setReason] = useState("");
  const [savingDecision, setSavingDecision] = useState(false);
  const [historyOrder, setHistoryOrder] = useState<LedgerOrder | null>(null);

  const [snapshots, setSnapshots] = useState<SnapshotMeta[]>([]);
  const [snapshotModalOpen, setSnapshotModalOpen] = useState(false);
  const [snapshotNote, setSnapshotNote] = useState("");
  const [savingSnapshot, setSavingSnapshot] = useState(false);
  const [viewingSnapshot, setViewingSnapshot] = useState<SnapshotDetail | null>(null);

  const [settingsForm] = Form.useForm<HeaderForm>();
  const threshold = parseThreshold(Form.useWatch("annual_threshold", { form: settingsForm, preserve: true }));
  const [savingSettings, setSavingSettings] = useState(false);
  const [msg, contextHolder] = message.useMessage();

  const reload = useCallback(() => setRevision((r) => r + 1), []);
  const showOrderSelection = summary?.header.show_order_selection ?? true;
  const activeOrderRange = orderRange ?? range;
  const pageSize = 25;

  // Redirect away from hidden orders tab when toggled off.
  useEffect(() => {
    if (!showOrderSelection && tab === "orders") {
      setTab("book");
    }
  }, [showOrderSelection, tab]);

  // Debounce order search
  useEffect(() => {
    const id = setTimeout(() => {
      setOrderSearch(orderSearchInput.trim());
      setOrderPage(1);
    }, 250);
    return () => clearTimeout(id);
  }, [orderSearchInput]);

  // Load summary
  useEffect(() => {
    const controller = new AbortController();
    setSummaryLoading(true);
    setSummaryError(null);
    const params = new URLSearchParams({
      start: range.start,
      end: range.end,
      mode,
    });
    request<LedgerSummary>(`${API}/summary?${params}`, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        setSummary(data);
        if (!modeInitialized) {
          setModeInitialized(true);
          if (data.header.default_grouping !== mode) {
            setMode(data.header.default_grouping);
          }
        }
        settingsForm.setFieldsValue({
          ...data.header,
          industry_name: data.header.industry_name ?? "Dịch vụ ăn uống",
          vat_rate: data.header.vat_rate ?? 3,
          pit_rate: data.header.pit_rate ?? 1.5,
          annual_threshold: String(data.header.annual_threshold),
        });
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setSummaryError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setSummaryLoading(false);
      });
    return () => controller.abort();
  }, [range.start, range.end, mode, revision, modeInitialized, settingsForm]);

  // Load orders when on orders tab
  useEffect(() => {
    if (tab !== "orders") return;
    const controller = new AbortController();
    setOrdersLoading(true);
    const params = new URLSearchParams({
      start: activeOrderRange.start,
      end: activeOrderRange.end,
      filter: orderFilter,
      search: orderSearch,
      skip: String((orderPage - 1) * pageSize),
      limit: String(pageSize),
    });
    request<OrdersPage>(`${API}/orders?${params}`, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        const lastPage = Math.max(1, Math.ceil(data.total / pageSize));
        if (orderPage > lastPage) {
          setOrderPage(lastPage);
          return;
        }
        setOrdersData(data);
        setSelectedIds([]);
        const drafts: Record<number, string> = {};
        for (const item of data.items) drafts[item.id] = item.reason;
        setReasonDrafts(drafts);
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) msg.error(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setOrdersLoading(false);
      });
    return () => controller.abort();
  }, [tab, activeOrderRange.start, activeOrderRange.end, orderFilter, orderSearch, orderPage, revision, msg]);

  // Load snapshot history when on settings tab
  useEffect(() => {
    if (tab !== "settings") return;
    const controller = new AbortController();
    request<SnapshotMeta[]>(`${API}/snapshots`, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setSnapshots(data);
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) msg.error(e.message);
      });
    return () => controller.abort();
  }, [tab, revision, msg]);

  async function downloadCsv(kind: "book" | "reconciliation") {
    try {
      const params = new URLSearchParams({
        start: range.start,
        end: range.end,
        mode,
        kind,
      });
      const response = await apiFetch(`${API}/export.csv?${params}`, {
        headers: clientHeaders,
      });
      if (!response.ok) {
        throw new Error("Không xuất được tệp CSV.");
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download =
        kind === "book"
          ? `S2a-HKD_${range.start}_${range.end}.csv`
          : `Doi-chieu-S2a-HKD_${range.start}_${range.end}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (e) {
      msg.error(e instanceof Error ? e.message : "Không xuất được tệp CSV.");
    }
  }

  async function saveDecision(target: LedgerOrder | number[], decision: DecisionValue, note = "") {
    if (savingDecision) return;
    if (decision === "EXCLUDE" && !validReason(note)) {
      msg.error("Lý do loại đơn phải có ít nhất 5 ký tự.");
      return;
    }
    setSavingDecision(true);
    const bulk = Array.isArray(target);
    try {
      const result = await request<{ snapshot_warning: boolean }>(
        `${API}/orders/${bulk ? "bulk" : target.id}`, {
          method: bulk ? "POST" : "PUT",
          body: JSON.stringify({ order_ids: bulk ? target : undefined, decision, reason: note.trim() }),
        }
      );
      setExclusion(null);
      setSelectedIds([]);
      if (result.snapshot_warning) {
        msg.warning("Đã cập nhật đơn thuộc kỳ đã chốt. Bản chốt cũ vẫn giữ nguyên.");
      } else {
        msg.success(`Đã cập nhật ${bulk ? target.length + " đơn" : target.order_code}.`);
      }
      reload();
    } catch (e) {
      msg.error(e instanceof Error ? e.message : "Không cập nhật được đơn.");
    } finally {
      setSavingDecision(false);
    }
  }

  async function saveSnapshot() {
    setSavingSnapshot(true);
    try {
      await request(`${API}/snapshots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          start: range.start,
          end: range.end,
          mode,
          note: snapshotNote,
        }),
      });
      setSnapshotModalOpen(false);
      setSnapshotNote("");
      msg.success("Đã lưu bản chốt sổ S2a-HKD.");
      reload();
    } catch (e) {
      msg.error(e instanceof Error ? e.message : "Không lưu được bản chốt.");
    } finally {
      setSavingSnapshot(false);
    }
  }

  async function openSnapshot(id: number) {
    try {
      const detail = await request<SnapshotDetail>(`${API}/snapshots/${id}`);
      setViewingSnapshot(detail);
    } catch (e) {
      msg.error(e instanceof Error ? e.message : "Không tải được bản chốt.");
    }
  }

  async function saveHeaderSettings(values: HeaderForm) {
    const annualThreshold = parseThreshold(values.annual_threshold);
    if (annualThreshold === null || savingSettings) return;
    setSavingSettings(true);
    try {
      await request<LedgerHeader>(`${API}/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...values, annual_threshold: annualThreshold }),
      });
      msg.success("Đã lưu thông tin đầu sổ S2a-HKD.");
      reload();
    } catch (e) {
      msg.error(e instanceof Error ? e.message : "Không lưu được cài đặt.");
    } finally {
      setSavingSettings(false);
    }
  }

  const orderColumns: ColumnsType<LedgerOrder> = [
    {
      title: "Mã đơn",
      dataIndex: "order_code",
      width: 110,
      render: (code: string, row) => {
        const einvRef = row.einvoice_number
          ? (row.einvoice_series ? `${row.einvoice_series}-${row.einvoice_number}` : row.einvoice_number)
          : "";
        return (
          <div>
            <strong>{code}</strong>
            {einvRef && (
              <div>
                <Tag color="green" style={{ marginInlineEnd: 0, fontSize: 11 }}>
                  HĐĐT: {einvRef}
                </Tag>
              </div>
            )}
            {!einvRef && <Tag color="orange" style={{ marginInlineEnd: 0, fontSize: 11 }}>Chưa có hóa đơn</Tag>}
            <div>
              <Button type="link" size="small" onClick={() => setHistoryOrder(row)}>
                Lịch sử
              </Button>
            </div>
            <div style={{ fontSize: 12, color: "#6b7280" }}>{dateText(row.order_time)}</div>
          </div>
        );
      },
    },
    {
      title: "Bàn / Khách",
      width: 140,
      render: (_, row) => (
        <div>
          <div>{row.place}</div>
          <div style={{ fontSize: 12, color: "#6b7280" }}>{row.customer}</div>
        </div>
      ),
    },
    {
      title: "Tóm tắt món",
      dataIndex: "items_summary",
      ellipsis: true,
      render: (text: string, row) => (
        <div>
          <div>{text || "—"}</div>
          {row.order_note && (
            <div style={{ fontSize: 12, color: "#6b7280" }}>Ghi chú đơn: {row.order_note}</div>
          )}
        </div>
      ),
    },
    {
      title: "Tiền POS",
      dataIndex: "pos_amount",
      align: "right",
      width: 130,
      render: (val: number, row) => (
        <div>
          <strong style={row.decision === "EXCLUDE" ? { textDecoration: "line-through", color: "#9ca3af" } : undefined}>
            {money(val)}
          </strong>
          <div style={{ fontSize: 12, color: "#6b7280" }}>{row.payment_method}</div>
        </div>
      ),
    },
    {
      title: "Vào sổ S2a",
      width: 110,
      align: "center",
      render: (_, row) => (
        <Switch
          checked={row.decision === "INCLUDE"}
          aria-label={`Đưa đơn ${row.order_code} vào sổ`}
          disabled={savingDecision}
          checkedChildren="Vào"
          unCheckedChildren="Loại"
          onChange={(checked) => {
            if (checked) void saveDecision(row, "INCLUDE");
            else {
              setReason(reasonDrafts[row.id] ?? row.reason);
              setExclusion(row);
            }
          }}
        />
      ),
    },
    {
      title: "Lý do loại trừ / ghi chú",
      width: 240,
      render: (_, row) => {
        const draft = reasonDrafts[row.id] ?? row.reason;
        const required = row.decision === "EXCLUDE";
        const invalid = required && !validReason(draft);
        return (
          <>
            <Space.Compact style={{ width: "100%" }}>
              <Input
                size="small"
                aria-label={`Lý do hoặc ghi chú ${row.order_code}`}
                required={required}
                status={invalid ? "error" : undefined}
                placeholder={required ? "Lý do loại đơn" : "Ghi chú (tùy chọn)"}
                maxLength={300}
                value={draft}
                onChange={(e) => setReasonDrafts((prev) => ({ ...prev, [row.id]: e.target.value }))}
                onPressEnter={() => saveDecision(row, row.decision, draft)}
              />
              <Button
                size="small"
                aria-label={`Lưu lý do hoặc ghi chú ${row.order_code}`}
                icon={<CheckOutlined />}
                disabled={invalid || savingDecision}
                onClick={() => saveDecision(row, row.decision, draft)}
              />
            </Space.Compact>
            {invalid && <small className="tl-missing">Cần ít nhất 5 ký tự.</small>}
          </>
        );
      },
    },
  ];

  const ytd = summary?.ytd;
  // Avoid rounding up to 80% or 100% before POS actually reaches that threshold.
  const ytdPercent = ytd ? Math.floor(ytd.pos_revenue * 1000 / ytd.annual_threshold) / 10 : 0;
  const ytdStroke =
    ytd?.status === "EXCEEDED" ? "#dc2626" : ytd?.status === "WARNING" ? "#d97706" : "#16a34a";

  return (
    <div className="tl">
      {contextHolder}
      <div className="tl-head">
        <h2>Sổ kế toán đầu ra (S2a-HKD)</h2>
        <div className="tl-tools">
          <DatePicker.RangePicker
            format="DD/MM/YYYY"
            allowClear={false}
            value={[dayjs(range.start), dayjs(range.end)]}
            disabledDate={(d, info) =>
              d.isAfter(base, "day") || !!(info.from && Math.abs(d.diff(info.from, "day")) > 365)
            }
            presets={[
              { label: "Hôm nay", value: [base, base] },
              { label: "Tháng này", value: [base.startOf("month"), base] },
              {
                label: "Tháng trước",
                value: [
                  base.subtract(1, "month").startOf("month"),
                  base.startOf("month").subtract(1, "day"),
                ],
              },
              {
                label: "Quý này",
                value: [
                  base.month(Math.floor(base.month() / 3) * 3).startOf("month"),
                  base,
                ],
              },
              { label: "Năm nay", value: [base.startOf("year"), base] },
            ]}
            onChange={(v) => {
              if (v?.[0] && v[1]) {
                setRange({
                  start: v[0].format("YYYY-MM-DD"),
                  end: v[1].format("YYYY-MM-DD"),
                });
                setOrderRange(null);
                setOrderPage(1);
              }
            }}
          />
          <Button icon={<ReloadOutlined />} onClick={reload}>
            Tải lại
          </Button>
          <Button icon={<LockOutlined />} onClick={() => setSnapshotModalOpen(true)}>
            Chốt sổ
          </Button>
          <Dropdown
            menu={{
              items: [
                {
                  key: "book",
                  label: "Xuất sổ S2a-HKD (CSV)",
                  onClick: () => downloadCsv("book"),
                },
                {
                  key: "rec",
                  label: "Xuất bảng đối chiếu đơn (CSV)",
                  onClick: () => downloadCsv("reconciliation"),
                },
              ],
            }}
          >
            <Button icon={<DownloadOutlined />}>Xuất CSV</Button>
          </Dropdown>
          <Button type="primary" icon={<PrinterOutlined />} onClick={() => window.print()}>
            In S2a-HKD
          </Button>
        </div>
      </div>

      {cutoff && cutoff !== "00:00" && (
        <Alert
          type="info"
          showIcon
          message={`Sổ S2a-HKD tính theo ngày lịch từ 00:00. Báo cáo kinh doanh chuyển ngày lúc ${cutoff}, nên số liệu trong ngày có thể khác nhau.`}
        />
      )}
      {summaryError && (
        <Alert type="error" showIcon message={summaryError} action={<Button onClick={reload}>Thử lại</Button>} />
      )}

      {summary && (
        <div className="tl-metrics">
          <div className="tl-metric">
            <small>Doanh thu POS (gốc)</small>
            <strong>{money(summary.totals.pos_revenue)}</strong>
            <span>{n(summary.totals.total_orders)} đơn đã chốt</span>
          </div>
          <div className="tl-metric">
            <small>Chưa có hóa đơn</small>
            <strong>{money(summary.totals.uninvoiced_revenue ?? 0)}</strong>
            <span>{n(summary.totals.uninvoiced_orders ?? 0)} đơn chưa vào sổ</span>
          </div>
          <div className="tl-metric">
            <small>Doanh thu đã loại khỏi sổ</small>
            <strong>{money(summary.totals.excluded_revenue)}</strong>
            <span>{n(summary.totals.excluded_orders)} đơn đã loại</span>
          </div>
          <div className="tl-metric is-primary">
            <small>Doanh thu vào sổ S2a-HKD</small>
            <strong>{money(summary.totals.ledger_revenue)}</strong>
            <span>{n(summary.totals.included_orders)} hóa đơn đã xuất</span>
            {summary.tax && (
              <span>
                Thuế ước tính: GTGT {money(summary.tax.vat_amount)} · TNCN {money(summary.tax.pit_amount)}
              </span>
            )}
          </div>
          <div className="tl-metric">
            <small>POS lũy kế năm {summary.ytd.year}</small>
            <strong>{money(summary.ytd.pos_revenue)}</strong>
            <Progress
              percent={Math.min(100, ytdPercent)}
              size="small"
              strokeColor={ytdStroke}
              format={() => `${ytdPercent.toFixed(1)}%`}
            />
            <span>Ngưỡng {money(summary.ytd.annual_threshold)}</span>
          </div>
        </div>
      )}

      {summary && summary.warnings.map((w, idx) => (
        <Alert
          key={idx}
          showIcon
          type={
            summary.ytd.status === "EXCEEDED" && w.includes("vượt ngưỡng")
              ? "error"
              : "warning"
          }
          message={w}
        />
      ))}

      {summary && summary.snapshot_overlap_count > 0 && (
        <Alert
          type="info"
          showIcon
          message={`Kỳ đang xem có ${summary.snapshot_overlap_count} bản chốt sổ đã lưu. Số liệu hiện tại có thể thay đổi nếu bạn chỉnh chọn lọc đơn.`}
        />
      )}

      <div className="tl-panel">
        <Tabs
          activeKey={tab}
          onChange={setTab}
          items={[
            {
              key: "book",
              label: "Sổ S2a-HKD",
              children: summaryLoading && !summary ? (
                <div style={{ padding: 40, textAlign: "center" }}>
                  <Spin /> Đang tổng hợp sổ S2a-HKD…
                </div>
              ) : summary ? (
                <>
                  <div className="tl-bar tl-no-print">
                    <Segmented
                      value={mode}
                      onChange={(v) => setMode(v as GroupingMode)}
                      options={[
                        { label: "Gộp theo ngày", value: "DAILY" },
                        { label: "Chi tiết theo đơn", value: "ORDER" },
                      ]}
                    />
                    <span style={{ fontSize: 13, color: "#6b7280" }}>
                      {mode === "DAILY"
                        ? showOrderSelection
                          ? "Nhấn vào một ngày để xem và chọn lọc đơn của ngày đó."
                          : "Tổng hợp doanh thu theo từng ngày."
                        : "Hiển thị từng đơn đã ghi vào sổ."}
                    </span>
                  </div>
                  <S2aSheet
                    bookCode={summary.book_code}
                    legalRef={summary.legal_ref}
                    period={summary.period}
                    header={summary.header}
                    tax={summary.tax}
                    rows={summary.rows}
                    totalAmount={summary.totals.ledger_revenue}
                    excludedAmount={summary.totals.excluded_revenue}
                    excludedCount={summary.totals.excluded_orders}
                    uninvoiced={{
                      orders: summary.totals.uninvoiced_orders ?? 0,
                      revenue: summary.totals.uninvoiced_revenue ?? 0,
                    }}
                    mode={mode}
                    onPickDay={
                      showOrderSelection
                        ? (day) => {
                            setOrderRange({ start: day, end: day });
                            setOrderPage(1);
                            setOrderFilter("all");
                            setTab("orders");
                          }
                        : undefined
                    }
                  />
                </>
              ) : null,
            },
            ...(showOrderSelection
              ? [
                  {
                    key: "orders",
                    label: summary
                      ? `Chọn lọc đơn (${summary.totals.excluded_orders} đã loại)`
                      : "Chọn lọc đơn",
                    children: (
                <>
                  {orderRange && (
                    <Alert
                      type="info"
                      showIcon
                      style={{ marginBottom: 12 }}
                      message={`Đang lọc riêng ngày ${dateText(orderRange.start)}`}
                      action={
                        <Button size="small" onClick={() => { setOrderRange(null); setOrderPage(1); }}>
                          Xem cả kỳ
                        </Button>
                      }
                    />
                  )}
                  <div className="tl-bar">
                    <Segmented
                      value={orderFilter}
                      onChange={(v) => {
                        setOrderFilter(v as FilterKey);
                        setOrderPage(1);
                      }}
                      options={[
                        {
                          label: `Tất cả (${ordersData?.counts.all ?? 0})`,
                          value: "all",
                        },
                        {
                          label: `Vào sổ (${ordersData?.counts.included ?? 0})`,
                          value: "included",
                        },
                        {
                          label: `Chưa có HĐ (${ordersData?.counts.uninvoiced ?? 0})`,
                          value: "uninvoiced",
                        },
                        {
                          label: `Đã loại (${ordersData?.counts.excluded ?? 0})`,
                          value: "excluded",
                        },
                        {
                          label: `Thiếu lý do (${ordersData?.counts.missing_reason ?? 0})`,
                          value: "missing_reason",
                        },
                      ]}
                    />
                    <Input
                      allowClear
                      prefix={<SearchOutlined />}
                      placeholder="Tìm mã đơn, khách, ghi chú hoặc tên món bán kèm..."
                      style={{ width: 320, maxWidth: "100%" }}
                      value={orderSearchInput}
                      onChange={(e) => setOrderSearchInput(e.target.value)}
                    />
                  </div>

                  {selectedIds.length > 0 && (
                    <div className="tl-bulk">
                      <strong>Đã chọn {selectedIds.length} đơn</strong>
                      <Button
                        danger
                        size="small"
                        icon={<CloseOutlined />}
                        disabled={savingDecision}
                        onClick={() => {
                          setReason("");
                          setExclusion(selectedIds);
                        }}
                      >
                        Loại khỏi sổ
                      </Button>
                      <Button
                        type="primary"
                        size="small"
                        icon={<CheckOutlined />}
                        disabled={savingDecision}
                        onClick={() => saveDecision(selectedIds, "INCLUDE")}
                      >
                        Đưa vào sổ
                      </Button>
                      <Button size="small" onClick={() => setSelectedIds([])}>
                        Bỏ chọn
                      </Button>
                    </div>
                  )}

                  <Table<LedgerOrder>
                    rowKey="id"
                    size="small"
                    loading={ordersLoading}
                    columns={orderColumns}
                    dataSource={ordersData?.items ?? []}
                    pagination={false}
                    scroll={{ x: 860 }}
                    rowClassName={(row) =>
                      row.decision === "EXCLUDE" ? "tl-excluded-row" : ""
                    }
                    rowSelection={{
                      selectedRowKeys: selectedIds,
                      onChange: (keys) => setSelectedIds(keys.map(Number)),
                    }}
                  />

                  <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
                    <Pagination
                      current={orderPage}
                      pageSize={pageSize}
                      total={ordersData?.total ?? 0}
                      showSizeChanger={false}
                      onChange={setOrderPage}
                    />
                  </div>
                </>
              ),
                  },
                ]
              : []),
            {
              key: "settings",
              label: "Cài đặt & Lịch sử chốt",
              children: (
                <div style={{ display: "grid", gap: 20 }}>
                  <div>
                    <h3 style={{ marginTop: 0 }}>Thông tin đầu sổ S2a-HKD</h3>
                    <Form
                      form={settingsForm}
                      layout="vertical"
                      onFinish={saveHeaderSettings}
                      style={{ maxWidth: 640 }}
                    >
                      <Form.Item
                        label="Tên hộ, cá nhân kinh doanh"
                        name="business_name"
                        rules={[{ required: true, message: "Nhập tên hộ kinh doanh" }]}
                      >
                        <Input maxLength={160} />
                      </Form.Item>
                      <Form.Item label="Mã số thuế" name="tax_code">
                        <Input maxLength={32} placeholder="Ví dụ: 0312345678-001" />
                      </Form.Item>
                      <Form.Item label="Địa điểm kinh doanh" name="address">
                        <Input maxLength={240} />
                      </Form.Item>
                      <Form.Item label="Người đại diện hộ kinh doanh" name="owner_name">
                        <Input maxLength={120} />
                      </Form.Item>
                      <Form.Item
                        label="Nhóm ngành nghề"
                        name="industry_name"
                        rules={[{ required: true, whitespace: true, message: "Nhập nhóm ngành nghề" }]}
                      >
                        <Input maxLength={120} placeholder="Ví dụ: Dịch vụ ăn uống" />
                      </Form.Item>
                      <Space size="middle" wrap>
                        <Form.Item
                          label="Thuế suất GTGT (%)"
                          name="vat_rate"
                          rules={[{ required: true, type: "number", min: 0, max: 20, message: "0–20%" }]}
                        >
                          <InputNumber min={0} max={20} step={0.5} style={{ width: 150 }} />
                        </Form.Item>
                        <Form.Item
                          label="Thuế suất TNCN (%)"
                          name="pit_rate"
                          rules={[{ required: true, type: "number", min: 0, max: 20, message: "0–20%" }]}
                        >
                          <InputNumber min={0} max={20} step={0.5} style={{ width: 150 }} />
                        </Form.Item>
                      </Space>
                      <Form.Item
                        label="Ngưỡng doanh thu năm theo dõi (đ)"
                        name="annual_threshold"
                        extra="Mặc định 3 tỷ đồng (ngưỡng chuyển sang bộ 4 sổ S2b–S2e). Cảnh báo từ 80% ngưỡng theo tổng doanh thu POS từ đầu năm."
                        rules={[{
                          required: true, type: "number", transform: parseThreshold,
                          message: "Nhập số đồng nguyên từ 1 đến 100.000.000.000, ví dụ 3.000.000.000.",
                        }]}
                      >
                        <DongInput style={{ width: "100%" }} step={100_000_000} />
                      </Form.Item>
                      <Form.Item label="Chế độ ghi sổ mặc định" name="default_grouping">
                        <Segmented
                          options={[
                            { label: "Gộp theo ngày", value: "DAILY" },
                            { label: "Chi tiết theo đơn", value: "ORDER" },
                          ]}
                        />
                      </Form.Item>
                      <Form.Item
                        label="Hiển thị phần Chọn lọc đơn"
                        name="show_order_selection"
                        valuePropName="checked"
                        extra="Khi ẩn tab này, các quyết định cũ vẫn có hiệu lực. Số đơn và tổng tiền đã loại vẫn hiển thị."
                      >
                        <Switch checkedChildren="Hiện" unCheckedChildren="Ẩn" />
                      </Form.Item>
                      <Button type="primary" htmlType="submit" loading={savingSettings} disabled={threshold === null}>
                        Lưu thông tin đầu sổ
                      </Button>
                    </Form>
                  </div>

                  <div>
                    <h3 style={{ marginTop: 0 }}>Lịch sử chốt sổ (lưu trữ 5 năm)</h3>
                    <Table<SnapshotMeta>
                      rowKey="id"
                      size="small"
                      pagination={{ pageSize: 10 }}
                      dataSource={snapshots}
                      columns={[
                        {
                          title: "Kỳ chốt",
                          render: (_, r) =>
                            `${dateText(r.period_start)} – ${dateText(r.period_end)}`,
                        },
                        {
                          title: "Chế độ",
                          dataIndex: "grouping_mode",
                          width: 120,
                          render: (v: GroupingMode) =>
                            v === "DAILY" ? <Tag>Theo ngày</Tag> : <Tag color="blue">Theo đơn</Tag>,
                        },
                        {
                          title: "Vào sổ S2a-HKD",
                          dataIndex: "ledger_revenue",
                          align: "right",
                          render: (v: number) => <strong>{money(v)}</strong>,
                        },
                        {
                          title: "Loại trừ",
                          dataIndex: "excluded_revenue",
                          align: "right",
                          render: (v: number, r) => `${money(v)} (${r.excluded_orders} đơn)`,
                        },
                        {
                          title: "Chốt lúc",
                          dataIndex: "recorded_at",
                          render: (v: string) => dateText(v),
                        },
                        {
                          title: "Ghi chú",
                          dataIndex: "note",
                          render: (v: string) => v || "—",
                        },
                        {
                          title: "",
                          width: 110,
                          render: (_, r) => (
                            <Button size="small" onClick={() => openSnapshot(r.id)}>
                              Xem / In lại
                            </Button>
                          ),
                        },
                      ]}
                    />
                  </div>
                </div>
              ),
            },
          ]}
        />
      </div>

      {historyOrder && (
        <DecisionHistory order={historyOrder} onClose={() => setHistoryOrder(null)} />
      )}
      <Modal
        title={`Loại ${Array.isArray(exclusion) ? exclusion.length + " đơn" : exclusion?.order_code ?? ""} khỏi sổ S2a-HKD`}
        open={exclusion !== null}
        onCancel={() => setExclusion(null)}
        onOk={() => exclusion && saveDecision(exclusion, "EXCLUDE", reason)}
        confirmLoading={savingDecision}
        okText="Xác nhận loại"
        okButtonProps={{ danger: true, disabled: !validReason(reason) }}
        cancelText="Hủy"
      >
        <p>Hãy đối chiếu với kế toán trước khi loại đơn. Doanh thu POS và cảnh báo ngưỡng vẫn tính các đơn này.</p>
        <label htmlFor="tl-exclusion-reason">Lý do loại đơn (bắt buộc, ít nhất 5 ký tự)</label>
        <Input.TextArea
          id="tl-exclusion-reason"
          required
          maxLength={300}
          rows={3}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Modal>

      {/* Create Snapshot Modal */}
      <Modal
        title="Chốt kỳ sổ S2a-HKD"
        open={snapshotModalOpen}
        onCancel={() => setSnapshotModalOpen(false)}
        onOk={saveSnapshot}
        confirmLoading={savingSnapshot}
        okText="Lưu bản chốt"
        cancelText="Hủy"
      >
        <p>
          Lưu bản chụp cố định cho kỳ{" "}
          <strong>
            {dateText(range.start)} – {dateText(range.end)}
          </strong>{" "}
          ({mode === "DAILY" ? "gộp theo ngày" : "chi tiết theo đơn"}).
        </p>
        {summary && (
          <p>
            Doanh thu vào sổ: <strong>{money(summary.totals.ledger_revenue)}</strong> · Loại trừ:{" "}
            <strong>{money(summary.totals.excluded_revenue)}</strong> ({summary.totals.excluded_orders}{" "}
            đơn).
          </p>
        )}
        <Input.TextArea
          rows={3}
          maxLength={500}
          placeholder="Ghi chú kỳ chốt (vd: Chốt sổ tháng 03/2026 để lưu hồ sơ)"
          value={snapshotNote}
          onChange={(e) => setSnapshotNote(e.target.value)}
        />
      </Modal>

      {/* View Immutable Snapshot Modal */}
      <Modal
        className="tl-snapshot-modal"
        title={
          viewingSnapshot
            ? `Bản chốt sổ ${viewingSnapshot.book_code} (${dateText(viewingSnapshot.period_start)} – ${dateText(viewingSnapshot.period_end)})`
            : "Bản chốt sổ"
        }
        open={viewingSnapshot !== null}
        onCancel={() => setViewingSnapshot(null)}
        width={960}
        footer={[
          <Button key="close" onClick={() => setViewingSnapshot(null)}>
            Đóng
          </Button>,
          <Button key="print" type="primary" icon={<PrinterOutlined />} onClick={() => window.print()}>
            In bản chốt
          </Button>,
        ]}
      >
        {viewingSnapshot && (
          <S2aSheet
            bookCode={viewingSnapshot.book_code}
            legalRef="Ban hành kèm theo Thông tư số 152/2025/TT-BTC"
            period={{
              start: viewingSnapshot.period_start,
              end: viewingSnapshot.period_end,
            }}
            header={viewingSnapshot.header_info}
            tax={viewingSnapshot.rows_snapshot.tax}
            rows={viewingSnapshot.rows_snapshot.rows}
            totalAmount={viewingSnapshot.ledger_revenue}
            excludedAmount={viewingSnapshot.excluded_revenue}
            excludedCount={viewingSnapshot.excluded_orders}
            uninvoiced={viewingSnapshot.rows_snapshot.uninvoiced}
            mode={viewingSnapshot.grouping_mode}
          />
        )}
      </Modal>
    </div>
  );
}
