import { useEffect, useState } from "react";
import { Alert, Button, Form, Input, Modal, Select, Space, Table, Tag, Typography, message } from "antd";
import type { TableProps } from "antd";
import { createEmployee, getEmployees, stopEmployee, updateEmployee } from "./api";
import { DongInput, parseDong } from "./DongInput";
import { displayDate, formatCurrency, shopToday } from "./employeeFormat";
import type { Employee, EmployeeInput } from "./employeeTypes";

type ProfileForm = { code: string; name: string; start_date: string; monthly_salary: string };

const MAX_MONTHLY_SALARY = 1_000_000_000_000;

function parseSalary(text?: string) {
  const salary = parseDong(text);
  return salary !== null && salary <= MAX_MONTHLY_SALARY ? salary : null;
}

export default function EmployeesPage() {
  const [rows, setRows] = useState<Employee[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [editing, setEditing] = useState<Employee | null>();
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [form] = Form.useForm<ProfileForm>();
  const salary = parseSalary(Form.useWatch("monthly_salary", form));
  const [messageApi, messageHolder] = message.useMessage();
  const [modalApi, modalHolder] = Modal.useModal();

  async function load() {
    setLoading(true);
    setLoadError("");
    try {
      setRows(await getEmployees());
    } catch (error) {
      setLoadError((error as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  function open(employee: Employee | null) {
    form.resetFields();
    if (employee) {
      form.setFieldsValue({
        code: employee.id,
        name: employee.name,
        start_date: employee.start_date ?? "",
        monthly_salary: String(employee.upcoming_salary ?? employee.monthly_salary ?? "")
      });
    } else {
      form.setFieldValue("start_date", shopToday());
    }
    setEditing(employee);
  }

  async function save(values: ProfileForm) {
    const monthlySalary = parseSalary(values.monthly_salary);
    if (monthlySalary === null || saving) return;
    setSaving(true);
    try {
      const profile: EmployeeInput = { name: values.name, monthly_salary: monthlySalary };
      if (editing) {
        await updateEmployee(editing.id, profile);
      } else {
        await createEmployee({ ...profile, code: values.code, start_date: values.start_date });
      }
      setEditing(undefined);
      messageApi.success("Đã lưu nhân viên.");
      await load();
    } catch (error) {
      messageApi.error((error as Error).message);
    } finally {
      setSaving(false);
    }
  }

  function confirmStop(employee: Employee) {
    modalApi.confirm({
      title: "Ngừng làm?",
      content: `Ngừng chấm giờ vào trên POS cho ${employee.name}. Công và lương đã ghi nhận vẫn tra cứu được.`,
      okText: "Ngừng làm",
      cancelText: "Hủy",
      okButtonProps: { danger: true },
      async onOk() {
        try {
          await stopEmployee(employee.id);
          setEditing(undefined);
          await load();
          messageApi.success("Đã ngừng làm.");
        } catch (error) {
          messageApi.error((error as Error).message);
          throw error;
        }
      }
    });
  }

  const columns: TableProps<Employee>["columns"] = [
    { title: "Mã", dataIndex: "id", width: 115 },
    { title: "Họ và tên", dataIndex: "name", render: (_, employee) =>
      <Button type="link" className="table-link" onClick={() => open(employee)}>{employee.name}</Button> },
    { title: "Lương tháng", align: "right", render: (_, employee) =>
      <Space direction="vertical" size={0}>
        {formatCurrency(employee.monthly_salary)}
        {employee.upcoming_month && <Typography.Text type="secondary">
          Từ {displayDate(employee.upcoming_month).slice(3)}: {formatCurrency(employee.upcoming_salary)}
        </Typography.Text>}
      </Space> },
    { title: "Ngày bắt đầu", dataIndex: "start_date", width: 145, render: (value) => value ? displayDate(value) : "—" },
    { title: "Trạng thái", width: 135, render: (_, employee) =>
      <Tag color={employee.is_active ? "green" : undefined}>{employee.is_active ? "Đang làm" : "Đã ngừng"}</Tag> }
  ];
  const keyword = query.trim().toLocaleLowerCase("vi");
  const filtered = rows.filter((row) =>
    (filter === "all" || row.is_active === (filter === "active")) &&
    (row.name.toLocaleLowerCase("vi").includes(keyword) || row.id.toLowerCase().includes(keyword))
  );

  return <>
    {messageHolder}{modalHolder}
    <div className="page-heading">
      <div><Typography.Title level={2}>Danh sách nhân viên</Typography.Title>
        <Typography.Text type="secondary">Hồ sơ, trạng thái làm việc và lương tháng.</Typography.Text></div>
      <Button type="primary" size="large" onClick={() => open(null)}>+ Thêm nhân viên</Button>
    </div>
    <div className="toolbar">
      <Input.Search className="search-box" allowClear placeholder="Tìm tên hoặc mã nhân viên" value={query}
        onChange={(event) => setQuery(event.target.value)} />
      <Select aria-label="Trạng thái nhân viên" value={filter} onChange={setFilter} options={[
        { value: "all", label: "Tất cả trạng thái" }, { value: "active", label: "Đang làm" },
        { value: "stopped", label: "Đã ngừng" }
      ]} />
    </div>
    {loadError && <Alert type="error" showIcon message={loadError} action={<Button onClick={() => void load()}>Tải lại</Button>} />}
    <div className="table-card">
      <Table rowKey="id" columns={columns} dataSource={filtered} loading={loading}
        locale={{ emptyText: "Không có nhân viên." }} scroll={{ x: 650 }} pagination={{ pageSize: 15 }} />
    </div>
    <Modal open={editing !== undefined} width={600} title={editing ? "Sửa nhân viên" : "Thêm nhân viên"}
      onCancel={saving ? undefined : () => setEditing(undefined)} footer={null} forceRender
      closable={!saving} maskClosable={!saving} keyboard={!saving}>
      <Form layout="vertical" form={form} onFinish={(values) => void save(values)}>
        <Form.Item name="code" label="Mã nhân viên" rules={[
          { required: true, message: "Nhập mã nhân viên." },
          { pattern: /^[A-Za-z0-9_-]{1,24}$/, message: "Dùng tối đa 24 chữ, số, dấu gạch ngang hoặc gạch dưới." }
        ]}><Input disabled={!!editing} /></Form.Item>
        <Form.Item name="name" label="Họ và tên" rules={[
          { required: true, whitespace: true, max: 100, message: "Nhập họ và tên (tối đa 100 ký tự)." }
        ]}><Input /></Form.Item>
        <Form.Item name="start_date" label="Ngày bắt đầu làm" rules={[{ required: !editing, message: "Chọn ngày bắt đầu làm." }]}>
          <Input type="date" disabled={!!editing} />
        </Form.Item>
        <Form.Item name="monthly_salary" label={editing?.upcoming_salary != null ? "Lương tháng đã lên lịch" : "Lương tháng (₫)"}
          extra={editing?.monthly_salary != null && editing.is_active ? "Thay đổi lương áp dụng từ đầu tháng sau." : undefined}
          rules={[{
            required: true, type: "number", transform: parseSalary,
            message: `Nhập số đồng nguyên từ 0 đến ${formatCurrency(MAX_MONTHLY_SALARY)}, ví dụ 9.000.000.`
          }]}>
          <DongInput controls={false} disabled={editing?.is_active === false && editing.monthly_salary !== null}
            style={{ width: "100%" }} />
        </Form.Item>
        <Space wrap>
          <Button type="primary" htmlType="submit" loading={saving} disabled={salary === null}>Lưu</Button>
          <Button disabled={saving} onClick={() => setEditing(undefined)}>Hủy</Button>
          {editing?.is_active && <Button danger disabled={saving} onClick={() => confirmStop(editing)}>Ngừng làm</Button>}
        </Space>
      </Form>
    </Modal>
  </>;
}
