import { useEffect, useState } from "react";
import { Alert, Button, Input, Select, Table, Tag, Typography } from "antd";
import { ReloadOutlined, SearchOutlined } from "@ant-design/icons";
import dayjs from "dayjs";
import { request } from "./api";

const actions: Record<string, string> = {
  USER_CREATE: "Tạo tài khoản", USER_CHANGE: "Đổi quyền hoặc PIN",
  ORDER_EDIT: "Sửa đơn", ORDER_VOID: "Hủy đơn", ORDER_REOPEN: "Mở lại đơn",
  ORDER_MOVE: "Chuyển bàn", DEBT_COLLECT: "Thu nợ", SALE_PAYMENT: "Thu tiền bán hàng",
  VOUCHER_CREATE: "Tạo phiếu quỹ", VOUCHER_EDIT: "Sửa phiếu quỹ", VOUCHER_VOID: "Hủy phiếu quỹ",
  ACCOUNT_CREATE: "Tạo quỹ", ACCOUNT_EDIT: "Sửa quỹ", ACCOUNT_DELETE: "Xóa quỹ",
  PURCHASE_VOID: "Hủy phiếu nhập", PURCHASE_PAYMENT: "Thanh toán phiếu nhập",
  STOCK_ADJUST: "Điều chỉnh kho", DAY_REOPEN: "Mở lại ngày", MENU_PRICE: "Sửa giá món",
  SETTINGS_CHANGE: "Đổi cài đặt", TAX_EXCLUDE: "Loại đơn khỏi sổ thuế", TAX_INCLUDE: "Đưa đơn vào sổ thuế",
};

const settings: Record<string, string> = {
  backup: "Sao lưu", business_day: "Ngày kinh doanh", tax_ledger: "Sổ thuế",
  payments: "Thanh toán", recipes: "Định lượng", printing: "Máy in",
  print_templates: "Mẫu in", kitchen_items: "Món in bếp", einvoice: "Hóa đơn điện tử",
  einvoice_profile: "Kết nối HĐĐT", einvoice_selection: "Chọn kết nối HĐĐT",
  einvoice_matbao_env: "Cấu hình API Mắt Bão (.env)",
  android_approve: "Duyệt điện thoại", android_revoke: "Ngắt điện thoại",
};

const fieldNames: Record<string, string> = {
  allow_sale_without_recipe: "Bán món chưa có định lượng", business_day_cutoff: "Giờ kết ngày",
  max_received_shortfall: "Mức thu thiếu", backup_enabled: "Bật sao lưu", backup_folder: "Thư mục sao lưu",
  google_drive_configured: "Google Drive", kitchen_printer_name: "Máy in bếp",
  cashier_printer_name: "Máy in thu ngân", print_reduce_ticket: "Phiếu giảm món",
  print_receipt_targets: "Nơi in hóa đơn", send_kitchen_targets: "Nơi gửi bếp", print_templates: "Mẫu in",
  tax_ledger_business_name: "Tên hộ kinh doanh", tax_ledger_tax_code: "Mã số thuế",
  tax_ledger_address: "Địa chỉ", tax_ledger_owner_name: "Chủ hộ",
  tax_ledger_industry_name: "Nhóm ngành nghề", tax_ledger_vat_rate: "Thuế suất GTGT (%)",
  tax_ledger_pit_rate: "Thuế suất TNCN (%)",
  tax_ledger_annual_threshold: "Ngưỡng doanh thu năm", tax_ledger_grouping: "Cách nhóm đơn",
  tax_ledger_show_order_selection: "Hiện chọn đơn", enabled: "Bật HĐĐT", seller_name: "Tên người bán",
  company_tax_code: "Mã số thuế", seller_address: "Địa chỉ người bán",
};
const voucherKinds: Record<string, string> = {
  TRANSFER: "Chuyển quỹ", OPENING_BALANCE: "Số dư đầu kỳ", BALANCE_ADJUSTMENT: "Cân đối kiểm kê",
};
const channels = { MANAGER: "Web quản lý", POS: "POS", ANDROID: "Android", SYSTEM: "Hệ thống" };
const empty = { start: "", end: "", action: "", document: "" };

type EventRow = {
  id: number; at: string; action: string; channel: keyof typeof channels; actor: string | null;
  entity_type: string; entity_id: string; request_id: string;
  summary: {
    name?: string; role?: string; active?: boolean; pin_changed?: boolean;
    ids?: number[]; kind?: string; version?: number;
    code?: string; reason?: string; count?: number; direction?: string; reference?: string;
    amount?: number; previous?: number; collected?: number; fields?: string[];
    from_table?: string; to_table?: string; system?: number; actual?: number; item_id?: number;
    options?: { option: number; before: number | null; after: number | null }[];
  };
};

const money = (value: number | null) => value == null ? "—" : value.toLocaleString("vi-VN") + " đ";

