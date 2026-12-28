import { useEffect, useState } from "react";
import { request } from "../api";

export type Kind = "revenue" | "stock" | "purchases" | "cash" | "profit";
export type Range = { start: string; end: string };
export type Row = Record<string, string | number | null>;
export type Snapshot = {
  totals: Row;
  days: Row[];
  hours: Row[];
  parts: { label: string; amount: number | null }[];
};
export type Summary = { current: Snapshot; previous: Snapshot; categories: { id: number; name: string }[] };
export type Query = Record<string, string>;
export type Page = { items: Row[]; total: number; options: { name: string; id?: number }[] };
export type View = keyof typeof tables;
export type Selection = { view: View; params?: Query; caption?: string };
export type Target = { type: "SALE" | "PURCHASE_RECEIPT"; id: number } | { type: "row"; view: View; row: Row };

export const reports: Record<
  Kind,
  { kpis: string[]; title: string; lines: string[]; ring: string; views: View[]; hint: string }
> = {
  revenue: {
    kpis: ["revenue", "collected", "orders", "debt"],
    title: "Biến động doanh thu",
    lines: ["revenue"],
    ring: "Cơ cấu thanh toán",
    views: ["orders", "dishes", "revenueDay", "differences"],
    hint: "Theo ngày bán, gồm đơn đã chốt còn nợ. Loại đơn mở và hủy. Đã thu tính theo số thực nhận của các đơn trong kỳ đến nay. Cơ cấu chia theo giá trị đơn. Phụ thu cấp đơn được tính vào doanh thu chung, không phân bổ lại cho từng món.",
  },
  purchases: {
    kpis: ["purchases", "goods", "shipping", "due"],
    title: "Giá trị nhập hàng",
    lines: ["purchases"],
    ring: "Thanh toán nhà cung cấp",
    views: ["receipts", "suppliers", "purchaseDay"],
    hint: "Theo ngày nhập của phiếu còn hiệu lực. Tổng nhập gồm tiền hàng và vận chuyển. Đã trả tính theo số thực chi cho các phiếu trong kỳ đến nay. Trả sau ghi tiền ra quỹ vào ngày trả.",
  },
  stock: {
    kpis: ["valuation", "positive", "empty", "negative"],
    title: "Nhập và xuất kho",
    lines: ["incoming", "outgoing"],
    ring: "Hàng đang theo dõi",
    views: ["stock", "alerts"],
    hint: "Tồn cuối = đầu kỳ + nhập thuần − xuất thuần + điều chỉnh và biến động khác. Giá trị ước tính theo giá nhập gần nhất đến cuối kỳ, chỉ cộng tồn dương có giá. Biểu đồ chỉ gộp hàng tính theo kg. Số mặt hàng theo trạng thái chỉ xét hàng đang hoạt động.",
  },
  cash: {
    kpis: ["income", "net", "expense", "operating"],
    title: "Dòng tiền",
    lines: ["income", "expense"],
    ring: "Cơ cấu chi",
    views: ["flows", "funds", "cashDay"],
    hint: "Thu, chi theo ngày giao dịch trên sổ quỹ. Bỏ qua phiếu hủy, chuyển nội bộ, số dư đầu kỳ và cân đối. Thu nợ bán hàng tính vào ngày thu tiền, kể cả khi khách trả ngay trong ngày ghi nợ. Xem Chốt ngày để đối chiếu số dư từng quỹ.",
  },
  profit: {
    kpis: ["revenue", "profit", "cost", "margin"],
    title: "Lợi nhuận ước tính",
    lines: ["profit"],
    ring: "Cơ cấu chi phí",
    views: ["profitDay", "dishes", "missing", "operating"],
    hint: "Lãi gộp = doanh thu trừ giá vốn đã lưu khi bán. Lãi ước tính = lãi gộp trừ chi vận hành theo ngày chi. Phí vận chuyển khi nhập hàng đã được phân bổ vào giá vốn món ăn, chỉ hiển thị để tham khảo và không trừ lần nữa. Không trừ lại tiền mua hàng. Biên lãi = lãi ước tính / doanh thu. Không tự phân bổ chi phí tháng, thuế hay khấu hao. Không tính lãi cho kỳ thiếu giá vốn.",
  },
};
export const tables = {
  orders: ["Đơn hàng", "code stamp place customer method revenue collected debt status"],
  differences: ["Đơn thu lệch", "code stamp revenue collected difference account"],
  dishes: ["Món bán", "dish group_name unit qty revenue cost gross grossRate"],
  revenueDay: ["Theo ngày", "day orders guests revenue collected debt difference"],
  receipts: ["Phiếu nhập", "code stamp vendor goods shipping purchases paid due status"],
  suppliers: ["Nhà cung cấp", "vendor receipts goods shipping purchases paid due"],
  purchaseDay: ["Theo ngày", "day receipts goods shipping purchases paid due"],
  stock: ["Nhập xuất tồn", "item unit opening incoming outgoing adjustment closing valuation status"],
  alerts: ["Cần kiểm tra", "item unit opening incoming outgoing adjustment closing valuation status"],
  flows: ["Sổ thu chi", "code stamp flow kind account origin description net"],
  funds: ["Theo quỹ", "account fund vouchers income expense net"],
  cashDay: ["Theo ngày", "day income expense operating net"],
  profitDay: ["Theo ngày", "day revenue cost gross shipping operating profit margin"],
  missing: ["Thiếu giá vốn", "code day dish group_name unit qty revenue"],
  operating: ["Chi vận hành", "code stamp account kind description expense"],
};
export const labels: Record<string, string> = {
  code: "Mã phiếu",
  stamp: "Thời gian",
  day: "Ngày",
  place: "Bàn",
  customer: "Khách hàng",
  method: "Thanh toán",
  status: "Trạng thái",
  revenue: "Doanh thu",
  collected: "Đã thu",
  debt: "Khách còn nợ",
  orders: "Số đơn",
  guests: "Số khách",
  difference: "Chênh thực thu",
  dish: "Món ăn",
  group_name: "Nhóm món",
  unit: "ĐVT",
  qty: "Số lượng",
  cost: "Giá vốn",
  gross: "Lãi gộp",
  grossRate: "Biên gộp",
  vendor: "Nhà cung cấp",
  receipts: "Số phiếu",
  purchases: "Tổng nhập",
  goods: "Tiền hàng",
  shipping: "Vận chuyển",
  paid: "Đã trả",
  due: "Nợ nhà cung cấp",
  valuation: "Giá trị tồn ước tính",
  positive: "Còn hàng",
  empty: "Hết hàng",
  negative: "Âm kho",
  item: "Hàng hóa",
  opening: "Đầu kỳ",
  incoming: "Nhập",
  outgoing: "Xuất",
  adjustment: "Điều chỉnh",
  closing: "Cuối kỳ",
  income: "Tổng thu",
  expense: "Tổng chi",
  net: "Thu trừ chi",
  operating: "Chi vận hành",
  flow: "Thu / chi",
  kind: "Loại thu chi",
  account: "Quỹ",
  origin: "Phiếu gốc",
  description: "Diễn giải",
  fund: "Loại quỹ",
  vouchers: "Số phiếu",
  profit: "Lãi ước tính",
  margin: "Biên lợi nhuận",
};
const counts = new Set(
  "guests orders qty positive empty negative receipts vouchers incoming outgoing opening adjustment closing".split(
    " ",
  ),
);
export const n = (v: number) => v.toLocaleString("vi-VN", { maximumFractionDigits: 6 });
export const money = (v: number) => n(Math.round(v)) + " đ";
export const pct = (v: number) => n(Math.round(v * 10) / 10) + "%";
export const dateText = (v: string) =>
  v.slice(0, 10).split("-").reverse().join("/") + (v.length > 10 ? " · " + v.slice(11, 16) : "");
