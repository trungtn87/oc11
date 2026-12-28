import type { PageKey } from "./navigation";
import { lazy, Suspense, useState } from "react";
import { Button, Card, Col, Input, Progress, Row, Select, Space, Statistic, Tag, Typography } from "antd";
import dayjs from "dayjs";
import { useDashboard, useToday } from "./dashboardData";
import type { DashboardSummary } from "./types";

const { Title, Text } = Typography;
const DashboardInsights = lazy(() => import("./DashboardInsights"));

function formatMoney(value: number) {
  return new Intl.NumberFormat("vi-VN").format(value) + " đ";
}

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

export default function Dashboard({ onNavigate }: { onNavigate: (key: PageKey) => void }) {
  const [period, setPeriod] = useState<DashboardPeriod>("TODAY");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [showInsights, setShowInsights] = useState(false);

  const today = useToday();
  const range = dashboardPeriodRange(period, today, customFrom, customTo);
  const { data, loading, status, valid, refresh } = useDashboard(range.from, range.to, true);
  const quickActions: { label: string; target: PageKey; disabled: boolean }[] = [
    { label: "Bán hàng (POS)", target: "sales-pos", disabled: false },
    { label: "Nhập hàng", target: "purchase-orders", disabled: false },
    { label: "Sổ tiền", target: "money-ledgers", disabled: false },
    { label: "Thêm hàng hóa", target: "item-list", disabled: false },
    { label: "Tồn kho", target: "stock", disabled: false }
  ];

  return (
    <>
      <div className="dashboard-heading">
        <div>
          <Title level={2}>Tổng quan</Title>
          <Text type="secondary" role="status">{status}</Text>
        </div>
        <Space wrap>
          <Button onClick={refresh} disabled={!valid || loading}>Làm mới</Button>
          <Select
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

      <Card className="dashboard-card dashboard-quick-card" title="Thao tác nhanh">
        <div className="quick-actions">
          {quickActions.map((action, index) => (
            <Button
              key={action.label}
              type={index === 0 ? "primary" : "default"}
              disabled={action.disabled}
              onClick={() => onNavigate(action.target)}
              className="quick-action-btn"
            >
              {action.label}
            </Button>
          ))}
        </div>
      </Card>

      {data && <>
        <DashboardMetrics data={data} period={period} onNavigate={onNavigate} />
        <Card className="dashboard-card" title="Phân tích chi tiết Tổng quan"
          extra={<Button size="small" aria-expanded={showInsights} aria-controls="dashboard-insights"
            onClick={() => setShowInsights((open) => !open)}>
            {showInsights ? "Thu gọn" : "Xem phân tích"}
          </Button>}>
          <div id="dashboard-insights" hidden={!showInsights}>
            {showInsights && <Suspense fallback={<Text role="status">Đang mở phân tích…</Text>}>
              <DashboardInsights key={data.as_of} summary={data} onNavigate={onNavigate} />
            </Suspense>}
          </div>
        </Card>
      </>}
    </>
  );
}