function details(row: EventRow) {
  const s = row.summary;
  const parts = [];
  if (row.entity_type === "USER") {
    parts.push(s.role === "MANAGER" ? "Quản lý" : "Thu ngân");
    if (s.active != null) parts.push(s.active ? "Đang dùng" : "Đã khóa");
    if (s.pin_changed) parts.push("Đã đổi PIN");
  }
  if (s.version != null) parts.push("Phiên bản " + s.version);
  if (s.kind && voucherKinds[s.kind]) parts.push(voucherKinds[s.kind]);
  else if (s.direction) parts.push(s.direction === "IN" ? "Thu" : "Chi");
  if (s.amount != null) {
    parts.push(s.previous != null && s.previous !== s.amount
      ? money(s.previous) + " → " + money(s.amount) : money(s.amount));
  }
  for (const change of s.options ?? []) {
    parts.push(`Cách chế biến #${change.option} · ${money(change.before)} → ${money(change.after)}`);
  }
  if (s.collected != null) parts.push("Đã thu " + money(s.collected));
  if (s.reference) parts.push(s.reference);
  if (s.from_table) parts.push(s.from_table + " → " + s.to_table);
  if (s.item_id) parts.push(`Hàng #${s.item_id} · ${s.system} → ${s.actual}`);
  if (s.count) parts.push(s.count + (row.action === "VOUCHER_VOID" ? " phiếu nhập" : " mặt hàng"));
  if (s.fields) parts.push(s.fields.map(key => fieldNames[key] ?? key).join(", "));
  if (row.entity_type === "SETTINGS" && s.code) parts.push("Kết nối " + s.code);
  if (s.reason) parts.push(s.reason);
  return parts.join(" · ");
}

function documentName(row: EventRow) {
  if (row.entity_type === "SETTINGS") return settings[row.entity_id] ?? row.entity_id;
  if (row.entity_type === "USER") return row.summary.name ?? "#" + row.entity_id;
  if (row.entity_type === "ACCOUNT") return "Quỹ #" + row.entity_id;
  if (row.entity_type === "ORDER" && row.summary.ids && row.summary.ids.length > 1) {
    return row.summary.ids.length + " đơn bán";
  }
  return row.summary.code || "#" + row.entity_id;
}

export default function AuditLogPage() {
  const [filters, setFilters] = useState(empty);
  const [query, setQuery] = useState({ ...empty, page: 1 });
  const [result, setResult] = useState<{ items: EventRow[]; total: number }>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ page: String(query.page), page_size: "25" });
    for (const key of Object.keys(empty) as (keyof typeof empty)[]) {
      if (query[key].trim()) params.set(key, query[key].trim());
    }
    setError("");
    setLoading(true);
    request<{ items: EventRow[]; total: number }>("/api/audit-log?" + params, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setResult(data); })
      .catch(err => {
        if (!controller.signal.aborted) {
          setResult(undefined);
          setError(err.message);
        }
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [query]);

  return <>
    <div className="page-heading">
      <div>
        <Typography.Title level={2}>Nhật ký thao tác</Typography.Title>
        <Typography.Text type="secondary">Theo giờ Việt Nam · Mới nhất trước</Typography.Text>
      </div>
      <Button icon={<ReloadOutlined />} onClick={() => setQuery({ ...query })}>Làm mới</Button>
    </div>
    <form className="audit-filters" onSubmit={event => {
      event.preventDefault();
      setQuery({ ...filters, page: 1 });
    }}>
      <label>Từ ngày
        <Input type="date" value={filters.start} max={filters.end || undefined}
          onChange={event => setFilters({ ...filters, start: event.target.value })} />
      </label>
      <label>Đến ngày
        <Input type="date" value={filters.end} min={filters.start || undefined}
          onChange={event => setFilters({ ...filters, end: event.target.value })} />
      </label>
      <div>
        <label htmlFor="audit-action">Loại thao tác</label>
        <Select id="audit-action" value={filters.action} onChange={action => setFilters({ ...filters, action })}
          options={[{ value: "", label: "Tất cả" }, ...Object.entries(actions).map(([value, label]) => ({ value, label }))]} />
      </div>
      <div>
        <label htmlFor="audit-document">Chứng từ</label>
        <Input id="audit-document" placeholder="Mã hoặc ID" maxLength={120} value={filters.document}
          onChange={event => setFilters({ ...filters, document: event.target.value })} />
      </div>
      <Button type="primary" htmlType="submit" icon={<SearchOutlined />}>Lọc</Button>
      <Button onClick={() => { setFilters(empty); setQuery({ ...empty, page: 1 }); }}>Xóa lọc</Button>
    </form>
    {error ? <Alert type="error" showIcon message={error} /> :
      <div className="table-card">
        <Table<EventRow> rowKey="id" loading={loading} dataSource={result?.items ?? []}
          scroll={{ x: 920 }} locale={{ emptyText: "Không có thao tác phù hợp." }}
          pagination={{ current: query.page, pageSize: 25, total: result?.total ?? 0, showSizeChanger: false,
            showTotal: total => total + " thao tác", onChange: page => setQuery({ ...query, page }) }}
          columns={[
            { title: "Thời gian", width: 155, render: (_, row) => dayjs(row.at).format("DD/MM/YYYY HH:mm:ss") },
            { title: "Thao tác", width: 170, render: (_, row) => actions[row.action] ?? row.action },
            { title: "Chứng từ", width: 158, render: (_, row) => <strong>{documentName(row)}</strong> },
            { title: "Nội dung", render: (_, row) => details(row) || "—" },
            { title: "Kênh", width: 125, render: (_, row) => <Tag>{channels[row.channel]}</Tag> },
            { title: "Người dùng", width: 110, render: (_, row) => row.actor || "—" },
          ]}
          expandable={{ expandedRowRender: row => <>
            {row.summary.ids && row.summary.ids.length > 1 && <div>{row.summary.code}</div>}
            <Typography.Text type="secondary" copyable={{ text: row.request_id }}>
              Mã yêu cầu {row.request_id}
            </Typography.Text>
          </> }}
        />
      </div>}
  </>;
}
