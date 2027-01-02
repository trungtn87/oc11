import { expect, test } from "@playwright/test";
import { openAsManager } from "./signedIn";

test("A MISA invoice is noted from the picker, shown in the list and can be undone", async ({ page }) => {
  const sent: unknown[] = [];
  let row: Record<string, unknown> | null = null;
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/einvoice/availability") return route.fulfill({ json: { enabled: false } });
    if (path === "/api/einvoice/records") {
      return route.fulfill({ json: { rows: row ? [row] : [], total: row ? 1 : 0, providers: [] } });
    }
    if (path === "/api/einvoice/orders") {
      return route.fulfill({ json: [
        { sales_order_id: 61, order_code: "BH000061", total_amount: 250000, invoice_status: "NOT_REQUESTED", customer_name: null },
        { sales_order_id: 62, order_code: "BH000062", total_amount: 90000, invoice_status: "ISSUED", customer_name: null },
      ] });
    }
    if (path === "/api/einvoice/orders/61/external") {
      sent.push(req.postDataJSON());
      row = {
        id: 31, sales_order_id: 61, order_code: "BH000061", status: "ISSUED", provider: "MISA", environment: "PRODUCTION",
        created_at: "2027-01-01 01:00:00", sale_status: "PAID", settlement_status: "PAID", needs_review: 0,
        buyer: "Bán cho người tiêu dùng", tax_code: "", total_amount: 250000,
        invoice_series: "2C27MAB", invoice_number: "125", lookup_code: null, issued_at: "2027-01-01",
      };
      return route.fulfill({ json: { id: 31, status: "ISSUED", invoice_series: "2C27MAB", invoice_number: "125" } });
    }
    if (path === "/api/einvoice/orders/61/preview") {
      return route.fulfill({ json: {
        sales_order_id: 61, order_code: "BH000061", total_amount: 250000, warnings: [], customer: {},
        payment_method: "CASH", actual_received_amount: 250000, current_sale_status: "PAID",
        current_settlement_status: "PAID", items: [], order_surcharges: [], invoice: row,
      } });
    }
    if (path === "/api/einvoice/records/31/external" && req.method() === "DELETE") {
      row = { ...row, status: "DRAFT", provider: "", environment: null, invoice_series: null, invoice_number: null, issued_at: null };
      return route.fulfill({ json: { id: 31, status: "DRAFT" } });
    }
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();
  await page.getByRole("button", { name: "Nhập hóa đơn MISA" }).click();
  const form = page.getByRole("dialog", { name: "Nhập hóa đơn MISA" });
  await form.getByLabel("Đơn bán").click();
  await expect(page.getByTitle(/BH000062/)).toHaveCount(0);
  await page.getByTitle(/BH000061/).click();
  await form.getByLabel("Ký hiệu").fill("abc");
  await form.getByLabel("Số hóa đơn").fill("125");
  await form.getByLabel("Ngày hóa đơn").fill("2027-01-01");
  await form.getByRole("button", { name: "Lưu hóa đơn" }).click();
  await expect(form.getByText(/Nhập ký hiệu như trên hóa đơn/)).toBeVisible();
  expect(sent).toEqual([]);
  await form.getByLabel("Ký hiệu").fill("2c27mab");
  await form.getByRole("button", { name: "Lưu hóa đơn" }).click();
  await expect(page.getByText("2C27MAB-125", { exact: true })).toBeVisible();
  expect(sent).toEqual([{ invoice_series: "2C27MAB", invoice_number: "125", invoice_date: "2027-01-01" }]);

  await page.getByRole("button", { name: "Xử lý", exact: true }).click();
  const detail = page.locator(".einv-detail-modal");
  await detail.getByRole("button", { name: "Bỏ ghi nhận MISA" }).click();
  await page.getByRole("button", { name: "Bỏ ghi nhận", exact: true }).click();
  await expect(detail.getByRole("button", { name: "Đã xuất bên MISA" })).toBeVisible();
});
