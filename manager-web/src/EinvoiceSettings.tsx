import { useEffect, useState } from "react";
import { Alert, Button, Card, Form, Input, Modal, Select, Space, Switch, Table, Tag, Typography, message } from "antd";
import { ReloadOutlined } from "@ant-design/icons";
import { MatBaoTest } from "./MatBaoTest";
import { request } from "./api";

type Settings = {
  enabled: boolean;
  seller_name: string;
  company_tax_code: string;
  seller_address: string;
  connection_id: number | null;
  warning?: string | null;
};

type MatBaoEnvConfig = {
  mode: "DEMO" | "PRODUCTION";
  api_url: string;
  tax_code: string;
  username: string;
  template_code: string;
  invoice_series: string;
  has_password: boolean;
  ready: boolean;
  seller_name?: string;
  seller_tax_code?: string;
  warning?: string | null;
  notice?: string | null;
  read_error?: string | null;
  preserved_backup?: string | null;
  env_path: string;
  file_exists: boolean;
};

type MatBaoEnvForm = {
  mode: "DEMO" | "PRODUCTION";
  api_url: string;
  tax_code: string;
  username: string;
  password?: string;
  template_code: string;
  invoice_series: string;
};

type MatBaoTestResult = {
  ok: boolean;
  mode: "DEMO" | "PRODUCTION";
  api_url: string;
  template_code: string;
  invoice_series: string;
  year: string;
  remaining: number;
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
const matbaoEnvUrl = "/api/einvoice/matbao-config";
const DEMO_URL = "https://demo-api-hddt.matbao.in:11443/api/";
const required = [{ required: true, whitespace: true, message: "Vui lòng nhập thông tin." }];
const errorText = (err: unknown) => err instanceof Error ? err.message : "Không thể tải cấu hình.";

function isMatBaoEnvConfig(value: unknown): value is MatBaoEnvConfig {
  return Boolean(
    value && typeof value === "object" && !Array.isArray(value) &&
    typeof (value as MatBaoEnvConfig).mode === "string"
  );
}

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
      if (result.warning) {
        api.warning(result.warning);
      } else {
        api.success(result.enabled ? "Đã bật nhận yêu cầu HĐĐT." : "Đã tắt nhận yêu cầu HĐĐT.");
      }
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
      {data.warning && <Alert showIcon type="warning" message={data.warning} style={{ marginBottom: 16 }} />}
      <Alert showIcon type="info" message="Chỉ lưu yêu cầu cho đến khi bạn bấm phát hành."
        description="Thiết lập API Mắt Bão (.env cục bộ) trong tab Kết nối HĐĐT. Thanh toán thường luôn hoạt động." />
      <Button type="primary" htmlType="submit" loading={saving} style={{ marginTop: 20 }}>Lưu thay đổi</Button>
    </Form>}
  </Card>;
}

