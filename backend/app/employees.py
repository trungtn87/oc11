import sqlite3
import uuid
from contextlib import closing
from datetime import date, datetime, time, timedelta, timezone
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from .backup import request_backup
from .business_time import business_day
from .cloud_sync import notify_cloud_sync
from .database import connect
from .fund_transactions import (
    FundTransactionCreateInput,
    FundTransactionCreateOutput,
    create_fund_transaction,
    void_voucher_in_tx,
)

router = APIRouter(prefix="/api", tags=["employees"])
WORK_MINUTES = 8 * 60
MONTH_MINUTES = 30 * WORK_MINUTES
SHOP_TIMEZONE = timezone(timedelta(hours=7))
DEFAULT_SHIFT_START = "08:00"
# From this day on, an employed day nobody edited counts as a full shift.
# Earlier months keep "no record, no pay" so past payrolls do not change.
FULL_ATTENDANCE_FROM = date(2027, 1, 1)
ShiftTime = Annotated[str, StringConstraints(pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")]
ClockAction = Literal["IN", "OUT"]
AttendanceState = Literal["PRESENT", "ABSENT", "UNRECORDED"]


class EmployeeProfile(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=100)
    monthly_salary: int = Field(ge=0, le=1_000_000_000_000)


class EmployeeCreate(EmployeeProfile):
    code: str = Field(pattern=r"^[A-Za-z0-9_-]{1,24}$")
    start_date: date


class ShiftSettings(BaseModel):
    shift_start: ShiftTime


class AttendanceEdit(BaseModel):
    state: AttendanceState
    clock_in: datetime | None = None
    clock_out: datetime | None = None
    expected_revision: int = Field(ge=0)


class AttendanceDayEntry(AttendanceEdit):
    employee_id: str


class AttendanceDaySave(BaseModel):
    entries: list[AttendanceDayEntry]


class PosClock(BaseModel):
    employee_id: str
    work_date: date
    action: ClockAction


class PosDayEntry(BaseModel):
    employee_id: str
    expected_revision: int = Field(ge=0)
    state: AttendanceState | None = None
    clock_in: datetime | None = None
    clock_out: datetime | None = None


class PosDaySave(BaseModel):
    work_date: date
    shift_start: ShiftTime
    entries: list[PosDayEntry]


class PosSalaryAdvanceCreate(BaseModel):
    client_sync_id: uuid.UUID
    employee_id: str = Field(min_length=1, max_length=24)
    fund_account_id: int = Field(gt=0)
    amount: int = Field(gt=0, le=2**63 - 1)
    note: str | None = Field(default=None, max_length=1000)


def shop_now() -> datetime:
    return datetime.now(SHOP_TIMEZONE).replace(tzinfo=None, second=0, microsecond=0)


def next_month(month: date) -> date:
    return (month.replace(day=28) + timedelta(days=4)).replace(day=1)


def get_shift_start(connection: sqlite3.Connection) -> str:
    row = connection.execute(
        "SELECT shift_start FROM employee_attendance_settings WHERE id = 1"
    ).fetchone()
    return row["shift_start"] if row else DEFAULT_SHIFT_START


def shift_bounds(work_date: date, shift_start: str) -> tuple[datetime, datetime]:
    start = datetime.combine(work_date, time.fromisoformat(shift_start))
    return start, start + timedelta(minutes=WORK_MINUTES)


def paid_minutes(work_date: date, shift_start: str, clock_in: datetime, clock_out: datetime) -> int:
    start, end = shift_bounds(work_date, shift_start)
    overlap = min(end, clock_out) - max(start, clock_in)
    return max(0, int(overlap.total_seconds() // 60))


def validate_clock_range(
    work_date: date, end: datetime, clock_in: datetime | None, clock_out: datetime | None,
) -> tuple[datetime, datetime]:
    if (clock_in is None or clock_out is None
            or clock_in.tzinfo is not None or clock_out.tzinfo is not None
            or clock_in.second or clock_out.second or clock_in.microsecond or clock_out.microsecond
            or not work_date <= clock_in.date() <= end.date()
            or not clock_in < clock_out <= clock_in + timedelta(days=1)
            or clock_out.date() > work_date + timedelta(days=1)):
        raise HTTPException(422, "Nhập đủ giờ vào, giờ ra hợp lệ theo giờ cửa hàng.")
    return clock_in, clock_out


def read_employee(connection: sqlite3.Connection, employee_id: str) -> sqlite3.Row:
    row = connection.execute("SELECT * FROM employees WHERE id = ?", (employee_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "Không tìm thấy nhân viên.")
    return row


def employee_profiles(connection: sqlite3.Connection, month: date, employee_id: str | None = None) -> list[dict]:
    rows = connection.execute(
        """
        SELECT e.id, e.name, e.is_active, e.start_date, e.last_work_date,
               (SELECT s.monthly_salary FROM employee_salaries s
                WHERE s.employee_id = e.id AND s.effective_month <= ?
                ORDER BY s.effective_month DESC LIMIT 1) AS monthly_salary,
               upcoming.monthly_salary AS upcoming_salary,
               upcoming.effective_month AS upcoming_month
        FROM employees e
        LEFT JOIN employee_salaries upcoming
          ON upcoming.employee_id = e.id
          AND upcoming.effective_month = (
              SELECT min(s.effective_month) FROM employee_salaries s
              WHERE s.employee_id = e.id AND s.effective_month > ?
          )
        WHERE (? IS NULL OR e.id = ?)
        ORDER BY e.is_active DESC, e.name COLLATE NOCASE, e.id
        """,
        (month.isoformat(), month.isoformat(), employee_id, employee_id),
    ).fetchall()
    return [{**dict(row), "is_active": bool(row["is_active"])} for row in rows]


def save_salary(connection: sqlite3.Connection, employee_id: str, month: date, salary: int) -> None:
    connection.execute(
        """
        INSERT INTO employee_salaries (employee_id, effective_month, monthly_salary)
        VALUES (?, ?, ?)
        ON CONFLICT (employee_id, effective_month) DO UPDATE
        SET monthly_salary = excluded.monthly_salary
        """,
        (employee_id, month.isoformat(), salary),
    )


@router.get("/employees")
def list_employees() -> list[dict]:
    with closing(connect()) as connection:
        return employee_profiles(connection, shop_now().date().replace(day=1))


@router.post("/employees", status_code=201)
def create_employee(payload: EmployeeCreate) -> dict:
    employee_id = payload.code.upper()
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        if connection.execute(
            "SELECT 1 FROM employees WHERE id = ? COLLATE NOCASE", (employee_id,)
        ).fetchone():
            raise HTTPException(409, "Mã nhân viên đã tồn tại.")
        connection.execute(
            "INSERT INTO employees (id, name, start_date) VALUES (?, ?, ?)",
            (employee_id, payload.name, payload.start_date.isoformat()),
        )
        save_salary(connection, employee_id, payload.start_date.replace(day=1), payload.monthly_salary)
        result = employee_profiles(connection, shop_now().date().replace(day=1), employee_id)[0]
    request_backup(reason="employee-created")
    return result


@router.put("/employees/{employee_id}")
def update_employee(employee_id: str, payload: EmployeeProfile) -> dict:
    today = shop_now().date()
    month = today.replace(day=1)
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        current = employee_profiles(connection, month, employee_id)
        if not current:
            raise HTTPException(404, "Không tìm thấy nhân viên.")
        employee = current[0]
        connection.execute("UPDATE employees SET name = ? WHERE id = ?", (payload.name, employee_id))
        current_salary = employee["monthly_salary"]
        upcoming_salary = employee["upcoming_salary"]
        displayed_salary = upcoming_salary if upcoming_salary is not None else current_salary
        if payload.monthly_salary != displayed_salary:
            if not employee["is_active"] and current_salary is not None:
                raise HTTPException(409, "Nhân viên đã ngừng làm. Không thể thay đổi lương.")
            if current_salary is None:
                first_work_date = date.fromisoformat(employee["start_date"]) if employee["start_date"] else today
                effective = first_work_date.replace(day=1)
            else:
                effective = next_month(month)
            if payload.monthly_salary == current_salary and employee["upcoming_month"]:
                connection.execute(
                    "DELETE FROM employee_salaries WHERE employee_id = ? AND effective_month = ?",
                    (employee_id, employee["upcoming_month"]),
                )
            else:
                save_salary(connection, employee_id, effective, payload.monthly_salary)
        result = employee_profiles(connection, month, employee_id)[0]
    request_backup(reason="employee-updated")
    return result


@router.post("/employees/{employee_id}/stop")
def stop_employee(employee_id: str) -> dict:
    today = shop_now().date()
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        employee = read_employee(connection, employee_id)
        if employee["is_active"]:
            connection.execute(
                "UPDATE employees SET is_active = 0, last_work_date = ? WHERE id = ?",
                (today.isoformat(), employee_id),
            )
            connection.execute(
                "DELETE FROM employee_salaries WHERE employee_id = ? AND effective_month > ?",
                (employee_id, today.replace(day=1).isoformat()),
            )
        result = employee_profiles(connection, today.replace(day=1), employee_id)[0]
    if employee["is_active"]:
        request_backup(reason="employee-stopped")
    return result


def employed_on(row: sqlite3.Row, work_date: date) -> bool:
    day = work_date.isoformat()
    return ((row["start_date"] is None or row["start_date"] <= day)
            and (row["is_active"] or (row["last_work_date"] is not None and row["last_work_date"] >= day)))


def stored_attendance(connection: sqlite3.Connection, employee_id: str, work_date: date) -> sqlite3.Row | None:
    return connection.execute(
        "SELECT * FROM employee_attendance WHERE employee_id = ? AND work_date = ?",
        (employee_id, work_date.isoformat()),
    ).fetchone()


def attendance_output(employee: sqlite3.Row, work_date: date, record: sqlite3.Row | None, shift_start: str) -> dict:
    if record is not None:
        return {"employee_name": employee["name"], **dict(record)}
    return {
        "employee_id": employee["id"],
        "employee_name": employee["name"],
        "work_date": work_date.isoformat(),
        "state": "UNRECORDED",
        "clock_in": None,
        "clock_out": None,
        "paid_minutes": None,
        "source": None,
        "shift_start": shift_start,
        "revision": 0,
    }


def read_attendance_day(connection: sqlite3.Connection, work_date: date, shift_start: str) -> list[dict]:
    employees = connection.execute("SELECT * FROM employees ORDER BY name COLLATE NOCASE, id").fetchall()
    records = {
        row["employee_id"]: row for row in connection.execute(
            "SELECT * FROM employee_attendance WHERE work_date = ?", (work_date.isoformat(),)
        )
    }
    return [
        attendance_output(employee, work_date, records.get(employee["id"]), shift_start)
        for employee in employees
        if employee["id"] in records or employed_on(employee, work_date)
    ]


@router.get("/attendance")
def list_attendance(work_date: date) -> dict:
    with closing(connect()) as connection:
        shift_start = get_shift_start(connection)
        return {
            "today": shop_now().date().isoformat(),
            "shift_start": shift_start,
            "rows": read_attendance_day(connection, work_date, shift_start),
        }


@router.get("/attendance/month")
def list_attendance_month(
    month: Annotated[str, Query(pattern=r"^\d{4}-(?:0[1-9]|1[0-2])$")],
) -> dict:
    try:
        month_start = date.fromisoformat(month + "-01")
        month_end = next_month(month_start)
    except (ValueError, OverflowError) as error:
        raise HTTPException(422, "Tháng chấm công không hợp lệ.") from error

    today = shop_now().date()
    with closing(connect()) as connection:
        shift_start = get_shift_start(connection)
        employees = connection.execute("SELECT * FROM employees").fetchall()
        records = connection.execute(
            """
            SELECT work_date, employee_id, state, paid_minutes
            FROM employee_attendance
            WHERE work_date >= ? AND work_date < ?
            """,
            (month_start.isoformat(), month_end.isoformat()),
        ).fetchall()

    by_day: dict[str, dict[str, sqlite3.Row]] = {}
    for row in records:
        by_day.setdefault(row["work_date"], {})[row["employee_id"]] = row

    days = []
    cursor = month_start
    while cursor < month_end:
        day_iso = cursor.isoformat()
        day_records = by_day.get(day_iso, {})
        total_staff = 0
        present_count = 0
        pending_count = 0
        absent_count = 0
        total_minutes = 0
        for employee in employees:
            record = day_records.get(employee["id"])
            if record is None and not employed_on(employee, cursor):
                continue
            total_staff += 1
            if record is None or record["state"] == "UNRECORDED":
                continue
            if record["state"] == "ABSENT":
                absent_count += 1
            elif record["state"] == "PRESENT":
                present_count += 1
                if record["paid_minutes"] is None:
                    pending_count += 1
                else:
                    total_minutes += int(record["paid_minutes"])
        days.append({
            "date": day_iso,
            "total_staff": total_staff,
            "present_count": present_count,
            "pending_count": pending_count,
            "absent_count": absent_count,
            "unrecorded_count": total_staff - present_count - absent_count,
            "total_minutes": total_minutes,
        })
        cursor += timedelta(days=1)

    return {
        "today": today.isoformat(),
        "shift_start": shift_start,
        "month": month,
        "days": days,
    }


@router.put("/attendance/settings")
def update_shift_settings(payload: ShiftSettings) -> ShiftSettings:
    with closing(connect()) as connection, connection:
        connection.execute(
            """
            INSERT INTO employee_attendance_settings (id, shift_start) VALUES (1, ?)
            ON CONFLICT (id) DO UPDATE SET shift_start = excluded.shift_start
            """,
            (payload.shift_start,),
        )
    request_backup(reason="employee-shift-updated")
    return payload


def saved_attendance(
    connection: sqlite3.Connection, employee: sqlite3.Row, work_date: date,
    state: AttendanceState, source: Literal["POS", "WEB"], shift_start: str,
    clock_in: datetime | None, clock_out: datetime | None, minutes: int | None,
) -> dict:
    employee_id = employee["id"]
    connection.execute(
        """
        INSERT INTO employee_attendance (
            employee_id, work_date, state, source, shift_start, clock_in, clock_out, paid_minutes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (employee_id, work_date) DO UPDATE SET
            state = excluded.state, source = excluded.source, shift_start = excluded.shift_start,
            clock_in = excluded.clock_in, clock_out = excluded.clock_out,
            paid_minutes = excluded.paid_minutes, revision = employee_attendance.revision + 1
        """,
        (employee_id, work_date.isoformat(), state, source, shift_start,
         clock_in.isoformat(timespec="minutes") if clock_in is not None else None,
         clock_out.isoformat(timespec="minutes") if clock_out is not None else None,
         minutes),
    )
    return attendance_output(employee, work_date, stored_attendance(connection, employee_id, work_date), shift_start)


def apply_edit(
    connection: sqlite3.Connection, work_date: date, employee_id: str, payload: AttendanceEdit,
) -> dict:
    employee = read_employee(connection, employee_id)
    record = stored_attendance(connection, employee_id, work_date)
    if not record and not employed_on(employee, work_date):
        raise HTTPException(422, "Nhân viên không làm việc trong ngày này.")
    if payload.expected_revision != (record["revision"] if record else 0):
        raise HTTPException(409, "Dữ liệu chấm công vừa thay đổi. Vui lòng tải lại.")
    shift_start = record["shift_start"] if record else get_shift_start(connection)
    clock_in = clock_out = None
    minutes = 0 if payload.state == "ABSENT" else None
    if payload.state == "PRESENT":
        start, end = shift_bounds(work_date, shift_start)
        if payload.clock_in is None and payload.clock_out is None and (not record or not record["clock_in"]):
            clock_in, clock_out = start, end
        else:
            clock_in, clock_out = validate_clock_range(work_date, end, payload.clock_in, payload.clock_out)
        minutes = paid_minutes(work_date, shift_start, clock_in, clock_out)
    return saved_attendance(
        connection, employee, work_date, payload.state, "WEB",
        shift_start, clock_in, clock_out, minutes,
    )


def reject_future(work_date: date) -> None:
    if work_date > shop_now().date():
        raise HTTPException(422, "Không thể chấm công ngày trong tương lai.")


@router.put("/attendance/{work_date}")
def edit_attendance_day(work_date: date, payload: AttendanceDaySave) -> dict:
    reject_future(work_date)
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        rows = [apply_edit(connection, work_date, entry.employee_id, entry) for entry in payload.entries]
    if rows:
        request_backup(reason="employee-attendance-updated")
    return {"rows": rows}


@router.put("/attendance/{work_date}/{employee_id}")
def edit_attendance(work_date: date, employee_id: str, payload: AttendanceEdit) -> dict:
    reject_future(work_date)
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        result = apply_edit(connection, work_date, employee_id, payload)
    request_backup(reason="employee-attendance-updated")
    return result


def pos_work_date(now: datetime, shift_start: str) -> date:
    today = now.date()
    _, previous_end = shift_bounds(today - timedelta(days=1), shift_start)
    return today - timedelta(days=1) if now < previous_end else today


def recent_overnight_record(
    connection: sqlite3.Connection, employee_id: str, now: datetime,
) -> sqlite3.Row | None:
    previous_date = now.date() - timedelta(days=1)
    previous = stored_attendance(connection, employee_id, previous_date)
    if not previous or previous["source"] != "POS" or previous["clock_out"] or not previous["clock_in"]:
        return None
    _, end = shift_bounds(previous_date, previous["shift_start"])
    if end.date() == now.date() and now < datetime.fromisoformat(previous["clock_in"]) + timedelta(days=1):
        return previous
    return None


def pos_day_rows(connection: sqlite3.Connection, work_date: date, shift_start: str) -> list[dict]:
    month_iso = work_date.replace(day=1).isoformat()
    active_ids = {
        row["id"] for row in connection.execute(
            "SELECT id FROM employees WHERE is_active = 1 AND (start_date IS NULL OR start_date <= ?)",
            (work_date.isoformat(),),
        )
    }
    salaries = {
        row["employee_id"]: row["monthly_salary"]
        for row in connection.execute(
            """
            SELECT e.id AS employee_id,
                   (SELECT s.monthly_salary FROM employee_salaries s
                    WHERE s.employee_id = e.id AND s.effective_month <= ?
                    ORDER BY s.effective_month DESC LIMIT 1) AS monthly_salary
            FROM employees e
            """,
            (month_iso,),
        )
    }
    rows = []
    for row in read_attendance_day(connection, work_date, shift_start):
        active = row["employee_id"] in active_ids
        if not active and row["revision"] == 0:
            continue
        editable = active and (row["source"] != "WEB" or row["state"] == "UNRECORDED")
        if editable and not row["clock_in"]:
            row["shift_start"] = shift_start
        rows.append({
            **row,
            "monthly_salary": salaries.get(row["employee_id"]),
            "editable": editable,
        })
    return rows


def pos_day_payload(connection: sqlite3.Connection, work_date: date, shift_start: str) -> dict:
    return {
        "work_date": work_date.isoformat(),
        "shift_start": shift_start,
        "default_present": work_date >= FULL_ATTENDANCE_FROM,
        "default_from": FULL_ATTENDANCE_FROM.isoformat(),
        "rows": pos_day_rows(connection, work_date, shift_start),
    }


@router.get("/pos/attendance/day")
def get_pos_attendance_day() -> dict:
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN")
        shift_start = get_shift_start(connection)
        work_date = pos_work_date(shop_now(), shift_start)
        return pos_day_payload(connection, work_date, shift_start)


@router.put("/pos/attendance/day")
def save_pos_attendance_day(payload: PosDaySave) -> dict:
    changed = False
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        shift_start = get_shift_start(connection)
        work_date = pos_work_date(shop_now(), shift_start)
        if payload.work_date != work_date:
            raise HTTPException(409, "Ngày công đã thay đổi. Vui lòng tải lại danh sách.")
        if payload.shift_start != shift_start:
            raise HTTPException(409, "Giờ làm mặc định đã thay đổi. Vui lòng tải lại danh sách.")

        current = {
            row["employee_id"]: row for row in pos_day_rows(connection, work_date, shift_start)
            if row["editable"]
        }
        entries = {entry.employee_id: entry for entry in payload.entries}
        if len(entries) != len(payload.entries) or entries.keys() != current.keys():
            raise HTTPException(409, "Danh sách nhân viên có thể chấm công đã thay đổi. Vui lòng tải lại.")

        for employee_id, entry in entries.items():
            row = current[employee_id]
            row_shift = row["shift_start"]
            clock_in, clock_out = entry.clock_in, entry.clock_out
            if entry.state == "UNRECORDED":
                state: AttendanceState = "UNRECORDED"
                clock_in = clock_out = None
                minutes: int | None = None
            elif entry.state == "ABSENT":
                state = "ABSENT"
                clock_in = clock_out = None
                minutes = 0
            elif entry.state == "PRESENT":
                # Preserve an untouched pending POS clock-in row (missing clock-out).
                if (
                    row["state"] == "PRESENT"
                    and row["paid_minutes"] is None
                    and clock_in is not None
                    and clock_out is None
                    and row["clock_in"] == clock_in.isoformat(timespec="minutes")
                    and row["clock_out"] is None
                ):
                    continue
                _, end = shift_bounds(work_date, row_shift)
                try:
                    clock_in, clock_out = validate_clock_range(work_date, end, clock_in, clock_out)
                except HTTPException as error:
                    raise HTTPException(422, f'{row["employee_name"]}: {error.detail}') from error
                state = "PRESENT"
                minutes = paid_minutes(work_date, row_shift, clock_in, clock_out)
            else:
                state = "ABSENT"
                minutes = 0
                if clock_in is not None or clock_out is not None:
                    _, end = shift_bounds(work_date, row_shift)
                    try:
                        clock_in, clock_out = validate_clock_range(work_date, end, clock_in, clock_out)
                    except HTTPException as error:
                        raise HTTPException(422, f'{row["employee_name"]}: {error.detail}') from error
                    state = "PRESENT"
                    minutes = paid_minutes(work_date, row_shift, clock_in, clock_out)

            # Identical retries can return success without a second write or backup.
            if (row["state"] == state
                    and row["clock_in"] == (clock_in.isoformat(timespec="minutes") if clock_in else None)
                    and row["clock_out"] == (clock_out.isoformat(timespec="minutes") if clock_out else None)):
                continue
            if row["revision"] != entry.expected_revision:
                raise HTTPException(409, "Dữ liệu chấm công vừa thay đổi. Vui lòng tải lại.")
            employee = read_employee(connection, employee_id)
            saved_attendance(connection, employee, work_date, state, "POS", row_shift, clock_in, clock_out, minutes)
            changed = True

        result = pos_day_payload(connection, work_date, shift_start)
    if changed:
        request_backup(reason="pos-employee-attendance")
    return result


@router.get("/pos/salary-advances/today")
def get_pos_salary_advances_today() -> dict:
    today = business_day(shop_now())
    today_iso = today.isoformat()
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN")
        employees = [
            {"id": row["id"], "name": row["name"]}
            for row in connection.execute(
                "SELECT * FROM employees WHERE is_active = 1 ORDER BY name COLLATE NOCASE, id"
            )
            if employed_on(row, today)
        ]
        accounts = [
            {
                "id": row["id"],
                "name": row["name"],
                "type": row["type"],
                "is_default": bool(row["is_default"]),
                "current_balance": int(row["current_balance"]),
            }
            for row in connection.execute(
                """
                SELECT id, name, type, is_default, current_balance
                FROM fund_accounts
                WHERE is_active = 1
                ORDER BY type, is_default DESC, name COLLATE NOCASE, id
                """
            )
        ]
        advances = [
            dict(row)
            for row in connection.execute(
                """
                SELECT t.id, t.employee_id, e.name AS employee_name, t.business_day,
                       t.transaction_time, t.amount, t.reference_code,
                       t.fund_account_id, f.name AS fund_name, t.note
                FROM fund_transactions t
                JOIN employees e ON e.id = t.employee_id
                JOIN fund_accounts f ON f.id = t.fund_account_id
                WHERE t.employee_id IS NOT NULL
                  AND t.is_void = 0
                  AND t.direction = 'OUT'
                  AND t.transaction_type = 'NORMAL'
                  AND t.source_type IS NULL
                  AND t.business_day = ?
                ORDER BY t.id DESC
                """,
                (today_iso,),
            )
        ]
    return {
        "work_date": today_iso,
        "employees": employees,
        "accounts": accounts,
        "advances": advances,
        "total_amount": sum(item["amount"] for item in advances),
    }


@router.post("/pos/salary-advances", response_model=FundTransactionCreateOutput, response_model_exclude_defaults=True, status_code=201)
def create_pos_salary_advance(payload: PosSalaryAdvanceCreate) -> FundTransactionCreateOutput:
    now = shop_now()
    with closing(connect()) as connection:
        account = connection.execute(
            "SELECT type, is_active FROM fund_accounts WHERE id = ?",
            (payload.fund_account_id,),
        ).fetchone()
    if account is None:
        raise HTTPException(404, "Không tìm thấy quỹ/tài khoản.")
    if not bool(account["is_active"]):
        raise HTTPException(409, "Quỹ/tài khoản đang ngừng sử dụng.")
    voucher = FundTransactionCreateInput(
        client_sync_id=payload.client_sync_id,
        employee_id=payload.employee_id,
        account_type=account["type"],
        fund_account_id=payload.fund_account_id,
        direction="OUT",
        transaction_type="NORMAL",
        amount=payload.amount,
        transaction_time=now.isoformat(timespec="minutes"),
        note=payload.note,
    )
    return create_fund_transaction(voucher)


@router.delete("/pos/salary-advances/{transaction_id}")
def void_pos_salary_advance(transaction_id: int) -> dict[str, bool]:
    today_iso = business_day(shop_now()).isoformat()
    with closing(connect()) as connection:
        connection.execute("BEGIN IMMEDIATE")
        voucher = connection.execute(
            """
            SELECT id, fund_account_id, transaction_time, business_day, transaction_type,
                   reference_code, category_id, direction, amount, group_id, source_type,
                   source_id, source_component, employee_id, is_void
            FROM fund_transactions
            WHERE id = ?
            """,
            (transaction_id,),
        ).fetchone()
        if voucher is None:
            raise HTTPException(404, "Không tìm thấy khoản ứng lương.")
        if voucher["is_void"]:
            raise HTTPException(409, "Khoản ứng này đã bị hủy.")
        if (
            voucher["employee_id"] is None
            or voucher["direction"] != "OUT"
            or voucher["transaction_type"] != "NORMAL"
            or voucher["group_id"]
            or voucher["source_type"]
            or voucher["source_id"]
            or voucher["source_component"]
        ):
            raise HTTPException(403, "Chỉ được hủy phiếu ứng lương trên màn POS.")
        if voucher["business_day"] != today_iso:
            raise HTTPException(403, "Chỉ được hủy khoản ứng lương của ngày hôm nay trên POS.")
        void_voucher_in_tx(connection, voucher)
        connection.commit()

    notify_cloud_sync()
    request_backup(reason="pos-salary-advance-voided")
    return {"deleted": True}


@router.get("/pos/attendance")
def get_pos_attendance() -> dict:
    now = shop_now()
    with closing(connect()) as connection:
        shift_start = get_shift_start(connection)
        work_date = pos_work_date(now, shift_start)
        rows = []
        for employee in connection.execute("SELECT * FROM employees ORDER BY name COLLATE NOCASE, id"):
            record = stored_attendance(connection, employee["id"], work_date)
            if not record and work_date == now.date():
                record = recent_overnight_record(connection, employee["id"], now)
            if not (employee["is_active"] and employed_on(employee, work_date)) and not record:
                continue
            record_day = date.fromisoformat(record["work_date"]) if record else work_date
            row = attendance_output(employee, record_day, record, shift_start)
            if record and record["source"] == "POS" and record["clock_in"] and not record["clock_out"]:
                next_action = "OUT"
            elif employee["is_active"] and row["state"] == "UNRECORDED":
                next_action = "IN"
            else:
                next_action = None
            rows.append({**row, "next_action": next_action})
        return {"work_date": work_date.isoformat(), "rows": rows}


@router.post("/pos/attendance")
def clock_pos_attendance(payload: PosClock) -> dict:
    now = shop_now()
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        employee = read_employee(connection, payload.employee_id)
        record = stored_attendance(connection, payload.employee_id, payload.work_date)
        if record and record["state"] != "UNRECORDED":
            if record["source"] != "POS":
                raise HTTPException(409, "Công ngày này đã được xử lý trên Web quản lý.")
            if (payload.action == "IN" and record["clock_in"]) or (payload.action == "OUT" and record["clock_out"]):
                return attendance_output(employee, payload.work_date, record, record["shift_start"])

        shift_start = get_shift_start(connection)
        work_date = pos_work_date(now, shift_start)
        if payload.action == "IN":
            if (payload.work_date != work_date or not employee["is_active"]
                    or not employed_on(employee, payload.work_date)):
                raise HTTPException(409, "Không thể ghi giờ vào. Vui lòng tải lại chấm công.")
            clock_in, clock_out, minutes = now, None, None
        else:
            if not record or not record["clock_in"]:
                raise HTTPException(409, "Nhân viên chưa ghi giờ vào làm.")
            if payload.work_date != work_date and not recent_overnight_record(connection, payload.employee_id, now):
                raise HTTPException(409, "Ngày công đã qua. Hãy bổ sung giờ ra trên Web quản lý.")
            shift_start = record["shift_start"]
            clock_in, clock_out = datetime.fromisoformat(record["clock_in"]), now
            if not clock_in <= clock_out < clock_in + timedelta(days=1):
                raise HTTPException(409, "Giờ ra không hợp lệ. Vui lòng kiểm tra giờ chấm công.")
            minutes = paid_minutes(payload.work_date, shift_start, clock_in, clock_out)
        result = saved_attendance(
            connection, employee, payload.work_date, "PRESENT", "POS",
            shift_start, clock_in, clock_out, minutes,
        )
    request_backup(reason="pos-employee-attendance")
    return result


@router.get("/payroll")
def monthly_payroll(month: Annotated[str, Query(pattern=r"^\d{4}-(?:0[1-9]|1[0-2])$")]) -> dict:
    try:
        month_start = date.fromisoformat(month + "-01")
        month_end = next_month(month_start)
    except (ValueError, OverflowError) as error:
        raise HTTPException(422, "Tháng tính lương không hợp lệ.") from error
    today = shop_now().date()
    if month_start > today:
        raise HTTPException(422, "Không thể tính lương cho tháng trong tương lai.")
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN")
        shift_start = get_shift_start(connection)
        employees = employee_profiles(connection, month_start)
        records = connection.execute(
            """
            SELECT * FROM employee_attendance
            WHERE work_date >= ? AND work_date < ?
            ORDER BY work_date
            """,
            (month_start.isoformat(), month_end.isoformat()),
        ).fetchall()
        advance_rows = connection.execute(
            """
            SELECT t.id, t.employee_id, t.business_day, t.amount, t.reference_code, f.name AS fund_name
            FROM fund_transactions t JOIN fund_accounts f ON f.id = t.fund_account_id
            WHERE t.employee_id IS NOT NULL AND t.is_void = 0 AND t.direction = 'OUT'
              AND t.business_day >= ? AND t.business_day < ?
            ORDER BY t.business_day, t.id
            """,
            (month_start.isoformat(), month_end.isoformat()),
        ).fetchall()
    advances_by_employee: dict[str, list[dict]] = {}
    for advance in advance_rows:
        advances_by_employee.setdefault(advance["employee_id"], []).append(dict(advance))
    attendance_by_employee: dict[str, list[dict]] = {}
    for record in records:
        attendance_by_employee.setdefault(record["employee_id"], []).append(dict(record))

    rows = []
    for employee in employees:
        saved = attendance_by_employee.get(employee["id"], [])
        attendance = [row for row in saved if row["state"] != "UNRECORDED"]
        advances = advances_by_employee.get(employee["id"], [])
        if not attendance and not advances and (
            (employee["start_date"] is not None and employee["start_date"] >= month_end.isoformat())
            or (not employee["is_active"] and (
                employee["last_work_date"] is None or employee["last_work_date"] < month_start.isoformat()
            ))
        ):
            continue
        records_by_date = {row["work_date"]: row for row in saved}
        days = []
        total_minutes = minutes_day_31 = 0
        cursor = month_start
        while cursor < month_end and cursor <= today:
            record = records_by_date.get(cursor.isoformat())
            if record or employed_on(employee, cursor):
                day = attendance_output(employee, cursor, record, shift_start)
                days.append(day)
                minutes = day["paid_minutes"] or 0
                if day["state"] == "UNRECORDED" and cursor >= FULL_ATTENDANCE_FROM:
                    minutes = WORK_MINUTES
                total_minutes += minutes
                if cursor.day == 31:
                    minutes_day_31 += minutes
            cursor += timedelta(days=1)
        pending_days = sum(row["state"] == "PRESENT" and row["paid_minutes"] is None for row in attendance)
        salary = employee["monthly_salary"]
        # Round once per employee, to the nearest VND with exact integer arithmetic.
        amount = (salary * total_minutes + MONTH_MINUTES // 2) // MONTH_MINUTES if salary is not None else None
        rows.append({
            "employee_id": employee["id"],
            "employee_name": employee["name"],
            "monthly_salary": salary,
            "minutes_days_1_to_30": total_minutes - minutes_day_31,
            "minutes_day_31": minutes_day_31,
            "total_minutes": total_minutes,
            "pending_days": pending_days,
            "amount": amount,
            "attendance": attendance,
            "days": days,
            "advances": advances,
            "advance_total": sum(row["amount"] for row in advances),
            "remaining": None if amount is None else amount - sum(row["amount"] for row in advances),
        })
    return {
        "month": month, "today": today.isoformat(), "shift_start": shift_start,
        "default_from": FULL_ATTENDANCE_FROM.isoformat(), "rows": rows,
        "total_amount": sum(row["amount"] or 0 for row in rows),
        "total_advance": sum(row["advance_total"] for row in rows),
    }
