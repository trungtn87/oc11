import type { DashboardSummary } from "./types";
import { useDashboard, useToday } from "./dashboardData";

const currency = (value: number) => new Intl.NumberFormat("vi-VN", {
  maximumFractionDigits: 0
}).format(Math.round(value)) + " đ";

const quantity = (value: number) => new Intl.NumberFormat("vi-VN", {
  maximumFractionDigits: 3
}).format(value);

export default function PosDashboard() {
  const today = useToday();
  const { data, loading, status, refresh } = useDashboard(today, today);
  return (
    <main className="pos-dashboard">
      <div className="pos-dashboard-heading">
        <div>
          <h1>Tổng quan Ốc 11</h1>
          <p>Hoạt động hôm nay · {new Intl.DateTimeFormat("vi-VN").format(new Date())}</p>
        </div>
        <button type="button" onClick={refresh}
          disabled={loading} className="pos-dashboard-refresh">
          {loading ? "Đang tải..." : "↻ Làm mới"}
        </button>
      </div>

      <p role="status">{status}</p>
      {data && <PosMetrics data={data} />}
    </main>
  );
}

function PosMetrics({ data }: { data: DashboardSummary }) {
  const { sales, purchases, stock, funds, accounts, alerts } = data;
  const alertCount = stock.zero + stock.negative;
  return <>
      <div className="pos-dashboard-metrics">
        <div className="pos-dashboard-metric">
          <span>Doanh thu hôm nay</span>
          <strong>{currency(sales.revenue)}</strong>
          <small>{sales.count} đơn hoàn tất · Đã thu của đơn hôm nay {currency(sales.collected)} · Ghi nợ {currency(sales.debt)}</small>
        </div>
        <div className="pos-dashboard-metric">
          <span>Nhập hàng hôm nay</span>
          <strong>{currency(purchases.total)}</strong>
          <small>{purchases.count} phiếu nhập · Đã trả cho phiếu hôm nay {currency(purchases.paid)} · Còn nợ {currency(purchases.debt)}</small>
        </div>
        <div className="pos-dashboard-metric">
          <span>Tổng số dư quỹ và tài khoản</span>
          <strong>{currency(funds.balance)}</strong>
          <small>{funds.count} quỹ / tài khoản · Số dư hiện tại</small>
        </div>
        <div className="pos-dashboard-metric pos-dashboard-metric-alert">
          <span>Mặt hàng tồn ≤ 0</span>
          <strong>{alertCount}</strong>
          <small>{stock.negative} tồn âm · {stock.zero} bằng 0</small>
        </div>
      </div>

      <div className="pos-dashboard-details">
        <section className="pos-dashboard-panel">
          <h2>Hoạt động hôm nay</h2>
          <div className="pos-dashboard-section-title">Bán hàng</div>
          <div className="pos-dashboard-line"><span>Số đơn hoàn tất</span><strong>{sales.count}</strong></div>
          <div className="pos-dashboard-line"><span>Doanh thu</span><strong>{currency(sales.revenue)}</strong></div>
          <div className="pos-dashboard-line"><span>Trung bình / đơn</span><strong>{currency(sales.count ? sales.revenue / sales.count : 0)}</strong></div>
          <div className="pos-dashboard-section-title">Nhập hàng</div>
          <div className="pos-dashboard-line"><span>Số phiếu nhập</span><strong>{purchases.count}</strong></div>
          <div className="pos-dashboard-line"><span>Tổng nhập</span><strong>{currency(purchases.total)}</strong></div>
          <div className="pos-dashboard-line"><span>Phiếu còn nợ</span><strong>{purchases.debt_count}</strong></div>
        </section>
        <section className="pos-dashboard-panel">
          <h2>Số dư từng quỹ / tài khoản ({accounts.length}/{funds.count})</h2>
          {accounts.length === 0 ? <p className="pos-dashboard-empty">Chưa có quỹ / tài khoản.</p> : (
            accounts.map((account) => (
              <div className="pos-dashboard-account" key={account.id}>
                <span className="pos-dashboard-account-icon">{account.type === "BANK" ? "▣" : "₫"}</span>
                <div>
                  <strong>{account.name}</strong>
                  <small>{account.type === "BANK" ? (account.bank_name || "Ngân hàng") : "Tiền mặt"}{!account.is_active ? " · Ngừng sử dụng" : ""}</small>
                </div>
                <b>{currency(account.current_balance)}</b>
              </div>
            ))
          )}
        </section>
      </div>

      <section className="pos-dashboard-panel pos-dashboard-stock">
        <div className="pos-dashboard-stock-title">
          <div>
            <h2>Cảnh báo hàng hết / tồn âm</h2>
            <p>Chỉ mặt hàng đang theo dõi · Giá trị tồn dương ước tính: {currency(stock.estimated_value)}</p>
          </div>
          <span>{alerts.length}/{alertCount} cảnh báo · {stock.positive} tồn dương</span>
        </div>
        <div className="pos-dashboard-table-wrap">
          <table>
            <thead><tr><th>Hàng hóa</th><th>Tồn hiện tại</th><th>ĐVT</th><th>Giá nhập gần nhất</th><th>Giá trị tồn</th></tr></thead>
            <tbody>
              {alerts.map((row) => (
                <tr key={row.id}>
                  <td><strong>{row.name}</strong></td>
                  <td className={row.quantity < 0 ? "pos-dashboard-negative" : "pos-dashboard-zero"}>
                    {quantity(row.quantity)}
                  </td>
                  <td>{row.unit}</td>
                  <td>{row.unit_price === null ? "—" : currency(row.unit_price)}</td>
                  <td>{currency(0)}</td>
                </tr>
              ))}
              {!alertCount && <tr><td colSpan={5} className="pos-dashboard-empty">
                Không có mặt hàng tồn bằng 0 hoặc âm.
              </td></tr>}
            </tbody>
          </table>
        </div>
      </section>
  </>;
}
