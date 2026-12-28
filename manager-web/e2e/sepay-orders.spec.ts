import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";

test("paid OC11 sale needs separate approvals for creating and issuing a sandbox invoice", async ({ page }) => {
  const base = "/api/einvoice/sepay-test";
  const posted: string[] = [];
  const template = { template: "2", series: "C26TSE", kind: "STANDARD" };
  const sale = { id: 17, order_code: "BH000017", version: 9, paid_at: "2026-12-26T19:00:00", total_amount: 310000 };
  const run = {
    id: 4, sales_order_id: sale.id, order_code: sale.order_code, received: 305000, reference_code: "ref-test",
    payload: {
      template_code: "2", invoice_series: "C26TSE", issued_date: "2026-12-26 19:30:00", payment_method: "CK",
      items: [{ item_name: "Mực hấp", unit: "kg", quantity: 2, unit_price: 150000 },
        { item_name: "Phụ thu món · Sốt", unit: "Lần", quantity: 1, unit_price: 3000 },
        { item_name: "Phụ thu đơn · Dịch vụ", unit: "Lần", quantity: 1, unit_price: 7000 }],
      total_amount: sale.total_amount,
    },
  };
  const phases = ["READY", "CREATING", "DRAFT", "ISSUING", "ISSUED"];
  await page.route("**/api/**", route => {
    const req = route.request();
    const uri = new URL(req.url());
    if (uri.pathname === "/api/einvoice/records") return route.fulfill({ json: { rows: [], providers: [], total: 0 } });
    if (!uri.pathname.startsWith(base)) {
      expect(req.method()).toBe("GET");
      return route.fulfill({ json: [] });
    }
    const path = uri.pathname.slice(base.length);
    if (path === "/login") return route.fulfill({ json: { key: "session", mode: "SANDBOX", accounts: { a: "matbao" } } });
    if (path === "/accounts/a") {
      expect(uri.searchParams.get("orders")).toBe("true");
      return route.fulfill({ json: { templates: [template], history: [], orders: [sale] } });
    }
    if (path === "/logout") return route.fulfill({ json: { closed: true } });
    if (path === "/order-runs") expect(req.postDataJSON()).toEqual({ ...template, account: "a", order_id: 17, order_version: 9 });
    if (path.includes("/submit/")) expect(req.postDataJSON()).toEqual({
      confirm_order_id: sale.id, reference_code: run.reference_code, version: posted.length,
    });
    posted.push(path);
    return route.fulfill({ json: { ...run, phase: phases[posted.length - 1], version: posted.length } });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();
  await click("Thử SePay từ đơn bán");
  await expect(page.getByText("Mô phỏng trên máy")).toHaveCount(0);
  await page.getByLabel("Client ID của eInvoice sandbox").fill("sample");
  await page.getByLabel("Client Secret của eInvoice sandbox").fill("sample");
  await click("Kết nối sandbox");
  await page.getByRole("combobox", { name: "Đơn đã thu tiền" }).fill("BH000017");
  await page.locator(".ant-select-item-option").filter({ hasText: "BH000017" }).click();
  await page.getByRole("combobox", { name: "Mẫu hóa đơn thử" }).press("ArrowDown");
  await page.getByText(/2 · Bán hàng · C26TSE/).last().click();
  await click("Xem trước đơn bán");
  await expect(page.getByText("300.000 đ", { exact: true })).toBeVisible();
  await expect(page.getByText(/Thực thu 305.000 đ/)).toBeVisible();
  await expect(page.getByText(/Khách lẻ mẫu OC11 · Chuyển khoản/)).toBeVisible();
  await click("Tạo nháp thử");
  await click("Quay lại");
  expect(posted).toEqual(["/order-runs"]);
  await click("Tạo nháp thử");
  await click("Gửi tạo nháp");
  await click("Tra trạng thái");
  await click("Phát hành thử");
  await click("Xác nhận phát hành thử");
  await click("Tra trạng thái");
  await expect(page.getByRole("button", { name: "Tải XML" })).toBeVisible();
  expect(posted).toEqual(["/order-runs", "/runs/4/submit/create", "/runs/4/refresh", "/runs/4/submit/issue", "/runs/4/refresh"]);
});
