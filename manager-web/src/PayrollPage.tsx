import { useEffect, useState } from "react";
import { Alert, Button, Input, Modal, Space, Table, Typography } from "antd";
import type { TableProps } from "antd";
import { getPayroll } from "./api";
import {
  attendanceLabel, displayClock, displayDate, formatCurrency, formatMinutes, formatWorkdays, shopToday
} from "./employeeFormat";
import type { PayrollMonth, PayrollRow } from "./employeeTypes";

const detailColumns: TableProps<PayrollRow["attendance"][number]>["columns"] = [
  { title: "Ngày", dataIndex: "work_date", render: (value) => displayDate(value) },
  { title: "Giờ vào", render: (_, row) => displayClock(row.clock_in, row.work_date) },
  { title: "Giờ ra", render: (_, row) => displayClock(row.clock_out, row.work_date) },
  { title: "Giờ công", render: (_, row) => formatMinutes(row.paid_minutes) },
  { title: "Trạng thái", render: (_, row) => attendanceLabel(row) }
];

export default function PayrollPage() {
  const latestMonth = shopToday().slice(0, 7);
  const [month, setMonth] = useState(latestMonth);
  const [request, setRequest] = useState({ month: latestMonth });
  const [payroll, setPayroll] = useState<PayrollMonth>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<PayrollRow>();
  const result = payroll?.month === month ? payroll : undefined;
  const pendingDays = result?.rows.reduce((total, row) => total + row.pending_days, 0) ?? 0;
  const withoutSalary = result?.rows.filter((row) => row.monthly_salary === null).length ?? 0;

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void getPayroll(request.month).then((value) => {
      if (active) setPayroll(value);
    }).catch((failure: Error) => {
      if (active) {
        setError(failure.message);
        setPayroll(undefined);
      }
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [request]);

  const columns: TableProps<PayrollRow>["columns"] = [
    { title: "Nhân viên", render: (_, row) => <Button type="link" className="table-link" onClick={() => setDetail(row)}>
      {row.employee_name} · {row.employee_id}
    </Button> },
    { title: "Lương tháng", align: "right", render: (_, row) => formatCurrency(row.monthly_salary) },
    { title: "Công ngày 1–30", align: "right", render: (_, row) => formatWorkdays(row.minutes_days_1_to_30) },
    { title: "Công ngày 31", align: "right", render: (_, row) => formatWorkdays(row.minutes_day_31) },
    { title: "Tổng công", align: "right", render: (_, row) => formatWorkdays(row.total_minutes) },
    { title: "Lương tính được", align: "right", render: (_, row) => formatCurrency(row.amount) }
  ];

  return <>
    <div className="page-heading">
      <div><Typography.Title level={2}>Bảng lương</Typography.Title>
        <Typography.Text type="secondary">Lương tháng ÷ 30 ÷ 8 × số giờ công.</Typography.Text></div>
    </div>
    <div className="toolbar">
      <Input type="month" aria-label="Tháng tính lương" value={month} max={latestMonth}
        onChange={(event) => { if (event.target.value) { setMonth(event.target.value); setError(""); } }} style={{ width: 175 }} />
      <Button type="primary" loading={loading} onClick={() => setRequest({ month })}>Tính lương</Button>
      {result && <Typography.Text strong>{pendingDays || withoutSalary ? "Tổng lương tạm tính" : "Tổng lương"}: {formatCurrency(result.total_amount)}</Typography.Text>}
    </div>
    <Space direction="vertical" size="small" style={{ width: "100%" }}>
      {error && <Alert type="error" showIcon message={error} />}
      {pendingDays > 0 && <Alert type="warning" showIcon message={`Có ${pendingDays} lượt thiếu giờ ra. Kết quả tạm tính chưa gồm các lượt này.`} />}
      {withoutSalary > 0 && <Alert type="warning" showIcon message={`Có ${withoutSalary} nhân viên chưa có mức lương cho tháng này.`} />}
      <div className="table-card">
        <Table rowKey="employee_id" columns={columns} dataSource={result?.rows ?? []} loading={loading}
          pagination={{ pageSize: 15 }} scroll={{ x: 760 }}
          locale={{ emptyText: result ? "Không có nhân viên cho tháng này." : "Chọn tháng và bấm Tính lương." }} />
      </div>
    </Space>
    <Modal open={!!detail} title={detail ? `Chi tiết lương · ${detail.employee_name}` : "Chi tiết lương"}
      width={830} footer={<Button onClick={() => setDetail(undefined)}>Đóng</Button>} onCancel={() => setDetail(undefined)}>
      {detail && <Space direction="vertical" style={{ width: "100%" }}>
        <Typography.Text strong>{formatMinutes(detail.total_minutes)} · {formatWorkdays(detail.total_minutes)} công · {formatCurrency(detail.amount)}</Typography.Text>
        <Table rowKey="work_date" size="small" columns={detailColumns} dataSource={detail.attendance} scroll={{ x: 565 }}
          pagination={{ pageSize: 10, hideOnSinglePage: true }} locale={{ emptyText: "Chưa ghi nhận công." }} />
      </Space>}
    </Modal>
  </>;
}
