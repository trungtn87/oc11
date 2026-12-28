import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";
import fixture from "./fixtures/payment-qr.json" with { type: "json" };

async function openDebtOrder(page: Page) {
  const payment = {
    id: 1, reference_code: "PT-01", transaction_time: "2026-12-09T09:00",
    fund_account_name: "Quỹ tiền mặt", amount: 100000,
  };
  let order = {
    ...fixture.order, version: 7, status: "PAID", settlement_status: "DEBT",
    total_amount: 300000, actual_received_amount: 100000, debt_remaining: 200000,
    payments: [payment],
  };
  const requests: unknown[] = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const reply = (json: unknown) => route.fulfill({ json });
    switch (new URL(request.url()).pathname) {
      case "/api/fund-accounts": return reply(fixture.accounts);
      case "/api/sales/orders": return reply([order]);
      case "/api/sales/orders/1": return reply(order);
      case "/api/sales/orders/1/pay": {
        const payload = request.postDataJSON();
        requests.push(payload);
        order = {
          ...order, version: 8, actual_received_amount: 150000, debt_remaining: 150000,
          payments: [payment, { ...payment, id: 2, reference_code: "PT-02", amount: 50000,
            fund_account_name: fixture.accounts.find(account => account.id === payload.fund_account_id)!.name }],
        };
        return reply(order);
      }
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Đơn bán hàng", { exact: true }).click();
  return requests;
}

test("Thu nợ defaults to the remainder and preserves receipt history", async ({ page }) => {
  const requests = await openDebtOrder(page);
  await page.getByRole("button", { name: "Thu nợ", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Thu nợ BH000001" });
  for (const value of ["300.000 đ", "100.000 đ", "200.000 đ"]) {
    await expect(dialog.getByText(value, { exact: true })).toBeVisible();
  }
  const amount = dialog.getByRole("spinbutton");
  await expect(amount).toHaveValue("200.000");
  await amount.fill("250000");
  await expect(dialog.getByText("Số tiền thu vượt quá số còn nợ.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Xác nhận thu nợ" })).toBeDisabled();
  expect(requests).toHaveLength(0);
  await amount.fill("50000");
  await expect(dialog.getByText("150.000 đ", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Xác nhận thu nợ" }).click();
  await expect(dialog).toBeHidden();
  expect(requests).toEqual([{
    expected_version: 7, expected_total_amount: 300000, payment_method: "BANK",
    fund_account_id: 2, actual_received_amount: 50000,
  }]);
  await page.getByRole("button", { name: "BH000001", exact: true }).click();
  const details = page.getByRole("dialog");
  await expect(details.getByText("Lịch sử thu tiền")).toBeVisible();
  await expect(details.getByRole("row").filter({ hasText: "PT-01" })).toContainText("100.000 đ");
  await expect(details.getByRole("row").filter({ hasText: "PT-02" })).toContainText("50.000 đ");
  await details.getByRole("button", { name: "Thu nợ" }).click();
  await expect(amount).toHaveValue("150.000");
});

async function openPaymentSettings(page: Page, initial: number | null = null) {
  const limits: (number | null)[] = [];
  await page.route("**/api/**", (route) => {
    const req = route.request();
    if (new URL(req.url()).pathname === "/api/settings/payments") {
      if (req.method() === "PUT") limits.push(req.postDataJSON().max_received_shortfall);
      return route.fulfill({ json: { max_received_shortfall: limits.length ? limits.at(-1) : initial } });
    }
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await page.getByRole("tab", { name: "Thanh toán", exact: true }).press("Enter");
  const input = page.getByLabel("Mức thu thiếu tối đa mỗi đơn");
  const save = page.getByRole("button", { name: "Lưu giới hạn" });
  await expect(input).toBeEnabled();
  return { input, save, limits };
}

test("Manager can require full payment or clear the limit", async ({ page }) => {
  const { input, save, limits } = await openPaymentSettings(page);
  await expect(input).toHaveValue("");
  for (const value of ["5000", "0", ""]) {
    await input.fill(value);
    await save.click({ timeout: 4000 });
    await expect(save).toBeDisabled();
  }
  expect(limits).toEqual([5000, 0, null]);
});

test("invalid shortfall text cannot relax the payment limit or save the previous draft", async ({ page }) => {
  const { input, save, limits } = await openPaymentSettings(page, 0);
  await expect(input).toHaveValue("0");
  await input.fill("5000");
  await expect(save).toBeEnabled();
  for (const text of ["1.000,00", "-5000", "1.23", "1e3", "5k", "đ", " ", "9007199254740993"]) {
    await input.fill(text);
    await input.blur();
    await expect(input).toHaveValue(text);
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(input).toHaveAccessibleDescription(/số đồng nguyên/);
    await expect(save).toBeDisabled();
    await input.press("Enter");
    await expect(save).toBeDisabled();
  }
  expect(limits).toEqual([]);
  await input.fill("1 000 đ");
  await input.blur();
  await expect(input).toHaveValue("1.000");
  await expect(input).toHaveAttribute("aria-invalid", "false");
  await save.click();
  await expect(save).toBeDisabled();
  expect(limits).toEqual([1000]);
});

test("equivalent VND amounts keep the saved limit and only clearing the input removes it", async ({ page }) => {
  const { input, save, limits } = await openPaymentSettings(page, 1000);
  await expect(input).toHaveValue("1.000");
  for (const text of ["1000", "1 000 đ", "1.000"]) {
    await input.fill(text);
    await input.blur();
    await expect(save).toBeDisabled();
  }
  await input.clear();
  await input.pressSequentially("2.500");
  await save.click();
  await expect(save).toBeDisabled();
  await input.fill(" ");
  await input.blur();
  await expect(save).toBeDisabled();
  await input.clear();
  await save.click();
  await expect(save).toBeDisabled();
  await expect(input).toHaveValue("");
  expect(limits).toEqual([2500, null]);
});

test("clearing the amount never settles debt, even after changing accounts or blurring", async ({ page }) => {
  const writes = await openDebtOrder(page);
  await page.getByRole("button", { name: "BH000001", exact: true }).click();
  const details = page.getByRole("dialog");
  await expect(details).toBeVisible();
  await expect(details).not.toHaveClass(/ant-zoom-/);
  await details.getByRole("button", { name: "Thu nợ" }).click();
  const dialog = page.getByRole("dialog", { name: "Thu nợ BH000001" });
  const amount = dialog.getByRole("spinbutton", { name: "Tiền thực thu" });
  const submit = dialog.getByRole("button", { name: "Xác nhận thu nợ" });
  await expect(amount).toHaveValue("200.000");
  await amount.clear();
  await amount.blur();
  await expect(submit).toBeDisabled();
  await expect(amount).toHaveValue("");
  await expect(dialog.getByRole("alert")).toContainText("Nhập số tiền");
  await expect(dialog.getByText("Còn nợ sau lần thu")).toHaveCount(0);
  await dialog.locator(".ant-select-selector").last().click();
  await page.locator(".ant-select-item-option").filter({ hasText: "ACB nhận tiền" }).click();
  await expect(amount).toHaveValue("");
  await expect(submit).toBeDisabled();
  await amount.fill("0");
  await expect(dialog.getByRole("alert")).toContainText("lớn hơn 0");
  await expect(submit).toBeDisabled();
  await amount.fill("50.000 đ");
  await amount.blur();
  await expect(amount).toHaveValue("50.000");
  await expect(dialog.getByText("150.000 đ", { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
  await submit.click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([expect.objectContaining({ actual_received_amount: 50000, fund_account_id: 3 })]);
});
