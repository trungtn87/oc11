import { useEffect, useState } from "react";
import { Alert, Button, Input, Modal, Select, Space, Tag, Typography } from "antd";
import { request } from "./api";
import "./matbaoTest.css";

const root = "/api/einvoice/matbao-test";
const phases = { READY: "Chưa gửi", UNKNOWN: "Chưa rõ kết quả", DRAFT: "Nháp", NUMBERED: "Đã có số" };
const statuses: Record<number, string> = {
  1: "Nháp", 2: "Lỗi ký", 3: "Chưa gửi CQT", 4: "Đã cấp mã/tiếp nhận",
  5: "Chờ CQT phản hồi", 6: "Không đủ điều kiện cấp mã/tiếp nhận",
};
type Order = {
  id: number; order_code: string; version: number; total_amount: number; paid_at: string;
  payment_method: "CASH" | "BANK"; ref: string | null; phase: keyof typeof phases | null;
};
type Summary = { sales_order_id?: number; order_code?: string; ref: string; day: string; phase: keyof typeof phases; number: number | null };
type Session = { key: string; remaining: number; valid_year: boolean; orders: Order[]; history: Summary[] };
type Run = Summary & {
  received?: number | null; tax_status: number | null; tax_code: string | null;
  payload: {
    NMua_Ten: string; HTTToan: string; TgTTTBSo: number;
    DSHHDVu: { TChat?: number; THHDVu: string; DVTinh: string; SLuong: number; DGia: number; TgTien: number }[];
  };
};
type BatchRow = {
  orderId: number;
  orderCode: string;
  version: number;
  totalAmount: number;
  paymentMethod: "CASH" | "BANK";
  status: "pending" | "issuing" | "numbered" | "tax_ok" | "skipped" | "error";
  ref?: string | null;
  number?: number | null;
  taxStatus?: number | null;
  taxCode?: string | null;
  note?: string;
};
const price = (n: number) => n.toLocaleString("vi-VN") + " đ";
const auth = (session: Session) => ({ "X-OC11-MatBao": session.key });

