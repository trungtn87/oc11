import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Button,
  DatePicker,
  Dropdown,
  Form,
  Input,
  InputNumber,
  Segmented,
  Space,
  Spin,
  Tabs,
  message,
} from "antd";
import {
  DownloadOutlined,
  PrinterOutlined,
  ReloadOutlined,
} from "@ant-design/icons";
import dayjs from "dayjs";
import { apiFetch, clientHeaders, request } from "../api";
import { DongInput, positiveDong } from "../DongInput";
import { dateText, money, n } from "./model";
import "./taxLedger.css";

type GroupingMode = "DAILY" | "ORDER";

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

const API = "/api/reports/tax-ledger";

function S2aSheet({
  bookCode,
  legalRef,
  period,
  header,
  tax,
  rows,
  totalAmount,
}: {
  bookCode: string;
  legalRef: string;
  period: { start: string; end: string };
  header: LedgerHeader;
  tax?: LedgerTax;
  rows: LedgerRow[];
  totalAmount: number;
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
              <tr key={row.key}>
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
  const [mode, setMode] = useState<GroupingMode>("DAILY");
  const [modeInitialized, setModeInitialized] = useState(false);
  const [tab, setTab] = useState("book");
  const [revision, setRevision] = useState(0);

  const [summary, setSummary] = useState<LedgerSummary | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);

  const [settingsForm] = Form.useForm<HeaderForm>();
  const threshold = parseThreshold(Form.useWatch("annual_threshold", { form: settingsForm, preserve: true }));
  const [savingSettings, setSavingSettings] = useState(false);
  const [msg, contextHolder] = message.useMessage();

  const reload = useCallback(() => setRevision((r) => r + 1), []);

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

  async function saveHeaderSettings(values: HeaderForm) {
    const annualThreshold = parseThreshold(values.annual_threshold);
    if (annualThreshold === null || savingSettings) return;
    setSavingSettings(true);
    try {
      await request<LedgerHeader>(`${API}/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...values,
          annual_threshold: annualThreshold,
          show_order_selection: summary?.header.show_order_selection ?? true,
        }),
      });
      msg.success("Đã lưu thông tin đầu sổ S2a-HKD.");
      reload();
    } catch (e) {
      msg.error(e instanceof Error ? e.message : "Không lưu được cài đặt.");
    } finally {
      setSavingSettings(false);
    }
  }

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
              }
            }}
          />
          <Button icon={<ReloadOutlined />} onClick={reload}>
            Tải lại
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
                        ? "Tổng hợp doanh thu theo từng ngày."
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
                  />
                </>
              ) : null,
            },
            {
              key: "settings",
              label: "Cài đặt",
              children: (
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
                    <Button type="primary" htmlType="submit" loading={savingSettings} disabled={threshold === null}>
                      Lưu thông tin đầu sổ
                    </Button>
                  </Form>
                </div>
              ),
            },
          ]}
        />
      </div>
    </div>
  );
}

