import { useEffect, useState } from "react";
import { Alert, Button, Card, Col, Empty, Progress, Row, Space, Spin, Statistic, Table, Tag, Typography } from "antd";
import { getInventoryStock, request } from "./api";
import type { PageKey } from "./navigation";
import type { DashboardSummary, InventoryStock } from "./types";

const { Text } = Typography;
const money = (value: number) => new Intl.NumberFormat("vi-VN").format(Math.round(value)) + " đ";

type Props = {
  summary: DashboardSummary;
  onNavigate: (key: PageKey) => void;
};

type Dish = { key: string; name: string; quantity: number; amount: number; cost: number | null };
type Insights = {
  open_count: number;
  debt_count: number;
  customer_debt: number;
  purchase_count: number;
  supplier_debt: number;
  cash: number;
  bank: number;
  cost: number | null;
  trend: { date: string; amount: number; peak: number }[];
  top_items: Dish[];
  performance: Dish[];
};

type Detail = Insights & { stock: InventoryStock[] };

export default function DashboardInsights({ summary, onNavigate }: Props) {
  const [detail, setDetail] = useState<Detail>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const { from_date, to_date, as_of } = summary;

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    const dates = new URLSearchParams({ from_date, to_date });
    setDetail(undefined);
    setError("");
    void Promise.all([
      request<Insights>(`/api/dashboard/insights?${dates}`, { signal }),
      getInventoryStock({ tracking: "TRACKED" }, signal)
    ]).then(([insights, stock]) => {
      if (signal.aborted) return;
      setDetail({
        ...insights,
        stock: stock.filter((item) => item.is_active && item.is_stock_tracked)
      });
    }).catch((reason: unknown) => {
      if (!signal.aborted) {
        setError(reason instanceof Error ? reason.message : "Không tải được phân tích chi tiết.");
        controller.abort();
      }
    });
    return () => controller.abort();
  }, [from_date, to_date, as_of, retry]);

  if (error) return <Alert type="error" showIcon message={error}
    action={<Button size="small" onClick={() => setRetry((count) => count + 1)}>Thử lại</Button>} />;
  if (!detail) return <Space><Spin size="small" /><Text>Đang tải phân tích chi tiết…</Text></Space>;
  return <DashboardInsightCards detail={detail} summary={summary} onNavigate={onNavigate} />;
}