export function MatBaoTest({ onClose, onOpenSettings, fromOrders = false, initialOrderId, batchOrderIds }: {
  onClose: () => void; onOpenSettings?: () => void; fromOrders?: boolean; initialOrderId?: number; batchOrderIds?: number[];
}) {
  const isBatch = Boolean(fromOrders && batchOrderIds && batchOrderIds.length > 0);
  const [orderId, setOrderId] = useState<number>();
  const [batchRows, setBatchRows] = useState<BatchRow[]>([]);
  const [mst, setMst] = useState("");
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [session, setSession] = useState<Session>();
  const [run, setRun] = useState<Run>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [modal, context] = Modal.useModal();
  const order = session?.orders?.find(o => o.id === orderId);
  const existing = order?.ref && order.phase !== "READY" ? order.ref : undefined;
  const key = session?.key;
  useEffect(() => () => {
    if (key) void request(root + "/logout", { method: "POST", headers: { "X-OC11-MatBao": key } }).catch(() => {});
  }, [key]);

  async function perform(job: () => Promise<void>) {
    if (busy) return;
    setError("");
    setBusy(true);
    try { await job(); }
    catch (e) { setError(e instanceof Error ? e.message : "Không kết nối được DEMO."); }
    finally { setBusy(false); }
  }

  async function login() {
    const body = JSON.stringify({ MST: mst.trim(), TDNhap: user.trim(), MKhau: password });
    setPassword("");
    const data = await request<Session>(root + (fromOrders ? "/login?orders=true" : "/login"), { method: "POST", body, timeoutMs: 80000 });
    setSession(data);
    if (isBatch && batchOrderIds) {
      const byId = new Map((data.orders ?? []).map(o => [o.id, o]));
      const rows: BatchRow[] = batchOrderIds.map(id => {
        const o = byId.get(id);
        if (!o) {
          return {
            orderId: id,
            orderCode: `Đơn #${id}`,
            version: 0,
            totalAmount: 0,
            paymentMethod: "CASH",
            status: "error",
            note: "Đơn chưa thu đủ tiền mặt/CK hoặc không đủ điều kiện.",
          };
        }
        if (o.ref && o.phase && o.phase !== "READY") {
          return {
            orderId: o.id,
            orderCode: o.order_code,
            version: o.version,
            totalAmount: o.total_amount,
            paymentMethod: o.payment_method,
            status: "skipped",
            ref: o.ref,
            note: `Đã gửi trước đó (${phases[o.phase]})`,
          };
        }
        return {
          orderId: o.id,
          orderCode: o.order_code,
          version: o.version,
          totalAmount: o.total_amount,
          paymentMethod: o.payment_method,
          status: "pending",
        };
      });
      setBatchRows(rows);
    } else if (fromOrders && initialOrderId && data.orders?.some(o => o.id === initialOrderId)) {
      setOrderId(initialOrderId);
    }
    setMst("");
    setUser("");
  }

  async function reloadOrders() {
    if (!session) return;
    const orders = await request<Order[]>(root + "/orders", { headers: auth(session) });
    setSession({ ...session, orders });
    setOrderId(undefined);
    setRun(undefined);
  }

  async function load(path: string, method = "POST", body?: string) {
    if (!session) return;
    const data = await request<Run>(root + path, {
      method, body, headers: auth(session), timeoutMs: 80000,
    });
    setRun(data);
    setOrderId(data.sales_order_id);
    setSession({
      ...session,
      orders: session.orders?.map(o => o.id === data.sales_order_id ? { ...o, ref: data.ref, phase: data.phase } : o),
      history: [data, ...session.history.filter(r => r.ref !== data.ref &&
        (!data.sales_order_id || data.sales_order_id !== r.sales_order_id))].slice(0, 30),
    });
  }

  async function previewOrder() {
    if (!order) return;
    if (existing) return load("/runs/" + existing, "GET");
    await load("/order-runs", "POST", JSON.stringify({ order_id: order.id, order_version: order.version }));
  }

  function updateBatchRow(orderIdValue: number, patch: Partial<BatchRow>) {
    setBatchRows(prev => prev.map(r => r.orderId === orderIdValue ? { ...r, ...patch } : r));
  }

  async function runBatchIssue() {
    if (!session) return;
    const targets = batchRows.filter(r => r.status === "pending");
    for (const row of targets) {
      updateBatchRow(row.orderId, { status: "issuing", note: undefined });
      try {
        const preview = await request<Run>(root + "/order-runs", {
          method: "POST",
          body: JSON.stringify({ order_id: row.orderId, order_version: row.version }),
          headers: auth(session),
          timeoutMs: 80000,
        });
        if (preview.phase !== "READY") {
          updateBatchRow(row.orderId, {
            status: preview.tax_status === 4 ? "tax_ok" : preview.number ? "numbered" : "skipped",
            ref: preview.ref,
            number: preview.number,
            taxStatus: preview.tax_status,
            taxCode: preview.tax_code,
            note: `Đã gửi trước đó (${phases[preview.phase]})`,
          });
          continue;
        }
        const issued = await request<Run>(root + "/runs/" + preview.ref + "/issue", {
          method: "POST",
          body: JSON.stringify({ confirm: "2C26MTT", confirm_order_id: row.orderId }),
          headers: auth(session),
          timeoutMs: 80000,
        });
        let latest = issued;
        try {
          latest = await request<Run>(root + "/runs/" + preview.ref + "/refresh", {
            method: "POST",
            headers: auth(session),
            timeoutMs: 80000,
          });
        } catch {
          // Best-effort refresh; keep issued result so user can refresh again.
        }
        updateBatchRow(row.orderId, {
          status: latest.tax_status === 4 ? "tax_ok" : "numbered",
          ref: latest.ref,
          number: latest.number,
          taxStatus: latest.tax_status,
          taxCode: latest.tax_code,
          note: latest.tax_code ? `Mã CQT: ${latest.tax_code}` : undefined,
        });
      } catch (e) {
        updateBatchRow(row.orderId, {
          status: "error",
          note: e instanceof Error ? e.message : "Lỗi phát hành",
        });
      }
    }
  }

  async function refreshBatchStatuses() {
    if (!session) return;
    const targets = batchRows.filter(r => r.ref && r.taxStatus !== 4);
    for (const row of targets) {
      try {
        const latest = await request<Run>(root + "/runs/" + row.ref + "/refresh", {
          method: "POST",
          headers: auth(session),
          timeoutMs: 80000,
        });
        updateBatchRow(row.orderId, {
          status: latest.tax_status === 4 ? "tax_ok" : latest.number ? "numbered" : row.status,
          number: latest.number,
          taxStatus: latest.tax_status,
          taxCode: latest.tax_code,
          note: latest.tax_code ? `Mã CQT: ${latest.tax_code}` : row.note,
        });
      } catch (e) {
        updateBatchRow(row.orderId, {
          note: e instanceof Error ? e.message : "Chưa tra được trạng thái",
        });
      }
    }
  }

  function confirmBatchIssue() {
    const targets = batchRows.filter(r => r.status === "pending");
    const total = targets.reduce((sum, r) => sum + r.totalAmount, 0);
    modal.confirm({
      title: `Phát hành hàng loạt ${targets.length} hóa đơn DEMO 2C26MTT?`,
      content: (
        <div>
          Gửi lần lượt <b>{targets.length}</b> đơn bán ({targets.map(r => r.orderCode).join(", ")}) lên Mắt Bão DEMO dùng chung.
          <p>Tổng <b>{price(total)}</b> · Dùng <b>{targets.length}</b> số thử.</p>
        </div>
      ),
      okText: "Xác nhận phát hành hàng loạt",
      cancelText: "Quay lại",
      onOk: () => perform(runBatchIssue),
    });
  }

  function confirmIssue(item: Run) {
    modal.confirm({
      title: "Phát hành một hóa đơn DEMO 2C26MTT?",
      content: <div>{fromOrders ? <>Gửi tên món, đơn vị, số lượng, giá, phụ thu và cách thanh toán của
        đơn <b>{item.order_code}</b> vào DEMO dùng chung. Hãy kiểm tra tên món và phụ thu không chứa thông tin khách.</>
        : "Gửi dữ liệu giả đến Mắt Bão."}
        <p>Tổng <b>{price(item.payload.TgTTTBSo)}</b> · Dùng một số thử.</p>Mã {item.ref}</div>,
      okText: "Xác nhận phát hành thử", cancelText: "Quay lại",
      onOk: () => perform(async () => {
        setRun({ ...item, phase: "UNKNOWN" });
        try {
          await load("/runs/" + item.ref + "/issue", "POST", JSON.stringify({
            confirm: "2C26MTT", confirm_order_id: item.sales_order_id,
          }));
        } catch (e) {
          // A validation failure may leave the preview unsent. Only read, never retry the write.
          await load("/runs/" + item.ref, "GET").catch(() => {});
          throw e;
        }
      }),
    });
  }

  async function download(kind: "pdf" | "xml") {
    if (!session || !run) return;
    const blob = await request<Blob>(root + "/runs/" + run.ref + "/files/" + kind, {
      headers: auth(session), responseType: "blob", timeoutMs: 115000,
    });
    if (!blob.type.startsWith("application/" + kind)) throw new Error("Sai định dạng tệp DEMO.");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "OC11-DEMO-2C26MTT-" + run.number + "." + kind;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }

  const pendingBatchRows = batchRows.filter(r => r.status === "pending");
  const refreshableBatchRows = batchRows.filter(r => r.ref && r.taxStatus !== 4);

  const renderBatchTag = (row: BatchRow) => {
    if (row.status === "pending") return <Tag>Chờ phát hành</Tag>;
    if (row.status === "issuing") return <Tag color="processing">Đang phát hành…</Tag>;
    if (row.status === "tax_ok") return <Tag color="green">{`Số ${row.number ?? ""} · Đã cấp mã`}</Tag>;
    if (row.status === "numbered") {
      const label = row.taxStatus ? (statuses[row.taxStatus] ?? `Trạng thái ${row.taxStatus}`) : "Chờ CQT";
      return <Tag color="blue">{`Số ${row.number ?? ""} · ${label}`}</Tag>;
    }
    if (row.status === "skipped") return <Tag color="gold">Đã gửi trước đó</Tag>;
    return <Tag color="red">Lỗi</Tag>;
  };

  return <Modal
    open
    title={isBatch ? `Phát hành hàng loạt Mắt Bão DEMO (${batchOrderIds?.length ?? 0} đơn)`
      : fromOrders ? "Thử Mắt Bão từ đơn bán"
      : "Mắt Bão DEMO · Hóa đơn máy tính tiền"}
    width={isBatch ? 720 : 640}
    footer={null}
    onCancel={onClose}
    closable={!busy}
    keyboard={!busy}
    maskClosable={!busy}
  >
    {context}
    <div className="matbao-test">
      <Alert showIcon type="info" message="2C26MTT · Hóa đơn bán hàng thử"
        description={fromOrders
          ? "Môi trường thử dùng chung. Khi xác nhận, OC11 gửi các dòng hàng và cách thanh toán, dùng người mua giả và giữ mã đơn, ghi chú tại máy. Hóa đơn thử không có giá trị pháp lý."
          : "Chỉ dùng dữ liệu giả. Hóa đơn và trạng thái cơ quan thuế trên DEMO không có giá trị pháp lý."} />
      {error && <Alert type="error" showIcon message={error} />}
      {!session ? <>
        <Typography.Text type="secondary">
          Lượt thử mới nên dùng chế độ DEMO trong <strong>Cài đặt → Kết nối HĐĐT (einvoice.env)</strong> với ký hiệu của năm hiện tại. Cửa sổ 2C26MTT này giữ lại để tra cứu và tải các lượt thử cũ.
        </Typography.Text>
        <Typography.Text>Dùng tài khoản API DEMO ở mục IV trong <a href="https://matbao.in/thong-tin-api"
          target="_blank" rel="noreferrer">tài liệu Mắt Bão</a>. Không nhập tài khoản chính thức.</Typography.Text>
        <label>MST DEMO<Input value={mst} onChange={e => setMst(e.target.value)} disabled={busy} autoComplete="off" /></label>
        <label>Tên đăng nhập API<Input value={user} onChange={e => setUser(e.target.value)} disabled={busy} autoComplete="off" /></label>
        <label>Mật khẩu API DEMO<Input.Password value={password} onChange={e => setPassword(e.target.value)}
          disabled={busy} autoComplete="new-password" /></label>
        <Button type="primary" disabled={!mst.trim() || !user.trim() || !password} loading={busy}
          onClick={() => perform(login)}>Kết nối Mắt Bão DEMO</Button>
      </> : isBatch ? <>
        <Space wrap>
          <Tag color="blue">Khi kết nối còn {session.remaining} số</Tag>
          <Tag>Chờ phát hành: {pendingBatchRows.length}/{batchRows.length}</Tag>
        </Space>
        {(!session.valid_year || session.remaining < pendingBatchRows.length) && (
          <Alert type="warning" showIcon
            message={!session.valid_year
              ? "Mẫu 2C26MTT không khả dụng trong năm hiện tại."
              : `Số lượng mẫu còn lại (${session.remaining}) không đủ cho ${pendingBatchRows.length} đơn đang chờ.`} />
        )}
        <div className="matbao-batch-table">
          <table>
            <thead>
              <tr><th>Mã đơn</th><th>Tổng tiền</th><th>Hình thức</th><th>Trạng thái</th></tr>
            </thead>
            <tbody>
              {batchRows.map(row => (
                <tr key={row.orderId}>
                  <td><strong>{row.orderCode}</strong></td>
                  <td>{row.totalAmount > 0 ? price(row.totalAmount) : "—"}</td>
                  <td>{row.totalAmount > 0 ? (row.paymentMethod === "BANK" ? "CK" : "TM") : "—"}</td>
                  <td>
                    {renderBatchTag(row)}
                    {row.note && <div className="matbao-batch-note">{row.note}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Space wrap>
          <Button
            type="primary"
            disabled={busy || pendingBatchRows.length === 0 || !session.valid_year || session.remaining < pendingBatchRows.length}
            loading={busy}
            onClick={confirmBatchIssue}
          >
            {`Phát hành hàng loạt (${pendingBatchRows.length} đơn)`}
          </Button>
          {refreshableBatchRows.length > 0 && (
            <Button disabled={busy} onClick={() => perform(refreshBatchStatuses)}>
              Tra trạng thái tất cả
            </Button>
          )}
          <Button disabled={busy} onClick={onClose}>Đóng</Button>
        </Space>
        {busy && <Typography.Text type="secondary">Đang phát hành lần lượt từng hóa đơn DEMO…</Typography.Text>}
      </> : <>
        <Space wrap>
          <Tag color="blue">Khi kết nối còn {session.remaining} số</Tag>
          {fromOrders ? <Button disabled={busy} onClick={() => perform(reloadOrders)}>Tải lại đơn</Button> :
            <Button disabled={busy || !session.remaining || !session.valid_year || run?.phase === "UNKNOWN"}
              onClick={() => perform(() => load("/runs"))}>Xem trước dữ liệu giả</Button>}
        </Space>
        {fromOrders && <>
          <Select showSearch aria-label="Đơn đã thu tiền" optionFilterProp="label" value={orderId} disabled={busy}
            placeholder="Tìm mã trong 500 đơn đã thu gần nhất" notFoundContent="Không có đơn phù hợp"
            onChange={id => { setOrderId(id); setRun(undefined); setError(""); }}
            options={session.orders.map(o => ({ value: o.id, label: [o.order_code, o.paid_at.slice(0, 10),
              price(o.total_amount), o.payment_method === "BANK" ? "CK" : "TM", o.phase && phases[o.phase]].filter(Boolean).join(" · ") }))} />
          {(!existing || existing !== run?.ref) && <Button disabled={busy || !order || (!existing && (!session.remaining || !session.valid_year))}
            onClick={() => perform(previewOrder)}>{existing ? "Mở lượt đã gửi" : "Xem trước đơn bán"}</Button>}
        </>}
        {(!session.remaining || !session.valid_year) && (
          <Alert
            type="warning"
            showIcon
            message={
              !session.valid_year
                ? "Cửa sổ 2C26MTT chỉ dùng để tra cứu và tải các lượt thử năm 2026."
                : "Mẫu 2C26MTT đã hết số hoặc chưa khả dụng. Vẫn có thể tra cứu lượt cũ."
            }
            description={
              !session.valid_year
                ? "Để phát hành hóa đơn thử mới trong năm hiện tại, hãy vào Cài đặt → Kết nối HĐĐT, cấu hình einvoice.env ở chế độ DEMO với ký hiệu của năm mới (VD: C27MTT)."
                : undefined
            }
            action={!session.valid_year && onOpenSettings ? (
              <Button size="small" type="primary" onClick={() => { onClose(); onOpenSettings(); }}>
                Mở Cài đặt → Kết nối HĐĐT
              </Button>
            ) : undefined}
          />
        )}
        {!!session.history.length && <Select aria-label="Lịch sử Mắt Bão" disabled={busy} placeholder="Mở lượt thử gần đây"
          value={fromOrders ? undefined : run?.ref} onChange={ref => perform(() => load("/runs/" + ref, "GET"))}
          options={session.history.map(r => ({ value: r.ref, label: (r.order_code || r.day) + " · " + r.ref + " · " + (r.number ? "Số " + r.number : phases[r.phase]) }))} />}
        {run && <>
          <div>{run.order_code && <Tag color="blue">{run.order_code}</Tag>}
            <Typography.Text strong>{run.payload.NMua_Ten}</Typography.Text>
            {run.payload.HTTToan === "CK" ? " · Chuyển khoản" : " · Tiền mặt"}<br />
            {run.day} · {run.ref}</div>
          {run.received != null && run.received !== run.payload.TgTTTBSo && <Alert type="warning" showIcon
            message={"Thực thu " + price(run.received) + ". Hóa đơn thử dùng tổng món và phụ thu " + price(run.payload.TgTTTBSo) + "."} />}
          <div className="matbao-lines"><table>
            <thead><tr><th>Món và phụ thu</th><th>SL</th><th>Đơn giá</th><th>Thành tiền</th></tr></thead>
            <tbody>{run.payload.DSHHDVu.map((item, i) => <tr key={i}><td>{item.THHDVu}</td>
              <td>{item.TChat === 3 ? "—" : `${item.SLuong.toLocaleString("vi-VN", { maximumFractionDigits: 6 })} ${item.DVTinh}`}</td>
              <td>{item.TChat === 3 ? "" : price(item.DGia)}</td>
              <td>{item.TChat === 3 ? `-${price(item.TgTien)}` : price(item.TgTien)}</td></tr>)}</tbody>
            <tfoot><tr><th colSpan={3}>Tổng thanh toán</th><th>{price(run.payload.TgTTTBSo)}</th></tr></tfoot>
          </table></div>
          {run.phase === "READY" ? <Button type="primary" disabled={busy || !session.remaining || !session.valid_year}
            onClick={() => confirmIssue(run)}>Phát hành thử 2C26MTT</Button> : <>
            <Alert showIcon type={run.tax_status === 4 ? "success" : run.tax_status === 6 || run.tax_status === 2 ? "error" : "warning"}
              message={run.number ? "2C26MTT · Số " + run.number : phases[run.phase]}
              description={<>{run.tax_status ? statuses[run.tax_status] ?? "Trạng thái " + run.tax_status :
                "Hãy tra trạng thái. Không gửi lại lệnh phát hành."}{run.tax_code && <div>Mã CQT DEMO · {run.tax_code}</div>}</>} />
            <Space wrap>
              <Button type="primary" disabled={busy} onClick={() => perform(() => load("/runs/" + run.ref + "/refresh"))}>Tra trạng thái</Button>
              {!!run.number && (["pdf", "xml"] as const).map(kind => <Button key={kind} disabled={busy}
                onClick={() => perform(() => download(kind))}>Tải {kind.toUpperCase()}</Button>)}
            </Space>
          </>}
        </>}
        {busy && <Typography.Text type="secondary">Đang xử lý, tải tệp có thể mất hơn một phút…</Typography.Text>}
      </>}
    </div>
  </Modal>;
}
