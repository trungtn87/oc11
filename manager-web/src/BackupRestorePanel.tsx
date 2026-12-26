import { useEffect, useState } from "react";
import { Alert, Button, Card, Input, Modal, Space, Table, Tag, Typography } from "antd";
import { cancelRestore, getBackupFiles, requestRestore } from "./api";
import type { BackupFile, BackupStatus } from "./types";

const formatTime = new Intl.DateTimeFormat("vi-VN", { dateStyle: "short", timeStyle: "medium" });
const confirmation = "KHOI PHUC";

type Props = {
  status: BackupStatus;
  busy: boolean;
  onRefresh: () => void;
  onChange: (pending: string | null) => void;
};

export default function BackupRestorePanel({ status, busy, onChange, onRefresh }: Props) {
  const [files, setFiles] = useState<BackupFile[]>([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<BackupFile | null>(null);
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const pending = status.pending_restore;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setFiles([]);
    setError("");
    getBackupFiles(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted && Array.isArray(list)) setFiles(list);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [status]);

  async function save(file: BackupFile | null) {
    if (file && confirm !== confirmation) return;
    setSaving(true);
    setError("");
    try {
      const result = file ? await requestRestore(file.name, confirm) : await cancelRestore();
      onChange(result.pending_restore);
      setSelected(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thực hiện được yêu cầu.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="backup-settings-card" style={{ marginTop: 16 }} title="Khôi phục dữ liệu"
      extra={<Button loading={loading} disabled={busy || saving} onClick={onRefresh}>
        Làm mới
      </Button>}>
      <Space direction="vertical" size="middle" style={{ width: "100%" }}>
        {status.restore_error && <Alert type="error" showIcon message={status.restore_error} />}
        {pending && (
          <Alert showIcon type="warning" message="Đóng và mở lại OC11 để hoàn tất"
            description={
              <Space direction="vertical">
                <Typography.Text style={{ overflowWrap: "anywhere" }}>
                  Đang chờ khôi phục từ {pending}. Hãy dừng nhập dữ liệu mới.
                </Typography.Text>
                <Button loading={saving} disabled={busy} onClick={() => void save(null)}>
                  Hủy yêu cầu khôi phục
                </Button>
              </Space>
            }
          />
        )}
        {error && !selected && <Alert type="error" message={error} />}
        <Table<BackupFile>
          rowKey="name" size="small" loading={loading} scroll={{ x: 700 }}
          dataSource={files} pagination={{ pageSize: 8, hideOnSinglePage: true }}
          locale={{ emptyText: "Chưa có bản sao lưu" }}
          columns={[
            { title: "Tệp sao lưu", width: 240, render: (_, file) => (
              <div style={{ overflowWrap: "anywhere" }}>
                {file.name}<br />
                <Typography.Text type="secondary">
                  {formatTime.format(new Date(file.modified_at))} · {file.size_bytes.toLocaleString("vi-VN")} byte
                </Typography.Text>
              </div>
            ) },
            { title: "Số đơn", dataIndex: "order_count", align: "right", render: (n) => n ?? "—" },
            { title: "Đơn mới nhất", dataIndex: "latest_order_date", render: (day) => day ?? "—" },
            { title: "Phiên bản", dataIndex: "user_version", render: (version) => version ?? "—" },
            { title: "Kiểm tra", render: (_, file) => file.error
              ? <Typography.Text type="danger">{file.error}</Typography.Text>
              : <Tag color="success">Đạt</Tag>
            },
            { title: "", width: 112, render: (_, file) => (
              <Button disabled={busy || saving || !!pending || !!file.error || file.quick_check !== "ok"}
                onClick={() => { setSelected(file); setConfirm(""); setError(""); }}>
                Khôi phục
              </Button>
            ) }
          ]}
        />
      </Space>
      <Modal open={!!selected} title="Xác nhận khôi phục dữ liệu"
        okText="Xác nhận khôi phục" cancelText="Quay lại" confirmLoading={saving}
        okButtonProps={{ danger: true, disabled: confirm !== confirmation || busy }}
        onCancel={() => { if (!saving) { setSelected(null); setError(""); } }}
        onOk={() => { if (selected) void save(selected); }}>
        {selected && (
          <Space direction="vertical" size="middle" style={{ width: "100%" }}>
            <Typography.Text strong style={{ overflowWrap: "anywhere" }}>
              {selected.name} · {formatTime.format(new Date(selected.modified_at))}
            </Typography.Text>
            <Alert type="warning" showIcon message="Dữ liệu phát sinh sau thời điểm sao lưu sẽ không còn trong cơ sở dữ liệu đang dùng."
              description="OC11 sẽ sao lưu dữ liệu hiện tại và khôi phục khi mở lại. Ảnh hóa đơn được lưu riêng." />
            <label htmlFor="restore-confirm">Nhập <strong>{confirmation}</strong> để xác nhận</label>
            <Input id="restore-confirm" autoComplete="off" disabled={saving}
              value={confirm} onChange={(event) => setConfirm(event.target.value)} />
            {error && <Alert type="error" message={error} />}
          </Space>
        )}
      </Modal>
    </Card>
  );
}
