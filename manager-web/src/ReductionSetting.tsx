import { useEffect, useState } from "react";
import { Alert, Space, Switch, message } from "antd";
import { request } from "./api";

type Settings = { print_reduce_ticket: boolean };
const url = "/api/pos/settings";

export default function ReductionSetting() {
  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [msg, context] = message.useMessage();
  useEffect(() => {
    const controller = new AbortController();
    request<Settings>(url, { signal: controller.signal })
      .then((settings) => setEnabled(settings.print_reduce_ticket))
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, []);

  async function change(next: boolean) {
    setSaving(true);
    try {
      const settings = await request<Settings>(url, {
        method: "PUT", body: JSON.stringify({ print_reduce_ticket: next }),
      });
      setEnabled(settings.print_reduce_ticket);
      msg.success("Đã lưu cấu hình phiếu giảm món.");
    } catch (e) {
      msg.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  if (error) return <Alert type="error" message={error} />;
  return (
    <Space style={{ marginBottom: 16 }}>
      {context}
      <Switch id="print-reduce-ticket" loading={saving} disabled={enabled == null} checked={enabled} onChange={change} />
      <label htmlFor="print-reduce-ticket">Tự động in phiếu giảm món sau khi gửi bếp</label>
    </Space>
  );
}
