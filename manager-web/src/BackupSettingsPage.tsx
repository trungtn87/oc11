import { useEffect, useState } from "react";
import { Alert, Button, Card, message, Space, Tag, Typography } from "antd";
import { getBackupStatus, runBackup, selectBackupFolder, useLocalBackupFolder } from "./api";
import BackupRestorePanel from "./BackupRestorePanel";
import type { BackupStatus } from "./types";

const { Title, Text } = Typography;

export default function BackupSettingsPage() {
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [messageApi, messageContext] = message.useMessage();

  const loadStatus = async () => {
    try {
      setLoading(true);
      setStatus(await getBackupStatus());
    } catch (error) {
      messageApi.error(
        error instanceof Error ? error.message : "Không đọc được trạng thái sao lưu."
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  const doAction = async (
    action: () => Promise<BackupStatus>,
    successMessage: string
  ) => {
    try {
      setWorking(true);
      const next = await action();
      setStatus((previous) => ({ ...previous, ...next }));
      if (next.last_error?.trim()) {
        messageApi.error(next.last_error);
      } else if (action !== selectBackupFolder || next.reason?.trim()) {
        messageApi.success(successMessage);
      }
    } catch (error) {
      messageApi.error(
        error instanceof Error ? error.message : "Không thực hiện được sao lưu."
      );
    } finally {
      setWorking(false);
    }
  };

  const dateTime = new Intl.DateTimeFormat("vi-VN", {
    dateStyle: "short",
    timeStyle: "medium"
  });
  const latestText = status?.latest_backup
    ? dateTime.format(new Date(status.latest_backup))
    : "Chưa có";
  const preserved = status?.preserved_files ?? [];

  return (
    <>
      {messageContext}
      <div className="page-heading">
        <div>
          <Title level={2}>Cài đặt</Title>
          <Text type="secondary">
            Sao lưu database OC11 tự động và đồng bộ qua Google Drive Desktop.
          </Text>
        </div>
      </div>

      <Card
        className="backup-settings-card"
        loading={loading}
        title="Sao lưu dữ liệu"
        extra={
          status?.google_drive_configured ? (
            <Tag color="success">Google Drive đã cấu hình</Tag>
          ) : (
            <Tag color="warning">Đang sao lưu local</Tag>
          )
        }
      >
        <div className="backup-status-grid">
          <div>
            <Text type="secondary">Thư mục sao lưu</Text>
            <div className="backup-path">
              <Text code>{status?.folder ?? "—"}</Text>
            </div>
          </div>

          <div>
            <Text type="secondary">Lần sao lưu gần nhất</Text>
            <div><Text strong>{latestText}</Text></div>
          </div>

          <div>
            <Text type="secondary">Số bản theo ngày</Text>
            <div><Text strong>{status?.daily_backup_count ?? 0}</Text></div>
          </div>

          <div>
            <Text type="secondary">Trạng thái</Text>
            <div>
              {status?.last_error ? (
                <Tag color="error">Có lỗi sao lưu</Tag>
              ) : status?.latest_file_exists ? (
                <Tag color="success">Hoạt động</Tag>
              ) : (
                <Tag>Chưa có bản sao</Tag>
              )}
            </div>
          </div>
        </div>

        {status?.last_error && (
          <div className="backup-error">
            <Text type="danger">{status.last_error}</Text>
          </div>
        )}

        {preserved.length > 0 && (
          <Alert
            type="warning"
            showIcon
            message={`OC11 đã giữ lại ${preserved.length} bản sao lưu cũ`}
            description={
              <>
                Dữ liệu hiện tại có thể khác bản cũ. Nếu thiếu đơn hàng, hãy kiểm tra
                các tệp trong thư mục sao lưu trước khi tiếp tục bán hàng.
                <details>
                  <summary>Xem các tệp đã giữ lại</summary>
                  {preserved.map((file) => (
                    <div key={file.name} style={{ overflowWrap: "anywhere" }}>
                      {file.name} · {dateTime.format(new Date(file.modified_at))} ·{" "}
                      {file.size_bytes.toLocaleString("vi-VN")} byte
                    </div>
                  ))}
                </details>
              </>
            }
          />
        )}

        <div className="backup-explain">
          <Text>
            Sau mỗi lần dữ liệu được ghi thành công, OC11 cập nhật
            <Text strong> oc11_latest.db</Text> và một bản
            <Text strong> oc11_YYYY-MM-DD.db</Text>. Khi thư mục này nằm trong
            Google Drive Desktop, Google Drive sẽ tự đồng bộ các file lên cloud.
          </Text>
        </div>

        <Space wrap>
          <Button
            type="primary"
            loading={working}
            onClick={() =>
              void doAction(
                selectBackupFolder,
                "Đã chọn thư mục Google Drive và sao lưu dữ liệu."
              )
            }
          >
            Chọn thư mục Google Drive
          </Button>

          <Button
            loading={working}
            onClick={() =>
              void doAction(runBackup, "Đã sao lưu dữ liệu ngay.")
            }
          >
            Sao lưu ngay
          </Button>

          <Button
            loading={working}
            onClick={() =>
              void doAction(
                useLocalBackupFolder,
                "Đã chuyển về thư mục sao lưu local."
              )
            }
          >
            Dùng thư mục local
          </Button>
        </Space>
      </Card>
      {status && (
        <BackupRestorePanel
          status={status}
          busy={working || loading}
          onRefresh={loadStatus}
          onChange={(pending) => setStatus((prev) =>
            prev && { ...prev, pending_restore: pending, restore_error: null }
          )}
        />
      )}
    </>
  );
}
