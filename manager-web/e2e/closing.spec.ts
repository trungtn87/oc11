import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

const reason = "Thanh toán bàn 7";

async function openClosing(page: Page, locked = false) {
  const writes: { counts: Record<string, number>; note: string }[] = [];
  const balance = locked ? 50000 : 300000;
  let day = "";
  let reopened = false;
  let paid = !locked;
  const accounts = [{
    id: 1, name: "Quán", type: "CASH", is_active: 1, opening: balance, income: 0, expense: 0,
    transfer: 0, adjustment: 0, closing: balance,
  }];
  accounts.push({ ...accounts[0], id: 2, name: "Ngân hàng", type: "BANK", opening: 0, closing: 0 });
  const totals = {
    opening: balance, income: 0, expense: 0, closing: balance, orders: 0, revenue: 0, collected: 0,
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
      writes.push(request.postDataJSON());
      if (locked) expect(writes[0]).toEqual({ day, token: "paid", counts: { 1: 50000 }, note: "" });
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
      ...writes[0], id: 8, recorded_at: day + "T23:30", snapshot, changed: false,
      reopened_at: null, reopen_reason: null,
    };
    const history = [...(writes.length ? [latest] : []), ...(locked ? [original] : [])];
    return route.fulfill({ json: {
      ...snapshot, token: writes.length ? "new" : paid ? "paid" : reopened ? "opened" : "old",
      is_closed: (locked && !reopened) || !!writes.length, open_orders: paid ? [] : [open], history,
    } });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Báo cáo", { exact: true }).click();
  await menu.getByText("Chốt ngày", { exact: true }).click();
  return { writes, payTable: () => { paid = true; } };
}

test("Manager reopens a locked day and must clear open tables before closing again", async ({ page }) => {
  const { payTable } = await openClosing(page, true);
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
  payTable();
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

async function openCounts(page: Page) {
  const { writes } = await openClosing(page);
  const panel = page.locator(".rp-closing");
  const save = panel.getByRole("button", { name: "Lưu chốt ngày" });
  const confirm = async () => {
    await save.click();
    await page.getByRole("dialog").getByRole("button", { name: "Lưu biên bản" }).click();
    await expect(page.locator(".rp-statusline")).toContainText("Đang chốt");
  };
  return {
    panel, writes, confirm, cash: panel.getByLabel("Thực tế Quán"), bank: panel.getByLabel("Thực tế Ngân hàng"),
    note: panel.getByLabel("Ghi chú chốt ngày"), save,
    csv: panel.getByRole("button", { name: "Xuất CSV" }), sum: panel.locator(".rp-sum td"),
  };
}

test("a corrected count determines the discrepancy, note, CSV and saved history", async ({ page }) => {
  const { panel, writes, confirm, cash, bank, note, save, csv, sum } = await openCounts(page);
  await cash.fill("300000");
  await expect(save).toBeEnabled();
  await cash.fill("250.000 đ");
  await cash.blur();
  await expect(cash).toHaveValue("250.000");
  await expect(panel.getByRole("row").filter({ hasText: "Quán" }).locator("td").last()).toHaveText("-50.000");
  await expect(save).toBeDisabled();
  await bank.fill("0");
  await expect(sum.nth(-2)).toHaveText("250.000");
  await expect(sum.last()).toHaveText("-50.000");
  await note.fill("Thiếu 50.000 đ");
  const pending = page.waitForEvent("download");
  await csv.click();
  const download = await pending;
  const text = await readFile(await download.path(), "utf8");
  expect(text).toContain('"250000","-50000","Thiếu 50.000 đ"');
  await confirm();
  await expect(cash).toHaveValue("250.000");
  await expect(bank).toHaveValue("0");
  expect(writes).toEqual([{ day: expect.any(String), token: "paid", note: "Thiếu 50.000 đ", counts: { 1: 250000, 2: 0 } }]);
  await page.getByRole("button", { name: "Lịch sử chốt (1)" }).click();
  const row = page.getByRole("dialog").getByRole("row").filter({ hasText: "Quán" });
  await expect(row.locator("td").nth(-2)).toHaveText("250.000");
  await expect(row.locator("td").last()).toHaveText("-50.000");
});

test("malformed cash or optional bank counts never reuse a prior amount or allow closing", async ({ page }) => {
  const { cash, bank, note, save, csv, sum, writes, confirm } = await openCounts(page);
  await note.fill("Đã đếm lại");
  await bank.fill("5000");
  await expect(save).toBeDisabled();
  await cash.fill("0");
  await expect(save).toBeEnabled();
  await expect(sum.last()).toHaveText("-295.000");
  for (const input of [cash, bank]) {
    for (const text of ["-5000", "12.34", "1e3", "250.000,00", "500k", " ", "9007199254740993"]) {
      await input.fill(text);
      await input.blur();
      await expect(input).toHaveValue(text);
      await expect(input).toHaveAttribute("aria-invalid", "true");
      await expect(input).toHaveAccessibleDescription(/số đồng nguyên/);
      await expect(sum.nth(-2)).toHaveText("—");
      await expect(sum.last()).toHaveText("—");
      await expect(save).toBeDisabled();
      await expect(csv).toBeDisabled();
    }
    await input.clear();
    if (input === cash) {
      await expect(save).toBeDisabled();
      await cash.fill("300 000 đ");
    }
  }
  expect(writes).toEqual([]);
  await expect(csv).toBeEnabled();
  await expect(sum.last()).toHaveText("—");
  await note.clear();
  await confirm();
  expect(writes[0].counts).toEqual({ 1: 300000 });
});
