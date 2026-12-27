import { useEffect, useState } from "react";
import { Alert, Button, Input, Pagination, Select, Spin, Tag, message } from "antd";
import {
  CaretDownOutlined,
  CaretUpOutlined,
  DownloadOutlined,
  SearchOutlined,
  SwapOutlined,
} from "@ant-design/icons";
import {
  exportCSV,
  fmt,
  labels,
  Page,
  query,
  Query,
  Range,
  requestPage,
  Row,
  Selection,
  tables,
  Target,
  useRead,
  View,
} from "./model";

type Props = {
  selection: Selection;
  period: Range;
  days: Row[];
  revision: number;
  categories?: string;
  onOpen: (target: Target) => void;
  onSelect: (target: Selection) => void;
  views: View[];
  reload: () => void;
};
const numeric = new Set(
  "orders guests revenue collected difference debt qty gross cost grossRate receipts goods shipping purchases paid due incoming outgoing opening adjustment closing valuation net income expense operating profit margin vouchers".split(
    " ",
  ),
);
const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replaceAll("đ", "d");
function cell(row: Row, key: string, view: View) {
  const value = fmt(key, row[key]);
  if (key === "status")
    return (
      <Tag
        color={
          ["Còn hàng", "Đã thu", "Đã trả"].includes(value) ? "green" : value === "Âm kho" ? "red" : "orange"
        }
      >
        {value}
      </Tag>
    );
  if (key === "net" && view === "flows")
    return <b className={Number(row[key]) < 0 ? "rp-red" : "rp-green"}>{value}</b>;
  if (key === "item" && !row.is_active) return <>{value} · Ngừng dùng</>;
  if ((key === "cost" || key === "valuation") && row[key] === null)
    return <span className="rp-red">Thiếu giá</span>;
  return value;
}
export default function Results({
  selection,
  period,
  days,
  revision,
  categories,
  onOpen,
  onSelect,
  views,
  reload,
}: Props) {
  const { view, params, caption } = selection;
  const [page, setPage] = useState(1),
    [text, setText] = useState(""),
    [search, setSearch] = useState(""),
    [sort, setSort] = useState(""),
    [desc, setDesc] = useState(true);
  const [filters, setFilters] = useState<Query>(params || {});
  const [busy, setBusy] = useState(false);
  const [msg, context] = message.useMessage();
  const daily = view.endsWith("Day");
  const cols = tables[view][1].split(" ");
  const size = 15;
  const args: Query = {
    ...period,
    view: view === "operating" ? "flows" : view,
    ...filters,
    search,
    sort,
    descending: String(desc),
  };
  if (view === "operating") {
    args.operating = "true";
    if (categories !== undefined) args.categories = categories;
  }
  const { data, error } = useRead<Page>(
    daily ? "" : query("rows", { ...args, skip: String((page - 1) * size), limit: String(size) }),
    revision,
  );
  useEffect(() => {
    const id = setTimeout(() => {
      setSearch(text.trim());
      setPage(1);
    }, 230);
    return () => clearTimeout(id);
  }, [text]);
  const dailyList = days
    .filter((r) => !search || fold(cols.map((k) => fmt(k, r[k])).join(" ")).includes(fold(search)))
    .sort((a, b) => {
      const k = sort || "day";
      return (
        (desc ? -1 : 1) * (k === "day" ? String(a[k]).localeCompare(String(b[k])) : Number(a[k]) - Number(b[k]))
      );
    });
  const list = daily ? dailyList.slice((page - 1) * size, page * size) : data?.items;
  const total = daily ? dailyList.length : data?.total || 0;
  const status =
    view === "orders"
      ? ["Tiền mặt", "Chuyển khoản", "Nhiều quỹ", "Ghi nợ", "Chưa rõ quỹ"]
      : view === "receipts"
        ? ["Đã trả", "Chưa trả"]
        : view === "stock" || view === "alerts"
          ? ["Còn hàng", "Hết hàng", "Âm kho"]
          : view === "flows"
            ? ["Thu", "Chi"]
            : [];
  function change(key: string, value?: string) {
    const next = { ...filters };
    if (value) next[key] = value;
    else delete next[key];
    setPage(1);
    setFilters(next);
  }
  function title(key: string) {
    if (key === "code")
      return view === "orders" || view === "differences" || view === "missing"
        ? "Mã đơn"
        : view === "receipts"
          ? "Phiếu nhập"
          : "Chứng từ";
    if (view === "differences" && key === "revenue") return "Tổng đơn";
    if (view === "differences" && key === "collected") return "Thực thu";
    if (key === "net" && view === "flows") return "Số tiền";
    return labels[key] || key;
  }
  async function download() {
    setBusy(true);
    try {
      let all: Row[] = [];
      if (daily) all = dailyList;
      else
        while (all.length < total) {
          const result = await requestPage({ ...args, skip: String(all.length), limit: "500" });
          if (result.total !== total || !result.items.length)
            throw new Error("Số liệu đã thay đổi. Tải lại báo cáo để xuất.");
          all.push(...result.items);
        }
      exportCSV(
        `OC11-${view}-${period.start}-${period.end}`,
        cols.map(title),
        all.map((r) => cols.map((k) => r[k])),
      );
    } catch (e) {
      msg.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function drill(row: Row) {
    const id = Number(row.id);
    if (view === "orders" || view === "differences" || view === "missing")
      onOpen({ type: "SALE", id: view === "missing" ? Number(row.sale_id) : id });
    else if (view === "receipts") onOpen({ type: "PURCHASE_RECEIPT", id });
    else if (view === "suppliers")
      onSelect({ view: "receipts", params: { vendor: String(id) }, caption: String(row.vendor) });
    else if (view === "funds")
      onSelect({ view: "flows", params: { fund: String(id) }, caption: String(row.account) });
    else if (view === "dishes")
      onSelect({
        view: "orders",
        params: { dish: String(row.dish), unit: String(row.unit), group: String(row.group_name) },
        caption: "Đơn có món " + row.dish,
      });
    else onOpen({ type: "row", view, row });
  }
  const extra = view === "flows" || view === "operating" ? "fund" : view === "dishes" ? "group" : "";
  return (
    <div className="rp-results">
      {context}
      <div className="rp-tablebar">
        <div className="rp-tabs">
          {views.map((key) => (
            <button
              key={key}
              className={key === view ? "rp-active" : ""}
              onClick={() => onSelect({ view: key })}
            >
              {tables[key][0]}
            </button>
          ))}
        </div>
        <span className="rp-onlyprint">
          {[
            search,
            filters.status,
            filters.group,
            data?.options.find((o) => o.id && String(o.id) === filters.fund)?.name,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        <div className="rp-filters">
          <Input
            allowClear
            aria-label="Tìm trong báo cáo"
            prefix={<SearchOutlined />}
            placeholder={daily ? "Tìm ngày…" : "Tìm kiếm…"}
            value={text}
            maxLength={150}
            onChange={(e) => setText(e.target.value)}
          />
          {status.length > 0 && (
            <Select
              aria-label="Lọc trạng thái"
              allowClear
              placeholder={view === "orders" ? "Thanh toán" : view === "flows" ? "Thu / chi" : "Trạng thái"}
              value={filters.status}
              options={status.map((value) => ({ value, label: value }))}
              onChange={(v) => change("status", v)}
            />
          )}
          {extra && (
            <Select
              aria-label="Lọc nhóm hoặc quỹ"
              allowClear
              placeholder={extra === "fund" ? "Quỹ" : "Nhóm món"}
              value={filters[extra]}
              options={data?.options.map((o) => ({
                value: extra === "fund" ? String(o.id) : o.name,
                label: o.name,
              }))}
              onChange={(v) => change(extra, v)}
            />
          )}
          <Button
            icon={<DownloadOutlined />}
            disabled={!total || !list || text.trim() !== search}
            loading={busy}
            onClick={download}
          >
            Xuất CSV
          </Button>
        </div>
      </div>
      {(caption || view === "operating" || filters.active_only) && (
        <div className="rp-caption">
          {caption || (filters.active_only ? "Chỉ hàng hóa đang hoạt động" : "Chi phí đang tính vào lãi")}{" "}
          <Button size="small" type="link" onClick={() => onSelect({ view: views[0] })}>
            Bỏ lọc
          </Button>
        </div>
      )}
      {error ? (
        <Alert type="error" message={error} action={<Button onClick={reload}>Thử lại</Button>} />
      ) : !list ? (
        <div className="rp-empty">
          <Spin />
        </div>
      ) : (
        <>
          <div className="rp-scroll">
            <table>
              <thead>
                <tr>
                  {cols.map((k) => (
                    <th
                      key={k}
                      className={numeric.has(k) ? "numeric" : ""}
                      aria-sort={sort === k ? (desc ? "descending" : "ascending") : "none"}
                    >
                      <button
                        onClick={() => {
                          setDesc(sort === k ? !desc : true);
                          setSort(k);
                          setPage(1);
                        }}
                      >
                        {title(k)}{" "}
                        {sort === k ? (
                          desc ? (
                            <CaretDownOutlined />
                          ) : (
                            <CaretUpOutlined />
                          )
                        ) : (
                          <SwapOutlined rotate={90} />
                        )}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {list.map((r) => (
                  <tr
                    key={r.id ?? r.day}
                    tabIndex={0}
                    onClick={() => drill(r)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") drill(r);
                    }}
                  >
                    {cols.map((k) => (
                      <td key={k} className={numeric.has(k) ? "numeric" : ""}>
                        {cell(r, k, view)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!list.length && (
            <div className="rp-empty">
              {search || Object.keys(filters).length
                ? "Không có dòng phù hợp."
                : "Không có phát sinh trong kỳ."}{" "}
              <Button type="link" onClick={() => onSelect({ view })}>
                Đặt lại bộ lọc
              </Button>
            </div>
          )}
          <div className="rp-foot">
            <span>
              {total ? size * (page - 1) + 1 : 0}–{Math.min(page * size, total)} trong {total} dòng
            </span>
            <Pagination
              size="small"
              showSizeChanger={false}
              current={page}
              pageSize={size}
              total={total}
              onChange={setPage}
            />
          </div>
        </>
      )}
    </div>
  );
}
