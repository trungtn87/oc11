import { apiFetch, clientHeaders } from "./api";
import { useEffect, useState } from "react";
import { Alert, Button, Modal, Spin, message } from "antd";
import { CopyOutlined, DownloadOutlined, PictureOutlined } from "@ant-design/icons";
import type { SaleOrder } from "./types";
import "./ReceiptImageButton.css";

type Receipt = Pick<SaleOrder, "id" | "order_code" | "status" | "settlement_status" | "receipt_image_saved">;

export default function ReceiptImageButton({
  order,
  latest = false,
  pos = false,
}: {
  order: Receipt | null;
  latest?: boolean;
  pos?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (order?.status !== "PAID" || order.settlement_status !== "PAID") return null;
  const title = "Ảnh hóa đơn " + order.order_code;
  return (
    <>
      <Button
        className={pos ? "pos-receipt-button" : undefined}
        icon={<PictureOutlined />}
        title={title}
        aria-label={title}
        onClick={() => setOpen(true)}
      >
        <span>Ảnh hóa đơn{latest ? " · " + order.order_code : ""}</span>
      </Button>
      {open && <ReceiptPreview key={order.id} order={order} close={() => setOpen(false)} />}
    </>
  );
}

function ReceiptPreview({ order, close }: { order: Receipt; close: () => void }) {
  const [image, setImage] = useState<{ blob: Blob; url: string }>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const [msg, context] = message.useMessage();
  const name = /^BH[0-9]{1,20}$/.test(order.order_code) ? order.order_code : "Don-" + order.id;
  const filename = "OC11-" + name + ".png";
  const canCopy = typeof navigator.clipboard?.write === "function" && typeof ClipboardItem !== "undefined";
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    setError("");
    async function load() {
      const response = await apiFetch("/api/sales/orders/" + order.id + "/receipt.png", {
        headers: clientHeaders,
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(data?.detail || "Không tải được ảnh hóa đơn.");
      }
      const blob = await response.blob();
      if (blob.type !== "image/png" || !blob.size) throw new Error("Ảnh hóa đơn không hợp lệ.");
      if (!controller.signal.aborted) {
        url = URL.createObjectURL(blob);
        setImage({ blob, url });
      }
    }
    load().catch((e) => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "Không tải được ảnh.");
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [order.id, attempt]);

  async function copy() {
    if (!image) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": image.blob })]);
      msg.success("Đã sao chép ảnh. Bấm Ctrl + V để dán vào cuộc trò chuyện.");
    } catch {
      msg.warning("Trình duyệt chặn sao chép. Chọn Tải ảnh PNG để gửi tệp.");
    }
  }
  return (
    <Modal
      open
      title={"Ảnh hóa đơn " + order.order_code}
      width={520}
      onCancel={close}
      centered
      className="oc11-receipt-preview"
      footer={
        <div className="receipt-share-actions">
          <Button onClick={close}>Đóng</Button>
          {canCopy && (
            <Button icon={<CopyOutlined />} onClick={copy} disabled={!image}>
              Sao chép ảnh
            </Button>
          )}
          <Button
            icon={<DownloadOutlined />}
            type="primary"
            href={image?.url}
            download={filename}
            disabled={!image}
          >
            Tải ảnh PNG
          </Button>
        </div>
      }
    >
      {context}
      {error ? (
        <Alert
          type="error"
          message={error}
          action={<Button onClick={() => retry((n) => n + 1)}>Thử lại</Button>}
        />
      ) : image ? (
        <>
          <div className="receipt-image-scroll">
            <img src={image.url} alt={"Phiếu thanh toán " + order.order_code} />
          </div>
          <div className="receipt-image-note">
            {order.receipt_image_saved === false
              ? "Máy chủ chưa lưu được ảnh. Hãy tải ảnh PNG để giữ một bản."
              : order.receipt_image_saved
                ? "Đã lưu trên máy chạy OC11 trong data/hoa-don/" + filename
                : "Kiểm tra mã đơn và số tiền trước khi gửi cho khách."}
          </div>
        </>
      ) : (
        <div className="receipt-image-loading">
          <Spin /> Đang tạo ảnh…
        </div>
      )}
    </Modal>
  );
}
