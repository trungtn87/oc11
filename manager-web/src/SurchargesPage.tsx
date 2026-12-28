import { useEffect, useState } from "react";
import {
  Button,
  Card,
  Form,
  Grid,
  Input,
  message,
  Modal,
  Space,
  Table,
  Typography
} from "antd";
import type { TableProps } from "antd";

import {
  createSurchargePreset,
  deleteSurchargePreset,
  getSurchargePresets,
  updateSurchargePreset
} from "./api";
import { DongInput, positiveDong, positiveDongRule } from "./DongInput";
import type { SurchargePreset, SurchargePresetInput } from "./types";

const { Title, Text } = Typography;

type FormValues = {
  name: string;
  amount: string;
};

function money(value: number) {
  return new Intl.NumberFormat("vi-VN").format(Math.round(value));
}

export default function SurchargesPage() {
  const { sm } = Grid.useBreakpoint();
  const [items, setItems] = useState<SurchargePreset[]>([]);
  const [editing, setEditing] = useState<SurchargePreset | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm<FormValues>();
  const amount = positiveDong(Form.useWatch("amount", form));
  const [messageApi, messageContext] = message.useMessage();

  const load = async () => {
    try {
      setLoading(true);
      setItems(await getSurchargePresets());
    } catch (error) {
      messageApi.error(
        error instanceof Error ? error.message : "Không tải được danh sách phụ thu."
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const openCreate = () => {
    setEditing(null);
    form.resetFields();
    setOpen(true);
  };

  const openEdit = (item: SurchargePreset) => {
    setEditing(item);
    form.resetFields();
    form.setFieldsValue({ name: item.name, amount: String(item.amount) });
    setOpen(true);
  };

  const save = async () => {
    try {
      const values = await form.validateFields();
      const savedAmount = positiveDong(values.amount);
      if (savedAmount === null) return;
      const payload: SurchargePresetInput = {
        name: values.name.trim(),
        amount: savedAmount
      };
      setSaving(true);
      if (editing) {
        await updateSurchargePreset(editing.id, payload);
        messageApi.success("Đã sửa phụ thu.");
      } else {
        await createSurchargePreset(payload);
        messageApi.success("Đã thêm phụ thu.");
      }
      setOpen(false);
      await load();
    } catch (error) {
      if (error instanceof Error) {
        messageApi.error(error.message);
      }
    } finally {
      setSaving(false);
    }
  };

  const remove = (item: SurchargePreset) => {
    Modal.confirm({
      title: "Xóa phụ thu?",
      content: `Xóa "${item.name}" khỏi danh sách dùng nhanh. Các hóa đơn cũ vẫn giữ nguyên dữ liệu phụ thu.`,
      okText: "Xóa",
      okButtonProps: { danger: true },
      cancelText: "Hủy",
      onOk: async () => {
        try {
          await deleteSurchargePreset(item.id);
          messageApi.success("Đã xóa phụ thu.");
          await load();
        } catch (error) {
          messageApi.error(
            error instanceof Error ? error.message : "Không xóa được phụ thu."
          );
        }
      }
    });
  };

  const columns: TableProps<SurchargePreset>["columns"] = [
    {
      title: "Tên phụ thu",
      dataIndex: "name",
      key: "name",
      render: (name: string) => <Text strong>{name}</Text>
    },
    {
      title: "Số tiền mặc định",
      dataIndex: "amount",
      key: "amount",
      width: sm ? 180 : 116,
      align: "right",
      render: (value: number) => `${money(value)} đ`
    },
    {
      title: "",
      key: "actions",
      width: sm ? 150 : 70,
      align: "right",
      render: (_, item) => (
        <Space direction={sm ? "horizontal" : "vertical"}>
          <Button size="small" onClick={() => openEdit(item)}>Sửa</Button>
          <Button size="small" danger onClick={() => remove(item)}>Xóa</Button>
        </Space>
      )
    }
  ];

  return (
    <>
      {messageContext}
      <div className="page-heading">
        <div>
          <Title level={2}>Phụ thu</Title>
          <Text type="secondary">
            Danh sách phụ thu dùng nhanh khi bán hàng. Phụ thu mới tạo lúc bán sẽ tự lưu ở đây.
          </Text>
        </div>
        <Button type="primary" onClick={openCreate}>+ Thêm phụ thu</Button>
      </div>

      <Card>
        <Table
          rowKey="id"
          loading={loading}
          dataSource={items}
          columns={columns}
          pagination={false}
          size="small"
        />
      </Card>

      <Modal
        forceRender
        open={open}
        title={editing ? "Sửa phụ thu" : "Thêm phụ thu"}
        okText="Lưu"
        cancelText="Hủy"
        okButtonProps={{ disabled: amount === null }}
        confirmLoading={saving}
        onOk={() => void save()}
        onCancel={() => setOpen(false)}
      >
        <Form<FormValues> form={form} layout="vertical">
          <Form.Item
            label="Tên phụ thu"
            name="name"
            rules={[{ required: true, whitespace: true, message: "Nhập tên phụ thu." }]}
          >
            <Input maxLength={120} autoFocus placeholder="VD: Thêm sốt" />
          </Form.Item>
          <Form.Item label="Số tiền mặc định" name="amount" rules={[positiveDongRule]}>
            <DongInput style={{ width: "100%" }} addonAfter="đ" />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
