import { useMemo, useState } from "react";
import { Alert, Button, Empty, Input, Modal, Space, Spin, Typography, message } from "antd";
import { CopyOutlined, DownloadOutlined, ReloadOutlined } from "@ant-design/icons";
import { exportCSV, useRead } from "./reports/model";
import "./ReorderPage.css";

type ReorderItem = {
  item_id: number;
  item_name: string;
  smallest_unit_name: string;
  stock_quantity: number;
  min_stock_quantity: number;
  target_stock_quantity: number | null;
  needed_quantity: number;
  average_daily_usage: number | null;
  last_purchase_unit_name: string | null;
  last_purchase_unit_price: number | null;
  last_purchase_conversion_factor: number | null;
  supplier_id: number | null;
  supplier_name: string | null;
  suggested_quantity: number | null;
};

type SupplierGroup = { id: number | null; name: string; rows: ReorderItem[] };
const number = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 6 });
const quantity = (row: ReorderItem, value: number) => number.format(value) + " " + row.smallest_unit_name;
const suggestion = (row: ReorderItem) => row.suggested_quantity == null
  ? null : number.format(row.suggested_quantity) + " " + row.last_purchase_unit_name;

function groupBySupplier(items: ReorderItem[]) {
  const groups = new Map<number | null, SupplierGroup>();
  for (const item of items) {
    const id = item.supplier_id;
    if (!groups.has(id)) groups.set(id, { id, name: item.supplier_name ?? "Chưa có nhà cung cấp", rows: [] });
    groups.get(id)!.rows.push(item);
  }
  return [...groups.values()];
}

function asText(groups: SupplierGroup[]) {
  return groups.map(group => [
    group.name,
    ...group.rows.map(row => {
      const order = row.needed_quantity ? suggestion(row) ?? "Thiếu " + quantity(row, row.needed_quantity) : "Đã đủ mức";
      return `- ${row.item_name} · ${order}`;
    }),
  ].join("\n")).join("\n\n");
}

function download(items: ReorderItem[]) {
  exportCSV("can-dat-hang", [
    "Nhà cung cấp", "Hàng hóa", "Đơn vị nhỏ nhất", "Tồn hiện tại", "Tồn tối thiểu", "Tồn mục tiêu",
    "Còn thiếu", "Dùng TB/ngày (14 ngày)", "Đơn vị nhập gần nhất", "Hệ số quy đổi", "Giá nhập (đ)", "Số lượng gợi ý",
  ], items.map(row => [
    row.supplier_name, row.item_name, row.smallest_unit_name, row.stock_quantity, row.min_stock_quantity,
    row.target_stock_quantity, row.needed_quantity, row.average_daily_usage, row.last_purchase_unit_name,
    row.last_purchase_conversion_factor, row.last_purchase_unit_price, row.suggested_quantity,
  ]));
}

export default function ReorderPage({ onItems }: { onItems: () => void }) {
  const [revision, setRevision] = useState(0);
  const { data, error } = useRead<ReorderItem[]>("/api/inventory/reorder", revision);
  const groups = useMemo(() => groupBySupplier(data ?? []), [data]);
  const [fallback, setFallback] = useState("");
  const [notice, context] = message.useMessage();

  async function copy(selection: SupplierGroup[]) {
    const text = asText(selection);
    try {
      await navigator.clipboard.writeText(text);
      notice.success("Đã sao chép danh sách.");
    } catch {
      setFallback(text);
    }
  }

  return <>
    {context}
    <div className="page-heading">
      <div>
        <Typography.Title level={2}>Cần đặt hàng</Typography.Title>
        <Typography.Text type="secondary">
          {data && `${data.length} mặt hàng · `}Tồn kho bằng hoặc dưới mức tối thiểu
        </Typography.Text>
      </div>
      <Space wrap>
        <Button icon={<ReloadOutlined />} onClick={() => setRevision(value => value + 1)}>Làm mới</Button>
        <Button icon={<DownloadOutlined />} disabled={!data?.length} onClick={() => data && download(data)}>Xuất CSV</Button>
        <Button icon={<CopyOutlined />} disabled={!groups.length} type="primary"
          onClick={() => void copy(groups)}>Sao chép tất cả</Button>
      </Space>
    </div>
    {error ? <Alert type="error" message={error} showIcon /> : !data ? <Spin /> : !data.length ? (
      <Empty description="Chưa có mặt hàng nào chạm mức tối thiểu.">
        <Button onClick={onItems}>Đặt mức tồn trong Hàng hóa</Button>
      </Empty>
    ) : <>
      <Typography.Paragraph type="secondary">
        Gợi ý làm tròn lên theo đơn vị nhập gần nhất để đạt mức mục tiêu, hoặc mức tối thiểu nếu chưa đặt mục tiêu.
        Dấu — cho biết chưa đủ dữ liệu.
      </Typography.Paragraph>
      {groups.map(group => (
        <section className="reorder-group" key={group.id ?? "unknown"} aria-label={group.name}>
          <div className="reorder-heading">
            <h3>{group.name} <span>({group.rows.length})</span></h3>
            <Button size="small" icon={<CopyOutlined />} onClick={() => void copy([group])}>Sao chép</Button>
          </div>
          <table>
            <thead><tr>
              <th>Hàng hóa</th><th>Hiện có</th><th>Tối thiểu</th><th>Mục tiêu</th>
              <th>Dùng TB/ngày<br />(14 ngày)</th><th>Giá nhập gần nhất</th><th>Gợi ý đặt</th>
            </tr></thead>
            <tbody>{group.rows.map(row => (
              <tr key={row.item_id}>
                <th scope="row">{row.item_name}</th>
                <td data-label="Hiện có" className={row.stock_quantity < 0 ? "reorder-negative" : ""}>
                  {quantity(row, row.stock_quantity)}
                </td>
                <td data-label="Tối thiểu">{quantity(row, row.min_stock_quantity)}</td>
                <td data-label="Mục tiêu">{row.target_stock_quantity == null ? "—" : quantity(row, row.target_stock_quantity)}</td>
                <td data-label="Dùng TB/ngày (14 ngày)">{row.average_daily_usage == null ? "—" : quantity(row, row.average_daily_usage)}</td>
                <td data-label="Giá nhập gần nhất">{row.last_purchase_unit_price == null ? "—" :
                  `${number.format(row.last_purchase_unit_price)} đ/${row.last_purchase_unit_name}`}</td>
                <td data-label="Gợi ý đặt">
                  <div>
                    <strong>{suggestion(row) ?? "—"}</strong>
                    <small>{row.needed_quantity ? "Thiếu " + quantity(row, row.needed_quantity) : "Đã đủ mức"}</small>
                  </div>
                </td>
              </tr>
            ))}</tbody>
          </table>
        </section>
      ))}
    </>}
    <Modal title="Sao chép danh sách" open={!!fallback} footer={null} onCancel={() => setFallback("")}>
      <p>Trình duyệt chưa cho sao chép tự động. Chọn và sao chép nội dung bên dưới.</p>
      <Input.TextArea readOnly value={fallback} autoSize={{ minRows: 4, maxRows: 14 }} onFocus={event => event.target.select()} />
    </Modal>
  </>;
}
