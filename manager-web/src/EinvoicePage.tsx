import { useEffect, useState } from "react";
import { Alert, Button, Card, Descriptions, Input, Modal, Select, Space, Table, Tag, message } from "antd";
import { MatBaoTest } from "./MatBaoTest";
import { request } from "./api";
import { InvoiceBuyer, buyerError, emptyBuyer } from "./InvoiceBuyer";
import type { PosCustomerInput, SaleOrderItem, SaleSurcharge } from "./types";

type DemoRun = {
  ref: string; day: string; phase: "READY" | "UNKNOWN" | "DRAFT" | "NUMBERED";
  number: number | null; tax_status: number | null; tax_code: string | null;
};
type RecordRow = {
  id: number; sales_order_id: number; order_code: string; status: string; created_at: string;
  environment?: string | null; template_code?: string | null; invoice_series?: string | null;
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
    status: string; id: number; invoice_series: string | null; invoice_number: string | null;
    issued_at: string | null; environment?: string | null; template_code?: string | null;
    tax_authority_code?: string | null; tax_status?: number | null; lookup_code?: string | null;
  };
};
type Paid = { sales_order_id: number; order_code: string; total_amount: number;
  invoice_status: string; customer_name: string | null };

const labels: Record<string, string> = {
  DRAFT: "Chờ phát hành", CANCELLED: "Đã hủy", ISSUED: "Đã phát hành",
  ADJUSTED: "Đã điều chỉnh", REPLACED: "Đã thay thế"
};
const demoPhases: Record<DemoRun["phase"], string> = {
  READY: "Chưa gửi", UNKNOWN: "Chưa rõ kết quả", DRAFT: "Nháp", NUMBERED: "Đã có số"
};
const money = (n: number) => n.toLocaleString("vi-VN") + " đ";
const errorText = (err: unknown) => err instanceof Error ? err.message : "Không tải được dữ liệu.";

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

function hasBuyerFields(value: PosCustomerInput) {
  return Boolean(
    value.name.trim() || value.tax_code?.trim() || value.address?.trim() ||
    value.email?.trim() || value.phone?.trim() || value.contact_name?.trim()
  );
}

