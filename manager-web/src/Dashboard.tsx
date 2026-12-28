import type { PageKey } from "./navigation";
import { useState } from "react";
import { Button, Input, Select, Space, Statistic, Typography } from "antd";
import { ArrowDownOutlined, InboxOutlined, PlusOutlined, ReloadOutlined, ShopOutlined, ShoppingCartOutlined, WalletOutlined } from "@ant-design/icons";
import DashboardInsights from "./DashboardInsights";
import { money, type Range } from "./reports/model";
import "./Dashboard.css";
import dayjs from "dayjs";
import { useDashboard, useToday } from "./dashboardData";
import type { DashboardSummary } from "./types";

const { Title, Text } = Typography;

type DashboardPeriod =
  | "TODAY"
  | "YESTERDAY"
  | "MONTH"
  | "QUARTER"
  | "YEAR"
  | "CUSTOM";

function dashboardPeriodRange(
  period: DashboardPeriod,
  day: string,
  customFrom = "",
  customTo = ""
): { from: string; to: string } {
  const today = new Date(day + "T00:00:00");

  if (period === "CUSTOM") {
    return { from: customFrom, to: customTo };
  }

  let from = new Date(today);
  let to = new Date(today);

  if (period === "YESTERDAY") {
    from.setDate(from.getDate() - 1);
    to = new Date(from);
  } else if (period === "MONTH") {
    from = new Date(today.getFullYear(), today.getMonth(), 1);
  } else if (period === "QUARTER") {
    from = new Date(
      today.getFullYear(),
      Math.floor(today.getMonth() / 3) * 3,
      1
    );
  } else if (period === "YEAR") {
    from = new Date(today.getFullYear(), 0, 1);
  }

  return { from: dayjs(from).format("YYYY-MM-DD"), to: dayjs(to).format("YYYY-MM-DD") };
}

function dashboardPeriodLabel(period: DashboardPeriod) {
  if (period === "TODAY") return "hôm nay";
  if (period === "YESTERDAY") return "hôm qua";
  if (period === "MONTH") return "tháng này";
  if (period === "QUARTER") return "quý này";
  if (period === "YEAR") return "năm nay";
  return "khoảng đã chọn";
}

function formatDateTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return new Intl.DateTimeFormat("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(date);
}

export default function Dashboard({ onNavigate }: { onNavigate: (key: PageKey, range?: Range) => void }) {
  const [period, setPeriod] = useState<DashboardPeriod>("TODAY");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");


  const today = useToday();
  const range = dashboardPeriodRange(period, today, customFrom, customTo);
  const { data, loading, status, valid, refresh } = useDashboard(range.from, range.to, true);
  const quickActions = [
    { label: "Bán hàng (POS)", target: "sales-pos", icon: <ShopOutlined /> },
    { label: "Nhập hàng", target: "purchase-orders", icon: <ShoppingCartOutlined /> },
    { label: "Sổ tiền", target: "money-ledgers", icon: <WalletOutlined /> },
    { label: "Thêm hàng hóa", target: "item-list", icon: <PlusOutlined /> },
    { label: "Tồn kho", target: "stock", icon: <InboxOutlined /> }
  ] as const;

  return (
    <div className="manager-overview">
      <div className="dashboard-heading">
        <div>
          <Title level={2}>Tổng quan</Title>
          <Text type="secondary" role="status">{status}</Text>
        </div>
        <Space wrap>
          <Button icon={<ReloadOutlined />} onClick={refresh} disabled={!valid || loading}>Làm mới</Button>
          <Select
            aria-label="Kỳ báo cáo"
            value={period}
            onChange={(value) => setPeriod(value as DashboardPeriod)}
            style={{ minWidth: 130 }}
            options={[
              { value: "TODAY", label: "Hôm nay" },
              { value: "YESTERDAY", label: "Hôm qua" },
              { value: "MONTH", label: "Tháng này" },
              { value: "QUARTER", label: "Quý này" },
              { value: "YEAR", label: "Năm nay" },
              { value: "CUSTOM", label: "Tùy chọn" }
            ]}
          />
          {period === "CUSTOM" && (
            <>
              <Input
                type="date"
                value={customFrom}
                onChange={(event) => setCustomFrom(event.target.value)}
                style={{ width: 145 }}
                aria-label="Từ ngày"
              />
              <Input
                type="date"
                value={customTo}
                min={customFrom || undefined}
                onChange={(event) => setCustomTo(event.target.value)}
                style={{ width: 145 }}
                aria-label="Đến ngày"
              />
            </>
          )}
        </Space>
      </div>

      <nav className="overview-actions" aria-label="Thao tác nhanh">
        {quickActions.map((action, index) => (
          <Button key={action.target} type={index ? "default" : "primary"} icon={action.icon}
            onClick={() => onNavigate(action.target)}>{action.label}</Button>
        ))}
      </nav>

      {data && <>
        <Metrics data={data} period={period} />
        <DashboardInsights key={data.as_of + data.from_date + data.to_date} summary={data}
          onNavigate={onNavigate} today={today} refresh={refresh} />
        <Recent data={data} onNavigate={onNavigate} />
      </>}
    </div>
  );
}

