import { useState } from "react";
import { Alert, Button, Card, Input, Space, Typography, message } from "antd";
import { saveCutoff, useBusinessClock } from "./dashboardData";

export default function BusinessDaySettings() {
  const clock = useBusinessClock();
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [msg, context] = message.useMessage();
  const cutoff = draft ?? clock?.business_day_cutoff ?? "";
  const valid = /^(0[0-7]:[0-5][0-9]|08:00)$/.test(cutoff);

  async function save() {
    setSaving(true);
    try {
      await saveCutoff(cutoff);
      setDraft(undefined);
      msg.success("Đã lưu giờ kết ngày kinh doanh.");
    } catch (error) {
      msg.error((error as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card title="Ngày kinh doanh">
      {context}
      <Space direction="vertical" size="middle">
        <Typography.Text>
          Chọn giờ chuyển sang ngày kinh doanh mới từ 00:00 đến 08:00 theo giờ Việt Nam.
          Mặc định là 00:00.
        </Typography.Text>
        <Space wrap>
          <label htmlFor="business-day-cutoff">Giờ kết ngày</label>
          <Input
            type="time"
            id="business-day-cutoff"
            min="00:00"
            max="08:00"
            value={cutoff}
            disabled={!clock || saving}
            onChange={(e) => setDraft(e.target.value)}
          />
          <Button type="primary" loading={saving} disabled={!valid || cutoff === clock?.business_day_cutoff} onClick={save}>
            Lưu giờ kết ngày
          </Button>
        </Space>
        {clock && !valid && <Typography.Text type="danger">Nhập giờ từ 00:00 đến 08:00.</Typography.Text>}
        <Alert
          type="info"
          showIcon
          message="Ví dụ, nếu chọn 04:00, giao dịch lúc 03:59 thuộc ngày hôm trước. Từ 04:00 bắt đầu ngày mới."
          description="Áp dụng cho chứng từ mới và chứng từ được sửa thời điểm. Các biên bản cũ giữ nguyên. Sổ S1a-HKD và chấm công vẫn theo ngày lịch."
        />
      </Space>
    </Card>
  );
}
