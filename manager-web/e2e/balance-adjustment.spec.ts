import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";
import type { FundTransactionCreateInput } from "../src/types";

async function openCount(page: Page, direction: "thu" | "chi") {
  const attempts: FundTransactionCreateInput[] = [];
  let balance = 1000000;
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const reply = (json: unknown) => route.fulfill({ json });
    switch (new URL(request.url()).pathname) {
      case "/api/fund-accounts":
        return reply([
          { id: 1, name: "Quỹ quán", type: "CASH", current_balance: balance, is_active: true, is_default: true },
          { id: 2, name: "Tiền đi chợ", type: "CASH", current_balance: 500000, is_active: true },
          { id: 3, name: "BIDV", type: "BANK", current_balance: 0, is_active: true }
        ]);
      case "/api/fund-transactions":
        if (request.method() === "POST") {
          const posted = request.postDataJSON();
          attempts.push(posted);
          if (posted.fund_account_id === 1 && attempts.length === 1) {
            balance = 1300000;
            return route.fulfill({ status: 409, json: { detail: {
              code: "FUND_BALANCE_CHANGED", current_balance: balance,
              message: "Số dư đã thay đổi. Chưa ghi phiếu cân đối. Hãy kiểm đếm và nhập lại số tiền thực tế."
            } } });
          }
          return reply({ created_ids: [4], reference_codes: ["PK-04"] });
        }
        return reply({ items: [], total_in: balance - 1000000, total_out: 0, opening_balance: 1000000, closing_balance: balance });
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Thu chi", { exact: true }).click();
  await menu.getByText("Sổ quỹ", { exact: true }).click();
  await expect(page.locator(".money-ledger-table tbody").first()).toContainText("1.000.000");
  await page.getByRole("button", { name: new RegExp("Phiếu " + direction) }).first().click();
  const dialog = page.getByRole("dialog");
  const field = (label: string) => dialog.locator(".ant-form-item").filter({ hasText: label });
  const select = async (label: string, choice: string) => {
    await field(label).locator(".ant-select-selector").click();
    await page.locator(".ant-select-item-option:visible").filter({ hasText: choice }).first().click();
  };
  await select("Loại giao dịch", "Cân đối kiểm kê");
  return {
    attempts, dialog, select, count: dialog.getByRole("spinbutton"),
    system: field("Số dư hệ thống").locator("input"), diff: field("Chênh lệch").locator("input"),
    save: dialog.getByRole("button", { name: "Lưu phiếu" })
  };
}

test("a new payment requires a fresh count and explicit confirmation", async ({ page }) => {
  const { attempts, dialog, count, system, diff, save } = await openCount(page, "chi");
  await count.fill("900000");
  await expect(diff).toHaveValue("-100.000 đ");
  await save.click();
  await expect(dialog.getByText(/Số dư đã thay đổi/)).toBeInViewport();
  await expect(system).toHaveValue("1.300.000 đ");
  await expect(count).toHaveValue("");
  await expect(diff).toHaveValue("");
  await expect(save).toBeDisabled();
  await expect(page.locator(".money-ledger-table tfoot").first()).toContainText("1.300.000");
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({ expected_balance: 1000000, actual_balance: 900000, direction: "OUT" });
  await count.fill("1200000");
  await expect(diff).toHaveValue("-100.000 đ");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(attempts[1]).toEqual({ ...attempts[0], expected_balance: 1300000, actual_balance: 1200000 });
});

test("switching funds clears the count and only an explicit zero empties a fund", async ({ page }) => {
  const { attempts, dialog, select, count, system, diff, save } = await openCount(page, "chi");
  await count.fill("900000");
  await select("Quỹ / tài khoản", "Tiền đi chợ");
  await expect(system).toHaveValue("500.000 đ");
  await expect(count).toHaveValue("");
  await expect(save).toBeDisabled();
  await count.fill("123");
  await count.clear();
  await count.blur();
  await expect(save).toBeDisabled();
  await count.fill("0");
  await expect(diff).toHaveValue("-500.000 đ");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(attempts[0]).toMatchObject({ fund_account_id: 2, expected_balance: 500000, actual_balance: 0 });
});

test("a bank count uses the selected account's zero balance and drops the cash count", async ({ page }) => {
  const { attempts, dialog, select, count, system, diff, save } = await openCount(page, "thu");
  await count.fill("1100000");
  await select("Loại tiền", "Tiền gửi");
  await expect(system).toHaveValue("0 đ");
  await expect(count).toHaveValue("");
  await count.fill("100000");
  await expect(diff).toHaveValue("+100.000 đ");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(attempts[0]).toMatchObject({
    fund_account_id: 3, account_type: "BANK", direction: "IN", expected_balance: 0, actual_balance: 100000
  });
});

test("an invalid count cannot create a difference or replace a previous count", async ({ page }) => {
  const { attempts, dialog, count, diff, save, select } = await openCount(page, "chi");
  await count.fill("900000");
  await expect(diff).toHaveValue("-100.000 đ");
  for (const text of ["-900000", "900.000,00", "0,00", "9e5", "900k"]) {
    await count.fill(text);
    await count.blur();
    await expect(diff).toHaveValue("");
    await expect(count).toHaveValue(text);
    await expect(save).toBeDisabled();
    await expect(dialog.getByText(/Nhập số đồng nguyên/)).toBeVisible();
  }
  expect(attempts).toHaveLength(0);
  await select("Quỹ / tài khoản", "Tiền đi chợ");
  await expect(count).toHaveValue("");
  await expect(save).toBeDisabled();
  await count.fill("450.000 ₫");
  await expect(diff).toHaveValue("-50.000 đ");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(attempts).toEqual([expect.objectContaining({
    fund_account_id: 2, actual_balance: 450000, expected_balance: 500000
  })]);
});
