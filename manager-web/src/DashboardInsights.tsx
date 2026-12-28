import { useState } from "react";
import { Alert, Button, Spin } from "antd";
import { BarChartOutlined, BellOutlined, InboxOutlined, LeftOutlined, RightOutlined, TeamOutlined, WalletOutlined } from "@ant-design/icons";
import dayjs from "dayjs";
import type { PageKey } from "./navigation";
import type { DashboardSummary } from "./types";
import { money, storedCategories, useRead, type Range, type Kind } from "./reports/model";

type Props = {
  summary: DashboardSummary;
  onNavigate: (key: PageKey, range?: Range) => void;
  today: string;
  refresh: () => void;
};

type Dish = { key: string; name: string; unit: string; quantity: number; amount: number; cost: number | null };
type Insights = {
  open_count: number;
  debt_count: number;
  customer_debt: number;
  purchase_count: number;
  supplier_debt: number;
  cash: number;
  bank: number;
  collections: number;
  transfer: number;
  revenue: number;
  cost: number | null;
  gross: number | null;
  operating: number;
  unclassified: number;
  excluded: number;
  profit: number | null;
  missing: number;
  no_lines: number;
  trend: { date: string; amount: number; peak: number }[];
  top_items: Dish[];
  performance: Dish[];
};

const amount = (value?: number | null) => value == null ? "—" : money(value);
const qty = (value: number) => value.toLocaleString("vi-VN", { maximumFractionDigits: 5 });

function Trend({ trend, start, end }: { trend: Insights["trend"] } & Range) {
  const [page, setPage] = useState(0);
  if (!trend.length) return <p>Chưa có đơn bán trong kỳ.</p>;
  const count = 7;
  const last = trend.length - page * count;
  const rows = trend.slice(Math.max(0, last - count), last);
  return <div className="overview-trend">
    <header>
      <strong>Doanh thu theo ngày</strong>
      {trend.length > count && <div>
        <Button aria-label="Các ngày trước" size="small" icon={<LeftOutlined />} disabled={last <= count}
          onClick={() => setPage(page + 1)} />
        <small>{last - rows.length + 1}–{last} / {trend.length}</small>
        <Button aria-label="Các ngày sau" size="small" icon={<RightOutlined />} disabled={!page}
          onClick={() => setPage(page - 1)} />
      </div>}
    </header>
    {rows.map(day => <div className="overview-day" key={day.date}>
      <time dateTime={day.date}>{dayjs(day.date).format(start.slice(0, 4) === end.slice(0, 4) ? "DD/MM" : "DD/MM/YY")}</time>
      <span><i style={{ width: (day.peak ? 100 * day.amount / day.peak : 0) + "%" }} /></span>
      <strong>{money(day.amount)}</strong>
    </div>)}
    <small>{trend.length === 366 && dayjs(end).diff(start, "day") >= 366
      ? "Hiển thị 366 ngày có đơn gần nhất." : "Chỉ hiện ngày có đơn đã chốt."}</small>
  </div>;
}

function Ranking({ items, profit }: { items: Dish[]; profit?: boolean }) {
  return <section className="overview-panel">
    <h3>{profit ? "Lãi gộp của 5 món có doanh thu cao nhất" : "5 món bán nhiều nhất"}</h3>
    {!items.length ? <p>Chưa có dòng món trong kỳ.</p> :
      <table>
        <thead><tr><th>Món</th><th>{profit ? "Doanh thu" : "Số lượng"}</th><th>{profit ? "Lãi gộp" : "Thành tiền"}</th></tr></thead>
        <tbody>{items.map(dish => <tr key={dish.key}>
          <td>{dish.name}</td>
          <td>{profit ? money(dish.amount) : qty(dish.quantity) + " " + dish.unit}</td>
          <td>{!profit ? money(dish.amount) : dish.cost == null ? "Thiếu giá vốn" : money(dish.amount - dish.cost)}</td>
        </tr>)}</tbody>
      </table>}
    {profit && <small>Tính phụ thu của từng món. Phụ thu cả đơn chỉ tính vào lãi gộp toàn kỳ.</small>}
  </section>;
}

function Attention({ summary, detail }: { summary: DashboardSummary; detail?: Insights }) {
  const { stock, reorder_count } = summary;
  const review = [
    { count: stock.negative, label: "mặt hàng âm kho", anchor: "overview-stock" },
    { count: stock.zero, label: "mặt hàng hết", anchor: "overview-stock" },
    { count: reorder_count, label: "mặt hàng cần đặt", anchor: "overview-stock" },
    { count: detail?.debt_count, label: "đơn còn nợ", anchor: "overview-debt" },
    { count: detail?.purchase_count, label: "phiếu nhập chưa trả hết", anchor: "overview-debt" },
    { count: detail?.missing, label: "dòng thiếu giá vốn", anchor: "overview-reports" }
  ].filter(item => item.count);
  if (!review.length) return null;
  return <nav className="overview-attention" aria-label="Việc cần xem">
    <strong><BellOutlined /> Cần xem</strong>
    {review.map(item => <a key={item.label} href={"#" + item.anchor}>{item.count} {item.label}</a>)}
  </nav>;
}

