import type { AttendanceRow } from "./employeeTypes";

export const WORK_MINUTES = 480;
const decimalFormat = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 4 });
const currencyFormat = new Intl.NumberFormat("vi-VN", { style: "currency", currency: "VND" });

export function shopToday() {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date());
}

export function displayDate(value: string) {
  return value.slice(0, 10).split("-").reverse().join("/");
}

export function displayClock(value: string | null, workDate: string) {
  if (!value) return "—";
  const hour = value.slice(11, 16);
  return value.slice(0, 10) === workDate ? hour : hour + " (" + displayDate(value) + ")";
}

export function formatCurrency(value: number | null) {
  return value === null ? "Chưa đặt lương" : currencyFormat.format(value);
}

export function formatWorkdays(minutes: number | null) {
  return minutes === null ? "—" : decimalFormat.format(minutes / WORK_MINUTES);
}

export function formatMinutes(minutes: number | null) {
  if (minutes === null) return "—";
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (!hours && remainder) return `${remainder} phút`;
  return remainder ? `${hours} giờ ${remainder} phút` : `${hours} giờ`;
}

export function attendanceLabel(record: Pick<AttendanceRow, "state" | "paid_minutes">, live = false) {
  if (record.state === "UNRECORDED") return "Chưa ghi nhận";
  if (record.state === "ABSENT") return "Không công";
  if (record.paid_minutes === null) return live ? "Đang làm" : "Thiếu giờ ra";
  return live ? "Đã hoàn tất" : record.paid_minutes ? "Có công" : "0 giờ công";
}

export function shiftRange(workDate: string, start: string) {
  const from = workDate + "T" + start;
  // These strings use shop wall time. UTC arithmetic keeps the date independent of this browser.
  const until = new Date(Date.parse(from + ":00Z") + WORK_MINUTES * 60_000);
  return [from, until.toISOString().slice(0, 16)] as const;
}
