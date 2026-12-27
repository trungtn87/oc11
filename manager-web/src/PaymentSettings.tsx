import { useEffect, useState } from "react";
import { Alert, Button, Card, InputNumber, Space, Typography, message } from "antd";
import { request } from "./api";

type Settings = { max_received_shortfall: number | null };
const url = "/api/settings/payments";

export default function PaymentSettings() {
  const [current, setCurrent] = useState<Settings>();
  const [limit, setLimit] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, context] = message.useMessage();

  useEffect(() => {
    const controller = new AbortController();
    request<Settings>(url, { signal: controller.signal }).then((data) => {
      setCurrent(data);
      setLimit(data.max_received_shortfall);
    }).catch((e) => {
      if (!controller.signal.aborted) setError(e.message);
    });
    return () => controller.abort();
  }, []);

  async function save() {
    setSaving(true);
    try {
      const data = await request<Settings>(url, {
        method: "PUT", body: JSON.stringify({ max_received_shortfall: limit }),
      });
      setCurrent(data);
      msg.success("Đã lưu giới hạn thu thiếu.");
    } catch (e) {
      msg.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card title="Thanh toán lần đầu">
      {context}
      <Space direction="vertical" size="middle">
        {error && <Alert type="error" message={error} />}
        <Space wrap>
          <label htmlFor="shortfall">Mức thu thiếu tối đa mỗi đơn</label>
          <InputNumber<number | "">
            id="shortfall" addonAfter="đ" placeholder="Không giới hạn"
            min={0} max={Number.MAX_SAFE_INTEGER} precision={0} controls={false}
            value={limit} onChange={(v) => setLimit(v === "" ? null : v)} disabled={!current || saving}
            formatter={(v) => v == null || v === "" ? "" : Number(v).toLocaleString("vi-VN")}
            parser={(v) => v ? Number(v.replace(/[^0-9]/g, "")) : ""}
          />
          <Button type="primary" loading={saving} disabled={!current || limit === current.max_received_shortfall} onClick={save}>
            Lưu giới hạn
          </Button>
        </Space>
        <Typography.Text>
          Để trống nếu không giới hạn. Nhập 0 để yêu cầu thu đủ. Khi thu thiếu quá mức này,
          thu ngân cần chọn Ghi nợ. Khách có thể trả nợ nhiều lần.
        </Typography.Text>
      </Space>
    </Card>
  );
}
