import { useEffect, useState } from "react";
import { Alert, Button, Modal, Radio, Select, Space, Steps, Tag, Typography } from "antd";
import { request } from "./api";
import "./einvoiceSandbox.css";

const root = "/api/einvoice";
const scenarios = {
  OK: "Thành công",
  AUTH_ERROR: "Sai tài khoản",
  INVALID_SERIAL: "Thiếu ký hiệu máy tính tiền",
  CREATE_TIMEOUT: "Mất phản hồi khi tạo",
  SEND_TIMEOUT: "Mất phản hồi khi gửi",
  TAX_REJECTED: "Cơ quan thuế từ chối",
};
const phases = {
  READY: "Đã kiểm tra kết nối mẫu",
  CREATED: "Đã tạo hóa đơn mẫu",
  CREATE_UNKNOWN: "Chưa rõ kết quả tạo",
  SEND_UNKNOWN: "Chưa rõ kết quả gửi",
  SENT: "Đã gửi thử, chờ đối soát",
  REVIEW: "Dữ liệu thử bị từ chối",
  DONE: "Đã tiếp nhận trong mô phỏng",
};
type Scenario = keyof typeof scenarios;
type Summary = { id: number; phase: keyof typeof phases; scenario: Scenario; created_at: string };
type Line = { productName: string; amount: number; vatAmount: number; totalAmount: number };
type Run = Summary & {
  connection_id: number; connection_revision: number; guid: string; version: number;
  series: string[]; certificate: string; test_external_id: string | null; provider_status: number | null;
  payload: null | { serial: string; invoiceCustomer: { companyName?: string; fullName?: string }; eInvoiceItems: Line[] };
};
const money = (n: number) => n.toLocaleString("vi-VN");
const post = (path: string, input: object) => request<Run>(root + path, { method: "POST", body: JSON.stringify(input) });

function Lines({ lines }: { lines: Line[] }) {
  const totals = lines.reduce((s, l) => ({
    amount: s.amount + l.amount, vatAmount: s.vatAmount + l.vatAmount, totalAmount: s.totalAmount + l.totalAmount
  }), { amount: 0, vatAmount: 0, totalAmount: 0 });
  return <div className="einvoice-demo-table"><table>
    <thead><tr><th>Nội dung</th><th>Trước thuế</th><th>VAT</th><th>Thành tiền</th></tr></thead>
    <tbody>{lines.map(l => <tr key={l.productName}><td>{l.productName}</td><td>{money(l.amount)}</td>
      <td>{money(l.vatAmount)}</td><td>{money(l.totalAmount)}</td></tr>)}</tbody>
    <tfoot><tr><th>Tổng (đ)</th><th>{money(totals.amount)}</th><th>{money(totals.vatAmount)}</th>
      <th>{money(totals.totalAmount)}</th></tr></tfoot>
  </table></div>;
}

