import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Button,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Spin,
  Tabs
} from "antd";
import {
  ClockCircleOutlined,
  LockOutlined,
  WalletOutlined
} from "@ant-design/icons";
import {
  createPosSalaryAdvance,
  getPosAttendanceDay,
  getPosSalaryAdvancesToday,
  savePosAttendanceDay,
  voidPosSalaryAdvance
} from "./api";
import { DongInput, parseDong, positiveDong, positiveDongRule } from "./DongInput";
import {
  displayDate,
  formatCurrency,
  formatMinutes,
  shiftRange,
  WORK_MINUTES
} from "./employeeFormat";
import type {
  PosAttendanceDay,
  PosAttendanceRow,
  PosDayEntry,
  PosSalaryAdvanceDay
} from "./employeeTypes";
import {
  addMinutes,
  FULL,
  hasChange,
  lostMinutes,
  readMark,
  toEdit,
  type DayMark
} from "./payrollDay";
import { purchaseSyncId } from "./purchaseSyncId";
import "./PosAttendance.css";

const WEEKDAYS = ["Chủ nhật", "Thứ hai", "Thứ ba", "Thứ tư", "Thứ năm", "Thứ sáu", "Thứ bảy"];
const QUICK_MINUTES = [15, 30, 60, 120];
const QUICK_AMOUNTS = [200_000, 500_000, 1_000_000];

const sameMark = (a: DayMark, b: DayMark) =>
  a.off === b.off && a.late === b.late && a.early === b.early && a.open === b.open;

function formatWeekdayDate(isoDate: string) {
  const day = WEEKDAYS[new Date(isoDate + "T00:00:00Z").getUTCDay()];
  return `${day}, ${displayDate(isoDate)}`;
}

type Props = {
  initialTab?: "attendance" | "advance";
  onClose: () => void;
  onAdvanceChanged?: () => void;
};

type AdvanceFormValues = {
  employee_id: string;
  amount: string;
  fund_account_id: number;
  note?: string;
};

