import { useEffect, useRef, useState } from "react";
import { Alert, Button, Input, Modal, Space, Table, Typography } from "antd";
import type { TableProps } from "antd";
import { clockPosAttendance, getPosAttendance } from "./api";
import { attendanceLabel, displayClock, displayDate, formatMinutes } from "./employeeFormat";
import type { PosAttendanceRow } from "./employeeTypes";

export default function PosAttendance({ onClose }: { onClose: () => void }) {
  const [rows, setRows] = useState<PosAttendanceRow[]>([]);
  const [day, setDay] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const submitLock = useRef(false);

  async function load() {
    setLoading(true);
    setError("");
    try {
      const response = await getPosAttendance();
      setRows(response.rows);
      setDay(response.work_date);
    } catch (failure) {
      setRows([]);
      setError((failure as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  const keyword = query.trim().toLocaleLowerCase("vi");
  const filtered = rows.filter((row) =>
    row.employee_name.toLocaleLowerCase("vi").includes(keyword) || row.employee_id.toLowerCase().includes(keyword)
  );
  const selected = filtered.find((row) => row.employee_id === selectedId);

  async function clock() {
    if (submitLock.current || !selected?.next_action) return;
    const action = selected.next_action;
    submitLock.current = true;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const result = await clockPosAttendance(selected, action);
      setRows((before) => before.map((row) => row.employee_id === result.employee_id
        ? { ...result, next_action: result.clock_out ? null : "OUT" } : row));
      const time = displayClock(action === "IN" ? result.clock_in : result.clock_out, result.work_date);
      setNotice(action === "IN"
        ? `${result.employee_name} · Đã vào làm lúc ${time}.`
        : `${result.employee_name} · Đã tan làm lúc ${time} · ${formatMinutes(result.paid_minutes)}.`);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setSaving(false);
      submitLock.current = false;
    }
  }

  const columns: TableProps<PosAttendanceRow>["columns"] = [
    { title: "Nhân viên", render: (_, row) => <Button type="link" disabled={saving} onClick={() => {
      setSelectedId(row.employee_id); setNotice("");
    }}>{row.employee_name} · {row.employee_id}</Button> },
    { title: "Giờ vào", render: (_, row) => displayClock(row.clock_in, row.work_date) },
    { title: "Giờ ra", render: (_, row) => displayClock(row.clock_out, row.work_date) },
    { title: "Trạng thái", render: (_, row) => attendanceLabel(row, true) }
  ];

  return <Modal open width={740} title="Chấm công" closable={!saving} maskClosable={!saving} keyboard={!saving}
    onCancel={saving ? undefined : onClose}
    footer={<Space>
      <Button onClick={onClose} disabled={saving}>Đóng</Button>
      <Button type="primary" disabled={!selected?.next_action || loading} loading={saving} onClick={() => void clock()}>
        {selected?.next_action === "OUT" ? "Tan làm" : selected?.next_action === "IN" ? "Vào làm" : "Chọn nhân viên"}
      </Button>
    </Space>}>
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      {day && <Typography.Text type="secondary">Ngày công {displayDate(day)} · Chọn nhân viên để chấm công.</Typography.Text>}
      <Input.Search allowClear placeholder="Tìm tên hoặc mã nhân viên" value={query}
        onChange={(event) => setQuery(event.target.value)} />
      {error && <Alert type="error" showIcon message={error} action={<Button disabled={saving} onClick={() => void load()}>Tải lại</Button>} />}
      {notice && <Alert type="success" showIcon message={notice} />}
      <Table rowKey="employee_id" columns={columns} dataSource={filtered} loading={loading}
        rowSelection={{
          type: "radio", selectedRowKeys: selected ? [selected.employee_id] : [],
          getCheckboxProps: () => ({ disabled: saving }),
          onChange: ([key]) => { setSelectedId(key ? String(key) : undefined); setNotice(""); }
        }}
        size="small" scroll={{ x: 530, y: 335 }} pagination={false} locale={{ emptyText: "Không có nhân viên." }} />
      {selected?.work_date && selected.work_date !== day &&
        <Typography.Text type="secondary">Ngày công của lượt đang chọn: {displayDate(selected.work_date)}.</Typography.Text>}
    </Space>
  </Modal>;
}
