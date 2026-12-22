import { useEffect, useRef, useState } from "react";
import { message, Modal } from "antd";
import {
  ArrowLeftOutlined, ArrowRightOutlined, CheckCircleOutlined, CheckOutlined,
  ClockCircleOutlined, CloseOutlined, EnvironmentOutlined, FileTextOutlined,
  HistoryOutlined, InfoCircleOutlined, ReloadOutlined, SearchOutlined,
  SwapOutlined, TeamOutlined
} from "@ant-design/icons";
import { getSaleOrder, getTableMoves, moveSaleOrder } from "./api";
import type { TableMove, TableMoveInput } from "./api";
import type { RestaurantArea, RestaurantTable, SaleOrder } from "./types";
import "./PosTableMap.css";

type Props = {
  areas: RestaurantArea[];
  tables: RestaurantTable[];
  areaId: number | null;
  setArea: (id: number) => void;
  moving: SaleOrder | null;
  setMoving: (order: SaleOrder | null) => void;
  openTable: (table: RestaurantTable) => void;
  loading: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  refresh: () => Promise<void>;
};

const price = (n: number) => n.toLocaleString("vi-VN") + " đ";
const normalize = (s: string) => s.toLowerCase().normalize("NFD")
  .replace(/[\u0300-\u036f\s]/g, "").replace(/đ/g, "d");
const time = (s: string) => new Date(s).toLocaleTimeString("vi-VN", {
  hour: "2-digit", minute: "2-digit"
});
const routeText = (m: TableMove) =>
  m.from_area_name + " · " + m.from_table_name + " → " + m.to_area_name + " · " + m.to_table_name;

// The Windows POS also works on plain HTTP over LAN where randomUUID is unavailable.
function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function position(t: RestaurantTable, index: number) {
  const x = 4 + index % 5 * 19;
  const y = 6 + Math.floor(index / 5) * 19;
  if (!t.pos_x && !t.pos_y) return { x, y, custom: false };
  return {
    x: Math.max(0, Math.min(84, t.pos_x)),
    y: Math.max(0, Math.min(84, t.pos_y)),
    custom: Math.abs(t.pos_x - x) > 0.1 || Math.abs(t.pos_y - Math.min(y, 84)) > 0.1
  };
}

function Route({ order, target }: { order: SaleOrder; target?: RestaurantTable }) {
  return <div className="pair" aria-live="polite">
    <div className="box from"><span>Bàn hiện tại</span>
      <b>{order.table_name}</b><small>{order.area_name}</small>
    </div>
    <span className="arrow"><ArrowRightOutlined aria-hidden="true" /></span>
    <div className={"box " + (target ? "free" : "blank")}><span>Bàn mới</span>
      <b>{target?.name ?? "Chưa chọn"}</b><small>{target?.area_name ?? "—"}</small>
    </div>
  </div>;
}

function OrderDetails({ order }: { order: SaleOrder }) {
  return <div>
    <div className="orderHead">
      <h3><FileTextOutlined aria-hidden="true" />{order.order_code}</h3>
      <span className="tag">Đang phục vụ</span>
    </div>
    <div className="orderMeta">
      <span><TeamOutlined aria-hidden="true" />{order.guest_count ? order.guest_count + " khách" : "Chưa rõ số khách"}</span>
      <span><ClockCircleOutlined aria-hidden="true" />Vào lúc {time(order.order_time)}</span>
    </div>
    <div className="lines" tabIndex={0} aria-label="Món và phụ thu">
      {order.items.map(item => <div className="line" key={item.id}>
        <b>{item.quantity.toLocaleString("vi-VN")}×</b>
        <span>{item.item_name_snapshot}
          {item.option_name_snapshot && " · " + item.option_name_snapshot}
          {item.surcharges.map(extra =>
            <small key={extra.id}>+ {extra.name} ({price(extra.amount)})</small>)}
          {item.note && <small>{item.note}</small>}
        </span>
        <span>{price(item.total_with_surcharges)}</span>
      </div>)}
      {order.surcharges.map(extra => <div className="line" key={"extra" + extra.id}>
        <b>+</b><span>{extra.name}</span><span>{price(extra.amount)}</span>
      </div>)}
    </div>
    <div className="total">Tổng tiền <b>{price(order.total_amount)}</b></div>
  </div>;
}

