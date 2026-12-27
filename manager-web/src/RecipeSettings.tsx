import { useEffect, useState } from "react";
import { Alert, Button, Card, Space, Switch, Table, Typography } from "antd";
import { request } from "./api";

type Settings = { allow_sale_without_recipe: boolean };
type MissingRecipe = {
  menu_item_id: number;
  menu_item_option_id: number | null;
  name: string;
  option_name: string | null;
  unit: string;
  sold_quantity: number;
};

const url = "/api/settings/recipes";

export default function RecipeSettings({ onEdit }: { onEdit: (id: number) => void }) {
  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [rows, setRows] = useState<MissingRecipe[]>();
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    Promise.all([
      request<Settings>(url, { signal }),
      request<MissingRecipe[]>(url + "/missing", { signal }),
    ]).then(([settings, items]) => {
      setEnabled(settings.allow_sale_without_recipe);
      setRows(items);
    }).catch((e) => {
      if (!signal.aborted) setError(e.message);
    });
    return () => controller.abort();
  }, []);

  async function save(allow: boolean) {
    setSaving(true);
    setError("");
    try {
      const settings = await request<Settings>(url, {
        method: "PUT", body: JSON.stringify({ allow_sale_without_recipe: allow }),
      });
      setEnabled(settings.allow_sale_without_recipe);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      {error && <Alert type="error" showIcon message={error} />}
      <Card title="Bán hàng và trừ kho">
        <Space align="start">
          <Switch id="sale-without-recipe" checked={enabled === true} disabled={enabled === undefined}
            loading={saving} onChange={save} />
          <div>
            <label htmlFor="sale-without-recipe">Cho bán món chưa có định lượng</label>
            <div>
              <Typography.Text type="secondary">
                Khi bật, món chưa có nguyên liệu vẫn bán được và không trừ kho.
                Báo cáo sẽ đánh dấu thiếu giá vốn và chưa tính lãi cho đơn liên quan.
              </Typography.Text>
            </div>
          </div>
        </Space>
      </Card>
      <Card title="Món đang bán chưa có định lượng">
        <Typography.Paragraph type="secondary">
          Số đã bán tính từ tất cả đơn đã chốt, kể cả đơn ghi nợ. Không tính đơn đang mở hoặc đã hủy.
        </Typography.Paragraph>
        <Table<MissingRecipe>
          rowKey={(row) => `${row.menu_item_id}-${row.menu_item_option_id}`}
          size="small" loading={!rows && !error} dataSource={rows} pagination={{ pageSize: 10 }}
          locale={{ emptyText: error ? "Không tải được danh sách." : "Tất cả món đang bán đã có định lượng." }}
          columns={[
            { title: "Món", render: (_, row) => [row.name, row.option_name].filter(Boolean).join(" · ") },
            { title: "Đã bán", align: "right", render: (_, row) =>
              `${row.sold_quantity.toLocaleString("vi-VN", { maximumFractionDigits: 6 })} ${row.unit}` },
            { title: "", align: "right", render: (_, row) =>
              <Button type="link" onClick={() => onEdit(row.menu_item_id)}>Sửa món</Button> },
          ]}
        />
      </Card>
    </Space>
  );
}
