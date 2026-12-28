import { useEffect, useState } from "react";
import { Alert, Button, Card, Space, Typography, message } from "antd";
import { request } from "./api";
import { DongInput, parseDong } from "./DongInput";

type Settings = { max_received_shortfall: number | null };
const url = "/api/settings/payments";

export default function PaymentSettings() {
  const [current, setCurrent] = useState<Settings>();
  const [limitText, setLimitText] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, context] = message.useMessage();
  const limit = parseDong(limitText);
  // Only an explicitly cleared field may remove the limit.
  const invalid = limitText !== "" && limit === null;
  const canSave = current !== undefined && !saving && !invalid && limit !== current.max_received_shortfall;

  useEffect(() => {
    const controller = new AbortController();
    request<Settings>(url, { signal: controller.signal }).then((data) => {
      setCurrent(data);
      setLimitText(String(data.max_received_shortfall ?? ""));
    }).catch((e) => {
      if (!controller.signal.aborted) setError(e.message);
    });
    return () => controller.abort();
  }, []);

  async function save() {
    if (!canSave) return;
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
          <DongInput
            id="shortfall" addonAfter="đ" placeholder="Không giới hạn"
            controls={false} disabled={!current || saving}
            value={limitText} onChange={setLimitText}
            status={invalid ? "error" : undefined}
            aria-invalid={invalid}
            aria-describedby={invalid ? "shortfall-error" : undefined}
          />
          <Button type="primary" loading={saving} disabled={!canSave} onClick={save}>
            Lưu giới hạn
          </Button>
        </Space>
        {invalid && (
          <Typography.Text type="danger" role="alert" id="shortfall-error">
            Nhập số đồng nguyên từ 0 trở lên, ví dụ 1000 hoặc 1.000.
          </Typography.Text>
        )}
        <Typography.Text>
          Nhập 0 để yêu cầu thu đủ. Xóa trống để bỏ giới hạn. Khi thanh toán, khoản thiếu trong
          giới hạn được ghi là chênh lệch. Chọn Ghi nợ nếu cần thu tiếp phần còn thiếu.
        </Typography.Text>
      </Space>
    </Card>
  );
}
