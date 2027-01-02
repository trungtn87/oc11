import { CloudOutlined, DisconnectOutlined, WarningOutlined } from "@ant-design/icons";
import { Tag, Tooltip } from "antd";
import { useCallback, useEffect, useState } from "react";
import { apiFetch, clientHeaders } from "./api";

export type CloudSyncStatus = {
  enabled: boolean;
  configured: boolean;
  online: boolean;
  url: string;
  device_id: string;
  pending_outbox: number;
  conflict_count: number;
  last_sync_at: string | null;
  last_seq: number;
  last_error: string | null;
};

export default function CloudSyncBadge() {
  const [status, setStatus] = useState<CloudSyncStatus | null>(null);
  const [syncing, setSyncing] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch("/api/cloud-sync/status", { headers: clientHeaders, cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as CloudSyncStatus;
      setStatus(data);
    } catch {
      // Ignore polling hiccups when offline
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 15000);
    return () => window.clearInterval(timer);
  }, [load]);

  if (!status?.enabled) return null;

  const syncNow = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const res = await apiFetch("/api/cloud-sync/sync-now", {
        method: "POST",
        headers: clientHeaders,
        cache: "no-store",
      });
      if (res.ok) setStatus((await res.json()) as CloudSyncStatus);
    } finally {
      setSyncing(false);
    }
  };

  let color = "success";
  let icon = <CloudOutlined />;
  let label = syncing ? "Đang đồng bộ…" : "Cloud OK";
  let tip = status.last_sync_at
    ? `Đồng bộ gần nhất: ${status.last_sync_at.slice(0, 19).replace("T", " ")} (seq #${status.last_seq}). Bấm để đồng bộ ngay.`
    : "Bấm để đồng bộ ngay.";

  if (status.conflict_count > 0) {
    color = "error";
    icon = <WarningOutlined />;
    label = `${status.conflict_count} xung đột`;
    tip = `Có ${status.conflict_count} xung đột cần kiểm tra trong Cài đặt → Kết nối Android.`;
  } else if (!status.online) {
    color = "warning";
    icon = <DisconnectOutlined />;
    label = status.pending_outbox > 0 ? `Offline · ${status.pending_outbox} chờ` : "Offline";
    tip = (status.last_error ? `${status.last_error}. ` : "") + "POS vẫn bán và in LAN bình thường. Bấm để thử đồng bộ lại.";
  } else if (status.pending_outbox > 0) {
    color = "processing";
    label = `Đang gửi ${status.pending_outbox}`;
  }

  return (
    <Tooltip title={tip}>
      <Tag
        color={color}
        icon={icon}
        onClick={() => void syncNow()}
        style={{ cursor: "pointer", marginInlineEnd: 4, userSelect: "none" }}
      >
        {label}
      </Tag>
    </Tooltip>
  );
}
