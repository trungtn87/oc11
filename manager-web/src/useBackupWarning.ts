import { useCallback, useEffect, useRef, useState } from "react";
import { request } from "./api";
import type { BackupStatus } from "./types";

type Health = { has_error: boolean; last_success_at: string | null };

function warning(health: Health) {
  if (health.has_error) return "Sao lưu đang gặp lỗi. Kiểm tra thư mục sao lưu trên máy thu ngân.";
  if (health.last_success_at && Date.now() - Date.parse(health.last_success_at) > 24 * 60 * 60 * 1000) {
    return "Đã hơn 24 giờ kể từ lần sao lưu thành công. Hãy sao lưu ngay trên máy thu ngân.";
  }
  return null;
}

export function useBackupWarning() {
  const [message, setMessage] = useState<string | null>(null);
  const current = useRef<AbortController | null>(null);

  useEffect(() => {
    const refresh = async () => {
      current.current?.abort();
      const controller = new AbortController();
      current.current = controller;
      try {
        const health = await request<Health>("/api/backup-health", { signal: controller.signal });
        if (!controller.signal.aborted) setMessage(warning(health));
      } catch {
        // Keep the last known warning until the server confirms recovery.
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    return () => {
      current.current?.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, []);

  const onStatus = useCallback((status: BackupStatus) => {
    current.current?.abort();
    setMessage(warning({ has_error: !!status.last_error, last_success_at: status.last_success_at }));
  }, []);
  return { message, onStatus };
}
