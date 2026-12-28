import { openAsManager } from "./signedIn";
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
  await openAsManager(page, "/");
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
  await received.fill("-50000");
  await received.blur();
  await expect(received).toHaveValue("-50000");
  await expect(save).toBeDisabled();
  await received.fill("0");
  await expect(save).toBeDisabled();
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
  await openAsManager(page, "/");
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
  await openAsManager(page, "/");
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
  await openAsManager(page, "/");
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
  await openAsManager(page, "/");
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await expect(page.getByText("OC11 v2.5.14 · Commit a3b4c5d6", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Sao lưu dữ liệu" }).click();
  await expect(page.getByText("OC11 v2.5.14 · Commit a3b4c5d6", { exact: true })).toBeVisible();
  await expect(page.getByText("1798000000000")).toHaveCount(0);
});

test("payment does not turn invalid pasted amounts into a different receipt", async ({ page }) => {
  await openOrders(page);
  const amounts: number[] = [];
  await page.route("**/api/sales/orders/1/pay", (route) => {
    amounts.push(route.request().postDataJSON().actual_received_amount);
    return route.fulfill({ json: { ...fixture.order, status: "PAID", settlement_status: "PAID" } });
  });
  const dialog = page.getByRole("dialog", { name: "Thanh toán BH000001" });
  const pay = page.getByRole("button", { name: "Thanh toán", exact: true });
  const submit = dialog.getByRole("button", { name: "Xác nhận thanh toán" });
  await pay.click();
  const amount = dialog.getByRole("spinbutton", { name: "Tiền thực thu" });
  await expect(amount).toHaveValue("173.000");
  for (const invalid of ["-50000", "50.000,00", "50k", "1e5", "50.00", "9007199254740993", ""]) {
    await amount.fill(invalid);
    await amount.press("ArrowUp");
    await amount.press("Tab");
    await expect(amount).toHaveValue(invalid);
    await expect(submit).toBeDisabled();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(dialog.getByText("Chênh lệch làm tròn")).toHaveCount(0);
  }
  expect(amounts).toEqual([]);
  await dialog.getByRole("button", { name: "Hủy", exact: true }).click();
  await expect(dialog).toBeHidden();
  await pay.click();
  await expect(amount).toHaveValue("173.000");
  await amount.clear();
  await amount.pressSequentially("174000");
  await amount.blur();
  await expect(amount).toHaveValue("174.000");
  await expect(dialog.getByText("+1.000 đ")).toBeVisible();
  await submit.click();
  await expect(dialog).toBeHidden();
  expect(amounts).toEqual([174000]);
});

test("zero-price orders distinguish an empty amount from an explicit zero", async ({ page }) => {
  await openOrders(page, { ...fixture.order, version: 2, total_amount: 0 });
  await page.getByRole("button", { name: "Thanh toán", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Thanh toán BH000001" });
  const amount = dialog.getByRole("spinbutton");
  const confirm = dialog.getByRole("button", { name: "Xác nhận thanh toán" });
  await expect(amount).toHaveValue("0");
  await amount.clear();
  await expect(confirm).toBeDisabled();
  await amount.fill("0");
  const payment = page.waitForRequest("**/api/sales/orders/1/pay");
  await confirm.click();
  expect((await payment).postDataJSON().actual_received_amount).toBe(0);
});

test("editing a partially paid debt keeps a cleared installment empty across status changes", async ({ page }) => {
  await openOrders(page, {
    ...fixture.order, version: 7, status: "PAID", settlement_status: "DEBT",
    customer_id: 12, customer_name: "Khách hàng A", fund_account_id: 2,
    actual_received_amount: 100000, debt_remaining: 73000
  });
  const saves: unknown[] = [];
  page.on("request", request => {
    if (request.method() === "PUT") saves.push(request.postDataJSON());
  });
  await page.getByRole("button", { name: "Sửa", exact: true }).click();
  const changeStatus = async (label: string) => {
    await page.locator("label").filter({ hasText: "Trạng thái đơn" }).locator(".ant-select-selector").click();
    await page.locator(".ant-select-item-option").filter({ hasText: label }).click();
  };
  const save = page.getByRole("button", { name: "LƯU THAY ĐỔI" });
  await changeStatus("Đã thanh toán");
  const amount = page.getByRole("spinbutton", { name: "Thu thêm lần này" });
  await expect(amount).toHaveValue("73.000");
  await amount.fill("73001");
  await expect(save).toBeDisabled();
  await expect(page.getByText("Số tiền thu vượt quá số còn nợ.")).toBeVisible();
  await amount.clear();
  await changeStatus("Ghi nợ");
  await expect(save).toBeEnabled();
  await changeStatus("Đã thanh toán");
  await expect(amount).toHaveValue("");
  await expect(save).toBeDisabled();
  expect(saves).toEqual([]);
  await amount.fill("50 000");
  await expect(page.locator(".sales-rounding-row")).toContainText("23.000 đ");
  await save.click();
  await expect.poll(() => saves).toEqual([expect.objectContaining({
    settlement_target: "PAID", expected_version: 7, actual_received_amount: 50000
  })]);
});
