import { useEffect, useRef, useState } from "react";
import { Alert, Button, Form, Input, Modal, Popconfirm, Select } from "antd";
import { createFundTransaction, deleteFundTransaction, getFundAccounts } from "./api";
import { DongInput, positiveDong, positiveDongRule } from "./DongInput";
import { displayDate, formatCurrency } from "./employeeFormat";
import type { PayrollRow } from "./employeeTypes";
import { purchaseSyncId } from "./purchaseSyncId";
import type { FundAccount } from "./types";

type Values = { employee_id: string; amount: string; fund_account_id: number; date: string; note?: string };

type Props = {
  month: string; today: string; rows: PayrollRow[]; employeeId?: string;
  onClose: () => void; onChanged: () => void;
};

export default function SalaryAdvanceModal({ month, today, rows, employeeId, onClose, onChanged }: Props) {
  const [accounts, setAccounts] = useState<FundAccount[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const syncId = useRef(purchaseSyncId());
  const [form] = Form.useForm<Values>();
  const monthEnd = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const lastDate = monthEnd < today ? monthEnd : today;
  const advances = rows.flatMap((row) => row.advances.map((advance) => ({ ...advance, name: row.employee_name })));

  function loadAccounts() {
    return getFundAccounts().then((all) => {
      const active = all.filter((account) => account.is_active);
      setAccounts(active);
      if (!form.getFieldValue("fund_account_id")) {
        const first = active.find((account) => account.type === "CASH" && account.is_default) ?? active[0];
        if (first) form.setFieldValue("fund_account_id", first.id);
      }
    }).catch((failure: Error) => setError(failure.message));
  }
  useEffect(() => { void loadAccounts(); }, []);

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      setNotice(done);
      onChanged();
      await loadAccounts();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function submit(values: Values) {
    const account = accounts.find((item) => item.id === values.fund_account_id);
    if (!account) return;
    const clock = values.date === today
      ? new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit" }).format(new Date())
      : "12:00";
    void run(async () => {
      await createFundTransaction({
        client_sync_id: syncId.current, employee_id: values.employee_id,
        account_type: account.type, fund_account_id: account.id,
        direction: "OUT", transaction_type: "NORMAL",
        amount: positiveDong(values.amount)!, transaction_time: `${values.date}T${clock}`,
        note: values.note?.trim() || null,
      });
      syncId.current = purchaseSyncId();
      form.resetFields(["amount", "note"]);
    }, `Đã ghi phiếu chi và trừ vào ${account.name}.`);
  }

  return <Modal open width={640} title="Ứng lương" footer={<Button onClick={onClose} disabled={busy}>Đóng</Button>}
    onCancel={busy ? undefined : onClose} maskClosable={false}>
    {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
    {notice && <Alert type="success" showIcon message={notice} style={{ marginBottom: 12 }} />}
    <Form form={form} layout="vertical" onFinish={submit} initialValues={{ employee_id: employeeId, date: lastDate }}>
      <div className="pa-grid">
        <Form.Item name="employee_id" label="Nhân viên" rules={[{ required: true, message: "Chọn nhân viên." }]}>
          <Select options={rows.map((row) => ({ value: row.employee_id, label: `${row.employee_name} · ${row.employee_id}` }))} />
        </Form.Item>
        <Form.Item name="amount" label="Số tiền ứng" rules={[positiveDongRule]}>
          <DongInput controls={false} style={{ width: "100%" }} addonAfter="đ" />
        </Form.Item>
        <Form.Item name="fund_account_id" label="Chi từ quỹ" rules={[{ required: true, message: "Chọn quỹ." }]}>
          <Select options={accounts.map((account) => ({
            value: account.id, label: `${account.name} · còn ${formatCurrency(account.current_balance)}` }))} />
        </Form.Item>
        <Form.Item name="date" label="Ngày ứng" rules={[{ required: true, message: "Chọn ngày." }]}>
          <Input type="date" min={`${month}-01`} max={lastDate} />
        </Form.Item>
      </div>
      <Form.Item name="note" label="Ghi chú"><Input maxLength={1000} /></Form.Item>
      <Button type="primary" htmlType="submit" loading={busy}>Ứng và trừ quỹ</Button>
    </Form>
    <h4 className="pa-title">Đã ứng trong tháng {Number(month.slice(5))}/{month.slice(0, 4)}</h4>
    {!advances.length && <p className="pa-empty">Chưa có khoản ứng nào.</p>}
    {advances.map((advance) => <div className="pa-row" key={advance.id}>
      <div><b>{advance.name}</b><small>{displayDate(advance.business_day)} · {advance.fund_name} · {advance.reference_code}</small></div>
      <b>{formatCurrency(advance.amount)}</b>
      <Popconfirm title="Hủy khoản ứng này?" description="Tiền được hoàn lại vào quỹ." okText="Hủy khoản ứng" cancelText="Không"
        onConfirm={() => run(() => deleteFundTransaction(advance.id), "Đã hủy khoản ứng và hoàn tiền vào quỹ.")}>
        <Button type="link" danger disabled={busy}>Hủy</Button>
      </Popconfirm>
    </div>)}
  </Modal>;
}
