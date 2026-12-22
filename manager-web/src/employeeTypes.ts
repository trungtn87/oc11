export type Employee = {
  id: string;
  name: string;
  is_active: boolean;
  start_date: string | null;
  last_work_date: string | null;
  monthly_salary: number | null;
  upcoming_salary: number | null;
  upcoming_month: string | null;
};

export type EmployeeInput = {
  name: string;
  monthly_salary: number;
};

export type AttendanceState = "PRESENT" | "ABSENT" | "UNRECORDED";

export type AttendanceRow = {
  employee_id: string;
  employee_name: string;
  work_date: string;
  state: AttendanceState;
  clock_in: string | null;
  clock_out: string | null;
  paid_minutes: number | null;
  source: "POS" | "WEB" | null;
  shift_start: string;
  revision: number;
};

export type AttendanceDay = {
  today: string;
  shift_start: string;
  rows: AttendanceRow[];
};

export type AttendanceMonthDay = {
  date: string;
  total_staff: number;
  present_count: number;
  pending_count: number;
  absent_count: number;
  unrecorded_count: number;
  total_minutes: number;
};

export type AttendanceMonth = {
  today: string;
  shift_start: string;
  month: string;
  days: AttendanceMonthDay[];
};

export type AttendanceEdit = {
  state: AttendanceState;
  clock_in: string | null;
  clock_out: string | null;
  expected_revision: number;
};

export type PosAttendanceRow = AttendanceRow & { editable: boolean };

export type PosAttendanceDay = {
  work_date: string;
  shift_start: string;
  rows: PosAttendanceRow[];
};

export type PosDayEntry = Omit<AttendanceEdit, "state"> & { employee_id: string };

export type PayrollRow = {
  employee_id: string;
  employee_name: string;
  monthly_salary: number | null;
  minutes_days_1_to_30: number;
  minutes_day_31: number;
  total_minutes: number;
  pending_days: number;
  amount: number | null;
  attendance: Omit<AttendanceRow, "employee_name">[];
};

export type PayrollMonth = {
  month: string;
  rows: PayrollRow[];
  total_amount: number;
};