function Financials({ summary, detail, onNavigate }: Pick<Props, "summary" | "onNavigate"> & { detail?: Insights }) {
  const { accounts, cash } = summary;
  return <section className="overview-panel">
    <header><h3><WalletOutlined /> Tài chính &amp; quỹ</h3>
      <Button type="link" onClick={() => onNavigate("money-ledgers")}>Xem sổ tiền</Button></header>
    <div className="overview-flow">
      <div>Thu<strong className="in">{money(cash.income)}</strong></div>
      <div>Chi<strong className="out">{money(cash.expense)}</strong></div>
      <div>Chênh lệch<strong>{money(cash.income - cash.expense)}</strong></div>
    </div>
    <div className="overview-line"><span>Chuyển quỹ nội bộ<small>Tách riêng khỏi thu và chi</small></span>
      <strong>{amount(detail?.transfer)}</strong></div>
    <header><strong>Số dư hiện tại</strong>
      <Button type="link" onClick={() => onNavigate("fund-accounts")}>Quản lý quỹ và tài khoản</Button></header>
    {!accounts.length && <p>Chưa có quỹ tiền mặt hoặc tài khoản ngân hàng.</p>}
    {accounts.map(account => <div key={account.id} className="overview-line">
      <span>{account.name}<small>{account.type === "BANK" ? account.bank_name || "Ngân hàng" : "Tiền mặt"}
        {!account.is_active && " · Ngừng sử dụng"}</small></span>
      <strong className={account.current_balance < 0 ? "out" : ""}>{money(account.current_balance)}</strong>
    </div>)}
  </section>;
}

function Stock({ summary, onNavigate }: Pick<Props, "summary" | "onNavigate">) {
  const { stock, active_stock, purchases, alerts } = summary;
  const total = stock.positive + stock.zero + stock.negative;
  return <section className="overview-panel" id="overview-stock">
    <header><h3><InboxOutlined /> Kho &amp; nhập hàng</h3>
      <Button type="link" onClick={() => onNavigate("stock")}>Xem tồn kho</Button></header>
    {!total ? <p>Chưa có dữ liệu tồn kho.</p> : <>
      <div className="overview-line">
        <span>{stock.positive}/{total} mặt hàng còn tồn</span>
        <Button size="small" type={summary.reorder_count ? "primary" : "default"} onClick={() => onNavigate("reorder")}>
          {summary.reorder_count ?? 0} mặt hàng sắp hết
        </Button>
      </div>
      <p className={stock.negative || stock.zero ? "out" : ""}>{stock.zero} mặt hàng hết · {stock.negative} mặt hàng âm kho</p>
      {alerts.slice(0, 5).map(row => <div className="overview-line" key={row.id}>
        <span>{row.name}</span><strong className="out">{qty(row.quantity)} {row.unit}</strong>
      </div>)}
      <div className="overview-line"><span>Giá trị tồn hiện tại<small>Ước tính theo giá nhập gần nhất</small></span>
        <strong>{active_stock?.unpriced ? `${active_stock.unpriced} mặt hàng thiếu giá` : amount(active_stock?.value)}</strong></div>
    </>}
    <div className="overview-line"><span>Đã trả cho phiếu nhập trong kỳ<small>Trên tổng {money(purchases.total)} tiền nhập</small></span><strong>{amount(purchases.paid)}</strong></div>
  </section>;
}

