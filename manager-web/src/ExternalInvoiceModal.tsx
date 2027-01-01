import { useEffect, useState } from "react";
import { Alert, Form, Input, Modal, Select } from "antd";
import { request } from "./api";

/** Without an order, the manager picks one that has no invoice record yet. */
export type ExternalTarget = { orderId?: number; orderCode?: string };
type Choice = {
  sales_order_id: number; order_code: string; total_amount: number;
  invoice_status: string; customer_name: string | null;
};
type Values = { order_id?: number; invoice_series: string; invoice_number: string; invoice_date: string };

const today = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
const errorText = (err: unknown) => err instanceof Error ? err.message : "Không lưu được hóa đơn.";

export function ExternalInvoiceModal({ target, onClose, onSaved }: {
  target: ExternalTarget;
  onClose: () => void;
  onSaved: (message: string, invoiceId: number, orderId: number) => void;
}) {
  const [form] = Form.useForm<Values>();
  const [orders, setOrders] = useState<Choice[]>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const picking = target.orderId === undefined;

  useEffect(() => {
    if (!picking) return;
    request<Choice[]>("/api/einvoice/orders")
      .then(rows => setOrders(rows.filter(row => row.invoice_status === "NOT_REQUESTED")))
      .catch(err => setError(errorText(err)));
  }, [picking]);

  async function save({ order_id, ...invoice }: Values) {
    const orderId = target.orderId ?? order_id;
    if (!orderId) return;
    setSaving(true);
    setError("");
    try {
      const saved = await request<{ id: number; invoice_series: string; invoice_number: string }>(
        `/api/einvoice/orders/${orderId}/external`, { method: "POST", body: JSON.stringify(invoice) });
      onSaved(`Đã ghi nhận hóa đơn MISA ${saved.invoice_series}-${saved.invoice_number}.`, saved.id, orderId);
    } catch (err) {
      setError(errorText(err));
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      title={picking ? "Nhập hóa đơn MISA" : `Đã xuất bên MISA · ${target.orderCode}`}
      okText="Lưu hóa đơn"
      cancelText="Hủy"
      confirmLoading={saving}
      onOk={form.submit}
      onCancel={() => !saving && onClose()}
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 14 }}
        message="Chỉ ghi số hóa đơn vào OC11, không gửi đi đâu. Đơn được tính vào sổ S2a theo ngày hóa đơn và bị khóa sửa, xóa."
      />
      <Form form={form} name="external-invoice" layout="vertical" disabled={saving} onFinish={save}
        initialValues={{ invoice_date: today() }}>
        {picking && (
          <Form.Item name="order_id" label="Đơn bán" rules={[{ required: true, message: "Chọn đơn bán." }]}>
            <Select
              showSearch
              optionFilterProp="label"
              loading={!orders && !error}
              placeholder="Chọn đơn đã chốt chưa có hồ sơ"
              options={orders?.map(row => ({
                value: row.sales_order_id,
                label: [row.order_code, row.customer_name, row.total_amount.toLocaleString("vi-VN") + " đ"]
                  .filter(Boolean).join(" · "),
              }))}
            />
          </Form.Item>
        )}
        <Form.Item name="invoice_series" label="Ký hiệu" normalize={(v: string) => v.toUpperCase()}
          rules={[{ required: true, pattern: /^\s*\d?[CK]\d{2}[A-Z]{3}\s*$/, message: "Nhập ký hiệu như trên hóa đơn, ví dụ 2C27MAB." }]}>
          <Input maxLength={10} placeholder="VD: 2C27MAB" />
        </Form.Item>
        <Form.Item name="invoice_number" label="Số hóa đơn"
          rules={[{ required: true, pattern: /^\s*\d{1,8}\s*$/, message: "Nhập số hóa đơn, tối đa 8 chữ số." }]}>
          <Input maxLength={10} inputMode="numeric" placeholder="VD: 125" />
        </Form.Item>
        <Form.Item name="invoice_date" label="Ngày hóa đơn" rules={[{ required: true, message: "Chọn ngày hóa đơn." }]}>
          <Input type="date" max={today()} />
        </Form.Item>
      </Form>
      {error && <Alert type="error" showIcon message={error} />}
    </Modal>
  );
}
