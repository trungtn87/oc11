import { useEffect, useState } from "react";
import { Alert, Button, Form, Input, Modal, Select, Space, Table, Tag, Typography, message } from "antd";
import type { TableProps } from "antd";
import { getAttendance, updateAttendance, updateAttendanceShift } from "./api";
import { attendanceLabel, displayClock, displayDate, formatMinutes, formatWorkdays, shiftRange, shopToday } from "./employeeFormat";
import type { AttendanceDay, AttendanceEdit, AttendanceRow } from "./employeeTypes";

type EditForm = Pick<AttendanceEdit, "state" | "clock_in" | "clock_out">;

export default function AttendancePage() {
  const [day, setDay] = useState(shopToday);
  const [data, setData] = useState<AttendanceDay>();
  const [query, setQuery] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [edit, setEdit] = useState<AttendanceRow>();
  const [settings, setSettings] = useState(false);
  const [shiftStart, setShiftStart] = useState("");
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm<EditForm>();
  const state = Form.useWatch("state", form);
  const [messageApi, contextHolder] = message.useMessage();
  const today = data?.today ?? shopToday();

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void getAttendance(day).then((value) => {
      if (active) setData(value);
    }).catch((failure: Error) => {
      if (active) {
        setData(undefined);
        setError(failure.message);
      }
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [day, refresh]);

  useEffect(() => {
    const row = edit;
    if (!row) return;
    const [clockIn, clockOut] = shiftRange(row.work_date, row.shift_start);
    form.setFieldsValue({
      state: row.state === "UNRECORDED" ? "PRESENT" : row.state,
      clock_in: row.clock_in ?? (row.state === "PRESENT" ? null : clockIn),
      clock_out: row.clock_out ?? (row.state === "PRESENT" ? null : clockOut)
    });
  }, [edit, form]);

  async function save(values: EditForm) {
    if (!edit) return;
    setSaving(true);
    try {
      await updateAttendance(edit.work_date, edit.employee_id, {
        ...values, expected_revision: edit.revision,
        clock_in: values.state === "PRESENT" ? values.clock_in : null,
        clock_out: values.state === "PRESENT" ? values.clock_out : null
      });
      setEdit(undefined);
      setRefresh((current) => current + 1);
      messageApi.success("Đã lưu chấm công.");
    } catch (failure) {
      messageApi.error((failure as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function saveShift() {
    setSaving(true);
    try {
      await updateAttendanceShift(shiftStart);
      setSettings(false);
      setRefresh((current) => current + 1);
      messageApi.success("Đã lưu giờ làm mặc định.");
    } catch (failure) {
      messageApi.error((failure as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const columns: TableProps<AttendanceRow>["columns"] = [
    { title: "Nhân viên", dataIndex: "employee_name", render: (_, row) => <>{row.employee_name} · {row.employee_id}</> },
    { title: "Giờ vào", render: (_, row) => displayClock(row.clock_in, row.work_date) },
    { title: "Giờ ra", render: (_, row) => displayClock(row.clock_out, row.work_date) },
    { title: "Giờ công", render: (_, row) => formatMinutes(row.paid_minutes) },
    { title: "Ngày công", align: "right", render: (_, row) => formatWorkdays(row.paid_minutes) },
    { title: "Trạng thái", render: (_, row) => <Tag color={
      row.state === "PRESENT" ? row.paid_minutes === null ? "gold" : "green" : undefined
    }>{attendanceLabel(row)}</Tag> },
    { title: "Nguồn", render: (_, row) => row.source ?? "—" },
    { title: "", align: "right", render: (_, row) =>
      <Button type="link" disabled={loading || day > today} onClick={() => setEdit(row)}>Sửa công</Button> }
  ];
  const keyword = query.trim().toLocaleLowerCase("vi");
  const rows = (data?.rows ?? []).filter((row) =>
    row.employee_name.toLocaleLowerCase("vi").includes(keyword) || row.employee_id.toLowerCase().includes(keyword)
  );
  const shiftEnd = data ? shiftRange(day, data.shift_start)[1] : null;

  return <>
    {contextHolder}
    <div className="page-heading">
      <div><Typography.Title level={2}>Chấm công</Typography.Title>
        <Typography.Text type="secondary">Mặc định 8 giờ/ngày
          {data && shiftEnd && ` · ${data.shift_start}–${shiftEnd.slice(11, 16)}${shiftEnd.slice(0, 10) !== day ? " hôm sau" : ""}`}
        </Typography.Text></div>
      <Button disabled={!data} onClick={() => { setShiftStart(data?.shift_start ?? ""); setSettings(true); }}>Giờ làm mặc định</Button>
    </div>
    <div className="toolbar">
      <Input type="date" aria-label="Ngày chấm công" value={day} max={today}
        onChange={(event) => { if (event.target.value) setDay(event.target.value); }} style={{ width: 155 }} />
      <Input.Search className="search-box" allowClear placeholder="Tìm tên hoặc mã nhân viên" value={query}
        onChange={(event) => setQuery(event.target.value)} />
      <Button onClick={() => setRefresh((current) => current + 1)}>Tải lại</Button>
    </div>
    {error && <Alert type="error" showIcon message={error} />}
    <div className="table-card">
      <Table rowKey="employee_id" columns={columns} dataSource={loading ? [] : rows} loading={loading}
        scroll={{ x: 830 }} pagination={{ pageSize: 15 }} locale={{ emptyText: "Không có nhân viên cho ngày này." }} />
    </div>
    <Modal open={!!edit} title={edit ? `Sửa công · ${edit.employee_name}` : "Sửa công"} footer={null}
      onCancel={() => setEdit(undefined)}>
      {edit && <Form form={form} layout="vertical" onFinish={(values) => void save(values)}>
        <Typography.Paragraph type="secondary">{displayDate(edit.work_date)} · Giờ chuẩn từ {edit.shift_start} · 8 giờ</Typography.Paragraph>
        <Form.Item name="state" label="Trạng thái" rules={[{ required: true }]}>
          <Select options={[{ value: "PRESENT", label: "Có công" }, { value: "ABSENT", label: "Không công" },
            { value: "UNRECORDED", label: "Chưa ghi nhận" }]} />
        </Form.Item>
        {(state ?? "PRESENT") === "PRESENT" && <>
          <Form.Item name="clock_in" label="Giờ vào" rules={[{ required: true, message: "Nhập giờ vào." }]}>
            <Input type="datetime-local" step={60} />
          </Form.Item>
          <Form.Item name="clock_out" label="Giờ ra" rules={[{ required: true, message: "Nhập giờ ra." }]}>
            <Input type="datetime-local" step={60} />
          </Form.Item>
        </>}
        <Space><Button type="primary" htmlType="submit" loading={saving}>Lưu chấm công</Button>
          <Button onClick={() => setEdit(undefined)}>Hủy</Button></Space>
      </Form>}
    </Modal>
    <Modal open={settings} title="Giờ làm mặc định" onCancel={() => setSettings(false)}
      okText="Lưu" cancelText="Hủy" confirmLoading={saving}
      okButtonProps={{ disabled: !/^\d{2}:\d{2}$/.test(shiftStart) }} onOk={() => void saveShift()}>
      <Space direction="vertical">
        <label htmlFor="employee-shift-start">Giờ bắt đầu</label>
        <Input id="employee-shift-start" type="time" value={shiftStart} onChange={(event) => setShiftStart(event.target.value)} />
        <Typography.Text type="secondary">Khung giờ dài 8 tiếng. Thay đổi được dùng cho các lượt chấm công mới.</Typography.Text>
      </Space>
    </Modal>
  </>;
}
