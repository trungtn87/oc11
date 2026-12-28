import { useEffect, useState } from "react";
import { Alert, Button, Input, Modal, Select, Space, Tag, Typography } from "antd";
import { apiFetch, clientHeaders, request } from "./api";
import "./sepayTest.css";

const root = "/api/einvoice/sepay-test";
const phases = {
  READY: "Đã chuẩn bị mẫu, chưa gửi",
  CREATE_UNKNOWN: "Chưa xác nhận được kết quả tạo nháp",
  CREATING: "Đang tạo nháp",
  DRAFT: "Nháp đã được xác nhận",
  ISSUE_UNKNOWN: "Chưa xác nhận được kết quả phát hành",
  ISSUING: "Đang phát hành thử",
  ISSUED: "Đã phát hành thử",
  REVIEW: "Cần kiểm tra trên cổng thử nghiệm",
};
type Session = { key: string; mode: "SANDBOX" | "DEMO"; accounts: Record<string, string>; quota: number | null };
type Template = { template: "1" | "2"; series: string; kind: "MTT" | "STANDARD" | null };
type Summary = { order_code?: string; id: number; phase: keyof typeof phases; reference_code: string };
type Sale = {
  id: number; version: number; order_code: string; paid_at: string; total_amount: number;
  run_id: number | null; phase: keyof typeof phases | null;
};
type Account = { orders?: Sale[]; templates: Template[]; history: Summary[] };
type Run = Summary & {
  sales_order_id?: number; received?: number; vat_rate?: number;
  notice?: string; version: number; invoice_number?: string;
  payload: {
    template_code: string; invoice_series: string; issued_date: string;
    payment_method?: string; items: { quantity: number; unit: string; item_name: string; unit_price: number; tax_amount?: number }[];
    total_amount: number;
  };
};
const price = (n: number) => n.toLocaleString("vi-VN") + " đ";
const typeName = (code: string) => code === "1" ? "GTGT" : "Bán hàng";
const headers = (s: Session) => ({ "X-OC11-SePay": s.key });