export default function DashboardInsights({ summary, onNavigate, today, refresh }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [revision, setRevision] = useState(0);
  const { from_date: start, to_date: end, sales } = summary;
  const query = new URLSearchParams({ from_date: start, to_date: end });
  const categories = storedCategories();
  if (categories) query.set("categories", categories.join(","));
  const { data, error } = useRead<Insights>("/api/dashboard/insights?" + query, revision);
  const changed = data?.revenue != null && data.revenue !== sales.revenue;
  const detail = !changed && data?.trend ? data : undefined;
  const received = detail && detail.cash + detail.bank;
  const validReport = start >= "1900-01-01" && end <= today && dayjs(end).diff(start, "day") < 366;
  const report = (key: Kind, label: string) => <Button disabled={!validReport}
    onClick={() => onNavigate(`report-${key}`, { start, end })}>{label}</Button>;

  return <div id="dashboard-insights">
    {error || changed ? <Alert type="warning" showIcon
      message={changed ? "Đơn bán đã thay đổi trong lúc tải. Làm mới để đối chiếu lại." : error}
      action={<Button onClick={() => changed ? refresh() : setRevision(value => value + 1)}>Thử lại</Button>} />
      : !data && <div className="overview-loading"><Spin size="small" /> Đang tải phân tích…</div>}
    <Attention detail={detail} summary={summary} />
    <div className="overview-pair">
      <section className="overview-panel">
        <header><h3><BarChartOutlined /> Bán hàng</h3>
          <Button type="link" onClick={() => onNavigate("sales-orders")}>Đơn bán hàng</Button></header>
        <div className="overview-line"><span>Đã thu của đơn trong kỳ<small>Tính đến hiện tại · còn nợ {money(sales.debt)}</small></span>
          <strong>{amount(sales.collected)}</strong></div>
        {sales.collected != null && sales.collected + sales.debt !== sales.revenue &&
          <small>Đã thu cộng nợ còn lại chênh {money(sales.collected + sales.debt - sales.revenue)} so với doanh thu.</small>}
        {detail && <>
          <div className="overview-received">
            <strong>Thực thu bán hàng trong kỳ: {amount(received)}</strong>
            <small>Theo ngày nhận tiền{detail.collections != null && ` · gồm ${money(detail.collections)} thu nợ`}</small>
            {!!received && <div className="overview-split"><i style={{ width: 100 * detail.cash / received + "%" }} /></div>}
            <div className="overview-methods"><span>Tiền mặt {money(detail.cash)}</span><span>Chuyển khoản {money(detail.bank)}</span></div>
          </div>
          <Trend trend={detail.trend} start={start} end={end} />
        </>}
        <Button disabled={!detail} aria-expanded={expanded} aria-controls="overview-dishes"
          onClick={() => setExpanded(!expanded)}>{expanded ? "Thu gọn" : "Xem phân tích"}</Button>
      </section>
      <Financials summary={summary} detail={detail} onNavigate={onNavigate} />
    </div>
    <div id="overview-dishes" hidden={!expanded}>
      {expanded && detail && <div className="overview-pair">
        <Ranking items={detail.top_items} />
        <Ranking items={detail.performance} profit />
      </div>}
    </div>
    <div className="overview-pair">
      <section className="overview-panel" id="overview-debt">
        <header><h3><TeamOutlined /> Công nợ hiện tại</h3></header>
        <small>Tất cả các kỳ · đã trừ phần thanh toán, kể cả phí vận chuyển trả riêng.</small>
        {detail && <>
          <div className="overview-line"><span>Khách còn nợ · {detail.debt_count} đơn
            <small>Trong đó đơn bán của kỳ đã chọn còn nợ {money(sales.debt)}</small></span>
            <strong>{money(detail.customer_debt)}</strong></div>
          <div className="overview-line"><span>Phải trả nhà cung cấp · {detail.purchase_count} phiếu
            <small>Trong đó phiếu của kỳ đã chọn còn nợ {money(summary.purchases.debt)}</small></span>
            <strong>{money(detail.supplier_debt)}</strong></div>
          <p>{detail.open_count} đơn đang phục vụ chưa tính vào doanh thu và công nợ.</p>
        </>}
        <div className="overview-buttons">
          <Button onClick={() => onNavigate("sales-orders")}>Mở danh sách đơn bán</Button>
          <Button onClick={() => onNavigate("purchase-orders")}>Mở phiếu nhập</Button>
        </div>
      </section>
      <Stock summary={summary} onNavigate={onNavigate} />
    </div>
    <section className="overview-panel" id="overview-reports">
      <header><h3>Báo cáo quản trị</h3><span>Trong kỳ đã chọn</span></header>
      {detail && <>
        <div className="overview-flow profit">
          <div>Giá vốn món bán<strong>{amount(detail.cost)}</strong></div>
          <div>Lãi gộp<strong>{amount(detail.gross)}</strong></div>
          <div>Chi vận hành<strong>{amount(detail.operating)}</strong></div>
          <div>Lãi hoạt động ước tính<strong className={(detail.profit ?? 0) < 0 ? "out" : "in"}>{amount(detail.profit)}</strong></div>
        </div>
        {!!(detail.missing || detail.no_lines) && <p className="out">Chưa tính lãi vì có {detail.missing} dòng thiếu giá vốn và {detail.no_lines} đơn không có dòng món.</p>}
        {!!detail.unclassified && <p className="out">Chưa tính lãi hoạt động vì còn {money(detail.unclassified)} chi chưa phân loại.</p>}
        {!sales.count && <p>Chưa có đơn đã chốt để tính giá vốn và lãi.</p>}
        <p>Giá vốn lưu khi bán. Lãi ước tính bằng lãi gộp trừ chi vận hành theo lựa chọn trong báo cáo, trước thuế và khấu hao.
          {!!detail.excluded && ` Có ${money(detail.excluded)} chi ngoài lựa chọn.`}</p>
      </>}
      <div className="overview-buttons">
        {report("revenue", "Xem doanh thu")}{report("profit", "Xem lợi nhuận")}{report("cash", "Xem thu chi")}
        {report("purchases", "Xem nhập hàng")}{report("stock", "Báo cáo tồn kho")}
      </div>
      {!validReport && <p>Để mở báo cáo, chọn tối đa 366 ngày từ năm 1900 đến hôm nay.</p>}
    </section>
  </div>;
}
