import { useRef, useState } from "react";
import { Alert, Button, Checkbox, DatePicker, Modal, Spin } from "antd";
import { PrinterOutlined, QuestionCircleOutlined, ReloadOutlined, SettingOutlined } from "@ant-design/icons";
import dayjs from "dayjs";
import { pageTitles } from "../navigation";
import { Charts, Metrics } from "./Charts";
import Closing from "./Closing";
import OrderRevisions from "./OrderRevisions";
import Details, { Pair } from "./Details";
import {
  dateText,
  fmt,
  Kind,
  labels,
  money,
  query,
  Range,
  reports,
  Selection,
  shift,
  Summary,
  Target,
  useRead,
} from "./model";
import Results from "./Results";
import "./reports.css";

const categoryKey = "oc11.reports.operating";
function storedCategories(): number[] | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(categoryKey) || "null");
    if (Array.isArray(value) && value.every(Number.isInteger)) return value;
  } catch {}
}
function initialPeriod(today: string) {
  const fallback = { start: shift(today, -6), end: today };
  try {
    const v = JSON.parse(sessionStorage.getItem("oc11.reports.period") || "null");
    if (
      v &&
      dayjs(v.start).isValid() &&
      dayjs(v.end).isValid() &&
      v.start <= v.end &&
      v.end <= today &&
      v.end <= shift(v.start, 365)
    )
      return { start: String(v.start), end: String(v.end) };
  } catch {}
  return fallback;
}
function Report({
  report,
  range,
  revision,
  reload,
}: {
  report: Kind;
  range: Range;
  revision: number;
  reload: () => void;
}) {
  const cfg = reports[report];
  const [categoryIds, choose] = useState(storedCategories);
  const [pending, setPending] = useState<number[]>();
  const categories = categoryIds?.join(",");
  const url = query("summary", { ...range, report, ...(categories === undefined ? {} : { categories }) });
  const { data, error } = useRead<Summary>(url, revision);
  const [selection, setSelection] = useState<Selection>({ view: cfg.views[0] });
  const [generation, bump] = useState(0);
  const [stack, push] = useState<Target[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  const [explain, show] = useState(false);
  if (error) return <Alert type="error" message={error} action={<Button onClick={reload}>Thử lại</Button>} />;
  if (!data)
    return (
      <div className="rp-empty">
        <Spin /> Đang tổng hợp báo cáo…
      </div>
    );
  const t = data.current.totals;
  function select(next: Selection, scroll = false) {
    setSelection(next);
    bump((i) => i + 1);
    if (scroll)
      requestAnimationFrame(() => ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  }
  function point(day: string, hour?: number) {
    if (report === "stock") {
      select(
        { view: "stock", params: { start: day, end: day }, caption: "Tồn kho ngày " + dateText(day) },
        true,
      );
      return;
    }
    if (report === "profit") {
      push([{ type: "row", row: data!.current.days.find((r) => r.day === day)!, view: "profitDay" }]);
      return;
    }
    const byHour = hour !== undefined;
    select(
      {
        view: cfg.views[0],
        params: byHour ? { hour: String(hour) } : { start: day, end: day },
        caption: byHour ? "Đơn bán từ " + hour + "h đến trước " + (hour + 1) + "h" : dateText(day),
      },
      true,
    );
  }
  function part(label: string) {
    if (report === "profit") {
      if (label === "Vận chuyển")
        select({ view: "receipts", params: { shipping: "true" }, caption: "Phiếu có phí vận chuyển" }, true);
      else select({ view: label === "Vận hành" ? "operating" : "dishes" }, true);
    } else if (report === "cash")
      select({ view: "flows", params: { kind: label, status: "Chi" }, caption: label }, true);
    else
      select(
        {
          view: cfg.views[0],
          params: {
            status: label === "Còn nợ" ? "Chưa trả" : label,
            ...(report === "stock" ? { active_only: "true" } : {}),
          },
        },
        true,
      );
  }
  const options = data.categories;
  function apply(list?: number[]) {
    if (list === undefined) localStorage.removeItem(categoryKey);
    else localStorage.setItem(categoryKey, JSON.stringify(list));
    choose(list);
    setPending(undefined);
    select({ view: cfg.views[0] });
  }
  const prior = data.previous;
  const firstDay = prior.days[0]?.day;
  const lastDay = prior.days.at(-1)?.day;
  const priorRange = firstDay && lastDay
    ? `${dateText(String(firstDay))} – ${dateText(String(lastDay))}`
    : "Chưa có dữ liệu";
  const views = cfg.views.includes(selection.view) ? cfg.views : [...cfg.views, selection.view];
  const detailRange = {
    start: selection.params?.start || range.start,
    end: selection.params?.end || range.end,
  };
  return (
    <>
      <Metrics report={report} data={data} onExplain={() => show(true)} />
      {report === "revenue" && !!t.difference && (
        <Alert
          type="info"
          showIcon
          message={"Chênh lệch thực thu của các đơn đã tất toán là " + money(Number(t.difference)) + "."}
          action={
            <Button size="small" type="link" onClick={() => select({ view: "differences" }, true)}>
              Xem đơn thu lệch
            </Button>
          }
        />
      )}
      {report === "purchases" && Number(t.purchases) !== Number(t.paid) + Number(t.due) && (
        <Alert
          type="info"
          message="Số thực trả khác giá trị phiếu. Xem chi tiết từng khoản trong Phiếu nhập."
        />
      )}
      {report === "stock" && !!t.unpriced && (
        <Alert
          type="warning"
          message={t.unpriced + " mặt hàng tồn dương chưa có giá. Giá trị tồn chưa bao gồm các mặt hàng này."}
        />
      )}
      {report === "profit" && (!!t.missing || !!t.no_lines) && (
        <Alert
          showIcon
          type="warning"
          message={`Chưa tính lãi toàn kỳ. Có ${t.missing} dòng thiếu giá vốn và ${t.no_lines} đơn không có dòng món.`}
          action={
            <Button size="small" onClick={() => select({ view: "missing" }, true)}>
              Kiểm tra
            </Button>
          }
        />
      )}
      <Charts data={data} report={report} onPoint={point} onPart={part} />
      <div className="rp-flex rp-help">
        <span>
          {report === "profit"
            ? "Lãi ước tính trước thuế và khấu hao. "
            : report === "stock"
              ? "Tồn tại cuối kỳ · biểu đồ chỉ tính kg. "
              : ""}
          {report === "profit" || report === "cash"
            ? `Chi vận hành ${money(Number(t.operating))} · ngoài lựa chọn ${money(Number(t.excluded))}`
            : "Kỳ trước · " + priorRange}
        </span>
        <div>
          {(report === "profit" || report === "cash") && (
            <Button
              icon={<SettingOutlined />}
              size="small"
              onClick={() => setPending(categoryIds ?? options.map((c) => c.id))}
            >
              Loại chi vận hành
            </Button>
          )}{" "}
          <Button size="small" type="link" icon={<QuestionCircleOutlined />} onClick={() => show(true)}>
            Cách tính
          </Button>
        </div>
      </div>
      {report === "profit" && !!t.unclassified && (
        <Alert
          type="warning"
          message={"Có " + money(Number(t.unclassified)) + " chưa phân loại, chưa tính vào chi phí."}
        />
      )}
      <div ref={ref}>
        <Results
          key={generation}
          selection={selection}
          views={views}
          period={range}
          days={data.current.days}
          categories={categories}
          revision={revision}
          onOpen={(v) => push([v])}
          onSelect={select}
          reload={reload}
        />
      </div>
      {stack.length > 0 && (
        <Details
          key={stack.length}
          target={stack[stack.length - 1]}
          period={detailRange}
          onOpen={(v) => push((old) => [...old, v])}
          onClose={() => push([])}
          back={stack.length > 1 ? () => push((old) => old.slice(0, -1)) : undefined}
        />
      )}
      <Modal
        title="Chi phí vận hành"
        open={pending !== undefined}
        onCancel={() => setPending(undefined)}
        footer={
          <>
            <Button onClick={() => apply()}>Mặc định</Button>
            <Button type="primary" onClick={() => apply(pending)}>
              Lưu lựa chọn
            </Button>
          </>
        }
      >
        <p>
          Mặc định tính các loại chi thông thường ngoài thanh toán nhà cung cấp. Bỏ chọn khoản không thuộc hoạt
          động kinh doanh. Lựa chọn dùng chung cho Thu chi và Lợi nhuận trên trình duyệt này.
        </p>
        {options.length ? (
          <Checkbox.Group
            className="rp-choices"
            value={pending}
            onChange={(ids) => setPending(ids.map(Number))}
            options={options.map((c) => ({ value: c.id, label: c.name }))}
          />
        ) : (
          <p>Chưa có loại chi vận hành. Thêm tại Thu chi → Loại thu/chi.</p>
        )}
        <p>Phí vận chuyển khi nhập hàng đã được phân bổ vào giá vốn món ăn. Khoản này chỉ hiển thị để tham khảo, không trừ lại vào lãi gộp.</p>
      </Modal>
      <Modal title="Cách tính và đối chiếu" footer={null} open={explain} onCancel={() => show(false)}>
        <p>{cfg.hint}</p>
        <p>
          Kỳ trước · {priorRange}. Phần
          trăm thay đổi tính trên trị tuyệt đối của kỳ trước.
        </p>
        {cfg.kpis.map((k) => (
          <Pair key={k} name={labels[k] + " kỳ trước"} value={fmt(k, prior.totals[k])} />
        ))}
        {report === "profit" &&
          ["revenue", "cost", "gross", "shipping", "operating", "profit"].map((k) => (
            <Pair key={k} name={labels[k]} value={fmt(k, t[k])} />
          ))}
        <p>
          Nhấn điểm trên biểu đồ hoặc dòng trong bảng để xem chi tiết. Bộ lọc bảng và tìm kiếm chỉ ảnh hưởng
          bảng. CSV bao gồm mọi trang đang lọc. Bản in gồm tổng hợp và trang đang xem.
        </p>
      </Modal>
    </>
  );
}
export default function ReportsPage({ page, today }: { page: `report-${Kind | "closing" | "kitchen"}`; today: string }) {
  const [range, setRange] = useState(() => initialPeriod(today));
  const [day, setDay] = useState(today);
  const [revision, setRev] = useState(0);
  const reload = () => setRev((r) => r + 1);
  const closing = page === "report-closing";
  const base = dayjs(today);
  const report = page.slice(7) as Kind;
  return (
    <div className="rp">
      <div className="rp-head">
        <h2>{pageTitles[page]}</h2>
        <div className="rp-tools">
          {closing ? (
            <DatePicker
              format="DD/MM/YYYY"
              allowClear={false}
              value={dayjs(day)}
              disabledDate={(d) => d.isAfter(base, "day")}
              onChange={(d) => setDay(d.format("YYYY-MM-DD"))}
            />
          ) : (
            <DatePicker.RangePicker
              format="DD/MM/YYYY"
              value={[dayjs(range.start), dayjs(range.end)]}
              allowClear={false}
              placeholder={["Từ ngày", "Đến ngày"]}
              disabledDate={(d, info) =>
                d.isAfter(base, "day") || !!(info.from && Math.abs(d.diff(info.from, "day")) > 365)
              }
              presets={[
                { label: "Hôm nay", value: [base, base] },
                { label: "Hôm qua", value: [base.subtract(1, "day"), base.subtract(1, "day")] },
                { label: "7 ngày qua", value: [base.subtract(6, "day"), base] },
                { label: "30 ngày qua", value: [base.subtract(29, "day"), base] },
                { label: "Tháng này", value: [base.startOf("month"), base] },
                {
                  label: "Tháng trước",
                  value: [base.subtract(1, "month").startOf("month"), base.startOf("month").subtract(1, "day")],
                },
              ]}
              onChange={(v) => {
                if (v?.[0] && v[1]) {
                  const next = { start: v[0].format("YYYY-MM-DD"), end: v[1].format("YYYY-MM-DD") };
                  setRange(next);
                  sessionStorage.setItem("oc11.reports.period", JSON.stringify(next));
                }
              }}
            />
          )}
          <Button icon={<ReloadOutlined />} onClick={reload}>
            Tải lại
          </Button>
          <Button icon={<PrinterOutlined />} onClick={() => window.print()}>
            In báo cáo
          </Button>
        </div>
      </div>
      {closing ? (
        <Closing key={day} day={day} revision={revision} reload={reload} />
      ) : page === "report-kitchen" ? (
        <OrderRevisions key={range.start + range.end} range={range} revision={revision} />
      ) : (
        <Report
          key={range.start + range.end}
          report={report}
          range={range}
          revision={revision}
          reload={reload}
        />
      )}
    </div>
  );
}
