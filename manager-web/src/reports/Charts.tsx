import { useState } from "react";
import { Segmented, Tooltip } from "antd";
import { LineChartOutlined, WalletOutlined, FileTextOutlined, ClockCircleOutlined } from "@ant-design/icons";
import { dateText, fmt, Kind, labels, money, n, pct, reports, Row, Snapshot, Summary } from "./model";

const colors = ["#2767ed", "#0aac93", "#f5a52b", "#865bd7", "#dc6885", "#5179a3"];
const icons = [<LineChartOutlined />, <WalletOutlined />, <FileTextOutlined />, <ClockCircleOutlined />];

function Spark({ days, field }: { days: Row[]; field: string }) {
  const values = days.map((r) => Number(r[field]));
  if (days.length < 2 || days.some((r) => r[field] == null)) return null;
  const low = Math.min(...values),
    high = Math.max(...values);
  const d = values
    .map((v, i) => [(i * 72) / (days.length - 1), 22 - (20 * (v - low)) / (high - low || 1)].join(","))
    .join(" ");
  return (
    <svg className="rp-spark" viewBox="0 0 72 26" aria-hidden>
      <polygon points={"0,26 " + d + " 72,26"} fill="currentColor" opacity=".09" />
      <polyline points={d} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
    </svg>
  );
}

