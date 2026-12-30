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
type Summary = { ref: string; day: string; phase: keyof typeof phases; number: number | null };
type Session = { key: string; remaining: number; valid_year: boolean; history: Summary[] };
type Run = Summary & {
  tax_status: number | null; tax_code: string | null;
  payload: {
    NMua_Ten: string; TgTTTBSo: number;
    DSHHDVu: { THHDVu: string; DVTinh: string; SLuong: number; DGia: number; TgTien: number }[];
  };
};
const price = (n: number) => n.toLocaleString("vi-VN") + " đ";
const auth = (session: Session) => ({ "X-OC11-MatBao": session.key });

export function MatBaoTest({ onClose }: { onClose: () => void }) {
  const [mst, setMst] = useState("");
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [session, setSession] = useState<Session>();
  const [run, setRun] = useState<Run>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [modal, context] = Modal.useModal();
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
    setSession(await request<Session>(root + "/login", { method: "POST", body, timeoutMs: 80000 }));
    setMst("");
    setUser("");
  }

  async function load(path: string, method = "POST", body?: string) {
    if (!session) return;
    const data = await request<Run>(root + "/runs" + path, {
      method, body, headers: auth(session), timeoutMs: 80000,
    });
    setRun(data);
    setSession({ ...session, history: [data, ...session.history.filter(r => r.ref !== data.ref)].slice(0, 30) });
  }

  function confirmIssue(item: Run) {
    modal.confirm({
      title: "Phát hành một hóa đơn DEMO 2C26MTT?",
      content: <div>Gửi dữ liệu giả {price(item.payload.TgTTTBSo)} đến Mắt Bão. Lượt này dùng một số thử.
        <br />Mã {item.ref}</div>,
      okText: "Xác nhận phát hành thử", cancelText: "Quay lại",
      onOk: () => perform(async () => {
        setRun({ ...item, phase: "UNKNOWN" });
        await load("/" + item.ref + "/issue", "POST", JSON.stringify({ confirm: "2C26MTT" }));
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

  return <Modal open title="Mắt Bão DEMO · Hóa đơn máy tính tiền" width={640} footer={null}
    onCancel={onClose} closable={!busy} keyboard={!busy} maskClosable={!busy}>
    {context}
    <div className="matbao-test">
      <Alert showIcon type="info" message="2C26MTT · Hóa đơn bán hàng thử"
        description="Chỉ dùng dữ liệu giả. Hóa đơn và trạng thái cơ quan thuế trên DEMO không có giá trị pháp lý." />
      {error && <Alert type="error" showIcon message={error} />}
      {!session ? <>
        <Typography.Text>Dùng tài khoản API DEMO ở mục IV trong <a href="https://matbao.in/thong-tin-api"
          target="_blank" rel="noreferrer">tài liệu Mắt Bão</a>. Không nhập tài khoản chính thức.</Typography.Text>
        <label>MST DEMO<Input value={mst} onChange={e => setMst(e.target.value)} disabled={busy} autoComplete="off" /></label>
        <label>Tên đăng nhập API<Input value={user} onChange={e => setUser(e.target.value)} disabled={busy} autoComplete="off" /></label>
        <label>Mật khẩu API DEMO<Input.Password value={password} onChange={e => setPassword(e.target.value)}
          disabled={busy} autoComplete="new-password" /></label>
        <Button type="primary" disabled={!mst.trim() || !user.trim() || !password} loading={busy}
          onClick={() => perform(login)}>Kết nối Mắt Bão DEMO</Button>
      </> : <>
        <Space wrap>
          <Tag color="blue">Khi kết nối còn {session.remaining} số</Tag>
          <Button disabled={busy || !session.remaining || !session.valid_year || run?.phase === "UNKNOWN"}
            onClick={() => perform(() => load(""))}>Xem trước dữ liệu giả</Button>
        </Space>
        {(!session.remaining || !session.valid_year) && <Alert type="warning"
          message="Mẫu 2C26MTT không khả dụng trong năm hiện tại. Vẫn có thể tra cứu lượt cũ." />}
        {!!session.history.length && <Select aria-label="Lịch sử Mắt Bão" disabled={busy} placeholder="Mở lượt thử gần đây"
          value={run?.ref} onChange={ref => perform(() => load("/" + ref, "GET"))}
          options={session.history.map(r => ({ value: r.ref, label: r.day + " · " + r.ref + " · " + (r.number ? "Số " + r.number : phases[r.phase]) }))} />}
        {run && <>
          <div><Typography.Text strong>{run.payload.NMua_Ten}</Typography.Text> · Tiền mặt<br />
            {run.day} · {run.ref}</div>
          <div className="matbao-lines"><table>
            <thead><tr><th>Món và phụ thu</th><th>SL</th><th>Đơn giá</th><th>Thành tiền</th></tr></thead>
            <tbody>{run.payload.DSHHDVu.map(item => <tr key={item.THHDVu}><td>{item.THHDVu}</td>
              <td>{item.SLuong} {item.DVTinh}</td><td>{price(item.DGia)}</td><td>{price(item.TgTien)}</td></tr>)}</tbody>
            <tfoot><tr><th colSpan={3}>Tổng thanh toán</th><th>{price(run.payload.TgTTTBSo)}</th></tr></tfoot>
          </table></div>
          {run.phase === "READY" ? <Button type="primary" disabled={busy || !session.remaining || !session.valid_year}
            onClick={() => confirmIssue(run)}>Phát hành thử 2C26MTT</Button> : <>
            <Alert showIcon type={run.tax_status === 4 ? "success" : run.tax_status === 6 || run.tax_status === 2 ? "error" : "warning"}
              message={run.number ? "2C26MTT · Số " + run.number : phases[run.phase]}
              description={<>{run.tax_status ? statuses[run.tax_status] ?? "Trạng thái " + run.tax_status :
                "Hãy tra trạng thái. Không gửi lại lệnh phát hành."}{run.tax_code && <div>Mã CQT DEMO · {run.tax_code}</div>}</>} />
            <Space wrap>
              <Button type="primary" disabled={busy} onClick={() => perform(() => load("/" + run.ref + "/refresh"))}>Tra trạng thái</Button>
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
