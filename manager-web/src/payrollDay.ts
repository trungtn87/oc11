import { shiftRange, WORK_MINUTES } from "./employeeFormat";
import type { AttendanceEdit, AttendanceRow } from "./employeeTypes";

export type DayRecord = AttendanceRow;

/** What one person did on one day. `open` days (no check-out, or never recorded
 *  before the default-full date) stay untouched until the manager picks something. */
export type DayMark = { off: boolean; late: number; early: number; open?: "pending" | "none" };

export const FULL: DayMark = { off: false, late: 0, early: 0 };

const minutesBetween = (from: string, to: string) => (Date.parse(to + ":00Z") - Date.parse(from + ":00Z")) / 60_000;
export const addMinutes = (time: string, minutes: number) =>
  new Date(Date.parse(time + ":00Z") + minutes * 60_000).toISOString().slice(0, 16);

export function readMark(day: DayRecord, defaultFrom: string): DayMark {
  if (day.state === "ABSENT") return { ...FULL, off: true };
  if (day.state === "UNRECORDED") return day.work_date >= defaultFrom ? FULL : { ...FULL, open: "none" };
  if (day.paid_minutes === null || !day.clock_in || !day.clock_out) return { ...FULL, open: "pending" };
  const [start, end] = shiftRange(day.work_date, day.shift_start);
  return {
    off: false,
    late: Math.max(0, minutesBetween(start, day.clock_in)),
    early: Math.max(0, minutesBetween(day.clock_out, end)),
  };
}

export const lostMinutes = (mark: DayMark) =>
  mark.off ? WORK_MINUTES : Math.min(WORK_MINUTES, mark.late + mark.early);

export const hasChange = (mark: DayMark) => mark.off || mark.late > 0 || mark.early > 0;

export function toEdit(day: DayRecord, mark: DayMark, defaultFrom: string): AttendanceEdit {
  const base = { expected_revision: day.revision, clock_in: null, clock_out: null };
  if (mark.off) return { ...base, state: "ABSENT" };
  // From the default-full date an unrecorded day already means "worked the whole shift".
  if (!hasChange(mark) && day.work_date >= defaultFrom) return { ...base, state: "UNRECORDED" };
  const [start, end] = shiftRange(day.work_date, day.shift_start);
  return { ...base, state: "PRESENT", clock_in: addMinutes(start, mark.late), clock_out: addMinutes(end, -mark.early) };
}