export function SePayTest({ onClose, fromOrders = false }: { onClose: () => void; fromOrders?: boolean }) {
  const [saleId, setSaleId] = useState<number>();
  const [vat, setVat] = useState<number>();
  const [session, setSession] = useState<Session>();
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [account, setAccount] = useState("");
  const [details, setDetails] = useState<Account>();
  const [selection, setSelection] = useState<number>();
  const [run, setRun] = useState<Run>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [modal, context] = Modal.useModal();
  const demo = session?.mode === "DEMO";
  const sale = details?.orders?.find(o => o.id === saleId);
  const existing = sale?.run_id && sale.phase !== "READY" ? sale.run_id : undefined;
  const chosen = selection === undefined ? undefined : details?.templates[selection];
  const phase = run?.phase;
  const pending = phase === "CREATING" || phase === "ISSUING";
  const unknown = phase === "CREATE_UNKNOWN" || phase === "ISSUE_UNKNOWN";
  const path = root + "/runs/" + run?.id;

  useEffect(() => () => {
    if (session) void request(root + "/logout", { method: "POST", headers: headers(session) }).catch(() => {});
  }, [session]);

  async function work(job: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await job(); }
    catch (err) { setError(err instanceof Error ? err.message : "Lỗi kết nối. Kiểm tra lại lượt thử."); }
    finally { setBusy(false); }
  }

  async function openAccount(s: Session, id: string) {
    setAccount(id);
    setRun(undefined);
    setDetails(undefined);
    setSelection(undefined);
    setSaleId(undefined);
    setVat(undefined);
    const data = await request<Account>(root + "/accounts/" + encodeURIComponent(id) + (fromOrders ? "?orders=true" : ""), { headers: headers(s) });
    setDetails(data);
    const mtt = data.templates.findIndex(t => t.kind === "MTT");
    if (mtt >= 0) setSelection(mtt);
  }

  async function login(mode: Session["mode"]) {
    const body = JSON.stringify(mode === "DEMO" ? { mode } : {
      mode, client_id: clientId.trim(), client_secret: secret.trim()
    });
    setSecret("");
    const s = await request<Session>(root + "/login", { method: "POST", body, timeoutMs: 75000 });
    setClientId("");
    setSession(s);
    await openAccount(s, Object.keys(s.accounts)[0]);
  }

  async function load(url: string, input?: object) {
    if (!session) return;
    const data = await request<Run>(url, {
      headers: headers(session), method: input ? "POST" : "GET", body: JSON.stringify(input),
      timeoutMs: 35000
    });
    setRun(data);
    setDetails(d => d && ({ ...d,
      orders: d.orders?.map(o => o.id === data.sales_order_id ? { ...o, run_id: data.id, phase: data.phase } : o),
      history: [data, ...d.history.filter(item => item.id !== data.id)].slice(0, 30) }));
  }

  function submit(action: "create" | "issue") {
    if (!run) return;
    const job = () => work(() => load(path + "/submit/" + action,
      { reference_code: run.reference_code, version: run.version, confirm_order_id: run.sales_order_id }));
    const creating = action === "create";
    if (creating && !run.sales_order_id) return job();
    modal.confirm({
      title: creating ? "Gửi nội dung đơn để tạo nháp trên sandbox?" : demo ? "Phát hành mô phỏng trên máy?" : "Phát hành một hóa đơn trên sandbox SePay?",
      content: <div style={{ overflowWrap: "anywhere" }}>
        {run.order_code && <b>Đơn {run.order_code} · </b>}{run.payload.invoice_series} · {price(run.payload.total_amount)}
        {creating && <p>SePay nhận tên món, phụ thu, số lượng, giá và phương thức thanh toán. Người mua là khách mẫu.</p>}<br />Mã {run.reference_code}
      </div>,
      okText: creating ? "Gửi tạo nháp" : "Xác nhận phát hành thử", cancelText: "Quay lại", onOk: job,
    });
  }

  async function download(kind: "pdf" | "xml") {
    if (!session || !run) return;
    const res = await apiFetch(path + "/files/" + kind, {
      headers: { ...headers(session), ...clientHeaders }, cache: "no-store", signal: AbortSignal.timeout(100000),
    });
    if (!res.ok || !res.headers.get("Content-Type")?.startsWith("application/" + kind))
      throw new Error("Chưa tải được tệp. Thử tải lại sau hoặc kết nối lại. Không phát hành lại.");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(await res.blob());
    link.download = "OC11-" + session.mode + "-" + (run.invoice_number || run.id) + "." + kind;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }

  return <Modal open title={fromOrders ? "Thử SePay từ đơn bán" : "Thử SePay eInvoice"} width={660} footer={null} onCancel={onClose}
    closable={!busy} maskClosable={!busy} keyboard={!busy}>
    {context}
    <div className="sepay-test">
      <Alert showIcon type="info" message={fromOrders ? "SePay sandbox · Đơn đã thu tiền, người mua giả lập" : demo ? "Mô phỏng ngoại tuyến · Không gọi SePay" :
        "SePay sandbox · Chỉ dùng dữ liệu giả"} description={fromOrders
        ? "Chỉ gửi khi bạn xác nhận. Kiểm tra tên món và phụ thu trước khi gửi. Không gửi hồ sơ khách, ghi chú hay mã đơn. Kết quả thử không thay đổi HĐĐT thật."
        : "Không tác động đơn bán, quỹ hoặc kho. Hóa đơn thử không có giá trị pháp lý."} />
      {error && <Alert showIcon type="error" message={error} description={run ?
        "Mở lại lượt thử để kiểm tra. Không tạo lượt mới thay cho lệnh chưa rõ kết quả." : undefined} />}
      {!session ? <>
        <label>Client ID của eInvoice sandbox
          <Input value={clientId} onChange={e => setClientId(e.target.value)} autoComplete="off" disabled={busy} /></label>
        <label>Client Secret của eInvoice sandbox
          <Input.Password value={secret} onChange={e => setSecret(e.target.value)} disabled={busy} autoComplete="new-password" /></label>
        <Typography.Text type="secondary">Chỉ nhập khóa thử. OC11 không lưu khóa vào cơ sở dữ liệu. Phiên kết nối tối đa 30 phút.</Typography.Text>
        <Space wrap>
          <Button type="primary" disabled={!clientId.trim() || !secret.trim()} loading={busy}
            onClick={() => work(() => login("SANDBOX"))}>Kết nối sandbox</Button>
          {!fromOrders && <Button disabled={busy} onClick={() => work(() => login("DEMO"))}>Mô phỏng trên máy</Button>}
        </Space>
      </> : <>
        <Space wrap>
          <Tag color={demo ? "purple" : "blue"}>{demo ? "Ngoại tuyến" : "SANDBOX"}</Tag>
          {!demo && <span>Hạn mức khi kết nối · {session.quota ?? "Chưa rõ"}</span>}
          <Button size="small" disabled={busy} onClick={() => {
            setSession(undefined); setRun(undefined); setDetails(undefined); setError("");
          }}>Ngắt kết nối</Button>
        </Space>
        <Select aria-label="Tài khoản thử" value={account} disabled={busy}
          onChange={v => work(() => openAccount(session, v))}
          options={Object.entries(session.accounts).map(([value, name]) => ({ value, label: name + " · " + value }))} />
        {!details && !busy && <Button onClick={() => work(() => openAccount(session, account))}>Tải lại tài khoản</Button>}
        {details && <>
          <div className="sepay-controls">
            <Select aria-label="Lịch sử thử" placeholder="Mở lượt thử gần đây" value={run?.id}
              disabled={busy || !details.history.length} onChange={id => work(() => load(root + "/runs/" + id))}
              options={details.history.map(h => ({ value: h.id, label: (h.order_code || "#" + h.id) + " · " + phases[h.phase] + " · " + h.reference_code.slice(0, 8) }))} />
            {fromOrders ? <Button disabled={busy} onClick={() => work(() => openAccount(session, account))}>
              {run ? "Chọn đơn khác" : "Tải lại danh sách"}</Button> :
              run && <Button disabled={busy} onClick={() => { setRun(undefined); setError(""); }}>Lượt mới</Button>}
          </div>
          {!run ? <>
            {fromOrders && <Select aria-label="Đơn đã thu tiền" showSearch optionFilterProp="label"
              value={saleId} placeholder="Tìm mã đơn trong 500 đơn đã thu gần nhất" disabled={busy}
              onChange={setSaleId} notFoundContent="Không tìm thấy đơn đã thu tiền"
              options={details.orders?.map(o => ({ value: o.id, label: [o.order_code, o.paid_at.replace("T", " ").slice(0, 16),
                price(o.total_amount), o.phase && phases[o.phase]].filter(Boolean).join(" · ") }))} />}
            {existing ? <Button type="primary" loading={busy} onClick={() => work(() => load(root + "/runs/" + existing))}>
              Mở lượt thử của đơn</Button> : <>
            {!details.templates.some(t => t.kind === "MTT") &&
              <Alert type="warning" showIcon message="Chưa có ký hiệu máy tính tiền (M) hợp lệ."
                description="Có thể thử API bằng mẫu thường (T). Cần SePay cấp thêm mẫu M để kiểm thử máy tính tiền." />}
            <Select aria-label="Mẫu hóa đơn thử" value={selection} onChange={v => { setSelection(v); setVat(undefined); }}
              placeholder="Chọn mẫu và ký hiệu được cấp" disabled={busy}
              options={details.templates.map((t, value) => ({
                value, disabled: !t.kind,
                label: t.template + " · " + typeName(t.template) + " · " + t.series + " · " +
                  (t.kind === "MTT" ? "Máy tính tiền" : t.kind === "STANDARD" ? "Hóa đơn thường" : "Không hỗ trợ"),
              }))} />
            {fromOrders ? <>
              {chosen?.template === "1" && <Select aria-label="Thuế suất thử" value={vat} disabled={busy}
                placeholder="Chọn thuế suất thử đã bao gồm trong giá" onChange={setVat}
                options={[0, 5, 8, 10].map(value => ({ value, label: value + "% cho toàn đơn (giá đã gồm thuế)" }))} />}
              <Button type="primary" loading={busy} disabled={!sale || !chosen?.kind || (chosen.template === "1" && vat === undefined)}
                onClick={() => work(() => load(root + "/order-runs", { account, ...chosen, order_id: sale?.id,
                  order_version: sale?.version, vat_rate: chosen?.template === "1" ? vat : undefined }))}>
                Xem trước đơn bán</Button>
            </> : <>
              <div>Khách lẻ mẫu OC11 · Tiền mặt · 160.000 đ</div>
              <Button type="primary" disabled={!chosen?.kind} loading={busy} onClick={() =>
                work(() => load(root + "/runs", { account, ...chosen }))}>Xem trước dữ liệu giả</Button>
            </>}
            </>}
          </> : <>
            <div><b>{run.order_code && "Đơn " + run.order_code + " · "}{run.payload.invoice_series} · {typeName(run.payload.template_code)}</b> · {
              run.payload.invoice_series[3] === "M" ? "Máy tính tiền" : "Hóa đơn thường (T)"
            }<br />Khách lẻ mẫu OC11 · {run.payload.payment_method === "CK" ? "Chuyển khoản" : "Tiền mặt"} · {run.payload.issued_date}</div>
            {run.sales_order_id && run.received != null && run.received !== run.payload.total_amount &&
              <Alert type="warning" message={"Thực thu " + price(run.received) + ". Hóa đơn thử dùng tổng đơn " + price(run.payload.total_amount) + "."} />}
            <div className="sepay-lines"><table><thead><tr><th>Mặt hàng</th><th>SL</th><th>Đơn giá</th>
              {run.payload.template_code === "1" && <th>Thuế {run.vat_rate ?? 10}%</th>}<th>Thành tiền</th></tr></thead>
              <tbody>{run.payload.items.map((i, index) => <tr key={index}><td>{i.item_name}</td>
                <td>{(i.quantity ?? 1).toLocaleString("vi-VN", { maximumFractionDigits: 6 })} {i.unit}</td>
                <td>{i.unit_price.toLocaleString("vi-VN", { maximumFractionDigits: 6 })}</td>
                {i.tax_amount !== undefined && <td>{price(i.tax_amount)}</td>}
                <td>{price(Math.round((i.quantity ?? 1) * i.unit_price) + (i.tax_amount ?? 0))}</td></tr>)}</tbody>
              <tfoot><tr><th>Tổng cộng</th><th colSpan={run.payload.template_code === "1" ? 4 : 3}>{price(run.payload.total_amount)}</th></tr></tfoot>
            </table></div>
            <Typography.Text copyable={{ text: run.reference_code }}>Mã tham chiếu · {run.reference_code}</Typography.Text>
            <Alert showIcon type={unknown || phase === "REVIEW" ? "warning" : phase === "ISSUED" ? "success" : "info"}
              message={phases[run.phase] + (run.invoice_number ? " · Số " + run.invoice_number : "")}
              description={run.notice || (unknown ? "Chỉ đối soát, không gửi lại." : pending ? "Tra trạng thái sau vài giây." : undefined)} />
            <Space wrap>
              {phase === "READY" && <Button type="primary" loading={busy} onClick={() => submit("create")}>Tạo nháp thử</Button>}
              {phase === "DRAFT" && <Button type="primary" disabled={busy} onClick={() => submit("issue")}>Phát hành thử</Button>}
              {(pending || unknown) && <Button type="primary" loading={busy}
                onClick={() => work(() => load(path + "/refresh", {}))}>{unknown ? "Đối soát" : "Tra trạng thái"}</Button>}
              {phase === "ISSUED" && (["pdf", "xml"] as const).map(kind => <Button key={kind} loading={busy}
                onClick={() => work(() => download(kind))}>Tải {kind.toUpperCase()}</Button>)}
              <Button disabled={busy} onClick={() => work(() => load(path))}>Tải lại lượt thử</Button>
            </Space>
          </>}
        </>}
      </>}
      <div style={{ textAlign: "right" }}><Button onClick={onClose} disabled={busy}>Đóng</Button></div>
    </div>
  </Modal>;
}