function DashboardInsightCards({ detail, summary, onNavigate }: Props & { detail: Detail }) {
  const { stock, trend, cash: cashTotal, bank: bankTotal, cost: costOfSales } = detail;
  const saleCashTotal = cashTotal + bankTotal;
  const settledRevenue = summary.sales.revenue;
  const grossProfit = costOfSales === null ? null : settledRevenue - costOfSales;
  const maxDaily = Math.max(trend[0]?.peak ?? 0, 1);

  const byFund = summary.accounts.map((account) => ({
    key: account.id, name: account.name, type: account.type === "CASH" ? "Tiền mặt" : "Ngân hàng",
    balance: account.current_balance
  }));
  const { income: receiptsIn, expense: paymentsOut } = summary.cash;
  const emptyStock = stock.filter((item) => item.is_stock_tracked && item.stock_quantity <= 0);
  const negativeStock = emptyStock.filter((item) => item.stock_quantity < 0);
  const stockValuations = stock.filter((item) => item.is_stock_tracked && item.stock_quantity > 0);
  const stockValueComplete = stockValuations.every((item) =>
    item.last_purchase_price_per_smallest_unit !== null &&
    Number.isFinite(item.last_purchase_price_per_smallest_unit));
  const stockValuation = stockValueComplete
    ? stockValuations.reduce((sum, item) =>
        sum + item.stock_quantity * Number(item.last_purchase_price_per_smallest_unit), 0)
    : null;

  const navigate = (label: string, key: PageKey) => <Button size="small" onClick={() => onNavigate(key)}>{label}</Button>;

  return (
    <div className="dashboard-insights">
      <Row gutter={[14, 14]} style={{ marginInline: 0 }}>
        <Col xs={24} lg={12}>
          <Card title="1. Tổng quan điều hành" extra={navigate("Đơn bán hàng", "sales-orders")}>
            <Row gutter={[12, 12]}>
              <Col xs={12}><Statistic title="Đơn đã chốt trong kỳ" value={summary.sales.count} /></Col>
              <Col xs={12}><Statistic title="Doanh thu đơn" value={settledRevenue} formatter={(v) => money(Number(v))} /></Col>
              <Col xs={12}><Statistic title="Đơn đang phục vụ" value={detail.open_count} /></Col>
              <Col xs={12}><Statistic title="Mặt hàng hết/âm tồn" value={emptyStock.length} valueStyle={emptyStock.length ? { color: "#cf1322" } : undefined} /></Col>
            </Row>
            <Space direction="vertical" size={3} style={{ marginTop: 10 }}>
              <Text strong>Thực thu bán hàng trong kỳ: {money(saleCashTotal)}</Text>
              <Text type="secondary">Thực thu tính theo ngày nhận tiền, gồm cả thu nợ bán hàng. Doanh thu tính theo ngày bán.</Text>
            </Space>
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card title="2. Bán hàng" extra={navigate("Xem bán hàng", "sales-orders")}>
            <Text strong>Doanh thu theo ngày trong kỳ</Text>
            <div style={{ maxHeight: 180, overflowY: "auto", marginTop: 10 }}>
              {trend.length ? trend.map((day) => (
                <div key={day.date} style={{ display: "grid", gridTemplateColumns: "78px 1fr 116px", gap: 8, alignItems: "center" }}>
                  <Text type="secondary">{day.date.slice(5)}</Text>
                  <Progress showInfo={false} percent={Math.round(day.amount / maxDaily * 100)} />
                  <Text style={{ textAlign: "right" }}>{money(day.amount)}</Text>
                </div>
              )) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Chưa có đơn bán trong kỳ" />}
            </div>
            <div style={{ marginTop: 10, marginBottom: 8 }}>
              <Space wrap>
                <Tag>Tiền mặt: {money(cashTotal)}</Tag>
                <Tag>Chuyển khoản: {money(bankTotal)}</Tag>
              </Space>
            </div>
            <Text strong>Món bán nhiều (theo số lượng)</Text>
            <Table size="small" pagination={false} rowKey="key" dataSource={detail.top_items} columns={[
              { title: "Món", dataIndex: "name", ellipsis: true },
              { title: "SL", dataIndex: "quantity", align: "right" },
              { title: "Tổng tiền", dataIndex: "amount", align: "right", render: money }
            ]} />
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card title="3. Tài chính & quỹ" extra={navigate("Sổ tiền", "money-ledgers")}>
            <Space wrap style={{ marginBottom: 12 }}>
              <Tag color="green">Thu thông thường: {money(receiptsIn)}</Tag>
              <Tag color="red">Chi thông thường: {money(paymentsOut)}</Tag>
              <Tag>Chênh lệch: {money(receiptsIn - paymentsOut)}</Tag>
            </Space>
            <Table size="small" pagination={false} rowKey="key" dataSource={byFund} columns={[
              { title: "Quỹ / tài khoản", dataIndex: "name", ellipsis: true },
              { title: "Loại", dataIndex: "type", responsive: ["sm"] },
              { title: "Số dư hiện tại", dataIndex: "balance", align: "right", render: money }
            ]} />
            <Text type="secondary">Không tính chuyển quỹ/cân đối vào thu chi thông thường. Số dư là giá trị hiện tại, không phụ thuộc khoảng ngày.</Text>
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card title="4. Theo dõi chưa thanh toán" extra={navigate("Phiếu nhập", "purchase-orders")}>
            <Row gutter={[12, 12]}>
              <Col xs={12}><Statistic title="Đơn bán chưa tất toán" value={detail.debt_count} /></Col>
              <Col xs={12}><Statistic title="Phiếu nhập chưa thanh toán" value={detail.purchase_count} /></Col>
            </Row>
            <div style={{ marginTop: 12, marginBottom: 8 }}>
              <Statistic title="Giá trị đơn đã chốt còn nợ" value={detail.customer_debt} formatter={(v) => money(Number(v))} />
              <Statistic title="Giá trị phiếu nhập chưa thanh toán" value={detail.supplier_debt} formatter={(v) => money(Number(v))} />
            </div>
            <Text type="secondary">Chỉ tính đơn đã đóng và ghi nợ; không tính bàn đang phục vụ. Hai tổng trên là giá trị chứng từ chưa thanh toán theo trạng thái hiện hành, chưa phải sổ công nợ đối soát theo từng lần trả. Chưa có căn cứ tính quá hạn.</Text>
            <div style={{ marginTop: 12 }}>{navigate("Mở danh sách đơn bán", "sales-orders")}</div>
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card title="5. Kho & nhập hàng" extra={navigate("Tồn kho", "stock")}>
            <Row gutter={[12, 12]}>
              <Col xs={8}><Statistic title="Hết/âm tồn" value={emptyStock.length} /></Col>
              <Col xs={8}><Statistic title="Tồn âm" value={negativeStock.length} /></Col>
              <Col xs={8}><Statistic title="Phiếu nhập kỳ" value={summary.purchases.count} /></Col>
            </Row>
            <div style={{ marginTop: 12 }}>
              {emptyStock.slice(0, 5).map((item) => (
                <div key={item.item_id} style={{ display: "flex", justifyContent: "space-between", gap: 12, padding: "4px 0" }}>
                  <Text ellipsis>{item.item_name}</Text>
                  <Text type="danger">{item.stock_quantity} {item.smallest_unit_name}</Text>
                </div>
              ))}
            </div>
            <div style={{ marginTop: 10 }}>
              <Text strong>Giá trị tồn ước tính theo giá nhập gần nhất: {stockValuation === null ? "Chưa đủ dữ liệu giá" : money(stockValuation)}</Text>
            </div>
            <Text type="secondary">Không phải giá vốn kế toán. Chỉ tính tồn dương có giá nhập; khi thiếu giá sẽ không tính tổng. Mở Tồn kho để xem đơn vị tính nhập gần nhất.</Text>
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card title="6. Báo cáo quản trị">
            <Space wrap>{navigate("Đơn bán hàng", "sales-orders")}{navigate("Sổ tiền", "money-ledgers")}{navigate("Nhập hàng", "purchase-orders")}</Space>
            <Row gutter={[12, 12]} style={{ marginTop: 16 }}>
              <Col xs={12}><Statistic title="Doanh thu đơn đã đóng trong kỳ" value={settledRevenue} formatter={(v) => money(Number(v))} /></Col>
              <Col xs={12}><Statistic title="Giá vốn snapshot" value={costOfSales === null ? "Chưa đủ dữ liệu" : money(costOfSales)} /></Col>
              <Col xs={24}><Statistic title="Lãi gộp theo snapshot" value={grossProfit === null ? "Chưa đủ dữ liệu" : money(grossProfit)} /></Col>
            </Row>
            <Text type="secondary">Lãi gộp = tổng đơn đã đóng − giá vốn snapshot của tất cả món. Không phải lợi nhuận ròng; chưa trừ chi phí vận hành, thuế và các khoản điều chỉnh. Thiếu một giá vốn sẽ không hiển thị tổng.</Text>
            <div style={{ marginTop: 16 }}>
              <Text strong>Hiệu quả món đã bán (giá vốn snapshot)</Text>
              <Table size="small" pagination={false} rowKey="key" dataSource={detail.performance} columns={[
                { title: "Món", dataIndex: "name", ellipsis: true },
                { title: "Doanh thu", dataIndex: "amount", align: "right", render: money },
                { title: "Lãi gộp", align: "right", render: (_, item) => item.cost !== null ? money(item.amount - item.cost) : "Thiếu giá vốn" }
              ]} />
            </div>
            <div style={{ marginTop: 12 }}><Tag>Chưa đủ dữ liệu đối soát</Tag><Text>Lợi nhuận ròng, hòa vốn, dự báo dòng tiền và nợ quá hạn chưa có nguồn dữ liệu đầy đủ để tính an toàn.</Text></div>
          </Card>
        </Col>
      </Row>
    </div>
  );
}
