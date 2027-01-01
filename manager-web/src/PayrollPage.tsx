import { useEffect, useState } from "react";
import { Alert, Button, Input, Modal, Space, Spin, Typography, message } from "antd";
import { CloseOutlined, LeftOutlined, RightOutlined } from "@ant-design/icons";
import { getPayroll, updateAttendanceShift } from "./api";
import { displayDate, formatCurrency, formatMinutes, formatWorkdays, shiftRange, shopToday, WORK_MINUTES } from "./employeeFormat";
import type { PayrollMonth, PayrollRow } from "./employeeTypes";
import { hasChange, lostMinutes, readMark, type DayMark } from "./payrollDay";
import PayrollDayModal from "./PayrollDayModal";
import SalaryAdvanceModal from "./SalaryAdvanceModal";
import "./PayrollPage.css";

const WEEKDAYS = ["T2", "T3", "T4", "T5", "T6", "T7", "CN"];

function shiftMonth(month: string, delta: number) {
  const [year, number] = month.split("-").map(Number);
  return new Date(Date.UTC(year, number - 1 + delta, 1)).toISOString().slice(0, 7);
}

function tag(mark: DayMark): [string, string] {
  if (mark.off) return ["off", "nghỉ"];
  if (mark.open === "pending") return ["pending", "thiếu giờ ra"];
  if (mark.late && mark.early) return ["late", `muộn ${mark.late}p, sớm ${mark.early}p`];
  return mark.late ? ["late", `muộn ${mark.late}p`] : ["early", `về sớm ${mark.early}p`];
}

function totals(row: PayrollRow, defaultFrom: string) {
  let off = 0, late = 0, early = 0, lost = 0;
  for (const day of row.days) {
    const mark = readMark(day, defaultFrom);
    if (mark.off) off += 1;
    else { late += mark.late; early += mark.early; }
    lost += lostMinutes(mark);
  }
  const cut = row.monthly_salary === null ? null : Math.round(row.monthly_salary * lost / (30 * WORK_MINUTES));
  return { off, late, early, cut };
}

