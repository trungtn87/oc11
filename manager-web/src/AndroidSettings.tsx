import { apiFetch, clientHeaders } from "./api";
import type { CloudSyncStatus } from "./CloudSyncBadge";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert, Button, Card, Flex, Input, List, Popconfirm, QRCode, Space, Switch, Tag, Typography,
} from "antd";

type Status = {
  mode?: string;
  name: string;
  pc: string;
  seconds: number;
  mdns: boolean;
  qr: { mode?: string; url?: string; ips: string[] } | null;
  pending: { model: string; id: string } | null;
  devices: Record<string, string>;
  history: { time: string; step: string; http: number; ms: number; received: number;
             run: string; device: string; pc: string; error?: string }[];
};

type ConflictRow = {
  id: number;
  conflict_type: string;
  entity_type: string;
  entity_ref: string;
  device_id: string;
  status: string;
  created_at?: string;
};

const DEFAULT_CLOUD_URL = "https://oc11-sync-api.trungtn87.workers.dev";

export default function AndroidSettings() {
  const [cloud, setCloud] = useState<CloudSyncStatus | null>(null);
  const [cloudUrl, setCloudUrl] = useState(DEFAULT_CLOUD_URL);
  const [cloudToken, setCloudToken] = useState("");
  const [cloudEnabled, setCloudEnabled] = useState(false);
  const [cloudSaving, setCloudSaving] = useState(false);
  const [cloudMessage, setCloudMessage] = useState("");
  const [cloudError, setCloudError] = useState("");
  const [conflicts, setConflicts] = useState<ConflictRow[]>([]);

  const [state, update] = useState<Status>();
  const [error, setError] = useState("");
  const latest = useRef(0);

  const loadCloud = useCallback(async () => {
    try {
      const reply = await apiFetch("/api/cloud-sync/status", { headers: clientHeaders, cache: "no-store" });
      if (!reply.ok) return null;
      const data = (await reply.json()) as CloudSyncStatus;
      setCloud(data);
      setCloudEnabled(data.enabled);
      if (data.url) setCloudUrl(data.url);
      return data;
    } catch {
      return null;
    }
  }, []);

  const loadConflicts = useCallback(async () => {
    try {
      const reply = await apiFetch("/api/cloud-sync/conflicts", { headers: clientHeaders, cache: "no-store" });
      if (!reply.ok) return;
      const data = (await reply.json()) as { conflicts?: ConflictRow[] };
      setConflicts(data.conflicts ?? []);
    } catch {
      // ignore offline conflict load errors
    }
  }, []);

  const request = useCallback(async (action = "status", id = "", useCloud?: boolean) => {
    const n = ++latest.current;
    const cloudMode = useCloud ?? Boolean(cloud?.enabled);
    const base = cloudMode ? "/api/cloud-sync/android/" : "/api/android/";
    try {
      const reply = await apiFetch(base + action + "?identifier=" + encodeURIComponent(id),
        { method: "POST", headers: clientHeaders, cache: "no-store" });
      const data = await reply.json().catch(() => null);
      if (n !== latest.current) return;
      if (!reply.ok) {
        const detail = typeof data?.detail === "string" ? data.detail.trim() : "";
        throw new Error(detail || `Không kết nối được OC11 (HTTP ${reply.status}).`);
      }
      if (typeof data?.pc !== "string" || !Array.isArray(data.history) || !data.devices) {
        throw new Error("Phản hồi không hợp lệ.");
      }
      update(data);
      setError("");
    } catch (err) {
      if (n === latest.current) setError(err instanceof Error ? err.message : "Không kết nối được OC11.");
    }
  }, [cloud?.enabled]);

  useEffect(() => {
    void (async () => {
      const c = await loadCloud();
      await request("status", "", Boolean(c?.enabled));
      if (c?.enabled) await loadConflicts();
    })();
  }, [loadCloud, loadConflicts, request]);

  useEffect(() => {
    if (!state?.qr && !state?.pending) return;
    const timer = window.setInterval(() => void request(), 2000);
    return () => window.clearInterval(timer);
  }, [state, request]);

  const saveCloudConfig = async () => {
    setCloudSaving(true);
    setCloudError("");
    setCloudMessage("");
    try {
      const reply = await apiFetch("/api/cloud-sync/config", {
        method: "PUT",
        headers: { ...clientHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: cloudEnabled,
          url: cloudUrl.trim(),
          token: cloudToken.trim() || undefined,
        }),
      });
      const data = await reply.json().catch(() => null);
      if (!reply.ok) {
        const detail = typeof data?.detail === "string" ? data.detail : `HTTP ${reply.status}`;
        throw new Error(detail);
      }
      const next = data as CloudSyncStatus;
      setCloud(next);
      setCloudToken("");
      setCloudMessage(next.enabled
        ? (next.online ? "Đã kết nối Cloudflare D1 thành công." : "Đã lưu cấu hình. Đang chờ mạng để đồng bộ.")
        : "Đã tắt đồng bộ Cloud (quay về chế độ LAN).");
      await request("status", "", next.enabled);
      if (next.enabled) await loadConflicts();
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : "Không lưu được cấu hình Cloud.");
    } finally {
      setCloudSaving(false);
    }
  };

  const syncNow = async () => {
    setCloudSaving(true);
    setCloudError("");
    try {
      const reply = await apiFetch("/api/cloud-sync/sync-now", {
        method: "POST",
        headers: clientHeaders,
        cache: "no-store",
      });
      if (reply.ok) {
        const next = (await reply.json()) as CloudSyncStatus;
        setCloud(next);
        setCloudMessage(next.online
          ? `Đã đồng bộ xong (seq #${next.last_seq}).`
          : (next.last_error || "Đang offline."));
        await loadConflicts();
      }
    } finally {
      setCloudSaving(false);
    }
  };

  const resolveConflict = async (id: number) => {
    const reply = await apiFetch(`/api/cloud-sync/conflicts/${id}/resolve`, {
      method: "POST",
      headers: { ...clientHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ status: "RESOLVED_MANUAL", resolution_note: "Đã đối chiếu trên Manager" }),
    });
    if (reply.ok) {
      await loadConflicts();
      await loadCloud();
    }
  };

  const isCloudMode = Boolean(cloud?.enabled);
  const canShowQr = Boolean(state?.qr && (isCloudMode || state.qr.ips.length > 0));

  return <Space direction="vertical" size="middle" style={{ width: "100%" }}>
    <Card
      title="Đồng bộ Cloud (Cloudflare D1)"
      extra={cloud?.enabled
        ? <Tag color={cloud.online ? "success" : "warning"}>
            {cloud.online ? "Online" : "Offline"} · {cloud.pending_outbox} chờ gửi
          </Tag>
        : <Tag>Chưa bật</Tag>}>
      <Space direction="vertical" size="small" style={{ width: "100%" }}>
        <Typography.Text type="secondary">
          POS vẫn bán hàng và in 2 máy in LAN bình thường khi mất mạng; dữ liệu tự đồng bộ lại khi có mạng.
          App Android nhập hàng/kiểm kho dùng HTTPS Cloudflare nên không cần cùng mạng LAN.
        </Typography.Text>
        <Flex gap={12} align="center" wrap>
          <Switch checked={cloudEnabled} onChange={setCloudEnabled} />
          <Typography.Text>{cloudEnabled ? "Bật đồng bộ Cloud" : "Tắt đồng bộ Cloud (chỉ LAN)"}</Typography.Text>
        </Flex>
        <Input
          placeholder="https://oc11-sync-api.trungtn87.workers.dev"
          value={cloudUrl}
          onChange={e => setCloudUrl(e.target.value)}
        />
        <Input.Password
          placeholder={cloud?.configured ? "Đã lưu token POS (để trống nếu không đổi)" : "Dán token thiết bị POS (64 ký tự hex)"}
          value={cloudToken}
          onChange={e => setCloudToken(e.target.value)}
        />
        <Flex gap={8} wrap>
          <Button type="primary" loading={cloudSaving} onClick={() => void saveCloudConfig()}>
            Lưu cấu hình Cloud
          </Button>
          {cloud?.enabled && (
            <Button loading={cloudSaving} onClick={() => void syncNow()}>
              Đồng bộ ngay
            </Button>
          )}
        </Flex>
        {cloudMessage && <Alert type="success" showIcon message={cloudMessage} />}
        {cloudError && <Alert type="error" showIcon message={cloudError} />}
        {cloud?.enabled && cloud.last_error && (
          <Alert type="warning" showIcon message={`Lần đồng bộ gần nhất lỗi: ${cloud.last_error}`} />
        )}
        {conflicts.length > 0 && (
          <List
            size="small"
            header={`Xung đột cần kiểm tra (${conflicts.length})`}
            dataSource={conflicts}
            renderItem={c => (
              <List.Item extra={<Button size="small" onClick={() => void resolveConflict(c.id)}>Đánh dấu đã xử lý</Button>}>
                <Typography.Text>
                  <Tag color="error">{c.conflict_type}</Tag> {c.entity_type} · {c.entity_ref}
                </Typography.Text>
              </List.Item>
            )}
          />
        )}
      </Space>
    </Card>

    {error && <Alert type="error" showIcon message={error} action={
      <Button onClick={() => void request()}>Thử lại</Button>} />}
    {state && <>
      <Card
        title={`${isCloudMode ? "Android Cloud · " : ""}${state.name} · ${state.pc.slice(0, 8)}`}
        extra={<Button type="primary" onClick={() => void request("new")}>Thêm điện thoại</Button>}>
        <Space direction="vertical" size="middle" style={{ width: "100%" }}>
          <Typography.Text>
            {isCloudMode
              ? "Mở ứng dụng Ốc 11 trên điện thoại (4G/5G hoặc Wi-Fi bất kỳ), chọn Quét mã kết nối. Chỉ duyệt khi mã trên hai màn hình trùng nhau."
              : "Mở ứng dụng Ốc 11 trên điện thoại cùng mạng nội bộ, chọn Quét mã PC. Chỉ duyệt khi mã trên hai màn hình trùng nhau."}
          </Typography.Text>
          {!isCloudMode && !state.mdns && (
            <Alert type="warning" message="Chưa phát hiện dịch vụ tìm máy. Nếu đổi IP, hãy quét mã mới." />
          )}
          {state.qr && (canShowQr ? <Flex gap={24} align="center" wrap>
            <QRCode value={JSON.stringify(state.qr)} size={248} errorLevel="M" />
            <Space direction="vertical">
              <Typography.Title level={4}>Còn {state.seconds} giây</Typography.Title>
              <Typography.Text type="secondary">
                {isCloudMode ? (state.qr.url || cloudUrl) : state.qr.ips.join(" · ")}
              </Typography.Text>
              <Button onClick={() => void request("cancel")}>Hủy mã</Button>
            </Space>
          </Flex> : <Alert type="warning" message="Kết nối PC vào mạng nội bộ của quán rồi tạo lại mã." />)}
          {state.pending && <Alert type="info" message={"Yêu cầu từ " + state.pending.model}
            description={"Mã xác nhận " + state.pending.id.slice(0, 8).toUpperCase() + " · còn " + state.seconds + " giây"}
            action={<Space>
              <Button onClick={() => void request("cancel")}>Từ chối</Button>
              <Button type="primary" onClick={() => void request("approve", state.pending!.id)}>Duyệt</Button>
            </Space>} />}
          <List header="Điện thoại đã ghép" locale={{ emptyText: "Chưa ghép điện thoại nào" }}
            dataSource={Object.entries(state.devices)} renderItem={([id, model]) =>
              <List.Item extra={<Popconfirm title="Ngắt quyền đồng bộ của thiết bị này?"
                onConfirm={() => request("revoke", id)} okText="Ngắt" cancelText="Hủy">
                <Button danger type="text">Ngắt kết nối</Button></Popconfirm>}>
                {model} · {id.slice(0, 8).toUpperCase()}
              </List.Item>} />
        </Space>
      </Card>
      <Card title="20 lượt đồng bộ gần nhất" extra={<Button onClick={() => void request()}>Làm mới</Button>}>
        <List dataSource={state.history} locale={{ emptyText: "Chưa có lượt đồng bộ" }}
          renderItem={r => <List.Item>
            <Typography.Text copyable={{ text: JSON.stringify(r) }} type={r.error ? "danger" : undefined}>
              {r.time.replace("T", " ")} · {r.run} · {r.step} · HTTP {r.http} · {r.ms} ms · Đã nhận {r.received} phiếu
              {r.error && " · " + r.error}
            </Typography.Text>
          </List.Item>} />
      </Card>
    </>}
  </Space>;
}
