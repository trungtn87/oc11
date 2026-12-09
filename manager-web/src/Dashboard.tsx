import type { PageKey } from "./navigation";
import { useEffect, useState } from "react";
import { Button, Card, Col, Input, message, Progress, Row, Select, Space, Statistic, Tag, Typography } from "antd";
import { getFundAccounts, getFundTransactions, getInventoryStock, getPurchaseReceipts, getSaleOrders } from "./api";
import type { FundAccount, FundTransaction, InventoryStock, PurchaseReceipt, SaleOrder } from "./types";

const { Title, Text } = Typography;

function formatMoney(value: number) {
  return new Intl.NumberFormat("vi-VN").format(value) + " đ";
}

function localDateKey(value: string | Date) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return typeof value === "string" ? value.slice(0, 10) : "";
  }

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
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
  customFrom = "",
  customTo = ""
): { from: string; to: string } {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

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

  return { from: localDateKey(from), to: localDateKey(to) };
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
  const [loading, setLoading] = useState(true);
  const [dashboardError, setDashboardError] = useState("");
  const [purchaseReceipts, setPurchaseReceipts] = useState<PurchaseReceipt[]>([]);
  const [fundAccounts, setFundAccounts] = useState<FundAccount[]>([]);
  const [fundTransactions, setFundTransactions] = useState<FundTransaction[]>([]);
  const [inventoryStock, setInventoryStock] = useState<InventoryStock[]>([]);
  const [salesOrders, setSalesOrders] = useState<SaleOrder[]>([]);
  const [period, setPeriod] = useState<DashboardPeriod>("TODAY");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");

  useEffect(() => {
    let cancelled = false;

    async function loadDashboard() {
      setLoading(true);
      setDashboardError("");

      try {
        const [receipts, accounts, cashLedger, bankLedger, stock, orders] =
          await Promise.all([
            getPurchaseReceipts(),
            getFundAccounts(),
            getFundTransactions({ account_type: "CASH" }),
            getFundTransactions({ account_type: "BANK" }),
            getInventoryStock(),
            getSaleOrders()
          ]);

        if (cancelled) {
          return;
        }

        setPurchaseReceipts(receipts);
        setFundAccounts(accounts);
        setFundTransactions([...cashLedger.items, ...bankLedger.items]);
        setInventoryStock(stock);
        setSalesOrders(orders);
      } catch (error) {
        if (!cancelled) {
          setDashboardError(
            error instanceof Error
              ? error.message
              : "Không tải được dữ liệu tổng quan."
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    void loadDashboard();

    return () => {
      cancelled = true;
    };
  }, []);

  const range = dashboardPeriodRange(period, customFrom, customTo);
  const inSelectedPeriod = (value: string) => {
    const key = localDateKey(value);
    if (!range.from || !range.to) return false;
    return key >= range.from && key <= range.to;
  };

  const activeReceipts = purchaseReceipts.filter((receipt) => !receipt.is_void);
  const periodReceipts = activeReceipts.filter((receipt) =>
    inSelectedPeriod(receipt.receipt_time)
  );
  const periodTransactions = fundTransactions.filter((transaction) =>
    inSelectedPeriod(transaction.transaction_time)
  );
  const normalPeriodTransactions = periodTransactions.filter(
    (transaction) => transaction.transaction_type === "NORMAL"
  );
  const periodSalesOrders = salesOrders.filter(
    (order) => order.status !== "VOID" && inSelectedPeriod(order.order_time)
  );

  const periodSalesTotal = periodSalesOrders.reduce(
    (sum, order) => sum + order.total_amount,
    0
  );
  const periodPurchaseTotal = periodReceipts.reduce(
    (sum, receipt) => sum + receipt.total_amount,
    0
  );
  const periodExpenseTotal = normalPeriodTransactions
    .filter((transaction) => transaction.direction === "OUT")
    .reduce((sum, transaction) => sum + transaction.amount, 0);
  const periodIncomeTotal = normalPeriodTransactions
    .filter((transaction) => transaction.direction === "IN")
    .reduce((sum, transaction) => sum + transaction.amount, 0);
  const totalFundBalance = fundAccounts.reduce(
    (sum, account) => sum + account.current_balance,
    0
  );

  const stockAvailableCount = inventoryStock.filter(
    (item) => item.stock_quantity > 0
  ).length;
  const stockEmptyCount = inventoryStock.filter(
    (item) => item.stock_quantity <= 0
  ).length;
  const stockPercent =
    inventoryStock.length > 0
      ? Math.round((stockAvailableCount / inventoryStock.length) * 100)
      : 0;

  const recentActivities = [
    ...periodReceipts.map((receipt) => ({
      id: `purchase-${receipt.id}`,
      time: receipt.receipt_time,
      title: `Nhập hàng ${receipt.receipt_code}`,
      description: receipt.supplier_name,
      amount: receipt.total_amount,
      direction: "PURCHASE" as const
    })),
    ...periodTransactions
      .filter((transaction) => transaction.transaction_type === "NORMAL")
      .map((transaction) => ({
        id: `fund-${transaction.id}`,
        time: transaction.transaction_time,
        title:
          transaction.direction === "IN"
            ? `Phiếu thu ${transaction.reference_code ?? ""}`.trim()
            : `Phiếu chi ${transaction.reference_code ?? ""}`.trim(),
        description:
          transaction.description ||
          transaction.category_name ||
          transaction.fund_account_name,
        amount: transaction.amount,
        direction: transaction.direction
      }))
  ]
    .sort(
      (a, b) =>
        new Date(b.time).getTime() - new Date(a.time).getTime()
    )
    .slice(0, 6);

  const metricCards = [
    {
      label: `Doanh thu ${dashboardPeriodLabel(period)}`,
      value: periodSalesTotal,
      suffix: "đ",
      tone: "green",
      note: `${periodSalesOrders.length} đơn bán`
    },
    {
      label: `Nhập hàng ${dashboardPeriodLabel(period)}`,
      value: periodPurchaseTotal,
      suffix: "đ",
      tone: "blue",
      note: `${periodReceipts.length} phiếu nhập`
    },
    {
      label: `Chi ${dashboardPeriodLabel(period)}`,
      value: periodExpenseTotal,
      suffix: "đ",
      tone: "red",
      note: "Không tính chuyển quỹ / cân đối"
    },
    {
      label: "Tổng số dư quỹ",
      value: totalFundBalance,
      suffix: "đ",
      tone: "orange",
      note: `Số dư hiện tại · ${fundAccounts.length} quỹ / tài khoản`
    }
  ];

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
          <Text type="secondary">
            Các phần đã có dữ liệu thật được cập nhật trực tiếp từ hệ thống.
          </Text>
          {dashboardError ? (
            <div className="dashboard-error">
              <Text type="danger">{dashboardError}</Text>
            </div>
          ) : null}
        </div>
        <Space wrap>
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
          {quickActions.map((action) => (
            <Button
              key={action.label}
              type={action.disabled ? "default" : "primary"}
              disabled={action.disabled}
              onClick={() => onNavigate(action.target)}
              className="quick-action-btn"
            >
              {action.label}
            </Button>
          ))}
        </div>
      </Card>

      <Row gutter={[14, 14]} className="metrics-row">
        {metricCards.map((metric) => (
          <Col xs={24} sm={12} xl={6} key={metric.label}>
            <Card
              className={`metric-card metric-${metric.tone}`}
              bordered={false}
              loading={loading}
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

      <Row gutter={[14, 14]} className="dashboard-grid">
        <Col xs={24} xl={16}>
          <Card
            className="dashboard-card"
            title={`Doanh thu ${dashboardPeriodLabel(period)}`}
            loading={loading}
          >
            <Row gutter={[16, 16]}>
              <Col xs={24} md={8}>
                <Statistic
                  title="Tổng tiền đơn"
                  value={periodSalesTotal}
                  suffix="đ"
                  formatter={(value) =>
                    new Intl.NumberFormat("vi-VN").format(Number(value))
                  }
                />
              </Col>
              <Col xs={24} md={8}>
                <Statistic
                  title="Số đơn"
                  value={periodSalesOrders.length}
                />
              </Col>
              <Col xs={24} md={8}>
                <Statistic
                  title="Thực thu"
                  value={periodSalesOrders.reduce(
                    (sum, order) => sum + (order.actual_received_amount ?? 0),
                    0
                  )}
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
          <Card className="dashboard-card" title="Tình trạng tồn kho" loading={loading}>
            {inventoryStock.length > 0 ? (
              <div className="dashboard-stock-summary">
                <Progress
                  type="circle"
                  percent={stockPercent}
                  size={150}
                  format={() => `${stockAvailableCount}/${inventoryStock.length}`}
                  strokeWidth={12}
                />
                <div className="dashboard-stock-copy">
                  <Text strong>{stockAvailableCount} mặt hàng đang có tồn</Text>
                  <Text type={stockEmptyCount > 0 ? "danger" : "secondary"}>
                    {stockEmptyCount} mặt hàng hết hoặc âm kho
                  </Text>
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
            loading={loading}
          >
            <div className="dashboard-money-summary">
              <div>
                <Text type="secondary">Thu</Text>
                <Text strong className="dashboard-money-in">
                  {formatMoney(periodIncomeTotal)}
                </Text>
              </div>
              <div>
                <Text type="secondary">Chi</Text>
                <Text strong type="danger">
                  {formatMoney(periodExpenseTotal)}
                </Text>
              </div>
              <div>
                <Text type="secondary">Chênh lệch</Text>
                <Text strong>
                  {formatMoney(periodIncomeTotal - periodExpenseTotal)}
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
            extra={<Tag>{periodReceipts.length} phiếu</Tag>}
            loading={loading}
          >
            {periodReceipts.length > 0 ? (
              <div className="dashboard-mini-list">
                {periodReceipts
                  .slice()
                  .sort(
                    (a, b) =>
                      new Date(b.receipt_time).getTime() -
                      new Date(a.receipt_time).getTime()
                  )
                  .slice(0, 4)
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
            loading={loading}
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