export default function PosTableMap({
  areas, tables, areaId, setArea, moving, setMoving, openTable, loading, busy, setBusy, refresh
}: Props) {
  const [targetSearch, setTargetSearch] = useState("");
  const [onlyFree, setOnlyFree] = useState(false);
  const [selected, select] = useState<number | null>(null);
  const [history, setHistory] = useState<TableMove[] | null>(null);
  const [last, setLast] = useState<TableMove | null>(null);
  const [physical, setPhysical] = useState<boolean | null>(null);
  const [messageApi, messages] = message.useMessage();
  const [modal, dialogs] = Modal.useModal();
  const root = useRef<HTMLDivElement>(null);
  const activeArea = useRef<HTMLButtonElement>(null);
  const details = useRef<HTMLElement>(null);
  const sending = useRef(false);

  function clearFilters() {
    setTargetSearch("");
    setOnlyFree(false);
    select(null);
  }

  useEffect(() => {
    clearFilters();
    if (moving) setLast(null);
    root.current?.scrollTo(0, 0);
  }, [moving?.id]);

  useEffect(() => {
    activeArea.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [areaId, moving?.id]);

  const rows = tables.filter(t => t.area_id === areaId)
    .sort((a, b) => a.display_order - b.display_order || a.id - b.id);
  const available = (t: RestaurantTable) => !t.open_order_id && t.id !== moving?.table_id;
  const free = rows.filter(available);
  const filtered = onlyFree ? free : rows;
  const term = moving ? normalize(targetSearch) : "";
  const visible = term ? filtered.filter(t => {
    const name = normalize(t.name);
    return name.includes(term) || name.replace(/^ban0+/, "ban").includes(term);
  }) : filtered;
  const destination = visible.find(t => t.id === selected && available(t));
  const custom = rows.some((t, i) => position(t, i).custom);
  const positioned = !moving && !onlyFree && (physical ?? custom);
  const warning = destination?.seats && moving && destination.seats < moving.guest_count
    ? "Bàn mới có " + destination.seats + " chỗ cho " + moving.guest_count +
      " khách. Kiểm tra ghế bổ sung trước khi chuyển."
    : "";

  async function reload() {
    if (busy) return;
    setBusy(true);
    try {
      await refresh();
    } catch {
      messageApi.error("Không tải được sơ đồ. Vui lòng thử lại.");
    } finally {
      setBusy(false);
    }
  }

  async function showHistory() {
    try {
      setHistory(await getTableMoves());
    } catch {
      messageApi.error("Không tải được lịch sử chuyển bàn.");
    }
  }

  async function transfer(id: number, payload: TableMoveInput) {
    if (sending.current || busy) return;
    sending.current = true;
    setBusy(true);
    try {
      const result = await moveSaleOrder(id, payload).catch(error => {
        // A dropped response may follow a successful commit. Reuse the same request ID.
        if (error instanceof TypeError || error instanceof SyntaxError) return moveSaleOrder(id, payload);
        throw error;
      });
      setMoving(null);
      if (result.order.area_id) setArea(result.order.area_id);
      clearFilters();
      setPhysical(null);
      if (result.order.version === result.move.order_version) {
        setLast(result.move);
      } else {
        setLast(null);
        messageApi.warning("Đã chuyển nhưng đơn vừa thay đổi. Kiểm tra lại sơ đồ.");
      }
      root.current?.scrollTo(0, 0);
      try {
        await refresh();
      } catch {
        messageApi.warning("Đã chuyển bàn. Hãy làm mới sơ đồ để xem tình trạng mới nhất.");
      }
    } catch (error) {
      select(null);
      if (payload.undo_of) setLast(null);
      messageApi.error(error instanceof Error && !(error instanceof TypeError)
        ? error.message : "Chưa xác nhận được kết quả. Hãy kiểm tra lịch sử trước khi thử lại.");
      try {
        const [latest] = await Promise.all([getSaleOrder(id), refresh()]);
        if (latest.status !== "OPEN" || latest.table_id !== payload.from_table_id) setMoving(null);
        else if (moving) setMoving(latest);
      } catch {
        setMoving(null);
        messageApi.warning("Không tải được dữ liệu mới nhất. Hãy làm mới sơ đồ.");
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  function confirmMove() {
    if (!moving?.table_id || !destination || busy) return;
    const from = moving.table_id;
    const submit = () => transfer(moving.id, {
      request_id: requestId(), expected_version: moving.version,
      from_table_id: from, to_table_id: destination.id
    });
    if (!warning) return void submit();
    modal.confirm({
      title: "Bàn mới ít chỗ hơn số khách", content: warning,
      okText: "Vẫn chuyển", cancelText: "Chọn lại", onOk: submit
    });
  }

  const controls = <div className="checkline">
    <span aria-live="polite">{term ? <><b>{visible.length}</b> kết quả</> :
      <><b>{free.length}/{rows.length}</b> bàn trống</>}</span>
    {!moving && !onlyFree && <button className="location" onClick={() => setPhysical(!positioned)}>
      <EnvironmentOutlined aria-hidden="true" />{positioned ? "Dạng lưới" : "Theo vị trí"}
    </button>}
    <button className="switch" role="switch" disabled={busy} aria-checked={onlyFree}
      onClick={() => setOnlyFree(!onlyFree)}><i />Chỉ bàn trống</button>
  </div>;

  return <div ref={root} className={"pos-floor" + (moving ? "" : " map")}>
    {messages}{dialogs}
    <main>
      <div className="head row">
        <div className="row">
          {moving && <button className="square" disabled={busy} aria-label="Quay lại sơ đồ"
            onClick={() => { if (moving.area_id) setArea(moving.area_id); setMoving(null); }}>
            <ArrowLeftOutlined aria-hidden="true" />
          </button>}
          <h1>{moving ? "Chuyển bàn" : "Sơ đồ bàn"}</h1>
        </div>
        {!moving && controls}
        <div className="row">
          {!moving && <button className="btn refresh" aria-label="Làm mới" onClick={reload} disabled={busy}>
            <ReloadOutlined aria-hidden="true" spin={busy} /><span className="long">Làm mới</span>
          </button>}
          <button className="btn history" onClick={showHistory} aria-label="Lịch sử chuyển bàn">
            <HistoryOutlined aria-hidden="true" /><span>Lịch sử<span className="long"> chuyển bàn</span></span>
          </button>
        </div>
      </div>
      {last && !moving && <div className="notice" role="status">
        <CheckCircleOutlined aria-hidden="true" />
        <div><strong>{last.undo_of ? "Đã hoàn tác" : "Đã chuyển"} {last.order_code} · {routeText(last)}</strong>
          Nếu đã gửi món, hãy báo bếp và nhân viên phục vụ vị trí mới.</div>
        {!last.undo_of && <button className="btn" disabled={busy}
          onClick={() => transfer(last.order_id, {
            request_id: requestId(), expected_version: last.order_version,
            from_table_id: last.to_table_id, to_table_id: last.from_table_id, undo_of: last.id
          })}>Hoàn tác</button>}
        <button className="x" aria-label="Đóng thông báo" onClick={() => setLast(null)}><CloseOutlined aria-hidden="true" /></button>
      </div>}
      <div className="layout">
        <section className="panel board" aria-label="Danh sách bàn">
          {moving && <div className="tools"><h2>Chọn bàn mới</h2>
            <label className="search">
              <SearchOutlined aria-hidden="true" />
              <input type="search" disabled={busy} aria-label="Tìm bàn trong khu vực" placeholder="Tìm bàn"
                value={targetSearch} onChange={event => {
                  setTargetSearch(event.target.value);
                  select(null);
                }} />
            </label>
          </div>}
          <div className="area" role="group" aria-label="Khu vực và số bàn trống">
            {areas.map(a => {
              const all = tables.filter(t => t.area_id === a.id);
              const count = all.filter(available).length + "/" + all.length;
              return <button key={a.id} ref={areaId === a.id ? activeArea : null}
                aria-label={a.name + ", " + count + " bàn trống"}
                aria-pressed={areaId === a.id} disabled={busy} onClick={() => {
                  if (areaId === a.id) return;
                  setArea(a.id);
                  setTargetSearch("");
                  select(null);
                  setPhysical(null);
                }}>
                <span>{a.name}</span><span className="area-count">({count})</span>
              </button>;
            })}
          </div>
          <div className="floor-content">
            {moving && controls}
            <div key={areaId} className={positioned && visible.length ? "floor-scroll" : "floor-grid"}>
              <div className={positioned && visible.length ? "physical" : "grid"}>
                {!loading && visible.map((t, index) => {
                  const source = t.id === moving?.table_id;
                  const chosen = t.id === destination?.id;
                  const state = source ? "from" : chosen ? "to" : t.open_order_id ? "busy" : "free";
                  const chairs = Array.from({ length: Math.min(3, Math.ceil(t.seats / 2)) || 2 },
                    (_, i) => <i key={i} />);
                  const pos = position(t, index);
                  return <button key={t.id} className={"pos-table desk " + state}
                    style={positioned ? { left: pos.x + "%", top: pos.y + "%" } : undefined}
                    aria-pressed={moving && available(t) ? chosen : undefined}
                    disabled={busy || (!!moving && !available(t))}
                    onClick={() => moving ? select(chosen ? null : t.id) : openTable(t)}>
                    <span className="chairs">{chairs}</span>
                    {chosen && <span className="tick"><CheckOutlined aria-hidden="true" /></span>}
                    <b>{t.name}</b>
                    <small>{source ? <><EnvironmentOutlined aria-hidden="true" />Hiện tại</> :
                      t.open_order_id ? (moving ? "Đang phục vụ" : price(t.open_order_total ?? 0)) :
                      t.seats ? <><TeamOutlined aria-hidden="true" />{t.seats} chỗ</> : "Bàn trống"}</small>
                    <span className="chairs low">{chairs}</span>
                  </button>;
                })}
                {loading && <div className="empty">Đang tải sơ đồ bàn…</div>}
                {!loading && !visible.length && <div className="empty">
                  <p>{!areas.length ? "Thêm khu vực và bàn trong Web quản lý → Cài đặt." :
                    !rows.length ? "Khu vực này chưa có bàn." :
                    term ? "Không tìm thấy bàn trong khu vực này." : "Khu vực này đã hết bàn trống."}</p>
                  {(term || onlyFree) && <button className="btn" onClick={clearFilters}>Xóa bộ lọc</button>}
                </div>}
              </div>
            </div>
            <div className="legend">
              <span className="free">Bàn trống</span><span className="busy">Đang phục vụ</span>
              {moving && <><span className="from">Bàn hiện tại</span><span className="to">Bàn đã chọn</span></>}
            </div>
          </div>
        </section>
        {moving && <aside className="panel detail" ref={details}>
          <h2>Thông tin chuyển bàn</h2>
          <Route order={moving} target={destination} />
          <OrderDetails order={moving} />
          <div className={"tip" + (warning ? " warning" : "")} role="status">
            <InfoCircleOutlined aria-hidden="true" /><span>{warning || (moving.kitchen_sent_at
              ? "Đã gửi món. Hãy báo bếp và nhân viên phục vụ về bàn mới."
              : "Các món chưa gửi bếp sẽ theo đơn sang bàn mới.")}</span>
          </div>
          <button className="action" disabled={busy || !destination} onClick={confirmMove}>
            <SwapOutlined aria-hidden="true" />{busy ? "Đang chuyển…" : "Xác nhận chuyển bàn"}
          </button>
        </aside>}
      </div>
    </main>
    {moving && <div className="mobileBar">
      <span>{moving.table_name}{destination ? " → " + destination.name :
        moving.guest_count ? " · " + moving.guest_count + " khách" : ""}
        <small>{moving.area_name}{destination ? " → " + destination.area_name : " · " + price(moving.total_amount)}</small>
      </span>
      <button className="action" disabled={!destination || busy}
        onClick={() => details.current?.scrollIntoView({ block: "start" })}>
        Kiểm tra đơn <ArrowRightOutlined aria-hidden="true" />
      </button>
    </div>}
    <Modal open={history !== null} title="Lịch sử chuyển bàn" footer={null}
      onCancel={() => setHistory(null)} styles={{ body: { maxHeight: "65vh", overflowY: "auto" } }}>
      {history?.length ? history.map(m => <div className="pos-move-log" key={m.id}>
        <small>{new Date(m.moved_at).toLocaleString("vi-VN")} · {m.order_code}{m.undo_of ? " · Hoàn tác" : ""}</small>
        <b>{routeText(m)}</b>
      </div>) : "Chưa có lần chuyển bàn nào."}
    </Modal>
  </div>;
}
