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

export type AttendanceEdit = {
  state: AttendanceState;
  clock_in: string | null;
  clock_out: string | null;
  expected_revision: number;
};

export type PosAttendanceRow = AttendanceRow & {
  editable: boolean;
  monthly_salary: number | null;
};

export type PosAttendanceDay = {
  work_date: string;
  shift_start: string;
  default_present: boolean;
  default_from: string;
  rows: PosAttendanceRow[];
};

export type PosDayEntry = Omit<AttendanceEdit, "state"> & {
  employee_id: string;
  state?: AttendanceState;
};

export type PosSalaryAdvanceEmployee = {
  id: string;
  name: string;
};

export type PosSalaryAdvanceAccount = {
  id: number;
  name: string;
  type: "CASH" | "BANK";
  is_default: boolean;
  current_balance: number;
};

export type PosSalaryAdvance = {
  id: number;
  employee_id: string;
  employee_name: string;
  business_day: string;
  transaction_time: string;
  amount: number;
  reference_code: string;
  fund_account_id: number;
  fund_name: string;
  note: string | null;
};

export type PosSalaryAdvanceDay = {
  work_date: string;
  employees: PosSalaryAdvanceEmployee[];
  accounts: PosSalaryAdvanceAccount[];
  advances: PosSalaryAdvance[];
  total_amount: number;
};

export type PosSalaryAdvanceCreateInput = {
  client_sync_id: string;
  employee_id: string;
  fund_account_id: number;
  amount: number;
  note: string | null;
};

export type PayrollRow = {
  employee_id: string;
  employee_name: string;
  monthly_salary: number | null;
  minutes_days_1_to_30: number;
  minutes_day_31: number;
  total_minutes: number;
  pending_days: number;
  amount: number | null;
  days: AttendanceRow[];
  advances: SalaryAdvance[];
  advance_total: number;
  remaining: number | null;
};

export type SalaryAdvance = {
  id: number;
  employee_id: string;
  business_day: string;
  amount: number;
  reference_code: string;
  fund_name: string;
};

export type PayrollMonth = {
  month: string;
  today: string;
  shift_start: string;
  default_from: string;
  rows: PayrollRow[];
  total_amount: number;
  total_advance: number;
};
