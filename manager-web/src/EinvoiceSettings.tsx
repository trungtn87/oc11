import { useEffect, useState } from "react";
import { Alert, Button, Card, Form, Input, Modal, Select, Space, Switch, Table, Tag, Typography, message } from "antd";
import { MatBaoTest } from "./MatBaoTest";
import { SePayTest } from "./SePayTest";
import { request } from "./api";

type Settings = {
  enabled: boolean;
  seller_name: string;
  company_tax_code: string;
  seller_address: string;
  connection_id: number | null;
};

type Profile = {
  name: string;
  provider: string;
  company_tax_code: string;
  template: string;
  invoice_series: string;
  invoice_type: "CASH_REGISTER" | "STANDARD";
  environment: "PRODUCTION" | "SANDBOX";
};
type Connection = Profile & { id: number; revision: number };

const settingsUrl = "/api/einvoice/settings";
const profilesUrl = "/api/einvoice/connections";
const required = [{ required: true, whitespace: true, message: "Vui lòng nhập thông tin." }];
const errorText = (err: unknown) => err instanceof Error ? err.message : "Không thể tải cấu hình.";

export function EinvoiceSettingsPanel() {
  const [data, setData] = useState<Settings>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [api, holder] = message.useMessage();
  useEffect(() => {
    request<Settings>(settingsUrl).then(setData).catch(err => setError(errorText(err)));
  }, []);

  async function save(values: Settings) {
    setSaving(true);
    try {
      const result = await request<Settings>(settingsUrl, { method: "PUT", body: JSON.stringify(values) });
      setData(result);
      api.success(result.enabled ? "Đã bật nhận yêu cầu HĐĐT." : "Đã tắt nhận yêu cầu HĐĐT.");
    } catch (err) { api.error(errorText(err)); }
    finally { setSaving(false); }
  }

  if (error) return <Alert type="error" message={error} />;
  return <Card loading={!data} title="Hóa đơn điện tử" extra={
    <Tag color={data?.enabled ? "green" : undefined}>{data?.enabled ? "Đang bật" : "Đang tắt"}</Tag>
  }>
    {holder}
    {data && <Form name="invoice-settings" layout="vertical" initialValues={data} onFinish={save} disabled={saving} style={{ maxWidth: 720 }}>
      <Form.Item name="enabled" label="Sử dụng hóa đơn điện tử trên POS" valuePropName="checked"
        extra="Khi bật, thu ngân có thể tích Xuất HĐĐT cho từng đơn. Tắt đi vẫn giữ lịch sử và cấu hình.">
        <Switch aria-label="Sử dụng hóa đơn điện tử trên POS" checkedChildren="Bật" unCheckedChildren="Tắt" />
      </Form.Item>
      <Form.Item name="seller_name" label="Tên người bán"><Input maxLength={200} /></Form.Item>
      <Form.Item name="company_tax_code" label="Mã số thuế người bán"
        extra={data.connection_id ? "Bỏ chọn cấu hình trong Kết nối HĐĐT trước khi đổi MST." : undefined}>
        <Input maxLength={40} readOnly={!!data.connection_id} />
      </Form.Item>
      <Form.Item name="seller_address" label="Địa chỉ người bán"><Input maxLength={500} /></Form.Item>
      <Alert showIcon type="info" message="Chỉ lưu yêu cầu, chưa phát hành hóa đơn."
        description="Thiết lập nhà cung cấp riêng trong tab Kết nối HĐĐT. Thanh toán thường luôn hoạt động." />
      <Button type="primary" htmlType="submit" loading={saving} style={{ marginTop: 20 }}>Lưu thay đổi</Button>
    </Form>}
  </Card>;
}

