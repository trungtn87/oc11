import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";

test("Manager reopens a locked day and must clear open tables before closing again", async ({ page }) => {
  const reason = "Thanh toán bàn 7";
  let day = "";
  let reopened = false;
  let paid = false;
  let reclosed = false;
  const accounts = [{
    id: 1, name: "Quán", type: "CASH", is_active: 1, opening: 50000, income: 0, expense: 0,
    transfer: 0, adjustment: 0, closing: 50000,
  }];
  const totals = {
    opening: 50000, income: 0, expense: 0, closing: 50000, orders: 0, revenue: 0, collected: 0,
    debt: 0, difference: 0, cash_sales: 0, bank_sales: 0, old_debt: 0, net: 0, receipts: 0,
    goods: 0, shipping: 0, due: 0, buying: 0, freight: 0,
  };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/reports/closing/reopen") {
      expect(request.postDataJSON()).toEqual({ day, reconciliation_id: 7, reason });
      reopened = true;
      return route.fulfill({ status: 201, json: { id: 1 } });
    }
    if (url.pathname !== "/api/reports/closing") return route.fulfill({ json: [] });
    if (request.method() === "POST") {
      expect(request.postDataJSON()).toEqual({ day, token: "paid", counts: { 1: 50000 }, note: "" });
      reclosed = true;
      return route.fulfill({ status: 201, json: { id: 8 } });
    }
    day = url.searchParams.get("day")!;
    const open = { order_code: "BH007", table_name: "Bàn 7", area_name: "Sân", order_time: day + "T22:50" };
    const original = {
      id: 7, counts: { 1: 50000 }, note: "", recorded_at: day + "T23:00", changed: paid,
      snapshot: { day, accounts, totals: { ...totals, open_orders: 1 } },
      reopened_at: reopened ? day + "T23:10" : null, reopen_reason: reopened ? reason : null,
    };
    const snapshot = { day, accounts, totals: { ...totals, open_orders: paid ? 0 : 1 } };
    const latest = {
      ...original, id: 8, recorded_at: day + "T23:30", snapshot, changed: false,
      reopened_at: null, reopen_reason: null,
    };
    return route.fulfill({ json: {
      ...snapshot, token: reclosed ? "new" : paid ? "paid" : reopened ? "opened" : "old",
      is_closed: !reopened || reclosed, open_orders: paid ? [] : [open],
      history: reclosed ? [latest, original] : [original],
    } });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Báo cáo", { exact: true }).click();
  await menu.getByText("Chốt ngày", { exact: true }).click();
  const status = page.locator(".rp-statusline");
  await expect(status).toContainText("Đang chốt");
  await expect(page.getByText("Trong đó thu nợ bán hàng", { exact: true })).toBeVisible();
  await expect(page.getByText(/Bàn 7 · Sân · BH007 .*22:50/)).toBeVisible();
  const save = page.getByRole("button", { name: "Lưu lần chốt mới" });
  await expect(save).toBeDisabled();
  await page.getByRole("button", { name: "Mở lại ngày" }).click();
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: "Xác nhận mở lại" });
  const input = dialog.getByLabel("Lý do mở lại ngày");
  await input.fill("   ");
  await expect(confirm).toBeDisabled();
  await input.fill("  " + reason + "  ");
  await confirm.click();
  await expect(status).toContainText("Đã mở lại");
  await expect(save).toBeDisabled();
  paid = true;
  await page.getByRole("button", { name: "Tải lại" }).click();
  await expect(page.getByText(/BH007/)).toHaveCount(0);
  await page.getByLabel("Thực tế Quán").fill("50000");
  await save.click();
  await dialog.getByRole("button", { name: "Lưu biên bản" }).click();
  await expect(status).toContainText("Đang chốt");
  await page.getByRole("button", { name: "Lịch sử chốt (2)" }).click();
  await dialog.locator(".ant-select-selector").click();
  await page.locator(".ant-select-item-option").filter({ hasText: "#7" }).click();
  await expect(dialog).toContainText(reason);
  await expect(dialog).toContainText("23:10");
});
