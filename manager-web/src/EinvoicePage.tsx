import { useEffect, useState } from "react";
import { Alert, Button, Card, Descriptions, Input, Modal, Select, Space, Table, Tag, message } from "antd";
import { SePayTest } from "./SePayTest";
import { request } from "./api";
import { InvoiceBuyer, buyerError, emptyBuyer } from "./InvoiceBuyer";
import type { PosCustomerInput, SaleOrderItem, SaleSurcharge } from "./types";

type RecordRow = {
  id: number; sales_order_id: number; order_code: string; status: string; created_at: string;
  provider: string; invoice_number: string | null; needs_review: number; buyer: string;
  tax_code: string; total_amount: number;
};
type Result = { rows: RecordRow[]; total: number; providers: string[] };
type Preview = {
  sales_order_id: number; order_code: string; total_amount: number; warnings: string[];
  customer: Partial<PosCustomerInput>; seller?: { name: string; address: string; tax_code: string };
  payment_method: string; actual_received_amount: number | null;
  connection?: { name: string; invoice_series: string; template: string; provider: string };
  items: Pick<SaleOrderItem, "id" | "quantity" | "item_name_snapshot" | "option_name_snapshot" |
    "unit_name_snapshot" | "unit_price" | "surcharges" | "line_total" | "surcharge_total">[];
  order_surcharges: Pick<SaleSurcharge, "name" | "amount">[];
  invoice: { status: string; id: number; invoice_series: string; invoice_number: string; issued_at: string };
};
type Paid = { sales_order_id: number; order_code: string; total_amount: number;
  invoice_status: string; customer_name: string | null };

const labels: Record<string, string> = {
  DRAFT: "Chờ phát hành", CANCELLED: "Đã hủy", ISSUED: "Đã phát hành",
  ADJUSTED: "Đã điều chỉnh", REPLACED: "Đã thay thế"
};
const money = (n: number) => n.toLocaleString("vi-VN") + " đ";
const errorText = (err: unknown) => err instanceof Error ? err.message : "Không tải được dữ liệu.";

