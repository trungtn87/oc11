import { useEffect, useRef, useState } from "react";
import { Alert, Button, Checkbox, Input, Modal, Space, Table, Typography } from "antd";
import type { TableProps } from "antd";
import { getPosAttendanceDay, savePosAttendanceDay } from "./api";
import { attendanceLabel, displayClock, displayDate, shiftRange } from "./employeeFormat";
import type { PosAttendanceDay, PosAttendanceRow } from "./employeeTypes";

type Draft = { working: boolean; clockIn: string; clockOut: string };

function makeDrafts(rows: PosAttendanceRow[], defaultPresent: boolean) {
  return new Map(rows.map((row) => {
    const [start, end] = shiftRange(row.work_date, row.shift_start);
    return [row.employee_id, {
      // Where unrecorded days count as full pay, saving must not turn them into days off.
      working: row.state === "PRESENT" || (defaultPresent && row.state === "UNRECORDED"),
      clockIn: row.clock_in ?? start,
      clockOut: row.clock_out ?? end,
    }];
  }));
}

export default function PosAttendance({ onClose }: { onClose: () => void }) {
  const [attendance, setAttendance] = useState<PosAttendanceDay>();
  const [drafts, setDrafts] = useState<Map<string, Draft>>(new Map());
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const submitLock = useRef(false);

  function showDay(value: PosAttendanceDay) {
    setAttendance(value);
    setDrafts(makeDrafts(value.rows, value.default_present));
  }

  async function load() {
    setLoading(true);
    setError("");
    setNotice("");
    try {
      showDay(await getPosAttendanceDay());
    } catch (failure) {
      setAttendance(undefined);
      setError((failure as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);

  function changeDraft(id: string, values: Partial<Draft>) {
    setNotice("");
    setDrafts((previous) => {
      const current = previous.get(id);
      if (!current) return previous;
      return new Map(previous).set(id, { ...current, ...values });
    });
  }

  const rows = attendance?.rows ?? [];
  const keyword = query.trim().toLocaleLowerCase("vi");
  const filtered = rows.filter((row) =>
    row.employee_name.toLocaleLowerCase("vi").includes(keyword) || row.employee_id.toLowerCase().includes(keyword)
  );
  const editable = rows.filter((row) => row.editable);
  const workingCount = editable.filter((row) => drafts.get(row.employee_id)?.working).length;
  const absentCount = editable.length - workingCount;

  async function save() {
    if (!attendance || submitLock.current || loading || !editable.length) return;
    const entries = [];
    for (const row of editable) {
      const draft = drafts.get(row.employee_id);
      if (!draft) return;
      if (draft.working && (!draft.clockIn || !draft.clockOut || draft.clockIn >= draft.clockOut)) {
        setError(`${row.employee_name}: Giờ ra phải sau giờ vào.`);
        return;
      }
      entries.push({
        employee_id: row.employee_id,
        expected_revision: row.revision,
        clock_in: draft.working ? draft.clockIn : null,
        clock_out: draft.working ? draft.clockOut : null,
      });
    }

    submitLock.current = true;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      showDay(await savePosAttendanceDay(attendance.work_date, attendance.shift_start, entries));
      setNotice(`Đã lưu chấm công · ${workingCount} đi làm · ${absentCount} nghỉ làm.`);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setSaving(false);
      submitLock.current = false;
    }
  }

  function timeInput(row: PosAttendanceRow, field: "clockIn" | "clockOut", label: string) {
    if (!row.editable) return displayClock(field === "clockIn" ? row.clock_in : row.clock_out, row.work_date);
    const draft = drafts.get(row.employee_id);
    const [, shiftEnd] = shiftRange(row.work_date, row.shift_start);
    const withDate = [shiftEnd, row.clock_in, row.clock_out].some((time) =>
      time && time.slice(0, 10) !== row.work_date);
    const time = draft?.[field] ?? "";
    return <Input type={withDate ? "datetime-local" : "time"} step={60}
      aria-label={`${label} · ${row.employee_name}`}
      disabled={!draft?.working || loading || saving}
      value={withDate ? time : time.slice(11, 16)}
      onChange={(event) => {
        const value = event.target.value;
        changeDraft(row.employee_id, {
          [field]: value && !withDate ? row.work_date + "T" + value : value,
        });
      }} />;
  }

  const columns: TableProps<PosAttendanceRow>["columns"] = [
    { title: "Đi làm", width: 75, align: "center", render: (_, row) => <Checkbox
      aria-label={`Đi làm · ${row.employee_name}`}
      checked={drafts.get(row.employee_id)?.working ?? false}
      disabled={!row.editable || loading || saving}
      onChange={(event) => changeDraft(row.employee_id, { working: event.target.checked })} /> },
    { title: "Nhân viên", render: (_, row) => <Space direction="vertical" size={0}>
      <Typography.Text strong>{row.employee_name} · {row.employee_id}</Typography.Text>
      {!row.editable && <Typography.Text type="secondary">
        {attendanceLabel(row)}{row.source === "WEB" ? " · Web quản lý" : " · Đã ngừng làm"}
      </Typography.Text>}
    </Space> },
    { title: "Giờ vào", width: 195, render: (_, row) => timeInput(row, "clockIn", "Giờ vào") },
    { title: "Giờ ra", width: 195, render: (_, row) => timeInput(row, "clockOut", "Giờ ra") },
  ];

  return <Modal open width={880} title="Chấm công" closable={!saving} maskClosable={!saving} keyboard={!saving}
    onCancel={saving ? undefined : onClose}
    footer={<Space wrap>
      {editable.length > 0 && <Typography.Text type="secondary" role="status">
        Sẽ lưu {workingCount} đi làm · {absentCount} nghỉ làm
      </Typography.Text>}
      <Button onClick={onClose} disabled={saving}>Đóng</Button>
      <Button type="primary" disabled={!editable.length || loading} loading={saving} onClick={() => void save()}>
        Lưu chấm công
      </Button>
    </Space>}>
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      {attendance && <Typography.Text type="secondary">
        Ngày công {displayDate(attendance.work_date)} · Tích người đi làm. Bỏ tích để lưu nghỉ làm.
      </Typography.Text>}
      <Input.Search allowClear placeholder="Tìm tên hoặc mã nhân viên" value={query}
        onChange={(event) => setQuery(event.target.value)} />
      {keyword && <Typography.Text type="secondary">
        Tìm thấy {filtered.length}/{rows.length} nhân viên. Nút lưu áp dụng cho cả danh sách.
      </Typography.Text>}
      {error && <Alert type="error" showIcon message={error} action={<Button disabled={saving} onClick={() => void load()}>Tải lại</Button>} />}
      {notice && <Alert type="success" showIcon message={notice} />}
      <Table rowKey="employee_id" columns={columns} dataSource={filtered} loading={loading}
        size="small" scroll={{ x: 650, y: 335 }} pagination={false} locale={{ emptyText: "Không có nhân viên." }} />
    </Space>
  </Modal>;
}