export default function PayrollPage() {
  const [month, setMonth] = useState(() => shopToday().slice(0, 7));
  const [payroll, setPayroll] = useState<PayrollMonth>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [who, setWho] = useState<string>();
  const [openDate, setOpenDate] = useState<string>();
  const [advancing, setAdvancing] = useState(false);
  const [shiftStart, setShiftStart] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [messageApi, contextHolder] = message.useMessage();
  const reload = () => setRefresh((current) => current + 1);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void getPayroll(month).then((value) => {
      if (active) setPayroll(value);
    }).catch((failure: Error) => {
      if (active) {
        setError(failure.message);
        setPayroll(undefined);
      }
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [month, refresh]);

  const data = payroll?.month === month ? payroll : undefined;
  const today = data?.today ?? shopToday();
  const currentMonth = today.slice(0, 7);
  const defaultFrom = data?.default_from ?? "";
  const rows = data?.rows ?? [];
  const one = rows.find((row) => row.employee_id === who);
  const shown = one ? [one] : rows;
  const label = `${Number(month.slice(5))}/${month.slice(0, 4)}`;
  const upTo = month === currentMonth ? `đến ${displayDate(today).slice(0, 5)}` : `tháng ${label}`;
  const pendingDays = rows.reduce((sum, row) => sum + row.pending_days, 0);
  const withoutSalary = rows.filter((row) => row.monthly_salary === null).length;

  const [year, number] = month.split("-").map(Number);
  const dayCount = new Date(Date.UTC(year, number, 0)).getUTCDate();
  const blanks = (new Date(Date.UTC(year, number - 1, 1)).getUTCDay() + 6) % 7; // Monday first
  const peopleOn = (date: string, list: PayrollRow[]) => list.flatMap((row) => {
    const day = row.days.find((item) => item.work_date === date);
    return day ? [{ row, day }] : [];
  });

  async function saveShift() {
    setSaving(true);
    try {
      await updateAttendanceShift(shiftStart!);
      setShiftStart(undefined);
      reload();
      messageApi.success("Đã lưu giờ làm mặc định.");
    } catch (failure) {
      messageApi.error((failure as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const shiftEnd = data ? shiftRange(today, data.shift_start)[1].slice(11, 16) : "";

  return <>
    {contextHolder}
    <div className="page-heading">
      <div><Typography.Title level={2}>Bảng lương</Typography.Title>
        <Typography.Text type="secondary">Mặc định mọi người đi làm đủ 8 giờ. Bấm vào ngày có người nghỉ, đi muộn hoặc về sớm.</Typography.Text></div>
      <Space wrap>
        <Button disabled={!data} onClick={() => setShiftStart(data!.shift_start)}>
          Giờ làm mặc định{data && `: ${data.shift_start}–${shiftEnd}`}</Button>
        <Button type="primary" disabled={!data || !rows.length} onClick={() => setAdvancing(true)}>Ứng lương</Button>
      </Space>
    </div>

    <Space direction="vertical" size="small" style={{ width: "100%" }}>
      {error && <Alert type="error" showIcon message={error} action={<Button onClick={reload}>Tải lại</Button>} />}
      {pendingDays > 0 && <Alert type="warning" showIcon message={`Có ${pendingDays} lượt thiếu giờ ra, chưa được tính lương.`} />}
      {withoutSalary > 0 && <Alert type="warning" showIcon message={`Có ${withoutSalary} nhân viên chưa có mức lương cho tháng này.`} />}
    </Space>

    <div className="pm-card">
      <div className="pm-bar">
        <div className="pm-nav">
          <Button icon={<LeftOutlined />} aria-label="Tháng trước" onClick={() => setMonth(shiftMonth(month, -1))} />
          <Input type="month" aria-label="Tháng tính lương" value={month} max={currentMonth}
            onChange={(event) => { if (/^\d{4}-\d{2}$/.test(event.target.value)) setMonth(event.target.value); }} />
          <Button icon={<RightOutlined />} aria-label="Tháng sau" disabled={month >= currentMonth}
            onClick={() => setMonth(shiftMonth(month, 1))} />
        </div>
        {one ? <button type="button" className="pm-filter" onClick={() => setWho(undefined)}>
          Đang xem riêng: <b>{one.employee_name}</b> <CloseOutlined aria-label="Xem tất cả" /></button>
          : <div className="pm-legend"><i className="ok" />Đủ công<i className="off" />Nghỉ làm<i className="late" />Đi muộn<i className="early" />Về sớm</div>}
        <div className="pm-total"><span>Lương tính {upTo}</span>
          <b>{formatCurrency(one ? one.amount : data?.total_amount ?? 0)}</b></div>
      </div>

      <Spin spinning={loading}>
        <div className="pm-grid">
          {WEEKDAYS.map((name) => <div className="pm-weekday" key={name}>{name}</div>)}
          {Array.from({ length: blanks }, (_, index) => <div className="pm-blank" key={`blank-${index}`} />)}
          {Array.from({ length: dayCount }, (_, index) => {
            const date = `${month}-${String(index + 1).padStart(2, "0")}`;
            const future = date > today;
            const people = peopleOn(date, shown);
            const marks = people.map(({ row, day }) => ({ row, mark: readMark(day, defaultFrom) }));
            const notable = marks.filter(({ mark }) => hasChange(mark) || mark.open === "pending");
            const unrecorded = marks.filter(({ mark }) => mark.open === "none").length;
            const full = people.length - notable.length - unrecorded;
            const summary = !people.length ? "" : unrecorded === people.length ? "Chưa chấm"
              : notable.length || unrecorded ? one ? "" : `${full}/${people.length} đủ`
              : one ? "Đủ công" : `Đủ ${people.length} người`;
            const names = notable.map(({ row, mark }) => `${row.employee_name} ${tag(mark)[1]}`);
            return <button type="button" key={date} disabled={future || !data} onClick={() => setOpenDate(date)}
              className={["pm-day", notable.length ? "has" : "", date === today ? "today" : "", future ? "future" : ""].join(" ")}
              aria-label={[displayDate(date), summary, ...names].filter(Boolean).join(" · ")}>
              <span className="pm-top"><em>{index + 1}</em>
                {!future && <small className={full === people.length ? "ok" : ""}>{summary}</small>}</span>
              {notable.slice(0, 3).map(({ row, mark }) => {
                const [kind, text] = tag(mark);
                const name = row.employee_name.split(" ").pop();
                return <span key={row.employee_id} className={`pm-tag ${kind}`}>
                  {one ? text[0].toUpperCase() + text.slice(1) : `${name} ${text}`}</span>;
              })}
              {notable.length > 3 && <span className="pm-more">+{notable.length - 3}</span>}
            </button>;
          })}
        </div>
      </Spin>
    </div>

    <div className="table-card pm-sum">
      <table>
        <thead><tr><th>Nhân viên</th><th>Lương tháng</th><th>Ngày công</th><th>Nghỉ</th><th>Đi muộn</th><th>Về sớm</th>
          <th>Bị trừ</th><th>Lương {upTo}</th><th>Đã ứng</th><th>Còn lại</th></tr></thead>
        <tbody>
          {rows.map((row) => {
            const sum = totals(row, defaultFrom);
            return <tr key={row.employee_id} className={who === row.employee_id ? "sel" : ""}>
              <td><button type="button" onClick={() => setWho(who === row.employee_id ? undefined : row.employee_id)}>{row.employee_name}</button></td>
              <td data-l="Lương tháng">{formatCurrency(row.monthly_salary)}</td>
              <td data-l="Ngày công">{formatWorkdays(row.total_minutes)}</td>
              <td data-l="Nghỉ">{sum.off ? `${sum.off} ngày` : "–"}</td>
              <td data-l="Đi muộn">{sum.late ? formatMinutes(sum.late) : "–"}</td>
              <td data-l="Về sớm">{sum.early ? formatMinutes(sum.early) : "–"}</td>
              <td data-l="Bị trừ" className="minus">{sum.cut ? "−" + formatCurrency(sum.cut) : "–"}</td>
              <td data-l={`Lương ${upTo}`}>{formatCurrency(row.amount)}</td>
              <td data-l="Đã ứng" className="minus">{row.advance_total ? "−" + formatCurrency(row.advance_total) : "–"}</td>
              <td data-l="Còn lại"><b>{row.remaining === null ? "–" : formatCurrency(row.remaining)}</b></td>
            </tr>;
          })}
          {rows.length > 0 && <tr className="foot">
            <td>Tổng cộng</td><td /><td /><td /><td /><td /><td />
            <td data-l={`Lương ${upTo}`}>{formatCurrency(data!.total_amount)}</td>
            <td data-l="Đã ứng" className="minus">{data!.total_advance ? "−" + formatCurrency(data!.total_advance) : "–"}</td>
            <td data-l="Còn lại"><b>{formatCurrency(rows.reduce((total, row) => total + (row.remaining ?? 0), 0))}</b></td>
          </tr>}
          {data && !rows.length && <tr><td colSpan={10}>Không có nhân viên cho tháng này.</td></tr>}
        </tbody>
      </table>
    </div>

    {data && openDate && <PayrollDayModal date={openDate} defaultFrom={defaultFrom} people={peopleOn(openDate, rows)}
      onClose={() => setOpenDate(undefined)} onStale={reload}
      onSaved={() => { setOpenDate(undefined); reload(); messageApi.success("Đã lưu chấm công."); }} />}
    {data && advancing && <SalaryAdvanceModal month={month} today={today} rows={rows} employeeId={who}
      onClose={() => setAdvancing(false)} onChanged={reload} />}
    <Modal open={shiftStart !== undefined} title="Giờ làm mặc định" okText="Lưu" cancelText="Hủy" confirmLoading={saving}
      onCancel={() => setShiftStart(undefined)} onOk={() => void saveShift()}
      okButtonProps={{ disabled: !/^\d{2}:\d{2}$/.test(shiftStart ?? "") }}>
      <Space direction="vertical">
        <label htmlFor="employee-shift-start">Giờ bắt đầu</label>
        <Input id="employee-shift-start" type="time" value={shiftStart ?? ""} onChange={(event) => setShiftStart(event.target.value)} />
        <Typography.Text type="secondary">Khung giờ dài 8 tiếng. Thay đổi được dùng cho các lượt chấm công mới.</Typography.Text>
      </Space>
    </Modal>
  </>;
}