function Metrics({ data, period }: { data: DashboardSummary; period: DashboardPeriod }) {
  const { sales, purchases, funds, cash } = data;
  const label = dashboardPeriodLabel(period);
  const cards = [
    { name: "Doanh thu " + label, value: sales.revenue, icon: <ShopOutlined />, tone: "green",
      note: `${sales.count} đơn đã chốt · ${sales.debt_count} đơn còn nợ` },
    { name: "Nhập hàng " + label, value: purchases.total, icon: <ShoppingCartOutlined />, tone: "blue",
      note: `${purchases.count} phiếu · ${purchases.debt_count ?? 0} phiếu còn nợ` },
    { name: "Chi " + label, value: cash.expense, icon: <ArrowDownOutlined />, tone: "red",
      note: "Không gồm chuyển quỹ và cân đối" },
    { name: "Tổng số dư quỹ", value: funds.balance, icon: <WalletOutlined />, tone: "orange",
      note: `Hiện tại · ${funds.count} quỹ và tài khoản` }
  ];
  return <section className="overview-kpis" aria-label="Chỉ số tổng quan">
    {cards.map(card => <div key={card.tone} className={"overview-kpi metric-" + card.tone}>
      <Statistic title={<>{card.icon} {card.name}</>} value={card.value} suffix="đ"
        formatter={value => Number(value).toLocaleString("vi-VN")} />
      <small>{card.note}</small>
    </div>)}
  </section>;
}

function Recent({ data, onNavigate }: { data: DashboardSummary; onNavigate: (key: PageKey) => void }) {
  const receipts = data.recent_receipts.map(r => ({
    id: "p" + r.id, title: r.receipt_code, description: r.supplier_name,
    time: r.receipt_time, amount: r.total_amount, direction: "PURCHASE"
  }));
  const activities = [
    ...receipts.map(row => ({ ...row, title: "Nhập hàng " + row.title })),
    ...data.recent_transactions.map(t => ({ ...t, id: "f" + t.id,
      title: `${t.direction === "IN" ? "Phiếu thu" : "Phiếu chi"} ${t.reference_code ?? ""}`.trim() }))
  ].sort((a, b) => Date.parse(b.time) - Date.parse(a.time)).slice(0, 6);

  return <div className="overview-pair">
    {[
      { label: "Phiếu nhập gần đây", rows: receipts.slice(0, 4), link: "Phiếu nhập", page: "purchase-orders" },
      { label: "Hoạt động gần đây", rows: activities, link: "Mở sổ tiền", page: "money-ledgers" },
    ].map(({ label, rows, link, page }) =>
      <section key={label} className="overview-panel">
        <header><h3>{label}</h3><Button type="link" onClick={() => onNavigate(page as PageKey)}>{link}</Button></header>
        {!rows.length && <p>Chưa có {label === "Phiếu nhập gần đây" ? "phiếu nhập" : "hoạt động"} trong kỳ.</p>}
        {rows.map(row => <div key={row.id} className="overview-line">
          <span>{row.title}<small>{row.description} · {formatDateTime(row.time)}</small></span>
          <strong className={row.direction === "OUT" ? "out" : row.direction === "IN" ? "in" : ""}>{money(row.amount)}</strong>
        </div>)}
      </section>)}
  </div>;
}
