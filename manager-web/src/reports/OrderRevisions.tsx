import { Alert, Table, Tag, Typography } from "antd";
import { dateText, n, query, Range, useRead } from "./model";

type Revision = {
  id: number;
  order_code: string;
  action: "DELETE" | "UPDATE";
  after_kitchen: boolean | null;
  created_at: string;
  reason: string | null;
  changes: Array<{ name: string; option: string | null; before: number; after: number }>;
};

type Props = { range: Range; revision: number } | { orderId: number; revision: number };

export default function OrderRevisions(props: Props) {
  const report = "range" in props;
  const url = report
    ? query("kitchen-reductions", { ...props.range })
    : `/api/reports/orders/${props.orderId}/revisions`;
  const { data, error } = useRead<Revision[]>(url, props.revision);
  if (error) return <Alert type="error" message={error} />;
  if (!report && !data?.length) return null;
  return (
    <>
      {report ? (
        <p>Lọc theo ngày kinh doanh lúc sửa hoặc hủy đơn. Số lượng được cộng theo món và kiểu chế biến.</p>
      ) : (
        <Typography.Title level={5}>Lịch sử sửa đơn</Typography.Title>
      )}
      <Table<Revision>
        rowKey="id"
        size="small"
        loading={!data}
        dataSource={data}
        pagination={{ pageSize: 15, hideOnSinglePage: true }}
        scroll={{ x: 560 }}
        locale={{ emptyText: "Không có món giảm hoặc hủy sau khi gửi bếp trong kỳ." }}
        columns={[
          { title: "Thời gian", dataIndex: "created_at", render: dateText, width: 155 },
          { title: "Mã đơn", dataIndex: "order_code", hidden: !report, width: 110 },
          {
            title: "Thao tác", width: 145,
            render: (_, row) => (
              <>
                <Tag color={row.action === "DELETE" ? "red" : "blue"}>
                  {row.action === "DELETE" ? "Hủy đơn" : "Sửa đơn"}
                </Tag>
                {!report && row.after_kitchen && <div>Sau gửi bếp</div>}
                {row.reason && <div>{row.reason}</div>}
              </>
            ),
          },
          {
            title: "Món và số lượng trước → sau",
            render: (_, row) => row.changes.length ? row.changes.map((change, i) => (
              <div key={i}>
                {change.name}{change.option && " · " + change.option}{" "}
                <Typography.Text strong type={change.before > change.after ? "danger" : undefined}>
                  {n(change.before)} → {n(change.after)}
                </Typography.Text>
              </div>
            )) : row.after_kitchen == null ? "Bản ghi cũ chưa lưu chi tiết món" : "Không thay đổi món",
          },
        ]}
      />
    </>
  );
}