export function EinvoiceSandbox({ onClose, onChecked }: {onClose: () => void; onChecked: () => void}) {
  const [scenario, setScenario] = useState<Scenario>("OK");
  const [run, setRun] = useState<Run>();
  const [history, setHistory] = useState<Summary[]>([]);
  const [serial, setSerial] = useState("");
  const [buyer, setBuyer] = useState("PERSON");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [modal, context] = Modal.useModal();
  const path = "/dispatches/" + run?.id;
  const phase = run?.phase;
  const unknown = phase === "CREATE_UNKNOWN" || phase === "SEND_UNKNOWN";
  const done = phase === "DONE";

  useEffect(() => {
    const controller = new AbortController();
    request<Summary[]>(root + "/sandbox/runs", { signal: controller.signal })
      .then(rows => setHistory(prev => [
        ...prev, ...rows.filter(item => !prev.some(current => current.id === item.id))
      ].sort((a, b) => b.id - a.id).slice(0, 20)))
      .catch(() => { if (!controller.signal.aborted) setError("Không tải được lịch sử thử."); });
    return () => controller.abort();
  }, []);

  async function load(work: () => Promise<Run>, check = false) {
    setBusy(true);
    setError("");
    try {
      const data = await work();
      setRun(data);
      setScenario(data.scenario);
      setSerial(data.series[0]);
      setHistory(prev => [data, ...prev.filter(item => item.id !== data.id)].sort((a,b) => b.id - a.id).slice(0, 20));
      if (check) onChecked();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể xử lý lượt thử.");
    } finally { setBusy(false); }
  }

  function confirmSend() {
    if (!run?.test_external_id || phase !== "CREATED") return;
    modal.confirm({
      title: "Gửi thử một hóa đơn?",
      content: <div style={{ overflowWrap: "anywhere" }}>Lượt #{run.id} · {run.test_external_id}
        <br />Chứng thư mẫu {run.certificate}. Chỉ xử lý trên máy này.</div>,
      okText: "Xác nhận gửi thử", cancelText: "Quay lại",
      onOk: () => load(() => post(path + "/send", { version: run.version, confirm_id: run.test_external_id })),
    });
  }

  async function download(format: "pdf" | "xml") {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(root + path + "/files/" + format, {
        headers: { "X-OC11-Local": "1" }, cache: "no-store", signal: AbortSignal.timeout(30000)
      });
      if (!res.ok || !res.headers.get("Content-Type")?.startsWith("application/" + format)) throw new Error();
      const link = document.createElement("a");
      link.href = URL.createObjectURL(await res.blob());
      link.download = "OC11-MOCK-" + run?.id + "." + format;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch { setError("Không tải được tệp mẫu. Hãy tải lại trạng thái."); }
    finally { setBusy(false); }
  }

  return <Modal open title="Thử eHoaDon Online" width={740} className="einvoice-demo"
    footer={null} onCancel={onClose} maskClosable={!busy} closable={!busy} keyboard={!busy}>
    {context}
    <Alert type="info" showIcon message="Mô phỏng ngoại tuyến · Không có giá trị pháp lý"
      description="Chỉ dùng dữ liệu giả. Không cần mật khẩu, không gọi nhà cung cấp, không gửi cơ quan thuế." />
    <div className="demo-row">
      <Select aria-label="Lịch sử thử" placeholder="Mở lượt thử gần đây" disabled={busy || !history.length}
        value={run?.id} onChange={id => load(() => request(root + "/dispatches/" + id))}
        options={history.map(r => ({value: r.id, label: "#" + r.id + " · " + phases[r.phase] + " · " + scenarios[r.scenario]}))} />
      {run && <Button disabled={busy} onClick={() => {setRun(undefined); setError(""); setBuyer("PERSON"); setScenario("OK");}}>Lượt mới</Button>}
    </div>
    <Steps size="small" responsive={false} current={!run ? 0 : phase === "READY" || phase === "CREATE_UNKNOWN" ? 1 :
      phase === "CREATED" || phase === "SEND_UNKNOWN" ? 2 : done ? 4 : 3}
      status={unknown || phase === "REVIEW" ? "error" : "process"}
      items={["Kết nối","Tạo mẫu","Gửi thử","Kết quả"].map(title => ({title}))} />
    {error && <Alert type="error" showIcon message={error} />}
    {!run ? <>
      <div className="demo-row"><strong>Tình huống</strong>
        <Select aria-label="Tình huống" value={scenario} disabled={busy} onChange={setScenario}
          options={Object.entries(scenarios).map(([value, label]) => ({value,label}))} />
      </div>
      <p>Kiểm tra tài khoản mẫu và lấy ký hiệu hóa đơn máy tính tiền. Hồ sơ mô phỏng được lưu riêng với MST-MAU.</p>
    </> : <>
      <div className="demo-row"><Tag color="blue">MST-MAU · Lượt #{run.id}</Tag>
        <Typography.Text type="secondary">{scenarios[scenario]}</Typography.Text></div>
      {phase === "READY" && <>
        <div className="demo-row"><strong>Ký hiệu mẫu</strong>
          <Select aria-label="Ký hiệu mẫu" disabled={busy} value={serial} onChange={setSerial}
            options={run.series.map(value => ({value,label:value}))} /></div>
        <Radio.Group disabled={busy} value={buyer} onChange={e => setBuyer(e.target.value)}>
          <Radio value="PERSON">Khách lẻ mẫu</Radio><Radio value="ORGANIZATION">Công ty mẫu</Radio>
        </Radio.Group>
        <p>Món mực 150.000 đ + Sốt 3.000 đ + Dịch vụ 7.000 đ. Tổng 160.000 đ, giả định đã gồm 10% thuế.</p>
      </>}
      {run.payload && <>
        <div><b>{run.payload.serial}</b> · {run.payload.invoiceCustomer.companyName ?? run.payload.invoiceCustomer.fullName} · Tiền mặt</div>
        <Lines lines={run.payload.eInvoiceItems} />
        <Typography.Text type="secondary">ID mẫu {run.test_external_id || "chưa nhận"} · Trạng thái {run.provider_status ?? "chưa rõ"}</Typography.Text>
      </>}
      <Alert type={unknown || phase === "REVIEW" ? "warning" : done ? "success" : "info"} showIcon
        message={phases[run.phase]} description={unknown ? "Đối soát lượt hiện tại. Không tạo hoặc gửi lại." :
          phase === "REVIEW" ? "Mã 9 · Lỗi dữ liệu giả lập. Giữ hồ sơ này để kiểm tra, không gửi lại." :
          phase === "CREATED" ? "Chưa gửi. Chứng thư mẫu " + run.certificate + "." : undefined} />
    </>}
    <div className="demo-actions"><Space wrap>
      <Button onClick={onClose} disabled={busy}>Đóng</Button>
      {run && !done && <Button disabled={busy} onClick={() => load(() => request(root + path))}>Tải lại</Button>}
      {!run && <Button type="primary" loading={busy} onClick={() => load(() => post("/sandbox/check",{scenario}),true)}>Kiểm tra kết nối mẫu</Button>}
      {run && phase === "READY" && <Button type="primary" loading={busy} onClick={() =>
        load(() => post("/connections/" + run.connection_id + "/sandbox-runs", {
          revision: run.connection_revision, guid: run.guid, serial, buyer
        }))}>Tạo hóa đơn mẫu</Button>}
      {phase === "CREATED" && <Button type="primary" disabled={busy} onClick={confirmSend}>Gửi thử một hóa đơn</Button>}
      {run && (unknown || phase === "SENT") && <Button type="primary" loading={busy}
        onClick={() => load(() => post(path + "/refresh", {version: run.version}))}>{unknown ? "Đối soát" : "Tra trạng thái"}</Button>}
      {done && <><Button disabled={busy} onClick={() => download("xml")}>Tải XML mẫu</Button>
        <Button type="primary" disabled={busy} onClick={() => download("pdf")}>Tải PDF mẫu</Button></>}
    </Space></div>
  </Modal>;
}
