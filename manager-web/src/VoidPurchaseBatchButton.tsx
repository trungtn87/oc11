import { useState } from "react";
import { Button, Modal, message } from "antd";
import { getPurchaseBatch, voidPurchaseBatch } from "./api";
import type { PurchaseBatchDetail } from "./types";

type Props = {
  transactionId: number;
  compact?: boolean;
  messageApi: ReturnType<typeof message.useMessage>[0];
  onVoided: () => void;
};

export default function VoidPurchaseBatchButton({ transactionId, compact, messageApi, onVoided }: Props) {
  const [batch, setBatch] = useState<PurchaseBatchDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const review = async () => {
    setLoading(true);
    try {
      setBatch(await getPurchaseBatch(transactionId));
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không tải được phiếu chi gộp.");
    } finally {
      setLoading(false);
    }
  };

  const confirm = async () => {
    if (!batch || saving) return;
    setSaving(true);
    try {
      const result = await voidPurchaseBatch(transactionId);
      setBatch(null);
      const refundText = result.payments && result.payments.length > 1
        ? result.payments.map((part) => `${part.amount.toLocaleString("vi-VN")} đ vào ${part.fund_account_name}`).join(" và ")
        : `${result.amount.toLocaleString("vi-VN")} đ vào ${result.fund_account_name}`;
      messageApi.success(`Đã hoàn ${refundText} và khôi phục công nợ cho ${result.receipts.length} phiếu nhập.`);
      onVoided();
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : "Không hủy được phiếu chi gộp.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Button danger type={compact ? "link" : "default"} size={compact ? "small" : "middle"}
        aria-label="Hủy phiếu chi gộp" loading={loading} onClick={() => void review()}>
        {compact ? "Hủy chi gộp" : "Hủy phiếu chi gộp"}
      </Button>
      {batch && (
        <Modal
          open
          title={`Hủy phiếu chi gộp ${batch.reference_code}?`}
          onOk={() => void confirm()}
          onCancel={() => !saving && setBatch(null)}
          confirmLoading={saving}
          okButtonProps={{ danger: true }}
          cancelButtonProps={{ disabled: saving }}
          okText="Xác nhận hủy"
          cancelText="Giữ phiếu"
        >
          {batch.payments && batch.payments.length > 1 ? (
            <>
              <p>Hoàn tổng cộng <strong>{batch.amount.toLocaleString("vi-VN")} đ</strong> về các quỹ đã thanh toán:</p>
              <div style={{ marginBottom: 12 }}>
                {batch.payments.map((part) => (
                  <div key={part.id} style={{ display: "flex", justifyContent: "space-between", padding: "2px 0" }}>
                    <span>
                      {part.source_component === "SHIPPING" ? "Phí vận chuyển" : "Tiền hàng"} · {part.reference_code} · <strong>{part.fund_account_name}</strong>
                    </span>
                    <strong>{part.amount.toLocaleString("vi-VN")} đ</strong>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <p>Hoàn <strong>{batch.amount.toLocaleString("vi-VN")} đ</strong> vào <strong>{batch.fund_account_name}</strong>.</p>
          )}
          <p>{batch.receipts.length} phiếu nhập của <strong>{batch.supplier_name}</strong> sẽ trở về trạng thái <strong>Chưa thanh toán</strong>.</p>
          <div style={{ maxHeight: 240, overflowY: "auto" }}>
            {batch.receipts.map((receipt) => (
              <div key={receipt.id} style={{ display: "flex", justifyContent: "space-between", padding: "4px 0" }}>
                <span>{receipt.receipt_code}</span>
                <span>{receipt.total_amount.toLocaleString("vi-VN")} đ</span>
              </div>
            ))}
          </div>
          <p>Thao tác này chỉ điều chỉnh sổ quỹ và công nợ, không thay đổi tồn kho.</p>
        </Modal>
      )}
    </>
  );
}
