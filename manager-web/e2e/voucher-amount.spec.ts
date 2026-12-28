import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";

async function openBook(page: Page, book = "Sổ quỹ") {
  const writes: unknown[] = [];
  const voucher = {
    id: 8, reference_code: "PC-08", transaction_time: "2026-12-28T08:00",
    transaction_type: "NORMAL", direction: "OUT", account_type: "CASH", fund_account_id: 1,
    category_id: 3, description: "Gas", can_edit: true, amount: 45000, running_balance: 955000
  };
  await page.route("**/api/**", (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const reply = (json: unknown) => route.fulfill({ json });
    switch (url.pathname) {
      case "/api/fund-accounts":
        return reply([
          { id: 1, name: "Quỹ quán", type: "CASH", current_balance: 955000, is_active: true, is_default: true },
          { id: 2, name: "Tiền đi chợ", type: "CASH", current_balance: 0, is_active: true }
        ]);
      case "/api/fund-transaction-categories":
        return reply([{ id: 3, name: "Gas", direction: "OUT", is_active: true }]);
      case "/api/fund-transactions":
      case "/api/fund-transactions/8":
        if (req.method() !== "GET") {
          writes.push({ method: req.method(), ...req.postDataJSON() });
          return reply({ created_ids: [9], reference_codes: ["PT-09"] });
        }
        return reply({
          items: url.searchParams.get("account_type") === "BANK" ? [] : [voucher],
          total_in: 0, total_out: 45000, opening_balance: 1000000, closing_balance: 955000
        });
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Thu chi", { exact: true }).click();
  await menu.getByText(book, { exact: true }).click();
  await expect(page.locator("tbody").first()).toContainText("PC-08");
  const dialog = page.getByRole("dialog");
  const amount = dialog.getByRole("spinbutton");
  const save = dialog.getByRole("button", { name: /Lưu phiếu|Lưu thay đổi/ });
  const select = async (label: string, choice: string) => {
    await dialog.locator(".ant-form-item").filter({ hasText: label }).locator(".ant-select-selector").first().click();
    await page.locator(".ant-select-item-option:visible").filter({ hasText: choice }).first().click();
  };
  return { writes, dialog, amount, save, select };
}

for (const book of ["Sổ quỹ", "Sổ thu chi"]) {
  test(`clearing or pasting into a voucher edit never changes the amount silently in ${book}`, async ({ page }) => {
    const { writes, dialog, amount, save } = await openBook(page, book);
    await page.getByRole("button", { name: "Sửa", exact: true }).click();
    await expect(amount).toHaveValue("45.000");
    for (const text of ["", "50.000,00", "50k", "0", "-50000", "9007199254740993"]) {
      await amount.fill(text);
      await amount.press("Tab");
      await expect(amount).toHaveValue(text);
      await expect(save).toBeDisabled();
      await expect(dialog.locator(".ant-form-item-explain-error")).toBeVisible();
    }
    if (book === "Sổ thu chi") {
      await dialog.getByRole("button", { name: "Hủy" }).click();
      await expect(amount).toHaveValue("45.000");
      await expect(amount).not.toBeEditable();
      await dialog.getByRole("button", { name: "Sửa", exact: true }).click();
    }
    expect(writes).toEqual([]);
    await amount.fill("50 000 đ");
    await amount.blur();
    await expect(amount).toHaveValue("50.000");
    await save.click();
    await expect(dialog).toBeHidden();
    expect(writes).toEqual([expect.objectContaining({ method: "PUT", fund_account_id: 1, amount: 50000 })]);
  });
}

test("a transfer rejects a negative amount and keeps the chosen funds when corrected", async ({ page }) => {
  const { writes, dialog, amount, save, select } = await openBook(page);
  await page.getByRole("button", { name: /Phiếu chi/ }).first().click();
  await select("Loại giao dịch", "Chuyển quỹ");
  await select("Chuyển đến", "Tiền đi chợ");
  await amount.fill("-50000");
  await amount.press("Enter");
  await expect(amount).toHaveValue("-50000");
  await expect(save).toBeDisabled();
  await amount.clear();
  await amount.press("ArrowUp");
  await expect(save).toBeDisabled();
  expect(writes).toEqual([]);
  await amount.pressSequentially("50000");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([expect.objectContaining({
    method: "POST", transaction_type: "TRANSFER", amount: 50000, fund_account_id: 1, related_fund_account_id: 2
  })]);
});

test("opening balances require a positive integer amount before posting", async ({ page }) => {
  const { writes, dialog, amount, save, select } = await openBook(page);
  await page.getByRole("button", { name: /Phiếu thu/ }).first().click();
  await select("Quỹ / tài khoản", "Tiền đi chợ");
  await select("Loại giao dịch", "Số dư đầu kỳ");
  for (const text of ["50k", "0", "1.00", ""]) {
    await amount.fill(text);
    await amount.blur();
    await expect(save).toBeDisabled();
  }
  expect(writes).toEqual([]);
  await amount.fill("50.000 VND");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([expect.objectContaining({
    method: "POST", transaction_type: "OPENING_BALANCE", amount: 50000, fund_account_id: 2
  })]);
});
