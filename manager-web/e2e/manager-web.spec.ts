import { expect, test, type Page } from "@playwright/test";
import fixture from "./fixtures/payment-qr.json" with { type: "json" };

async function openOrders(page: Page, order: Record<string, unknown> = { ...fixture.order, version: 7 }) {
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/sales/orders") return route.fulfill({ json: [order] });
    if (path === "/api/fund-accounts") return route.fulfill({ json: fixture.accounts });
    if (path.startsWith("/api/sales/orders/1")) return route.fulfill({ json: order });
    return route.fulfill({ json: [] });
  });
  await page.goto("/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Đơn bán hàng", { exact: true }).click();
}

test("paid edits reject zero receipts and preserve wall time and saved lines", async ({ page }) => {
  await openOrders(page, {
    ...fixture.order, version: 7, status: "PAID", settlement_status: "PAID",
    fund_account_id: 2, actual_received_amount: 173000,
    items: [{ ...fixture.order.items[0], note: "Ít cay" }]
  });
  const saves: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT") saves.push(request.postDataJSON());
  });
  await page.getByRole("button", { name: "Sửa", exact: true }).click();
  const save = page.getByRole("button", { name: "LƯU THAY ĐỔI" });
  await expect(save).toBeEnabled();
  await page.locator(".sales-cart-panel input[type=datetime-local]").fill("2026-12-09T08:35");
  const received = page.locator(".sales-actual-row input");
  await received.fill("0");
  await save.click();
  await expect(page.getByText("Tiền thực thu phải lớn hơn 0.")).toBeVisible();
  expect(saves).toHaveLength(0);
  await received.fill("173000");
  await save.click();
  await expect.poll(() => saves).toEqual([expect.objectContaining({
    order_time: "2026-12-09T08:35:00", items: [expect.objectContaining({ id: 1, note: "Ít cay" })]
  })]);
});

test("order payment sends its snapshot and shows the invalid field on 422", async ({ page }) => {
  await openOrders(page);
  await page.route("**/api/sales/orders/1/pay", (route) => route.fulfill({
    status: 422, json: { detail: [{ loc: ["body", "actual_received_amount"], msg: "Số tiền không hợp lệ" }] }
  }));
  await page.getByRole("button", { name: "Thanh toán", exact: true }).click();
  const payment = page.waitForRequest("**/api/sales/orders/1/pay");
  await page.getByRole("button", { name: "Xác nhận thanh toán" }).click();
  expect((await payment).postDataJSON()).toMatchObject({
    expected_version: 7, expected_total_amount: 173000, payment_method: "BANK", fund_account_id: 2
  });
  await expect(page.getByText("actual_received_amount: Số tiền không hợp lệ")).toBeVisible();
});

test("deleting from the orders table leaves order details closed", async ({ page }) => {
  await openOrders(page);
  await page.getByRole("button", { name: "Xóa", exact: true }).click();
  await page.getByRole("button", { name: "Xóa đơn" }).click();
  await expect(page.getByText("Đã xóa đơn và hoàn kho.")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("backup settings identify preserved files and refresh after a folder change", async ({ page }) => {
  const name = "oc11_preserved_20261225-123456_latest.db";
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith("/api/backup/")) return route.fulfill({ json: [] });
    return route.fulfill({ json: {
      folder: "OC11",
      preserved_files: path.endsWith("/status")
        ? [{ name, modified_at: "2026-12-25T12:34:56", size_bytes: 512 }]
        : []
    } });
  });
  await page.goto("/");
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await page.getByRole("tab", { name: "Sao lưu dữ liệu" }).click();
  const warning = page.getByText("OC11 đã giữ lại 1 bản sao lưu cũ");
  await expect(warning).toBeVisible();
  await page.getByText("Xem các tệp đã giữ lại").click();
  await expect(page.getByText(name, { exact: false })).toContainText("512 byte");
  await page.getByRole("button", { name: "Dùng thư mục local" }).click();
  await expect(warning).toHaveCount(0);
});

test("cancelled folder selection stays silent and backup failures show an error", async ({ page }) => {
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith("/api/backup/")) return route.fulfill({ json: [] });
    return route.fulfill({ json: {
      folder: path.endsWith("/select-folder") ? "Local" : "OC11", reason: null,
      last_error: path.endsWith("/run") ? "Ổ đĩa đã đầy" : null
    } });
  });
  await page.goto("/");
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await page.getByRole("tab", { name: "Sao lưu dữ liệu" }).click();
  await page.getByRole("button", { name: "Chọn thư mục Google Drive" }).click();
  await expect(page.locator(".backup-path")).toHaveText("Local");
  await expect(page.locator(".ant-message-success")).toHaveCount(0);
  await page.getByRole("button", { name: "Sao lưu ngay" }).click();
  await expect(page.locator(".ant-message-error")).toHaveText("Ổ đĩa đã đầy");
  await expect(page.locator(".ant-message-success")).toHaveCount(0);
});

test("manager warns on stale backups across pages and clears the warning on recovery", async ({ page }) => {
  let health = { last_success_at: new Date(Date.now() - 25 * 3600_000).toISOString(), has_error: false };
  await page.route("**/api/**", (route) => route.fulfill({
    json: route.request().url().endsWith("/backup-health") ? health : []
  }));
  await page.goto("/");
  const stale = page.getByText("Đã hơn 24 giờ kể từ lần sao lưu thành công.", { exact: false });
  await expect(stale).toBeVisible();
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await expect(page.getByRole("tab", { name: "Sao lưu dữ liệu" })).toBeVisible();
  await expect(stale).toBeVisible();
  health = { last_success_at: new Date().toISOString(), has_error: true };
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const error = page.getByText("Sao lưu đang gặp lỗi.", { exact: false });
  await expect(error).toBeVisible();
  await expect(stale).toHaveCount(0);
  health.has_error = false;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(error).toHaveCount(0);
});

test("settings show the running release and commit, never the EXE timestamp", async ({ page }) => {
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/runtime") {
      return route.fulfill({ json: { version: "2.5.14", commit: "a3b4c5d6", build_version: "1798000000000" } });
    }
    return route.fulfill({ json: [] });
  });
  await page.goto("/");
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await expect(page.getByText("OC11 v2.5.14 · Commit a3b4c5d6", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Sao lưu dữ liệu" }).click();
  await expect(page.getByText("OC11 v2.5.14 · Commit a3b4c5d6", { exact: true })).toBeVisible();
  await expect(page.getByText("1798000000000")).toHaveCount(0);
});