function MatBaoEnvCard() {
  const [envCfg, setEnvCfg] = useState<MatBaoEnvConfig | null>(null);
  const [loadError, setLoadError] = useState("");
  const [envForm] = Form.useForm<MatBaoEnvForm>();
  const [savingEnv, setSavingEnv] = useState(false);
  const [testingEnv, setTestingEnv] = useState(false);
  const [testResult, setTestResult] = useState<MatBaoTestResult | null>(null);
  const [testError, setTestError] = useState("");
  const [modal, modalContext] = Modal.useModal();
  const [api, holder] = message.useMessage();

  async function loadEnv(notify = false) {
    try {
      const raw = await request<unknown>(matbaoEnvUrl);
      if (!isMatBaoEnvConfig(raw)) return;
      setEnvCfg(raw);
      setLoadError("");
      envForm.setFieldsValue({
        mode: raw.mode,
        api_url: raw.api_url,
        tax_code: raw.tax_code,
        username: raw.username,
        password: "",
        template_code: raw.template_code,
        invoice_series: raw.invoice_series,
      });
      if (notify) api.success("Đã tải lại từ file einvoice.env.");
    } catch (err) {
      const msg = errorText(err);
      setLoadError(msg);
      if (notify) api.error(msg);
    }
  }

  useEffect(() => { void loadEnv(false); }, []);

  async function doSaveEnv(values: MatBaoEnvForm) {
    setSavingEnv(true);
    setTestResult(null);
    setTestError("");
    try {
      const body: Record<string, unknown> = {
        mode: values.mode,
        api_url: values.api_url.trim(),
        tax_code: (values.tax_code ?? "").trim(),
        username: (values.username ?? "").trim(),
        template_code: values.template_code.trim(),
        invoice_series: values.invoice_series.trim(),
      };
      if (values.password && values.password.length > 0) {
        body.password = values.password;
      }
      const updated = await request<MatBaoEnvConfig>(matbaoEnvUrl, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      setEnvCfg(updated);
      envForm.setFieldValue("password", "");
      if (updated.preserved_backup) {
        api.success(`Đã lưu cấu hình mới vào einvoice.env (bản sao file cũ: ${updated.preserved_backup}).`);
        if (updated.warning) api.warning(updated.warning);
      } else if (updated.warning) {
        api.warning(updated.warning);
      } else {
        api.success("Đã lưu cấu hình vào einvoice.env.");
      }
    } catch (err) {
      api.error(errorText(err));
    } finally {
      setSavingEnv(false);
    }
  }

  function saveEnv(values: MatBaoEnvForm) {
    if (envCfg?.read_error) {
      modal.confirm({
        title: "Ghi đè file einvoice.env đang lỗi mã hóa?",
        content:
          "File einvoice.env hiện tại không đọc được do sai mã hóa. OC11 sẽ lưu bản sao dự phòng của file cũ ngay trong thư mục dữ liệu trước khi ghi cấu hình UTF-8 mới. Bạn có muốn tiếp tục?",
        okText: "Lưu cấu hình mới",
        cancelText: "Quay lại",
        onOk: () => doSaveEnv(values),
      });
      return;
    }
    void doSaveEnv(values);
  }

  async function testConnection() {
    setTestingEnv(true);
    setTestResult(null);
    setTestError("");
    try {
      const res = await request<MatBaoTestResult>(matbaoEnvUrl + "/test", {
        method: "POST",
        timeoutMs: 80000,
      });
      setTestResult(res);
    } catch (err) {
      setTestError(errorText(err));
    } finally {
      setTestingEnv(false);
    }
  }

  if (!envCfg) {
    if (!loadError) return null;
    return (
      <Card title="Cấu hình API Mắt Bão cục bộ (einvoice.env)">
        {holder}
        <Alert
          type="error"
          showIcon
          message="Không tải được cấu hình einvoice.env"
          description={loadError}
          action={<Button size="small" onClick={() => void loadEnv(true)}>Thử lại</Button>}
        />
      </Card>
    );
  }

  return (
    <Card title="Cấu hình API Mắt Bão cục bộ (einvoice.env)">
      {holder}{modalContext}
      <Space direction="vertical" size="middle" style={{ width: "100%" }}>
        <Space size={8} wrap>
          <Tag color={envCfg.mode === "PRODUCTION" ? "green" : "blue"} style={{ marginInlineEnd: 0 }}>
            {envCfg.mode === "PRODUCTION" ? "Chính thức" : "Thử nghiệm (DEMO)"}
          </Tag>
          <Tag color={envCfg.read_error ? "red" : envCfg.ready ? "green" : "orange"} style={{ marginInlineEnd: 0 }}>
            {envCfg.read_error ? "File lỗi mã hóa" : envCfg.ready ? "Đã cấu hình đủ" : "Chưa đủ thông tin"}
          </Tag>
          <Button
            size="small"
            icon={<ReloadOutlined aria-hidden="true" />}
            onClick={() => void loadEnv(true)}
            disabled={savingEnv || testingEnv}
          >
            Tải lại từ file
          </Button>
        </Space>
        {envCfg.read_error && (
          <Alert
            type="error"
            showIcon
            message="File einvoice.env bị lỗi mã hóa / không đọc được"
            description={envCfg.read_error}
          />
        )}
        {envCfg.warning && envCfg.warning !== envCfg.read_error && (
          <Alert type="error" showIcon message={envCfg.warning} />
        )}
        {!envCfg.read_error && !envCfg.warning && envCfg.notice && (
          <Alert type="info" showIcon message={envCfg.notice} />
        )}
        <Alert
          type="info"
          showIcon
          message="Lưu cục bộ trên máy thu ngân — không đồng bộ lên cloud"
          description={
            <>
              Đường dẫn file: <Typography.Text code>{envCfg.env_path}</Typography.Text>
              {" — "}bạn có thể sửa trực tiếp bằng Notepad hoặc cập nhật ở biểu mẫu dưới. Thay đổi có hiệu lực ngay, không cần sửa code.
            </>
          }
        />

        <Form
          form={envForm}
          name="matbao-env-config"
          layout="vertical"
          disabled={savingEnv || testingEnv}
          onFinish={saveEnv}
          style={{ maxWidth: 760 }}
        >
          <Space size="middle" wrap style={{ width: "100%" }}>
            <Form.Item name="mode" label="Chế độ" rules={[{ required: true }]} style={{ width: 210 }}>
              <Select
                options={[
                  { value: "DEMO", label: "Thử nghiệm (DEMO)" },
                  { value: "PRODUCTION", label: "Chính thức (PRODUCTION)" },
                ]}
                onChange={nextMode => {
                  const curUrl = (envForm.getFieldValue("api_url") ?? "").trim();
                  if (nextMode === "DEMO" && curUrl !== DEMO_URL) {
                    envForm.setFieldValue("api_url", DEMO_URL);
                  } else if (nextMode === "PRODUCTION" && curUrl === DEMO_URL) {
                    envForm.setFieldValue("api_url", "");
                  }
                }}
              />
            </Form.Item>
            <Form.Item name="template_code" label="Mẫu số" rules={required} style={{ width: 130 }}>
              <Input maxLength={40} placeholder="VD: 2" />
            </Form.Item>
            <Form.Item name="invoice_series" label="Ký hiệu" rules={required} style={{ width: 180 }}>
              <Input maxLength={40} placeholder="VD: C26MTT / C27MHS" />
            </Form.Item>
          </Space>

          <Form.Item
            name="api_url"
            label="URL API Mắt Bão"
            rules={required}
            extra="Chỉ nhận địa chỉ https:// kết thúc bằng /api/. Khi sang năm đổi ký hiệu hoặc đổi môi trường chỉ cần sửa tại đây."
          >
            <Input maxLength={300} placeholder="VD: https://api-hddt.matbao.in/api/" />
          </Form.Item>

          <Space size="middle" wrap style={{ width: "100%" }}>
            <Form.Item name="tax_code" label="MST người bán" style={{ width: 220 }}>
              <Input maxLength={40} placeholder="VD: 004087006348" />
            </Form.Item>
            <Form.Item name="username" label="Tên đăng nhập API" style={{ width: 260 }}>
              <Input maxLength={256} autoComplete="off" />
            </Form.Item>
            <Form.Item name="password" label="Mật khẩu API" style={{ width: 240 }}>
              <Input.Password
                maxLength={256}
                autoComplete="new-password"
                placeholder={
                  envCfg.has_password
                    ? "Đã lưu (để trống để giữ nguyên)"
                    : "Nhập mật khẩu API"
                }
              />
            </Form.Item>
          </Space>

          <Space wrap>
            <Button type="primary" htmlType="submit" loading={savingEnv}>
              Lưu vào einvoice.env
            </Button>
            <Button
              disabled={!envCfg.ready || savingEnv}
              loading={testingEnv}
              onClick={() => void testConnection()}
            >
              Kiểm tra kết nối
            </Button>
          </Space>
        </Form>

        {testResult && (
          <Alert
            type="success"
            showIcon
            message={`Kết nối thành công (${testResult.mode === "PRODUCTION" ? "Chính thức" : "DEMO"})`}
            description={`Mẫu ${testResult.template_code} / Ký hiệu ${testResult.invoice_series} (năm ${testResult.year}) còn ${testResult.remaining} số hóa đơn.`}
          />
        )}
        {testError && <Alert type="error" showIcon message={testError} />}
      </Space>
    </Card>
  );
}

export function EinvoiceConnections() {
  const [matBao, setMatBao] = useState(false);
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
  return (
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      <MatBaoEnvCard />
      <Card title="Kết nối HĐĐT" extra={<Button type="primary" disabled={!settings}
        onClick={() => setEdit("new")}>Thêm kết nối</Button>}>
        {holder}{context}
        <Space direction="vertical" size="middle" style={{ width: "100%" }}>
          {error && <Alert type="error" message={error} />}
          <Alert type="info" showIcon message="Hồ sơ mẫu / ký hiệu tham chiếu"
            description="Không nhập mật khẩu vào bảng hồ sơ bên dưới. Mật khẩu API Mắt Bão đặt trong mục einvoice.env ở phía trên." />
          <Space wrap align="center">
            <Button type="primary" disabled={!settings} onClick={() => setMatBao(true)}>Thử Mắt Bão 2C26MTT</Button>
            <Typography.Text type="secondary">
              Cửa sổ 2C26MTT cũ dùng để tra cứu và tải các lượt thử năm 2026. Để thử lượt mới, dùng chế độ DEMO ở mục einvoice.env phía trên.
            </Typography.Text>
          </Space>
          {matBao && <MatBaoTest onClose={() => setMatBao(false)} />}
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
      </Card>
    </Space>
  );
}
