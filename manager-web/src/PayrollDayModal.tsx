import { useState } from "react";
import { Alert, Button, InputNumber, Modal } from "antd";
import { saveAttendanceDay } from "./api";
import { displayDate, formatCurrency, formatMinutes, shiftRange, WORK_MINUTES } from "./employeeFormat";
import type { PayrollRow } from "./employeeTypes";
import { addMinutes, FULL, hasChange, lostMinutes, readMark, toEdit, type DayMark, type DayRecord } from "./payrollDay";

const WEEKDAYS = ["Chủ nhật", "Thứ hai", "Thứ ba", "Thứ tư", "Thứ năm", "Thứ sáu", "Thứ bảy"];
const QUICK = [15, 30, 60, 120];
const same = (a: DayMark, b: DayMark) => a.off === b.off && a.late === b.late && a.early === b.early && a.open === b.open;

type Props = {
  date: string; defaultFrom: string; people: { row: PayrollRow; day: DayRecord }[];
  onClose: () => void; onSaved: () => void; onStale: () => void;
};

export default function PayrollDayModal({ date, defaultFrom, people, onClose, onSaved, onStale }: Props) {
  // Both are taken once, so a background reload cannot change what is being edited.
  const [staff] = useState(people);
  const [original] = useState(() => new Map(staff.map(({ day }) => [day.employee_id, readMark(day, defaultFrom)])));
  const [draft, setDraft] = useState(original);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const set = (id: string, mark: DayMark) => setDraft((current) => new Map(current).set(id, mark));

  const changed = staff.filter(({ day }) => !same(draft.get(day.employee_id)!, original.get(day.employee_id)!));
  const invalid = changed.find(({ day }) => {
    const mark = draft.get(day.employee_id)!;
    return !mark.off && mark.late + mark.early >= WORK_MINUTES;
  });
  const exceptions = [...draft.values()].filter(hasChange).length;
  const open = [...draft.values()].filter((mark) => mark.open).length;

  async function save() {
    if (invalid) {
      setError(`${invalid.row.employee_name}: đi muộn và về sớm hết cả ca. Hãy chọn Nghỉ làm.`);
      return;
    }
    if (!changed.length) return onClose();
    setSaving(true);
    setError("");
    try {
      await saveAttendanceDay(date, changed.map(({ day }) =>
        ({ employee_id: day.employee_id, ...toEdit(day, draft.get(day.employee_id)!, defaultFrom) })));
      onSaved();
    } catch (failure) {
      setError(`${(failure as Error).message} Đóng bảng này rồi mở lại để xem dữ liệu mới nhất.`);
      onStale();
      setSaving(false);
    }
  }

  return <Modal open width={760} onCancel={saving ? undefined : onClose} maskClosable={false}
    title={`${WEEKDAYS[new Date(date + "T00:00:00Z").getUTCDay()]}, ${displayDate(date)}`}
    footer={<div className="pd-foot">
      <span>{staff.length - exceptions - open} người đi đủ · {exceptions} người có thay đổi{open ? ` · ${open} chưa chốt` : ""}</span>
      <Button onClick={onClose} disabled={saving}>Hủy</Button>
      <Button type="primary" loading={saving} onClick={() => void save()}>Lưu ngày này</Button>
    </div>}>
    <div className="pd-tools">
      <span>Không chọn gì nghĩa là đi làm đủ, đúng giờ.</span>
      <Button size="small" onClick={() => setDraft(new Map(staff.map(({ day }) => [day.employee_id, FULL])))}>Đặt lại tất cả đi đủ</Button>
    </div>
    {error && <Alert type="error" showIcon message={error} />}
    {staff.map(({ row, day }) => {
      const id = day.employee_id;
      const mark = draft.get(id)!;
      const lost = lostMinutes(mark);
      const [start, end] = shiftRange(day.work_date, day.shift_start);
      const note = mark.open === "pending" ? `Thiếu giờ ra (vào ${day.clock_in?.slice(11, 16)})`
        : mark.open === "none" ? "Chưa chấm công"
        : mark.off ? "Không tính công" : lost ? `Tính ${formatMinutes(WORK_MINUTES - lost)}` : "Đủ 8 giờ";
      const toggle = (key: "late" | "early") =>
        set(id, { off: false, late: mark.late, early: mark.early, [key]: mark[key] ? 0 : 30 });
      return <div className={hasChange(mark) ? "pd-row is-changed" : "pd-row"} key={id}>
        <div className="pd-name"><b>{row.employee_name}</b><small>{note}</small></div>
        <div className="pd-opts" role="group" aria-label={row.employee_name}>
          {original.get(id)!.open && <button type="button" className="full" aria-pressed={!mark.open && !hasChange(mark)}
            onClick={() => set(id, FULL)}>Đi đủ</button>}
          <button type="button" className="off" aria-pressed={mark.off}
            onClick={() => set(id, mark.off ? FULL : { ...FULL, off: true })}>Nghỉ làm</button>
          <button type="button" className="late" aria-pressed={mark.late > 0} onClick={() => toggle("late")}>Đi muộn</button>
          <button type="button" className="early" aria-pressed={mark.early > 0} onClick={() => toggle("early")}>Về sớm</button>
        </div>
        <div className="pd-cut">{lost && row.monthly_salary !== null
          ? "−" + formatCurrency(Math.round(row.monthly_salary * lost / (30 * WORK_MINUTES))) : ""}</div>
        {(["late", "early"] as const).map((key) => {
          const label = key === "late" ? "Đi muộn" : "Về sớm";
          return !mark.off && mark[key] > 0 && <div className="pd-min" key={key}>
            <span>{label}</span>
            <InputNumber min={1} max={WORK_MINUTES - 1} precision={0} addonAfter="phút" value={mark[key]}
              aria-label={`${label} (phút) · ${row.employee_name}`}
              onChange={(value) => { if (value) set(id, { ...mark, [key]: value }); }} />
            {QUICK.map((minutes) => <button type="button" key={minutes} aria-pressed={mark[key] === minutes}
              onClick={() => set(id, { ...mark, [key]: minutes })}>
              {minutes < 60 ? `${minutes} phút` : `${minutes / 60} giờ`}</button>)}
            <small>{key === "late" ? `Vào lúc ${addMinutes(start, mark.late).slice(11, 16)}`
              : `Ra lúc ${addMinutes(end, -mark.early).slice(11, 16)}`}</small>
          </div>;
        })}
      </div>;
    })}
    {!staff.length && <p>Không có nhân viên làm việc trong ngày này.</p>}
  </Modal>;
}