export function EinvoiceConnections() {
  const [matBao, setMatBao] = useState(false);
  const [testing, setTesting] = useState(false);
  const [rows, setRows] = useState<Connection[]>([]);
  const [settings, setSettings] = useState<Settings>();
  const [edit, setEdit] = useState<Connection | "new" | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [modal, context] = Modal.useModal();
  const [api, holder] = message.useMessage();

  async function load() {
    try {
      const [config, profiles] = await Promise.all([
        request<Settings>(settingsUrl), request<Connection[]>(profilesUrl)
      ]);
      setSettings(config);
      setRows(profiles);
      setError("");
    } catch (err) { setError(errorText(err)); }
  }
  useEffect(() => { void load(); }, []);

  async function save(values: Profile) {
    if (!edit) return;
    setSaving(true);
    try {
      const creating = edit === "new";
      await request(creating ? profilesUrl : profilesUrl + "/" + edit.id, {
        method: creating ? "POST" : "PUT",
        body: JSON.stringify(creating ? values : { ...values, revision: edit.revision })
      });
      setEdit(null);
      api.success("Đã lưu cấu hình. Chưa kết nối API.");
      await load();
    } catch (err) { api.error(errorText(err)); }
    finally { setSaving(false); }
  }

  function select(row: Connection | null) {
    modal.confirm({
      title: row ? "Dùng cấu hình " + row.name + "?" : "Bỏ chọn cấu hình?",
      content: "Chỉ áp dụng cho yêu cầu mới. Hồ sơ cũ giữ nguyên. Không gửi hóa đơn đến nhà cung cấp.",
      okText: "Xác nhận", cancelText: "Hủy",
      async onOk() {
        try {
          await request("/api/einvoice/selection", { method: "PUT",
            body: JSON.stringify({ connection_id: row?.id ?? null, revision: row?.revision }) });
          await load();
        } catch (err) { api.error(errorText(err)); await load(); }
      }
    });
  }
  const current = rows.find(row => row.id === settings?.connection_id);
  return <Card title="Kết nối HĐĐT" extra={<Button type="primary" disabled={!settings}
    onClick={() => setEdit("new")}>Thêm kết nối</Button>}>
    {holder}{context}
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      {error && <Alert type="error" message={error} />}
      <Alert type="info" showIcon message="Đơn bán thật chỉ lưu bản nháp"
        description="Thử API Mắt Bão hoặc SePay bằng dữ liệu giả. Không nhập khóa vào hồ sơ kết nối bên dưới." />
      <Space wrap>
        <Button type="primary" disabled={!settings} onClick={() => setMatBao(true)}>Thử Mắt Bão 2C26MTT</Button>
        <Button disabled={!settings} onClick={() => setTesting(true)}>Thử SePay eInvoice</Button>
      </Space>
      {matBao && <MatBaoTest onClose={() => setMatBao(false)} />}
      {testing && <SePayTest onClose={() => setTesting(false)} />}
      <Typography.Text strong>Hồ sơ mới dùng {current ? current.name : "thông tin người bán, chưa chọn nhà cung cấp"}</Typography.Text>
      <Table<Connection> rowKey="id" dataSource={rows} scroll={{ x: 950 }} size="middle"
        locale={{ emptyText: "Chưa có cấu hình kết nối" }} columns={[
          { title: "Tên kết nối", dataIndex: "name" },
          { title: "Nhà cung cấp", dataIndex: "provider" },
          { title: "Môi trường", render: (_, row) => row.environment === "PRODUCTION" ? "Chính thức" : "Thử nghiệm" },
          { title: "MST", dataIndex: "company_tax_code" },
          { title: "Mẫu / Ký hiệu", render: (_, row) => [row.template, row.invoice_series].filter(Boolean).join(" / ") || "—" },
          { title: "Thao tác", render: (_, row) => row.id === settings?.connection_id
            ? <Space><Tag color="green">Đã chọn</Tag><Button onClick={() => select(null)}>Bỏ chọn</Button></Space>
            : <Space><Button onClick={() => setEdit(row)}>Sửa</Button>
              <Button disabled={row.environment !== "PRODUCTION"} onClick={() => select(row)}>Chọn sử dụng</Button></Space> }
        ]} />
      <Typography.Text type="secondary">Chỉ chọn cấu hình chính thức trùng MST người bán. Cấu hình thử nghiệm chỉ dùng để chuẩn bị.</Typography.Text>
    </Space>
    <Modal open={edit !== null} title={edit === "new" ? "Thêm kết nối" : "Sửa cấu hình"} destroyOnHidden
      onCancel={() => !saving && setEdit(null)} footer={null}>
      {edit && <Form name="invoice-connection" layout="vertical" disabled={saving} onFinish={save} initialValues={edit === "new"
        ? { environment: "SANDBOX", invoice_type: "CASH_REGISTER", company_tax_code: settings?.company_tax_code,
          template: "", invoice_series: "" } : edit}>
        <Form.Item name="name" label="Tên kết nối" rules={required}><Input maxLength={100} /></Form.Item>
        <Form.Item name="provider" label="Nhà cung cấp" rules={required}><Input maxLength={100} /></Form.Item>
        <Form.Item name="environment" label="Môi trường"><Select options={[
          { value: "SANDBOX", label: "Thử nghiệm" }, { value: "PRODUCTION", label: "Chính thức" }
        ]} /></Form.Item>
        <Form.Item name="company_tax_code" label="Mã số thuế người bán" rules={required}><Input maxLength={40} /></Form.Item>
        <Form.Item name="invoice_type" label="Loại hóa đơn"><Select options={[
          { value: "CASH_REGISTER", label: "Khởi tạo từ máy tính tiền" }, { value: "STANDARD", label: "Thông thường" }
        ]} /></Form.Item>
        <Form.Item name="template" label="Mẫu số"><Input maxLength={40} /></Form.Item>
        <Form.Item name="invoice_series" label="Ký hiệu"><Input maxLength={40} /></Form.Item>
        <Button htmlType="submit" type="primary" loading={saving}>Lưu kết nối</Button>
      </Form>}
    </Modal>
  </Card>;
}