export const shift = (v: string, i: number) =>
  new Date(Date.parse(v) + 86400000 * i).toISOString().slice(0, 10);
export const fmt = (key: string, x: Row[string]) => {
  if (x == null || x === "") return "—";
  if (typeof x === "string") return ["day", "stamp"].includes(key) ? dateText(x) : x;
  return counts.has(key) ? n(x) : key === "margin" || key === "grossRate" ? pct(x) : money(x);
};
export function query(path: string, q: Query) {
  return "/api/reports/" + path + "?" + new URLSearchParams(q);
}
export function useRead<T>(url: string, revision: number) {
  const key = url + "|" + revision;
  const [result, set] = useState<{ key: string; data?: T; error?: string }>();
  useEffect(() => {
    if (!url) return;
    const c = new AbortController();
    request<T>(url, { signal: c.signal }).then(
      (data) => {
        if (!c.signal.aborted) set({ key, data });
      },
      (e) => {
        if (!c.signal.aborted) set({ key, error: e.message });
      },
    );
    return () => c.abort();
  }, [url, revision]);
  return result?.key === key ? result : { key, data: undefined, error: undefined };
}
export function exportCSV(title: string, head: string[], rows: (string | number | null)[][]) {
  const esc = (x: string | number | null) => {
    let text = String(x ?? "");
    if (typeof x === "string" && /^[\s]*[=+@-]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  const content = [head, ...rows].map((r) => r.map(esc).join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["\ufeff" + content], { type: "text/csv;charset=utf-8" }));
  a.download = title + ".csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export const requestPage = (args: Query) => request<Page>(query("rows", args));

export const categoryKey = "oc11.reports.operating";
export function storedCategories(): number[] | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(categoryKey) || "null");
    if (Array.isArray(value) && value.every(Number.isInteger)) return value;
  } catch {}
}