export function Metrics({ report, data, onExplain }: { report: Kind; data: Summary; onExplain: () => void }) {
  return (
    <div className="rp-metrics">
      {reports[report].kpis.map((k, i) => {
        const now = data.current.totals[k],
          prev = data.previous.totals[k];
        const change = now == null || prev == null ? null : Number(now) - Number(prev);
        const sign = change && change > 0 ? "+" : "";
        const note =
          change === null
            ? "Chưa đủ dữ liệu"
            : k === "margin"
              ? sign + n(Math.round(change * 10) / 10) + " điểm %"
              : prev
                ? sign + pct((change * 100) / Math.abs(Number(prev)))
                : change
                  ? "Mới phát sinh"
                  : "Không đổi";
        const bad =
          change && change * (["expense", "due", "debt", "negative", "empty"].includes(k) ? -1 : 1) < 0;
        return (
          <Tooltip key={k} title={"Kỳ trước · " + fmt(k, prev)}>
            <button className={"rp-metric rp-tone" + i} onClick={onExplain}>
              <span>
                <i>{icons[i]}</i>
                {labels[k]}
              </span>
              <strong>{fmt(k, now)}</strong>
              <div>
                <b className={!change ? "" : bad ? "rp-bad" : "rp-good"}>{note}</b>
                <small>so với kỳ trước</small>
                <Spark days={data.current.days} field={k} />
              </div>
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

function byHour(d: Snapshot): Row[] {
  return Array.from({ length: 24 }, (_, hour) => ({
    hour,
    revenue: d.hours.find((x) => x.hour === hour)?.revenue ?? 0,
  }));
}
type Props = {
  report: Kind;
  data: Summary;
  onPoint: (day: string, hour?: number) => void;
  onPart: (label: string) => void;
};
export function Charts({ report, data, onPoint, onPart }: Props) {
  const [mode, setMode] = useState(data.current.days.length === 1 ? "Giờ" : "Ngày");
  const [at, setAt] = useState<number>();
  const cfg = reports[report],
    hourly = report === "revenue" && mode === "Giờ",
    kg = report === "stock";
  const series = hourly ? byHour(data.current) : data.current.days;
  const compare = cfg.lines.length === 1;
  const prev = compare ? (hourly ? byHour(data.previous) : data.previous.days) : series;
  const keys = [cfg.lines[0], cfg.lines[1] || cfg.lines[0]];
  const vals = [series, prev].map((list, i) =>
    list.map((r) => (r[keys[i]] == null ? null : Number(r[keys[i]]))),
  );
  const numbers = vals.flat().filter((x): x is number => x !== null);
  const hi = Math.max(0, ...numbers),
    lo = Math.min(...numbers, 0);
  const step0 = (hi - lo || 1) / 4.5,
    base = 10 ** Math.floor(Math.log10(step0)),
    step = base * ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((x) => x * base >= step0) || 10);
  const max = hi === lo ? 1 : Math.ceil(hi / step) * step,
    min = Math.floor(lo / step) * step;
  const size = series.length,
    unit = kg ? 1 : Math.max(hi, -lo) >= 1000000 ? 1e6 : Math.max(hi, -lo) >= 1000 ? 1e3 : 1;
  const axis = kg ? "kg" : unit === 1e6 ? "triệu đồng" : unit === 1e3 ? "nghìn đồng" : "đồng";
  const x = (i: number) => (size === 1 ? 305 : 48 + (520 * i) / (size - 1)),
    y = (v: number) => 184 - (170 * (v - min)) / (max - min);
  const label = (i: number) => (hourly ? i + "h" : dateText(String(series[i].day)).slice(0, 5));
  const names = compare ? ["Kỳ này", "Kỳ trước"] : keys.map((k) => labels[k]);
  const inks = [colors[0], compare ? "#92a7c5" : colors[1]];
  const parts = data.current.parts;
  const complete = parts.every((p) => p.amount != null);
  const total = parts.reduce((s, p) => s + Number(p.amount), 0);
  const ratio = Number(data.current.totals[report === "revenue" ? "collected" : "paid"]) / total;
  const center = kg
    ? n(total)
    : report === "revenue" || report === "purchases"
      ? pct(100 * ratio)
      : total >= 1e6
        ? n(Math.round(total / 1e5) / 10) + " tr"
        : money(total);
  let offset = 0;
  const show = at !== undefined && at < size ? at : null;
  return (
    <div className="rp-charts">
      <div className="rp-panel">
        <div className="rp-flex">
          <h3>{cfg.title}</h3>
          {report === "revenue" && (
            <Segmented
              options={["Ngày", "Giờ"]}
              value={mode}
              onChange={(v) => {
                setMode(String(v));
                setAt(undefined);
              }}
            />
          )}
        </div>
        <div className="rp-legend">
          {names.map((t, i) => (
            <span key={i}>
              <b style={{ borderColor: inks[i], borderStyle: i && compare ? "dashed" : "solid" }} />
              {t}
            </span>
          ))}
          <small>Đơn vị · {axis}</small>
        </div>
        <div className="rp-plot">
          {numbers.length === 0 ? (
            <p>Thiếu giá vốn để tính lãi.</p>
          ) : hi === 0 && lo === 0 ? (
            <p>{kg ? "Chưa có nhập xuất tính bằng kg" : "Chưa có phát sinh trong kỳ so sánh"}</p>
          ) : (
            <svg viewBox="0 0 600 215" role="img" aria-label={cfg.title} onMouseLeave={() => setAt(undefined)}>
              <defs>
                <linearGradient id="rp-fill" x1="0%" x2="0%" y1="0%" y2="100%">
                  <stop stopColor={inks[0]} stopOpacity=".23" />
                  <stop offset="1" stopColor={inks[0]} stopOpacity=".015" />
                </linearGradient>
              </defs>
              {Array.from({ length: Math.round((max - min) / step) + 1 }, (_, j) => {
                const v = min + j * step;
                return (
                  <g key={j}>
                    <text x="40" y={y(v) + 4} textAnchor="end">
                      {n(Math.round((v / unit) * 100) / 100)}
                    </text>
                    <path d={`M48 ${y(v)}H570`} stroke="#d9e2ef" strokeDasharray="4 4" />
                  </g>
                );
              })}
              {[1, 0].map((k) => {
                const line = vals[k];
                if (size === 1)
                  return line[0] === null ? null : (
                    <rect
                      key={k}
                      x={x(0) - 45 + k * 50}
                      width={40}
                      rx={4}
                      y={Math.min(y(line[0]), y(0))}
                      height={Math.abs(y(line[0]) - y(0))}
                      fill={inks[k]}
                    />
                  );
                const d = line
                  .map((v, i) =>
                    v == null
                      ? ""
                      : i === 0 || line[i - 1] == null
                        ? `M${x(i)} ${y(v)}`
                        : `C${(x(i - 1) + x(i)) / 2} ${y(line[i - 1]!)} ${(x(i - 1) + x(i)) / 2} ${y(v)} ${x(i)} ${y(v)}`,
                  )
                  .join(" ");
                return (
                  <g key={k}>
                    {!k && !line.includes(null) && (
                      <path d={d + ` L${x(size - 1)} ${y(0)} H${x(0)} Z`} fill="url(#rp-fill)" />
                    )}
                    <path
                      d={d}
                      stroke={inks[k]}
                      strokeWidth={k ? 2 : 3}
                      fill="none"
                      strokeDasharray={k && compare ? "6 5" : undefined}
                    />
                    {line.map((v, i) =>
                      v != null && (size < 16 || i === show || (line[i - 1] == null && line[i + 1] == null)) ? (
                        <circle
                          key={i}
                          cx={x(i)}
                          cy={y(v)}
                          r={i === show ? 5 : 3.5}
                          strokeWidth={2.4}
                          stroke={inks[k]}
                          fill="white"
                        />
                      ) : null,
                    )}
                  </g>
                );
              })}
              {series.map((r, i) => {
                const width = size === 1 ? 520 : 520 / (size - 1);
                return (
                  <g key={i}>
                    {((i % Math.ceil(size / 8) === 0 && size - 1 - i >= Math.ceil(size / 14)) ||
                      i === size - 1) && (
                      <text textAnchor="middle" x={x(i)} y="209">
                        {label(i)}
                      </text>
                    )}
                    <rect
                      x={Math.max(28, x(i) - width / 2)}
                      y="0"
                      width={Math.min(590, x(i) + width / 2) - Math.max(28, x(i) - width / 2)}
                      height="215"
                      fill="transparent"
                      style={{ cursor: "pointer" }}
                      onMouseEnter={() => setAt(i)}
                      onClick={() => onPoint(String(r.day), hourly ? i : undefined)}
                    />
                  </g>
                );
              })}
            </svg>
          )}
          {show != null && (
            <aside style={{ left: Math.max(0, Math.min(56, x(show) / 6 - 15)) + "%" }}>
              {label(show)}
              {names.map((key, i) => (
                <div key={key}>
                  {i && compare && !hourly ? dateText(String(prev[show].day)).slice(0, 5) : key} ·{" "}
                  {fmt(keys[i], vals[i][show])}
                  {kg ? " kg" : ""}
                </div>
              ))}
            </aside>
          )}
        </div>
      </div>
      <div className="rp-panel rp-parts">
        <h3>{cfg.ring}</h3>
        {!complete ? (
          <p>Thiếu giá vốn. Xem các dòng cần kiểm tra bên dưới.</p>
        ) : !total ? (
          <p>Chưa có số liệu trong kỳ</p>
        ) : (
          <>
            <div className="rp-donut">
              <svg viewBox="0 0 180 180">
                {parts.map((p, i) => {
                  const value = (Number(p.amount) * 100) / total,
                    begin = offset;
                  offset += value;
                  return value > 0 ? (
                    <circle
                      key={i}
                      cx="90"
                      cy="90"
                      r="74"
                      pathLength={100}
                      fill="none"
                      stroke={colors[i % colors.length]}
                      strokeWidth={23}
                      strokeDasharray={`${value - Math.min(value * 0.2, value < 100 ? 0.6 : 0)} ${100}`}
                      strokeDashoffset={-begin}
                      transform="rotate(-90 90 90)"
                      onClick={() => onPart(p.label)}
                    />
                  ) : null;
                })}
              </svg>
              <div>
                <strong>{center}</strong>
                <small>
                  {kg
                    ? "Mặt hàng"
                    : report === "revenue"
                      ? "Đã thu"
                      : report === "purchases"
                        ? "Đã trả"
                        : report === "cash"
                          ? "Tổng chi"
                          : "Chi phí"}
                </small>
              </div>
            </div>
            <div className="rp-breakdown">
              {parts.map((p, i) => (
                <button key={p.label} disabled={!p.amount} onClick={() => onPart(p.label)}>
                  <i style={{ background: colors[i % colors.length] }} />
                  <span>{p.label}</span>
                  <b>{kg ? p.amount : money(Number(p.amount))}</b>
                  <small>{pct((Number(p.amount) * 100) / total)}</small>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