export default function PosAttendance({
  initialTab = "attendance",
  onClose,
  onAdvanceChanged
}: Props) {
  const [activeTab, setActiveTab] = useState<"attendance" | "advance">(initialTab);

  // Tab 1: Attendance today
  const [attendance, setAttendance] = useState<PosAttendanceDay>();
  const [originalMarks, setOriginalMarks] = useState<Map<string, DayMark>>(new Map());
  const [draftMarks, setDraftMarks] = useState<Map<string, DayMark>>(new Map());
  const [attLoading, setAttLoading] = useState(true);
  const [attSaving, setAttSaving] = useState(false);
  const [attError, setAttError] = useState("");
  const [attNotice, setAttNotice] = useState("");
  const attLock = useRef(false);

  // Tab 2: Salary advance today
  const [advanceDay, setAdvanceDay] = useState<PosSalaryAdvanceDay>();
  const [advLoading, setAdvLoading] = useState(false);
  const [advBusy, setAdvBusy] = useState(false);
  const [advError, setAdvError] = useState("");
  const [advNotice, setAdvNotice] = useState("");
  const [prefillEmployeeId, setPrefillEmployeeId] = useState<string>();
  const syncId = useRef(purchaseSyncId());
  const advRequested = useRef(false);
  const [form] = Form.useForm<AdvanceFormValues>();
  const watchedAmount = Form.useWatch("amount", form);
  const watchedFundId = Form.useWatch("fund_account_id", form);

  const busy = attSaving || advBusy;

  function applyAttendanceDay(value: PosAttendanceDay) {
    const marks = new Map(
      value.rows.map((row) => [row.employee_id, readMark(row, value.default_from)])
    );
    setAttendance(value);
    setOriginalMarks(marks);
    setDraftMarks(new Map(marks));
  }

  async function loadAttendance() {
    setAttLoading(true);
    setAttError("");
    setAttNotice("");
    try {
      applyAttendanceDay(await getPosAttendanceDay());
    } catch (failure) {
      setAttendance(undefined);
      setAttError((failure as Error).message);
    } finally {
      setAttLoading(false);
    }
  }

  async function loadAdvances(clearNotice = true) {
    setAdvLoading(true);
    setAdvError("");
    if (clearNotice) setAdvNotice("");
    try {
      const data = await getPosSalaryAdvancesToday();
      setAdvanceDay(data);
      const currentFund = form.getFieldValue("fund_account_id");
      if (!currentFund || !data.accounts.some((item) => item.id === currentFund)) {
        const preferred =
          data.accounts.find((item) => item.type === "CASH" && item.is_default) ??
          data.accounts.find((item) => item.is_default) ??
          data.accounts[0];
        if (preferred) form.setFieldValue("fund_account_id", preferred.id);
      }
      if (prefillEmployeeId && data.employees.some((item) => item.id === prefillEmployeeId)) {
        form.setFieldValue("employee_id", prefillEmployeeId);
        setPrefillEmployeeId(undefined);
      } else {
        const currentEmp = form.getFieldValue("employee_id");
        if ((!currentEmp || !data.employees.some((item) => item.id === currentEmp)) && data.employees[0]) {
          form.setFieldValue("employee_id", data.employees[0].id);
        }
      }
    } catch (failure) {
      setAdvError((failure as Error).message);
    } finally {
      setAdvLoading(false);
    }
  }

  useEffect(() => {
    void loadAttendance();
  }, []);

  useEffect(() => {
    if (activeTab === "advance" && !advRequested.current) {
      advRequested.current = true;
      void loadAdvances();
    }
  }, [activeTab]);

  useEffect(() => {
    if (activeTab === "advance" && prefillEmployeeId && advanceDay) {
      if (advanceDay.employees.some((item) => item.id === prefillEmployeeId)) {
        form.setFieldValue("employee_id", prefillEmployeeId);
      }
      setPrefillEmployeeId(undefined);
    }
  }, [activeTab, prefillEmployeeId, advanceDay, form]);

  function setMark(employeeId: string, mark: DayMark) {
    setAttNotice("");
    setAttError("");
    setDraftMarks((current) => new Map(current).set(employeeId, mark));
  }

  function resetAllEditableToFull() {
    if (!attendance) return;
    setAttNotice("");
    setAttError("");
    setDraftMarks((current) => {
      const next = new Map(current);
      for (const row of attendance.rows) {
        if (row.editable) next.set(row.employee_id, FULL);
      }
      return next;
    });
  }

  const rows = attendance?.rows ?? [];
  const defaultFrom = attendance?.default_from ?? "";
  const editableRows = rows.filter((row) => row.editable);
  const lockedWebCount = rows.filter((row) => !row.editable && row.source === "WEB").length;
  const openCount = rows.filter((row) => draftMarks.get(row.employee_id)?.open).length;
  const exceptionCount = rows.filter((row) => {
    const mark = draftMarks.get(row.employee_id);
    return mark ? hasChange(mark) : false;
  }).length;
  const fullCount = rows.length - exceptionCount - openCount;

  async function saveAttendance() {
    if (!attendance || attLock.current || attLoading || !editableRows.length) return;
    const entries: PosDayEntry[] = [];
    for (const row of editableRows) {
      const orig = originalMarks.get(row.employee_id);
      const mark = draftMarks.get(row.employee_id);
      if (!orig || !mark) return;
      if (!mark.off && mark.late + mark.early >= WORK_MINUTES) {
        setAttError(`${row.employee_name}: đi muộn và về sớm hết cả ca. Hãy chọn Nghỉ làm.`);
        return;
      }
      if (mark.open && sameMark(orig, mark)) {
        entries.push({
          employee_id: row.employee_id,
          expected_revision: row.revision,
          state: row.state,
          clock_in: row.clock_in,
          clock_out: row.clock_out
        });
      } else {
        entries.push({
          employee_id: row.employee_id,
          ...toEdit(row, mark, defaultFrom)
        });
      }
    }

    attLock.current = true;
    setAttSaving(true);
    setAttError("");
    setAttNotice("");
    try {
      const saved = await savePosAttendanceDay(attendance.work_date, attendance.shift_start, entries);
      applyAttendanceDay(saved);
      const savedMarks = saved.rows.map((row) => readMark(row, saved.default_from));
      const savedExceptions = savedMarks.filter(hasChange).length;
      const savedOpen = savedMarks.filter((mark) => mark.open).length;
      setAttNotice(
        `Đã lưu chấm công · ${saved.rows.length - savedExceptions - savedOpen} đi đủ · ${savedExceptions} có thay đổi.`
      );
    } catch (failure) {
      setAttError((failure as Error).message);
    } finally {
      setAttSaving(false);
      attLock.current = false;
    }
  }

  function jumpToAdvance(employeeId: string) {
    setPrefillEmployeeId(employeeId);
    setActiveTab("advance");
  }

  async function submitAdvance(values: AdvanceFormValues) {
    const amount = positiveDong(values.amount);
    const account = advanceDay?.accounts.find((item) => item.id === values.fund_account_id);
    if (!amount || !account) return;
    setAdvBusy(true);
    setAdvError("");
    setAdvNotice("");
    try {
      await createPosSalaryAdvance({
        client_sync_id: syncId.current,
        employee_id: values.employee_id,
        fund_account_id: account.id,
        amount,
        note: values.note?.trim() || null
      });
      syncId.current = purchaseSyncId();
      form.resetFields(["amount", "note"]);
      setAdvNotice(`Đã ghi phiếu chi ứng lương và trừ vào ${account.name}.`);
      await loadAdvances(false);
      onAdvanceChanged?.();
    } catch (failure) {
      setAdvError((failure as Error).message);
    } finally {
      setAdvBusy(false);
    }
  }

  async function cancelAdvance(id: number) {
    setAdvBusy(true);
    setAdvError("");
    setAdvNotice("");
    try {
      await voidPosSalaryAdvance(id);
      setAdvNotice("Đã hủy khoản ứng và hoàn tiền vào quỹ.");
      await loadAdvances(false);
      onAdvanceChanged?.();
    } catch (failure) {
      setAdvError((failure as Error).message);
    } finally {
      setAdvBusy(false);
    }
  }

  const enteredAmount = parseDong(watchedAmount) ?? 0;
  const selectedAccount = advanceDay?.accounts.find((item) => item.id === watchedFundId);
  const overdraft = Boolean(selectedAccount && enteredAmount > selectedAccount.current_balance);
  const activeDate = activeTab === "advance" && advanceDay ? advanceDay.work_date : attendance?.work_date;
  const shiftEnd = attendance?.shift_start ? shiftRange(attendance.work_date, attendance.shift_start)[1].slice(11, 16) : "";

  function renderAttendanceRow(row: PosAttendanceRow) {
    const id = row.employee_id;
    const mark = draftMarks.get(id) ?? FULL;
    const orig = originalMarks.get(id) ?? FULL;
    const lost = lostMinutes(mark);
    const [start, end] = shiftRange(row.work_date, row.shift_start);
    const lockedByWeb = !row.editable && row.source === "WEB";
    const statusText = mark.open === "pending"
      ? `Thiếu giờ ra (vào ${row.clock_in?.slice(11, 16)})`
      : mark.open === "none"
        ? "Chưa chấm công"
        : mark.off
          ? "Không tính công"
          : lost
            ? `Tính ${formatMinutes(WORK_MINUTES - lost)}`
            : "Đủ 8 giờ";
    const statusClass = mark.off
      ? "pa-pos-status is-off"
      : mark.open
        ? "pa-pos-status is-muted"
        : lost
          ? "pa-pos-status is-warn"
          : "pa-pos-status";
    const rowClass = !row.editable
      ? "pa-pos-row is-locked"
      : hasChange(mark)
        ? "pa-pos-row is-changed"
        : "pa-pos-row";
    const toggle = (key: "late" | "early") => {
      if (!row.editable || busy) return;
      setMark(id, {
        off: false,
        late: mark.late,
        early: mark.early,
        [key]: mark[key] ? 0 : 30
      });
    };
    const cut = lost && row.monthly_salary !== null
      ? Math.round((row.monthly_salary * lost) / (30 * WORK_MINUTES))
      : 0;

    return (
      <div className={rowClass} key={id}>
        <div className="pa-pos-row-main">
          <div className="pa-pos-name">
            <div className="pa-pos-name-top">
              <span>{row.employee_name}</span>
              <span className="pa-pos-code">· {id}</span>
              {lockedByWeb && (
                <span className="pa-pos-src">
                  <LockOutlined aria-hidden /> đã sửa Web
                </span>
              )}
              {!row.editable && !lockedByWeb && (
                <span className="pa-pos-src">Đã ngừng làm</span>
              )}
              {row.editable && row.source === "POS" && (
                <span className="pa-pos-src is-pos">POS</span>
              )}
            </div>
            <span className={statusClass}>
              {statusText}
              {lockedByWeb && " · Muốn chỉnh hãy mở Bảng lương Web"}
            </span>
          </div>

          <div className="pa-pos-opts" role="group" aria-label={row.employee_name}>
            {orig.open && (
              <button
                type="button"
                className="full"
                aria-pressed={!mark.open && !hasChange(mark)}
                disabled={!row.editable || busy}
                onClick={() => setMark(id, FULL)}
              >
                Đi đủ
              </button>
            )}
            <button
              type="button"
              className="off"
              aria-pressed={mark.off}
              disabled={!row.editable || busy}
              onClick={() => setMark(id, mark.off ? FULL : { ...FULL, off: true })}
            >
              Nghỉ làm
            </button>
            <button
              type="button"
              className="late"
              aria-pressed={mark.late > 0}
              disabled={!row.editable || busy}
              onClick={() => toggle("late")}
            >
              Đi muộn
            </button>
            <button
              type="button"
              className="early"
              aria-pressed={mark.early > 0}
              disabled={!row.editable || busy}
              onClick={() => toggle("early")}
            >
              Về sớm
            </button>
          </div>

          <div className="pa-pos-side">
            <span className="pa-pos-cut">
              {cut > 0 ? "−" + formatCurrency(cut) : ""}
            </span>
            {row.editable || lockedByWeb ? (
              <Button
                size="small"
                icon={<WalletOutlined aria-hidden />}
                disabled={busy}
                aria-label={`Ứng lương · ${row.employee_name}`}
                onClick={() => jumpToAdvance(id)}
              >
                Ứng
              </Button>
            ) : null}
          </div>
        </div>

        {(["late", "early"] as const).map((key) => {
          const label = key === "late" ? "Đi muộn" : "Về sớm";
          if (mark.off || mark[key] <= 0) return null;
          return (
            <div className="pa-pos-min" key={key}>
              <span>{label}</span>
              <InputNumber
                min={1}
                max={WORK_MINUTES - 1}
                precision={0}
                addonAfter="phút"
                disabled={!row.editable || busy}
                value={mark[key]}
                aria-label={`${label} (phút) · ${row.employee_name}`}
                onChange={(value) => {
                  if (value && row.editable) setMark(id, { ...mark, [key]: value });
                }}
              />
              {QUICK_MINUTES.map((minutes) => (
                <button
                  type="button"
                  key={minutes}
                  disabled={!row.editable || busy}
                  aria-pressed={mark[key] === minutes}
                  onClick={() => setMark(id, { ...mark, [key]: minutes })}
                >
                  {minutes < 60 ? `${minutes} phút` : `${minutes / 60} giờ`}
                </button>
              ))}
              <small>
                {key === "late"
                  ? `Vào lúc ${addMinutes(start, mark.late).slice(11, 16)}`
                  : `Ra lúc ${addMinutes(end, -mark.early).slice(11, 16)}`}
              </small>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <Modal
      open
      width={780}
      closable={!busy}
      maskClosable={false}
      keyboard={!busy}
      onCancel={busy ? undefined : onClose}
      title={
        <div className="pa-pos-head">
          <span className="pa-pos-head-title">Chấm công &amp; Ứng lương</span>
          {activeDate && (
            <span className="pa-pos-day-badge">
              Chỉ ngày hôm nay · {formatWeekdayDate(activeDate)}
            </span>
          )}
        </div>
      }
      footer={
        <div className="pa-pos-foot">
          {activeTab === "attendance" ? (
            <>
              <span role="status">
                {attendance
                  ? `${fullCount} người đi đủ · ${exceptionCount} người có thay đổi${openCount ? ` · ${openCount} chưa chốt` : ""}${lockedWebCount ? ` · ${lockedWebCount} khóa (Web)` : ""}`
                  : "Đang tải dữ liệu..."}
              </span>
              <Button onClick={onClose} disabled={busy}>Đóng</Button>
              <Button
                type="primary"
                disabled={!editableRows.length || attLoading}
                loading={attSaving}
                onClick={() => void saveAttendance()}
              >
                Lưu chấm công
              </Button>
            </>
          ) : (
            <>
              <span role="status">
                {advanceDay
                  ? `${advanceDay.advances.length} khoản ứng hôm nay · Tổng ${formatCurrency(advanceDay.total_amount)}`
                  : "Đang tải dữ liệu..."}
              </span>
              <Button onClick={onClose} disabled={busy}>Đóng</Button>
            </>
          )}
        </div>
      }
    >
      <Tabs
        className="pa-pos-tabs"
        activeKey={activeTab}
        onChange={(key) => setActiveTab(key as "attendance" | "advance")}
        items={[
          {
            key: "attendance",
            label: (
              <span className="pa-pos-tab-label">
                <ClockCircleOutlined aria-hidden />
                Chấm công hôm nay
                {attendance && (
                  <span className={`pa-pos-pill ${exceptionCount ? "is-warn" : "is-ok"}`}>
                    {exceptionCount ? `${exceptionCount} lưu ý` : "Đủ"}
                  </span>
                )}
              </span>
            ),
            children: (
              <Spin spinning={attLoading}>
                <div className="pa-pos-tools">
                  <span>
                    {attendance?.shift_start
                      ? `Ca mặc định ${attendance.shift_start}–${shiftEnd} (8 giờ). Không chọn gì nghĩa là đi làm đủ, đúng giờ.`
                      : attendance
                        ? "Không chọn gì nghĩa là đi làm đủ, đúng giờ."
                        : "Đang tải ca làm việc..."}
                  </span>
                  <Button
                    size="small"
                    disabled={!editableRows.length || busy || attLoading}
                    onClick={resetAllEditableToFull}
                  >
                    Đặt lại tất cả đi đủ
                  </Button>
                </div>

                {attError && (
                  <Alert
                    type="error"
                    showIcon
                    style={{ marginBottom: 10 }}
                    message={attError}
                    action={<Button disabled={busy} onClick={() => void loadAttendance()}>Tải lại</Button>}
                  />
                )}
                {attNotice && (
                  <Alert type="success" showIcon style={{ marginBottom: 10 }} message={attNotice} />
                )}

                <div className="pa-pos-list">
                  {rows.length > 0 ? (
                    rows.map(renderAttendanceRow)
                  ) : (
                    !attLoading && <p className="pa-pos-adv-empty" style={{ padding: 14 }}>Không có nhân viên làm việc hôm nay.</p>
                  )}
                </div>

                {attendance && (
                  <div className="pa-pos-hint">
                    <LockOutlined aria-hidden /> Khóa cố định ngày{" "}
                    <strong>{displayDate(attendance.work_date)}</strong>. Dòng đã chỉnh trên Web sẽ bị khóa — muốn sửa vui lòng mở <strong>Bảng lương</strong> trên Web quản lý.
                  </div>
                )}
              </Spin>
            )
          },
          {
            key: "advance",
            label: (
              <span className="pa-pos-tab-label">
                <WalletOutlined aria-hidden />
                Ứng lương hôm nay
                {advanceDay && (
                  <span className={`pa-pos-pill ${advanceDay.advances.length ? "is-accent" : ""}`}>
                    {advanceDay.advances.length}
                  </span>
                )}
              </span>
            ),
            children: (
              <Spin spinning={advLoading}>
                {advError && (
                  <Alert
                    type="error"
                    showIcon
                    style={{ marginBottom: 12 }}
                    message={advError}
                    action={<Button disabled={busy} onClick={() => void loadAdvances()}>Tải lại</Button>}
                  />
                )}
                {advNotice && (
                  <Alert type="success" showIcon style={{ marginBottom: 12 }} message={advNotice} />
                )}

                <Form
                  form={form}
                  layout="vertical"
                  onFinish={(values) => void submitAdvance(values)}
                  disabled={advBusy}
                >
                  <div className="pa-pos-adv-grid">
                    <Form.Item
                      name="employee_id"
                      label="Nhân viên"
                      rules={[{ required: true, message: "Chọn nhân viên." }]}
                    >
                      <Select
                        aria-label="Nhân viên"
                        placeholder="Chọn nhân viên"
                        options={(advanceDay?.employees ?? []).map((emp) => ({
                          value: emp.id,
                          label: `${emp.name} · ${emp.id}`
                        }))}
                      />
                    </Form.Item>

                    <Form.Item label="Số tiền ứng" htmlFor="pos-advance-amount" required>
                      <Form.Item
                        name="amount"
                        noStyle
                        rules={[positiveDongRule]}
                      >
                        <DongInput
                          id="pos-advance-amount"
                          controls={false}
                          style={{ width: "100%" }}
                          addonAfter="đ"
                          placeholder="Ví dụ: 500.000"
                        />
                      </Form.Item>
                      <div className="pa-pos-adv-chips">
                        {QUICK_AMOUNTS.map((amount) => (
                          <button
                            type="button"
                            key={amount}
                            disabled={advBusy}
                            className={`pa-pos-amt-chip${enteredAmount === amount ? " is-active" : ""}`}
                            onClick={() => form.setFieldValue("amount", String(amount))}
                          >
                            {formatCurrency(amount)}
                          </button>
                        ))}
                      </div>
                    </Form.Item>

                    <Form.Item
                      name="fund_account_id"
                      label="Chi từ quỹ"
                      rules={[{ required: true, message: "Chọn quỹ." }]}
                    >
                      <Select
                        aria-label="Chi từ quỹ"
                        placeholder="Chọn quỹ"
                        options={(advanceDay?.accounts ?? []).map((account) => ({
                          value: account.id,
                          label: `${account.name} · còn ${formatCurrency(account.current_balance)}`
                        }))}
                      />
                    </Form.Item>

                    <Form.Item label="Ngày ứng (cố định)">
                      <div className="pa-pos-adv-date-lock">
                        <span>
                          {advanceDay ? `${displayDate(advanceDay.work_date)} (Hôm nay)` : "—"}
                        </span>
                        <LockOutlined aria-hidden />
                      </div>
                    </Form.Item>
                  </div>

                  <Form.Item name="note" label="Ghi chú">
                    <Input maxLength={1000} placeholder="Không bắt buộc" />
                  </Form.Item>

                  {overdraft && selectedAccount && (
                    <div className="pa-pos-adv-warning" role="alert">
                      Cảnh báo: Số tiền ứng ({formatCurrency(enteredAmount)}) lớn hơn số dư hiện tại của{" "}
                      <strong>{selectedAccount.name}</strong> ({formatCurrency(selectedAccount.current_balance)}).
                    </div>
                  )}

                  <div className="pa-pos-adv-submit-row">
                    <Button
                      type="primary"
                      htmlType="submit"
                      loading={advBusy}
                      disabled={!advanceDay?.employees.length || !advanceDay?.accounts.length}
                    >
                      Ứng và trừ quỹ
                    </Button>
                    <span className="pa-pos-adv-submit-note">
                      Tự ghi phiếu chi loại <strong>Ứng lương</strong> và trừ vào Bảng lương Web.
                    </span>
                  </div>
                </Form>

                <div className="pa-pos-adv-section">
                  <div className="pa-pos-adv-heading">
                    <h4>
                      Đã ứng hôm nay{advanceDay ? ` (${displayDate(advanceDay.work_date)})` : ""}
                    </h4>
                    {advanceDay && advanceDay.total_amount > 0 && (
                      <span className="pa-pos-adv-total">
                        Tổng: −{formatCurrency(advanceDay.total_amount)}
                      </span>
                    )}
                  </div>

                  {!advanceDay?.advances.length && !advLoading && (
                    <p className="pa-pos-adv-empty">Chưa có khoản ứng nào trong ngày hôm nay.</p>
                  )}

                  {(advanceDay?.advances ?? []).map((advance) => (
                    <div className="pa-pos-adv-row" key={advance.id}>
                      <div className="pa-pos-adv-info">
                        <b>{advance.employee_name}</b>
                        <small>
                          {advance.transaction_time.slice(11, 16)} · {advance.fund_name} · {advance.reference_code}
                          {advance.note ? ` · ${advance.note}` : ""}
                        </small>
                      </div>
                      <span className="pa-pos-adv-amount">{formatCurrency(advance.amount)}</span>
                      <Popconfirm
                        title="Hủy khoản ứng này?"
                        description="Tiền được hoàn lại vào quỹ."
                        okText="Hủy khoản ứng"
                        cancelText="Không"
                        onConfirm={() => void cancelAdvance(advance.id)}
                      >
                        <Button type="link" danger disabled={advBusy}>Hủy</Button>
                      </Popconfirm>
                    </div>
                  ))}
                </div>
              </Spin>
            )
          }
        ]}
      />
    </Modal>
  );
}
