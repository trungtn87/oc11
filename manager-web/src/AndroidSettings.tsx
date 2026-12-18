import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Button, Card, Flex, List, Popconfirm, QRCode, Space, Typography } from "antd";

type Status = {
  name: string;
  pc: string;
  seconds: number;
  mdns: boolean;
  ips?: string[];
  qr: { ips: string[] } | null;
  pending: { model: string; id: string } | null;
  devices: Record<string, string>;
  history: { time: string; step: string; http: number; ms: number; received: number;
             run: string; device: string; pc: string; error?: string }[];
};

export default function AndroidSettings() {
  const [state, update] = useState<Status>();
  const [error, setError] = useState("");
  const latest = useRef(0);
  const request = useCallback(async (action = "status", id = "") => {
    const n = ++latest.current;
    try {
      const reply = await fetch("/api/android/" + action + "?identifier=" + encodeURIComponent(id),
        { method: "POST", headers: { "X-OC11-Local": "1" }, cache: "no-store" });
      const data = await reply.json();
      if (n !== latest.current) return;
      if (!reply.ok) throw new Error(data.detail);
      update(data);
      setError("");
    } catch (err) {
      if (n === latest.current) setError(err instanceof Error ? err.message : "Không kết nối được OC11.");
    }
  }, []);
  useEffect(() => { void request(); }, [request]);
  useEffect(() => {
    if (!state?.qr && !state?.pending) return;
    const timer = window.setInterval(() => void request(), 2000);
    return () => window.clearInterval(timer);
  }, [state, request]);

  return <Space direction="vertical" size="middle" style={{ width: "100%" }}>
    {error && <Alert type="error" showIcon message={error} action={
      <Button onClick={() => void request()}>Thử lại</Button>} />}
    {state && <>
      <Card title={state.name + " · " + state.pc.slice(0, 8)} extra={
        <Button type="primary" onClick={() => void request("new")}>Thêm điện thoại</Button>}>
        <Space direction="vertical" size="middle" style={{width:"100%"}}>
          <Typography.Text>Mở ứng dụng Ốc 11 trên điện thoại cùng mạng nội bộ, chọn Quét mã PC.
            Chỉ duyệt khi mã trên hai màn hình trùng nhau.</Typography.Text>
          {state.ips && (state.ips.length
            ? <Typography.Text strong>IP máy tính · {state.ips.join(" · ")}</Typography.Text>
            : <Alert type="warning" message="PC chưa có địa chỉ mạng nội bộ. Kiểm tra Wi-Fi hoặc dây mạng." />)}
          {!state.mdns && <Alert type="warning" message="Chưa phát được tín hiệu tìm máy. Điện thoại đã ghép có thể chọn Nhập IP máy tính khi đồng bộ thất bại." />}
          {state.qr && (state.qr.ips.length ? <Flex gap={24} align="center" wrap>
            <QRCode value={JSON.stringify(state.qr)} size={248} errorLevel="M" />
            <Space direction="vertical">
              <Typography.Title level={4}>Còn {state.seconds} giây</Typography.Title>
              {!state.ips && <Typography.Text type="secondary">{state.qr.ips.join(" · ")}</Typography.Text>}
              <Button onClick={() => void request("cancel")}>Hủy mã</Button>
            </Space>
          </Flex> : <Alert type="warning" message="Kết nối PC vào mạng nội bộ của quán rồi tạo lại mã." />)}
          {state.pending && <Alert type="info" message={"Yêu cầu từ " + state.pending.model}
            description={"Mã xác nhận " + state.pending.id.slice(0, 8).toUpperCase() + " · còn " + state.seconds + " giây"}
            action={<Space>
              <Button onClick={() => void request("cancel")}>Từ chối</Button>
              <Button type="primary" onClick={() => void request("approve", state.pending!.id)}>Duyệt</Button>
            </Space>} />}
          <List header="Điện thoại đã ghép" locale={{emptyText:"Chưa ghép điện thoại nào"}}
            dataSource={Object.entries(state.devices)} renderItem={([id, model]) =>
              <List.Item extra={<Popconfirm title="Ngắt quyền đồng bộ của thiết bị này?"
                onConfirm={() => request("revoke", id)} okText="Ngắt" cancelText="Hủy">
                <Button danger type="text">Ngắt kết nối</Button></Popconfirm>}>
                {model} · {id.slice(0, 8).toUpperCase()}
              </List.Item>} />
        </Space>
      </Card>
      <Card title="20 lượt đồng bộ gần nhất" extra={<Button onClick={() => void request()}>Làm mới</Button>}>
        <List dataSource={state.history} locale={{emptyText:"Chưa có lượt đồng bộ"}}
          renderItem={r => <List.Item>
            <Typography.Text copyable={{text: JSON.stringify(r)}} type={r.error ? "danger" : undefined}>
              {r.time.replace("T"," ")} · {r.run} · {r.step} · HTTP {r.http} · {r.ms} ms · Đã nhận {r.received} phiếu
              {r.error && " · " + r.error}
            </Typography.Text>
          </List.Item>} />
      </Card>
    </>}
  </Space>;
}
