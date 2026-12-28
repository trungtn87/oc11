import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";
import fixture from "./fixtures/payment-qr.json" with { type: "json" };

test("Manager configures reduction tickets and reviews the same change on the order and report", async ({ page }) => {
  let enabled = true;
  const order = { ...fixture.order, version: 3 };
  const event = {
    id: 5, order_code: order.order_code, action: "UPDATE", after_kitchen: true,
    created_at: "2026-10-08T19:45:00", changes: [{ name: "Ốc hương", option: "Hấp", before: 5, after: 1 }],
  };
  const dates: string[][] = [];
  await page.route("**/api/**", (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const reply = (json: unknown) => route.fulfill({ json });
    switch (url.pathname) {
      case "/api/settings/business-day":
        return reply({
          business_day: "2026-10-08", calendar_day: "2026-10-09",
          business_day_cutoff: "04:00", now: "2026-10-09T01:00:00+07:00",
        });
      case "/api/pos/settings":
        if (req.method() === "PUT") {
          expect(req.postDataJSON()).toEqual({ print_reduce_ticket: false });
          enabled = false;
        }
        return reply({ print_reduce_ticket: enabled });
      case "/api/sales/orders": return reply([order]);
      case "/api/reports/orders/1/revisions":
        return reply([event, { ...event, id: 4, after_kitchen: null, changes: [] }]);
      case "/api/reports/kitchen-reductions":
        dates.push([url.searchParams.get("start")!, url.searchParams.get("end")!]);
        return reply([event]);
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  const open = (name: string) => menu.getByText(name, { exact: true }).click();
  await open("Thực đơn");
  await open("Cấu hình in bếp");
  const setting = page.getByRole("switch", { name: "Tự động in phiếu giảm món sau khi gửi bếp" });
  await expect(setting).toBeChecked();
  await setting.click();
  await expect(setting).not.toBeChecked();
  expect(enabled).toBe(false);

  await open("Bán hàng");
  await open("Đơn bán hàng");
  await page.getByRole("button", { name: order.order_code, exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Lịch sử sửa đơn");
  await expect(dialog).toContainText("5 → 1");
  await expect(dialog).toContainText("Bản ghi cũ chưa lưu chi tiết món");
  await dialog.getByRole("button", { name: "Đóng", exact: true }).click();
  await open("Báo cáo");
  await open("Giảm/hủy món");
  await expect(page.getByRole("heading", { name: "Giảm/hủy món sau gửi bếp" })).toBeVisible();
  const row = page.getByRole("row").filter({ hasText: order.order_code });
  await expect(row).toContainText("Ốc hương · Hấp");
  await expect(row).toContainText("5 → 1");
  await expect(row).toContainText("19:45");
  expect(dates.at(-1)).toEqual(["2026-10-02", "2026-10-08"]);
});