function DashboardMetrics({ data, period, onNavigate }: {
  data: DashboardSummary; period: DashboardPeriod; onNavigate: (key: PageKey) => void;
}) {
  const { sales, purchases, funds, accounts, stock, cash } = data;
  const stockAvailableCount = stock.positive;
  const stockEmptyCount = stock.zero + stock.negative;
  const stockCount = stockAvailableCount + stockEmptyCount;
  const stockPercent = stockCount ? Math.round(stockAvailableCount / stockCount * 100) : 0;
  const recentActivities = [
    ...data.recent_receipts.map(r => ({ id: `purchase-${r.id}`, time: r.receipt_time,
      title: `Nhập hàng ${r.receipt_code}`, description: r.supplier_name, amount: r.total_amount, direction: "PURCHASE" })),
    ...data.recent_transactions.map(t => ({ ...t, id: `fund-${t.id}`,
      title: `${t.direction === "IN" ? "Phiếu thu" : "Phiếu chi"} ${t.reference_code ?? ""}`.trim() }))
  ].sort((a, b) => Date.parse(b.time) - Date.parse(a.time)).slice(0, 6);
  const metricCards = [
    {
      label: `Doanh thu ${dashboardPeriodLabel(period)}`,
      value: sales.revenue,
      suffix: "đ",
      tone: "green",
      note: `${sales.count} đơn đã chốt · ${sales.debt_count} đơn còn nợ`
    },
    {
      label: `Nhập hàng ${dashboardPeriodLabel(period)}`,
      value: purchases.total,
      suffix: "đ",
      tone: "blue",
      note: `${purchases.count} phiếu nhập`
    },
    {
      label: `Chi ${dashboardPeriodLabel(period)}`,
      value: cash.expense,
      suffix: "đ",
      tone: "red",
      note: "Không tính chuyển quỹ / cân đối"
    },
    {
      label: "Tổng số dư quỹ",
      value: funds.balance,
      suffix: "đ",
      tone: "orange",
      note: `Số dư hiện tại · ${funds.count} quỹ / tài khoản`
    }
  ];

  return (
    <>
      <Row gutter={[14, 14]} className="metrics-row">
        {metricCards.map((metric) => (
          <Col xs={24} sm={12} xl={6} key={metric.label}>
            <Card
              className={`metric-card metric-${metric.tone}`}
              bordered={false}
            >
              <Statistic
                title={metric.label}
                value={metric.value}
                precision={0}
                suffix={metric.suffix}
                formatter={(value) =>
                  metric.suffix === "đ"
                    ? new Intl.NumberFormat("vi-VN").format(Number(value))
                    : String(value)
                }
              />
              <Text type="secondary" className="metric-note">
                {metric.note}
              </Text>
            </Card>
          </Col>
        ))}
      </Row>

      <Card
        className="dashboard-card dashboard-account-balances"
        title="Số dư quỹ và tài khoản"
        extra={<Button size="small" onClick={() => onNavigate("fund-accounts")}>Quản lý quỹ và tài khoản</Button>}
      >
        {accounts.length === 0 ? (
          <div className="compact-empty">
            <Text strong>Chưa có quỹ tiền mặt hoặc tài khoản ngân hàng.</Text>
          </div>
        ) : (
          <>
            <Text type="secondary" className="dashboard-account-caption">Số dư hiện tại</Text>
            <Row gutter={[10, 10]}>
              {accounts.map((account) => (
                <Col xs={24} sm={12} xl={6} key={account.id}>
                  <div className="dashboard-account-balance">
                    <Text strong>{account.name}</Text>
                    <Text type="secondary">
                      {account.type === "BANK" ? account.bank_name || "Ngân hàng" : "Tiền mặt"}
                      {!account.is_active && " · Ngừng sử dụng"}
                    </Text>
                    <Text strong type={account.current_balance < 0 ? "danger" : undefined}>
                      {formatMoney(account.current_balance)}
                    </Text>
                  </div>
                </Col>
              ))}
            </Row>
          </>
        )}
      </Card>

      <Row gutter={[14, 14]} className="dashboard-grid">
        <Col xs={24} xl={16}>
          <Card
            className="dashboard-card"
            title={`Doanh thu ${dashboardPeriodLabel(period)}`}
          >
            <Row gutter={[16, 16]}>
              <Col xs={24} md={8}>
                <Statistic
                  title="Tổng tiền đơn"
                  value={sales.revenue}
                  suffix="đ"
                  formatter={(value) =>
                    new Intl.NumberFormat("vi-VN").format(Number(value))
                  }
                />
              </Col>
              <Col xs={24} md={8}>
                <Statistic
                  title="Số đơn"
                  value={sales.count}
                />
              </Col>
              <Col xs={24} md={8}>
                <Statistic
                  title="Đã thu của đơn trong kỳ"
                  value={sales.collected}
                  suffix="đ"
                  formatter={(value) =>
                    new Intl.NumberFormat("vi-VN").format(Number(value))
                  }
                />
              </Col>
            </Row>
          </Card>
        </Col>

        <Col xs={24} xl={8}>
          <Card className="dashboard-card" title="Tình trạng tồn kho hiện tại">
            {stockCount > 0 ? (
              <div className="dashboard-stock-summary">
                <Progress
                  type="circle"
                  percent={stockPercent}
                  size={88}
                  format={() => `${stockAvailableCount}/${stockCount}`}
                  strokeWidth={12}
                />
                <div className="dashboard-stock-copy">
                  <Text strong>{stockAvailableCount} mặt hàng đang có tồn</Text>
                  <Text type={stockEmptyCount > 0 ? "danger" : "secondary"}>
                    {stock.zero} mặt hàng hết · {stock.negative} mặt hàng âm kho
                  </Text>
                  <Button size="small" type={data.reorder_count ? "primary" : "default"}
                    onClick={() => onNavigate("reorder")}>
                    {data.reorder_count ?? 0} mặt hàng sắp hết
                  </Button>
                  <Button size="small" onClick={() => onNavigate("stock")}>
                    Xem tồn kho
                  </Button>
                </div>
              </div>
            ) : (
              <div className="compact-empty">
                <Text strong>Chưa có dữ liệu tồn kho</Text>
                <Text type="secondary">
                  Dữ liệu sẽ xuất hiện sau khi có hàng hóa và nhập kho.
                </Text>
              </div>
            )}
          </Card>
        </Col>

        <Col xs={24} lg={8}>
          <Card
            className="dashboard-card"
            title={`Dòng tiền ${dashboardPeriodLabel(period)}`}
          >
            <div className="dashboard-money-summary">
              <div>
                <Text type="secondary">Thu</Text>
                <Text strong className="dashboard-money-in">
                  {formatMoney(cash.income)}
                </Text>
              </div>
              <div>
                <Text type="secondary">Chi</Text>
                <Text strong type="danger">
                  {formatMoney(cash.expense)}
                </Text>
              </div>
              <div>
                <Text type="secondary">Chênh lệch</Text>
                <Text strong>
                  {formatMoney(cash.income - cash.expense)}
                </Text>
              </div>
            </div>
            <Text type="secondary" className="dashboard-section-note">
              Chỉ tính phiếu thu/chi thông thường, không tính chuyển quỹ và cân đối.
            </Text>
          </Card>
        </Col>

        <Col xs={24} lg={8}>
          <Card
            className="dashboard-card"
            title={`Nhập hàng ${dashboardPeriodLabel(period)}`}
            extra={<Tag>{purchases.count} phiếu</Tag>}
          >
            {purchases.count > 0 ? (
              <div className="dashboard-mini-list">
                {data.recent_receipts.slice(0, 4)
                  .map((receipt) => (
                    <div className="dashboard-mini-row" key={receipt.id}>
                      <div>
                        <Text strong>{receipt.receipt_code}</Text>
                        <div>
                          <Text type="secondary">
                            {receipt.supplier_name} • {formatDateTime(receipt.receipt_time)}
                          </Text>
                        </div>
                      </div>
                      <Text strong>{formatMoney(receipt.total_amount)}</Text>
                    </div>
                  ))}
              </div>
            ) : (
              <div className="compact-empty">
                <Text strong>Chưa có phiếu nhập</Text>
              </div>
            )}
          </Card>
        </Col>

        <Col xs={24} lg={8}>
          <Card
            className="dashboard-card"
            title={`Hoạt động ${dashboardPeriodLabel(period)}`}
          >
            {recentActivities.length > 0 ? (
              <div className="dashboard-activity-list">
                {recentActivities.map((activity) => (
                  <div className="dashboard-activity-row" key={activity.id}>
                    <div
                      className={`activity-dot activity-dot-${activity.direction.toLowerCase()}`}
                    />
                    <div className="dashboard-activity-copy">
                      <Text strong>{activity.title}</Text>
                      <div>
                        <Text type="secondary">
                          {activity.description} • {formatDateTime(activity.time)}
                        </Text>
                      </div>
                    </div>
                    <Text strong>{formatMoney(activity.amount)}</Text>
                  </div>
                ))}
              </div>
            ) : (
              <div className="compact-empty">
                <Text strong>Chưa có hoạt động</Text>
                <Text type="secondary">
                  Phiếu nhập và thu/chi mới sẽ hiển thị tại đây.
                </Text>
              </div>
            )}
          </Card>
        </Col>
      </Row>

      <Row gutter={[14, 14]} className="dashboard-bottom">
        <Col xs={24}>
          <Card className="dashboard-card" title="Báo cáo nhanh">
            <div className="report-links">
              <Button disabled>Xem doanh thu</Button>
              <Button onClick={() => onNavigate("stock")}>Xem tồn kho</Button>
              <Button onClick={() => onNavigate("purchase-orders")}>
                Xem nhập hàng
              </Button>
              <Button onClick={() => onNavigate("money-ledgers")}>Xem thu chi</Button>
            </div>
          </Card>
        </Col>
      </Row>
    </>
  );
}