export function EinvoiceRequestsPage({ onOpenOrder }: { onOpenOrder: (id: number) => void }) {
  const [filters, setFilters] = useState({ page: 1, q: "", status: "", provider: "", day: "" });
  const [result, setResult] = useState<Result>({ rows: [], providers: [], total: 0 });
  const [sandbox, setSandbox] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [orders, setOrders] = useState<Paid[]>();
  const [orderId, setOrderId] = useState<number>();
  const [buyer, setBuyer] = useState(emptyBuyer);
  const [saving, setSaving] = useState(false);
  const [api, holder] = message.useMessage();

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const query = new URLSearchParams({ ...filters, page: String(filters.page) });
    setLoading(true);
    Promise.all([request<Result>("/api/einvoice/records?" + query, options),
      request<{ enabled: boolean }>("/api/einvoice/availability", options)])
      .then(([data, settings]) => {
        if (controller.signal.aborted) return;
        setResult(data);
        setEnabled(settings.enabled);
        setError("");
      }).catch(err => { if (!controller.signal.aborted) setError(errorText(err)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [filters]);

  async function show(row: RecordRow) {
    try {
      setPreview(await request<Preview>(`/api/einvoice/orders/${row.sales_order_id}/preview?invoice_id=${row.id}`));
    } catch (err) { api.error(errorText(err)); }
  }
  async function start() {
    try {
      const data = await request<Paid[]>("/api/einvoice/orders");
      setOrderId(undefined);
      setBuyer(emptyBuyer);
      setOrders(data.filter(row => row.invoice_status === "NOT_REQUESTED"));
    } catch (err) { api.error(errorText(err)); }
  }
  async function create() {
    if (!orderId) return;
    const error = buyerError(buyer);
    if (error) { api.warning(error); return; }
    setSaving(true);
    try {
      await request(`/api/einvoice/orders/${orderId}/request`, { method: "POST", body: JSON.stringify(buyer) });
      api.success("Đã lưu yêu cầu HĐĐT. Chưa phát hành.");
      setOrders(undefined);
      setFilters({ page: 1, q: "", status: "", provider: "", day: "" });
    } catch (err) { api.error(errorText(err)); }
    finally { setSaving(false); }
  }
  return <Card title="Hóa đơn điện tử">
    {holder}
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      {error ? <Alert type="error" message={error} /> :
        <Alert type="info" showIcon message={enabled
          ? "Hồ sơ chính thức xử lý thủ công. Thử SePay trên sandbox không làm thay đổi trạng thái hồ sơ."
          : "Đang tắt nhận yêu cầu mới. Bạn vẫn có thể tra cứu lịch sử."} />}
      <Space wrap>
        <Input.Search key={filters.q} defaultValue={filters.q} allowClear placeholder="Mã đơn, khách, MST, số HĐ" style={{ width: 260 }}
          maxLength={120} onSearch={q => setFilters({ ...filters, page: 1, q })} />
        <Select style={{ width: 190 }} value={filters.status}
          options={[{ value: "", label: "Tất cả trạng thái" }, ...Object.entries(labels).map(([value, label]) => ({ value, label }))]}
          onChange={status => setFilters({ ...filters, page: 1, status })} />
        <Select style={{ width: 210 }} value={filters.provider}
          options={[{ value: "", label: "Tất cả nhà cung cấp" }, ...result.providers.map(value => ({ value, label: value }))]}
          onChange={provider => setFilters({ ...filters, page: 1, provider })} />
        <label>Ngày tạo <Input type="date" style={{ width: 157 }} value={filters.day}
          onChange={e => setFilters({ ...filters, day: e.target.value, page: 1 })} /></label>
        <Button onClick={() => setFilters({ ...filters })}>Tải lại</Button>
        <Button onClick={() => setSandbox(true)}>Thử SePay từ đơn bán</Button>
        {sandbox && <SePayTest fromOrders onClose={() => setSandbox(false)} />}
        {enabled && !error && <Button type="primary" onClick={start}>Tạo yêu cầu từ đơn đã chốt</Button>}
      </Space>
      <Table<RecordRow> rowKey="id" loading={loading} dataSource={result.rows} size="middle" scroll={{ x: 1060 }}
        locale={{ emptyText: "Chưa có hồ sơ HĐĐT" }}
        pagination={{ current: filters.page, total: result.total, pageSize: 25, showSizeChanger: false,
          onChange: page => setFilters({ ...filters, page }) }}
        columns={[
          { title: "Hồ sơ", render: (_, r) => <Button type="link" onClick={() => show(r)}>HĐ-{r.id}</Button> },
          { title: "Đơn bán", render: (_, r) => <Button type="link" onClick={() => onOpenOrder(r.sales_order_id)}>{r.order_code}</Button> },
          { title: "Ngày tạo", render: (_, r) => new Date(r.created_at.replace(" ", "T") + "Z").toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" }) },
          { title: "Người mua", render: (_, r) => <>{r.buyer || "—"}<br />{r.tax_code}</> },
          { title: "Tổng tiền", align: "right", render: (_, r) => money(r.total_amount) },
          { title: "Nhà cung cấp", render: (_, r) => r.provider || "—" },
          { title: "Trạng thái", render: (_, r) => <>
            <Tag color={r.status === "DRAFT" ? "orange" : r.status === "ISSUED" ? "green" : undefined}>{labels[r.status]}</Tag>
            {!!r.needs_review && <Tag color="red">Cần kiểm tra</Tag>}
          </> },
          { title: "Số HĐ", render: (_, r) => r.invoice_number || "—" },
          { title: "", render: (_, r) => <Button onClick={() => show(r)}>Chi tiết</Button> }
        ]} />
    </Space>
    <Modal open={!!orders} title="Tạo yêu cầu từ đơn đã chốt" okText="Lưu yêu cầu" cancelText="Đóng"
      okButtonProps={{ disabled: !orderId }} confirmLoading={saving} onOk={create} onCancel={() => !saving && setOrders(undefined)}>
      <Select showSearch optionFilterProp="label" style={{ width: "100%", marginBottom: 14 }}
        placeholder="Chọn trong 500 đơn đã chốt gần nhất" value={orderId} disabled={saving}
        options={orders?.map(row => ({ value: row.sales_order_id,
          label: [row.order_code, row.customer_name, money(row.total_amount)].filter(Boolean).join(" · ") }))}
        onChange={id => { setOrderId(id); setBuyer(emptyBuyer); }} />
      <InvoiceBuyer value={buyer} onChange={setBuyer} disabled={saving} />
    </Modal>
    <Modal width={840} open={!!preview} title={preview && `HĐ-${preview.invoice.id} · ${preview.order_code} · ${labels[preview.invoice.status]}`}
      onCancel={() => setPreview(undefined)} footer={<Button onClick={() => setPreview(undefined)}>Đóng</Button>}>
      {preview && <Space direction="vertical" size="middle" style={{ width: "100%" }}>
        {preview.warnings.map(w => <Alert key={w} type="warning" message={w} />)}
        <Descriptions bordered size="small" column={1} items={[
          { key: "seller", label: "Người bán", children: [preview.seller?.name, preview.seller?.tax_code, preview.seller?.address].filter(Boolean).join(" · ") || "—" },
          { key: "buyer", label: "Người mua", children: [preview.customer.name, preview.customer.tax_code, preview.customer.address,
            preview.customer.contact_name, preview.customer.phone, preview.customer.email].filter(Boolean).join(" · ") || "—" },
          { key: "profile", label: "Cấu hình khi lập", children: [preview.connection?.name, preview.connection?.provider,
            preview.connection?.template, preview.connection?.invoice_series].filter(Boolean).join(" · ") || "—" },
          { key: "pay", label: "Thanh toán", children: ({ CASH: "Tiền mặt", BANK: "Chuyển khoản", DEBT: "Ghi nợ" } as Record<string,string>)[preview.payment_method] },
          { key: "number", label: "Hóa đơn", children: [preview.invoice.invoice_series, preview.invoice.invoice_number, preview.invoice.issued_at].filter(Boolean).join(" · ") || "—" }
        ]} />
        <Table rowKey="id" size="small" dataSource={preview.items} pagination={false}
          columns={[
            { title: "Món", render: (_, r) => <>{r.item_name_snapshot} {r.option_name_snapshot}
              {r.surcharges.map((s, i) => <div key={i}>{s.name} +{money(s.amount)}</div>)}</> },
            { title: "SL", render: (_, r) => r.quantity + " " + r.unit_name_snapshot },
            { title: "Đơn giá", render: (_, r) => money(r.unit_price) },
            { title: "Thành tiền", render: (_, r) => money(r.line_total + r.surcharge_total) }
          ]} />
        {preview.order_surcharges.map((s, i) => <div key={i}>{s.name} +{money(s.amount)}</div>)}
        <strong>Tổng đơn {money(preview.total_amount)}</strong>
        <Button onClick={() => onOpenOrder(preview.sales_order_id)}>Mở đơn bán gốc</Button>
      </Space>}
    </Modal>
  </Card>;
}
