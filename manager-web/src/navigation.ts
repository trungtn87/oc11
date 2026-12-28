export const pageTitles = {
  dashboard: "Tổng quan",
  "item-groups": "Nhóm hàng hóa",
  "sales-pos": "Bán hàng",
  "sales-orders": "Đơn bán hàng",
  "sales-einvoice": "Hóa đơn điện tử",
  "sales-surcharges": "Phụ thu",
  "item-list": "Danh sách hàng hóa",
  "units": "Đơn vị tính",
  "menu-items": "Món thực đơn",
  "menu-kitchen-print": "Cấu hình in bếp",
  "menu-groups": "Nhóm thực đơn",
  "menu-cost": "Kiểu chế biến & Cost",
  "purchase-orders": "Phiếu nhập",
  "suppliers": "Nhà cung cấp",
  stock: "Tồn kho thực tế",
  reorder: "Cần đặt hàng",
  "stock-sales": "Kho tiêu thụ",
  "fund-accounts": "Quỹ tiền mặt & tài khoản ngân hàng",
  "money-ledgers": "Sổ tiền mặt - Sổ tiền gửi",
  "fund-vouchers": "Sổ thu chi",
  "cash-categories": "Loại thu/chi",
  "report-closing": "Chốt ngày",
  "report-revenue": "Báo cáo doanh thu",
  "report-kitchen": "Giảm/hủy món sau gửi bếp",
  "report-stock": "Báo cáo tồn kho",
  "report-purchases": "Báo cáo nhập hàng",
  "report-cash": "Báo cáo thu chi",
  "report-profit": "Báo cáo lợi nhuận",
  "report-tax-ledger": "Sổ kế toán (S1a-HKD)",
  "employee-list": "Danh sách nhân viên",
  "employee-attendance": "Chấm công",
  "employee-payroll": "Bảng lương",
  "audit-log": "Nhật ký thao tác",
  settings: "Cài đặt"
};

export type PageKey = keyof typeof pageTitles;

export function isPageKey(key: string): key is PageKey {
  return Object.hasOwn(pageTitles, key);
}
