import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button, Form, Input, Modal, Select, Space, Spin, Table, Tag, Typography, message } from "antd";
import type { TableProps } from "antd";
import { LeftOutlined, RightOutlined } from "@ant-design/icons";
import { getAttendance, getAttendanceMonth, updateAttendance, updateAttendanceShift } from "./api";
import { attendanceLabel, displayClock, displayDate, formatMinutes, formatWorkdays, shiftRange, shopToday } from "./employeeFormat";
import type { AttendanceDay, AttendanceEdit, AttendanceMonth, AttendanceMonthDay, AttendanceRow } from "./employeeTypes";
import "./AttendanceCalendar.css";

type EditForm = Pick<AttendanceEdit, "state" | "clock_in" | "clock_out">;

const WEEKDAYS = ["T2", "T3", "T4", "T5", "T6", "T7", "CN"];

function shiftMonth(month: string, delta: number) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function monthLabel(month: string) {
  const [y, m] = month.split("-");
  return `Tháng ${Number(m)}/${y}`;
}

export default function AttendancePage() {
  const initialToday = shopToday();
  const [month, setMonth] = useState(() => initialToday.slice(0, 7));
  const [day, setDay] = useState(initialToday);
  const [monthData, setMonthData] = useState<AttendanceMonth>();
  const [monthLoading, setMonthLoading] = useState(true);
  const [monthError, setMonthError] = useState("");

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
  const detailRef = useRef<HTMLDivElement>(null);

  const today = data?.today ?? monthData?.today ?? initialToday;
  const currentMonth = today.slice(0, 7);

  useEffect(() => {
    let active = true;
    setMonthLoading(true);
    setMonthError("");
    void getAttendanceMonth(month).then((value) => {
      if (active) setMonthData(value);
    }).catch((failure: Error) => {
      if (active) {
        setMonthData(undefined);
        setMonthError(failure.message);
      }
    }).finally(() => { if (active) setMonthLoading(false); });
    return () => { active = false; };
  }, [month, refresh]);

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

  function selectDay(target: string) {
    setDay(target);
    requestAnimationFrame(() => {
      detailRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }

  function goToMonth(nextMonth: string) {
    setMonth(nextMonth);
    if (day.slice(0, 7) !== nextMonth) {
      const candidate = nextMonth === currentMonth ? today : `${nextMonth}-01`;
      if (candidate <= today) setDay(candidate);
    }
  }

  const leadingBlanks = useMemo(() => {
    const [y, m] = month.split("-").map(Number);
    const weekday = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
    return (weekday + 6) % 7; // Monday = 0, Sunday = 6
  }, [month]);

  const calendarDays = useMemo<AttendanceMonthDay[]>(() => {
    if (monthData && monthData.month === month) return monthData.days;
    const [y, m] = month.split("-").map(Number);
    const count = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return Array.from({ length: count }, (_, idx) => ({
      date: `${month}-${String(idx + 1).padStart(2, "0")}`,
      total_staff: 0,
      present_count: 0,
      pending_count: 0,
      absent_count: 0,
      unrecorded_count: 0,
      total_minutes: 0
    }));
  }, [monthData, month]);

  const columns: TableProps<AttendanceRow>["columns"] = [
    { title: "Nhân viên", dataIndex: "employee_name", render: (_, row) => <>{row.employee_name} · {row.employee_id}</> },
    { title: "Giờ vào", render: (_, row) => displayClock(row.clock_in, row.work_date) },
    { title: "Giờ ra", render: (_, row) => displayClock(row.clock_out, row.work_date) },
    { title: "Giờ công", render: (_, row) => formatMinutes(row.paid_minutes) },
    { title: "Ngày công", align: "right", render: (_, row) => formatWorkdays(row.paid_minutes) },
    { title: "Trạng thái", render: (_, row) => <Tag color={
      row.state === "PRESENT" ? row.paid_minutes === null ? "gold" : "green" : row.state === "ABSENT" ? "red" : undefined
    }>{attendanceLabel(row)}</Tag> },
    { title: "Nguồn", render: (_, row) => row.source ?? "—" },
    { title: "", align: "right", render: (_, row) =>
      <Button type="link" disabled={loading || day > today} onClick={() => setEdit(row)}>Sửa công</Button> }
  ];

  const keyword = query.trim().toLocaleLowerCase("vi");
  const allRows = data?.rows ?? [];
  const rows = allRows.filter((row) =>
    row.employee_name.toLocaleLowerCase("vi").includes(keyword) || row.employee_id.toLowerCase().includes(keyword)
  );
  const dayStats = useMemo(() => {
    let present = 0;
    let pending = 0;
    let absent = 0;
    let minutes = 0;
    for (const row of allRows) {
      if (row.state === "PRESENT") {
        present += 1;
        if (row.paid_minutes === null) pending += 1;
        else minutes += row.paid_minutes;
      } else if (row.state === "ABSENT") {
        absent += 1;
      }
    }
    return { present, pending, absent, minutes };
  }, [allRows]);

  const effectiveShiftStart = data?.shift_start ?? monthData?.shift_start;
  const shiftEnd = effectiveShiftStart ? shiftRange(day, effectiveShiftStart)[1] : null;

  return <>
    {contextHolder}
    <div className="page-heading">
      <div><Typography.Title level={2}>Chấm công</Typography.Title>
        <Typography.Text type="secondary">Mặc định 8 giờ/ngày
          {effectiveShiftStart && shiftEnd && ` · ${effectiveShiftStart}–${shiftEnd.slice(11, 16)}${shiftEnd.slice(0, 10) !== day ? " hôm sau" : ""}`}
        </Typography.Text></div>
      <Button disabled={!effectiveShiftStart} onClick={() => { setShiftStart(effectiveShiftStart ?? ""); setSettings(true); }}>Giờ làm mặc định</Button>
    </div>

    <div className="ac-card">
      <div className="ac-bar">
        <div className="ac-nav">
          <Button icon={<LeftOutlined />} aria-label="Tháng trước" onClick={() => goToMonth(shiftMonth(month, -1))} />
          <span className="ac-month-title">{monthLabel(month)}</span>
          <Button icon={<RightOutlined />} aria-label="Tháng sau" disabled={month >= currentMonth}
            onClick={() => goToMonth(shiftMonth(month, 1))} />
          <Input type="month" aria-label="Chọn tháng chấm công" value={month} max={currentMonth}
            onChange={(event) => { if (/^\d{4}-\d{2}$/.test(event.target.value)) goToMonth(event.target.value); }}
            style={{ width: 145 }} />
          <Button onClick={() => { setMonth(currentMonth); selectDay(today); }}>Hôm nay</Button>
          <Button onClick={() => setRefresh((current) => current + 1)}>Tải lại</Button>
        </div>
        <div className="ac-legend">
          <span className="ac-legend-item"><i className="ac-dot is-present" />Có công</span>
          <span className="ac-legend-item"><i className="ac-dot is-pending" />Thiếu giờ ra</span>
          <span className="ac-legend-item"><i className="ac-dot is-absent" />Không công</span>
          <span className="ac-legend-item"><i className="ac-dot is-unrecorded" />Chưa ghi nhận</span>
        </div>
      </div>

      {monthError && <Alert type="error" showIcon message={monthError} style={{ marginBottom: 10 }} />}

      <Spin spinning={monthLoading}>
        <div className="ac-grid">
          {WEEKDAYS.map((label, idx) => (
            <div key={label} className={idx >= 5 ? "ac-weekday is-weekend" : "ac-weekday"}>{label}</div>
          ))}
          {Array.from({ length: leadingBlanks }).map((_, idx) => (
            <div key={`blank-${idx}`} className="ac-cell-empty" />
          ))}
          {calendarDays.map((item) => {
            const isFuture = item.date > today;
            const isToday = item.date === today;
            const isSelected = item.date === day;
            const cls = [
              "ac-cell",
              isSelected ? "is-selected" : "",
              isToday ? "is-today" : "",
              isFuture ? "is-future" : ""
            ].filter(Boolean).join(" ");
            const donePresent = item.present_count - item.pending_count;
            return (
              <button
                key={item.date}
                type="button"
                className={cls}
                disabled={isFuture}
                aria-pressed={isSelected}
                onClick={() => selectDay(item.date)}
              >
                <div className="ac-cell-top">
                  <span className="ac-day-num">{Number(item.date.slice(8, 10))}</span>
                  {!isFuture && item.total_minutes > 0 && (
                    <span className="ac-workdays">{formatWorkdays(item.total_minutes)} công</span>
                  )}
                </div>
                {!isFuture && item.total_staff > 0 && (
                  <div className="ac-badges">
                    {donePresent > 0 && <span className="ac-pill is-present" title="Có công">{donePresent}</span>}
                    {item.pending_count > 0 && <span className="ac-pill is-pending" title="Thiếu giờ ra">{item.pending_count}</span>}
                    {item.absent_count > 0 && <span className="ac-pill is-absent" title="Không công">{item.absent_count}</span>}
                    {item.unrecorded_count > 0 && <span className="ac-pill is-unrecorded" title="Chưa ghi nhận">{item.unrecorded_count}</span>}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      </Spin>
    </div>

    <div ref={detailRef} className="table-card">
      <div className="ac-detail-head">
        <div className="ac-detail-title">
          <h4>Chi tiết ngày {displayDate(day)}</h4>
          {!loading && allRows.length > 0 && (
            <>
              <Tag color="green">Có công: {dayStats.present}</Tag>
              {dayStats.pending > 0 && <Tag color="gold">Thiếu giờ ra: {dayStats.pending}</Tag>}
              {dayStats.absent > 0 && <Tag color="red">Không công: {dayStats.absent}</Tag>}
              <Tag>Tổng: {formatWorkdays(dayStats.minutes)} công</Tag>
            </>
          )}
        </div>
        <Input.Search className="search-box" allowClear placeholder="Tìm tên hoặc mã nhân viên" value={query}
          onChange={(event) => setQuery(event.target.value)} style={{ maxWidth: 280 }} />
      </div>
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 10 }} />}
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