export function EinvoiceRequestsPage({ onOpenOrder }: { onOpenOrder: (id: number) => void }) {
  const [filters, setFilters] = useState({ page: 1, q: "", status: "", provider: "", day: "" });
  const [result, setResult] = useState<Result>({ rows: [], providers: [], total: 0 });
  const [matBaoOrderId, setMatBaoOrderId] = useState<number | "open">();
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [editingBuyer, setEditingBuyer] = useState(false);
  const [editBuyer, setEditBuyer] = useState<PosCustomerInput>(emptyBuyer);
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
    const provideBuyer = hasBuyerFields(buyer);
    if (provideBuyer) {
      const errText = buyerError(buyer);
      if (errText) { api.warning(errText); return; }
    }
    setSaving(true);
    try {
      await request(`/api/einvoice/orders/${orderId}/request`, {
        method: "POST",
        body: provideBuyer ? JSON.stringify(buyer) : undefined
      });
      api.success("Đã lưu yêu cầu HĐĐT. Chưa phát hành.");
      setOrders(undefined);
      setFilters({ page: 1, q: "", status: "", provider: "", day: "" });
    } catch (err) { api.error(errorText(err)); }
    finally { setSaving(false); }
  }
  function openMatBao(salesOrderId: number) {
    setPreview(undefined);
    setEditingBuyer(false);
    setMatBaoOrderId(salesOrderId);
  }
  const canDemoIssue = (r: RecordRow) =>
    r.status === "DRAFT" && r.sale_status === "PAID" && r.settlement_status === "PAID";
  const previewCanDemoIssue = Boolean(
    preview && preview.invoice.status === "DRAFT" &&
    preview.current_sale_status === "PAID" &&
    preview.current_settlement_status === "PAID"
  );
  return <Card title="Hóa đơn điện tử">
    {holder}
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      {error ? <Alert type="error" message={error} /> :
        <Alert type="info" showIcon message={enabled
          ? "Đơn tick từ POS nằm ở hàng đợi bên dưới (mặc định Khách lẻ). Mở Xử lý để bổ sung người mua và phát hành trên Mắt Bão DEMO."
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
        <Button onClick={() => setMatBaoOrderId("open")}>Thử Mắt Bão từ đơn bán</Button>
        {matBaoOrderId !== undefined && <MatBaoTest fromOrders
          initialOrderId={typeof matBaoOrderId === "number" ? matBaoOrderId : undefined}
          onClose={() => { setMatBaoOrderId(undefined); setFilters(f => ({ ...f })); }} />}
        {enabled && !error && <Button type="primary" onClick={start}>Tạo yêu cầu từ đơn đã chốt</Button>}
      </Space>
      <Table<RecordRow> rowKey="id" loading={loading} dataSource={result.rows} size="middle" scroll={{ x: 1120 }}
        locale={{ emptyText: "Chưa có hồ sơ HĐĐT" }}
        pagination={{ current: filters.page, total: result.total, pageSize: 25, showSizeChanger: false,
          onChange: page => setFilters({ ...filters, page }) }}
        columns={[
          { title: "Hồ sơ", render: (_, r) => <Button type="link" onClick={() => show(r)}>HĐ-{r.id}</Button> },
          { title: "Đơn bán", render: (_, r) => <Button type="link" onClick={() => onOpenOrder(r.sales_order_id)}>{r.order_code}</Button> },
          { title: "Ngày tạo", render: (_, r) => new Date(r.created_at.replace(" ", "T") + "Z").toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" }) },
          { title: "Người mua", render: (_, r) => <>{r.buyer || "Khách lẻ"}<br />{r.tax_code}</> },
          { title: "Tổng tiền", align: "right", render: (_, r) => money(r.total_amount) },
          { title: "Nhà cung cấp", render: (_, r) => r.provider || "—" },
          { title: "Trạng thái", render: (_, r) => <Space size={[4, 4]} wrap>
            <Tag color={r.status === "DRAFT" ? "orange" : r.status === "ISSUED" ? "green" : undefined}>{labels[r.status]}</Tag>
            {r.status === "ISSUED" && r.environment === "DEMO" && <Tag color="cyan">DEMO</Tag>}
            {r.settlement_status === "DEBT" && <Tag color="gold">Chưa thu nợ</Tag>}
            {!!r.needs_review && <Tag color="red">Cần kiểm tra</Tag>}
            {!(r.status === "ISSUED" && r.environment === "DEMO") && (r.demo_number
              ? <Tag color="blue">{`DEMO · Số ${r.demo_number}${r.demo_tax_status === 4 ? " · Đã cấp mã" : ""}`}</Tag>
              : r.demo_phase && <Tag color="blue">{`DEMO · ${demoPhases[r.demo_phase]}`}</Tag>)}
          </Space> },
          { title: "Số HĐ", render: (_, r) => [r.invoice_series, r.invoice_number].filter(Boolean).join("-") || "—" },
          { title: "Thao tác", render: (_, r) => <Space size="small">
            <Button onClick={() => show(r)}>Xử lý</Button>
            {canDemoIssue(r) && <Button type="primary" ghost onClick={() => openMatBao(r.sales_order_id)}>Phát hành DEMO</Button>}
          </Space> }
        ]} />
    </Space>
    <Modal open={!!orders} title="Tạo yêu cầu từ đơn đã chốt" okText="Lưu yêu cầu" cancelText="Đóng"
      okButtonProps={{ disabled: !orderId }} confirmLoading={saving} onOk={create} onCancel={() => !saving && setOrders(undefined)}>
      <Select showSearch optionFilterProp="label" style={{ width: "100%", marginBottom: 14 }}
        placeholder="Chọn trong 500 đơn đã chốt gần nhất" value={orderId} disabled={saving}
        options={orders?.map(row => ({ value: row.sales_order_id,
          label: [row.order_code, row.customer_name, money(row.total_amount)].filter(Boolean).join(" · ") }))}
        onChange={id => { setOrderId(id); setBuyer(emptyBuyer); }} />
      <Alert type="info" showIcon style={{ marginBottom: 12 }}
        message="Có thể để trống người mua để lưu mặc định Khách lẻ và bổ sung sau." />
      <InvoiceBuyer value={buyer} onChange={setBuyer} disabled={saving} />
    </Modal>
    <Modal width={840} open={!!preview} title={preview && `HĐ-${preview.invoice.id} · ${preview.order_code} · ${labels[preview.invoice.status]}`}
      onCancel={() => { if (!saving) { setPreview(undefined); setEditingBuyer(false); } }}
      footer={preview ? <Space wrap>
        <Button onClick={() => onOpenOrder(preview.sales_order_id)} disabled={saving}>Mở đơn bán gốc</Button>
        {preview.invoice.status === "DRAFT" && (
          <Button type="primary" disabled={saving || !previewCanDemoIssue}
            onClick={() => openMatBao(preview.sales_order_id)}>
            Phát hành Mắt Bão DEMO
          </Button>
        )}
        <Button disabled={saving} onClick={() => { setPreview(undefined); setEditingBuyer(false); }}>Đóng</Button>
      </Space> : null}>
      {preview && <Space direction="vertical" size="middle" style={{ width: "100%" }}>
        {preview.warnings.map(w => <Alert key={w} type="warning" message={w} />)}
        {preview.demo_run && (
          <Alert type={preview.demo_run.tax_status === 4 ? "success" : "info"} showIcon
            message={`Lượt Mắt Bão DEMO · ${preview.demo_run.number ? "Số " + preview.demo_run.number : demoPhases[preview.demo_run.phase]}`}
            description={[preview.demo_run.ref, preview.demo_run.tax_code && "Mã CQT DEMO: " + preview.demo_run.tax_code].filter(Boolean).join(" · ")} />
        )}
        <Descriptions bordered size="small" column={1} items={[
          { key: "seller", label: "Người bán", children: [preview.seller?.name, preview.seller?.tax_code, preview.seller?.address].filter(Boolean).join(" · ") || "—" },
          { key: "buyer", label: "Người mua", children: <Space wrap>
            <span>{[preview.customer.name, preview.customer.tax_code, preview.customer.address,
              preview.customer.contact_name, preview.customer.phone, preview.customer.email].filter(Boolean).join(" · ") || "Khách lẻ"}</span>
            {preview.invoice.status === "DRAFT" && !editingBuyer && (
              <Button size="small" onClick={() => { setEditBuyer(buyerFromSnapshot(preview.customer)); setEditingBuyer(true); }}>
                Sửa người mua
              </Button>
            )}
          </Space> },
          { key: "profile", label: "Cấu hình khi lập", children: [preview.connection?.name, preview.connection?.provider,
            preview.connection?.template, preview.connection?.invoice_series].filter(Boolean).join(" · ") || "—" },
          { key: "pay", label: "Thanh toán", children: ({ CASH: "Tiền mặt", BANK: "Chuyển khoản", DEBT: "Ghi nợ" } as Record<string,string>)[preview.current_payment_method ?? preview.payment_method] || "—" },
          { key: "number", label: "Hóa đơn", children: [
            preview.invoice.environment === "DEMO" ? "DEMO" : null,
            preview.invoice.template_code && ("Mẫu " + preview.invoice.template_code),
            preview.invoice.invoice_series,
            preview.invoice.invoice_number && ("Số " + preview.invoice.invoice_number),
            preview.invoice.issued_at,
            preview.invoice.tax_authority_code && ("Mã CQT: " + preview.invoice.tax_authority_code),
          ].filter(Boolean).join(" · ") || "—" }
        ]} />
        {editingBuyer && preview.invoice.status === "DRAFT" && (
          <Card size="small" title="Cập nhật thông tin người mua">
            <Space direction="vertical" size="small" style={{ width: "100%" }}>
              <InvoiceBuyer value={editBuyer} onChange={setEditBuyer} disabled={saving} />
              <Space>
                <Button type="primary" loading={saving} onClick={() => void saveBuyer()}>Lưu người mua</Button>
                <Button disabled={saving} onClick={() => setEditingBuyer(false)}>Hủy</Button>
              </Space>
            </Space>
          </Card>
        )}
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
      </Space>}
    </Modal>
  </Card>;
}
