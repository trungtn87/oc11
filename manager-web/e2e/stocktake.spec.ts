import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";
import type { StocktakeBatchInput } from "../src/types";

async function openStocktake(page: Page, bulk: boolean, count = 1, loseResponse = false) {
  const stocks = Array.from({ length: count }, (_, i) => ({
    item_id: i + 1, item_name: i === 0 ? "Ốc hương" : `Mặt hàng ${i + 1}`,
    stock_quantity: 2 + i, stock_revision: 10 + i, smallest_unit_name: "kg",
    last_purchase_unit_name: "bao", last_purchase_conversion_factor: 10,
    last_purchase_unit_price: 1000000, last_purchase_price_per_smallest_unit: 100000,
    is_stock_tracked: true
  }));
  const writes: StocktakeBatchInput[] = [];
  await page.route("**/api/**", (route) => {
    const request = route.request();
    switch (new URL(request.url()).pathname) {
      case "/api/inventory/stock": return route.fulfill({ json: stocks });
      case "/api/inventory/adjustments/batch": {
        const body: StocktakeBatchInput = request.postDataJSON();
        writes.push(body);
        if (loseResponse && writes.length === 1) return route.abort();
        const items = body.items.map(line => ({
          ...line, smallest_unit_name: "kg", quantity_delta: line.actual_quantity - line.expected_quantity
        }));
        return route.fulfill({ json: { adjustment_code: "KK001", items, already_synced: loseResponse } });
      }
      default: return route.fulfill({ json: [] });
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Hàng hóa & kho", { exact: true }).click();
  await menu.getByText("Tồn kho thực tế", { exact: true }).click();
  const row = page.locator(".stock-table tbody tr").filter({ hasText: "Ốc hương" });
  await expect(row).toContainText("0,2");
  if (bulk) await page.getByRole("button", { name: /Kiểm kho nhiều mặt hàng/ }).click();
  else await row.getByRole("button", { name: "Đối chiếu" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toHaveClass(/ant-zoom-/);
  const save = dialog.getByRole("button", { name: bulk ? "Lưu kiểm kho" : "Xác nhận" });
  const input = bulk ? dialog.getByPlaceholder("Chưa kiểm").first() : dialog.getByLabel("Tồn thực tế (kg)");
  return { dialog, save, writes, input };
}

test("single count uses the typed decimal in the smallest unit for both delta and save", async ({ page }) => {
  const { dialog, save, writes, input } = await openStocktake(page, false);
  await expect(input).toHaveValue("2");
  await input.fill("2.001");
  await expect(dialog).toContainText("+0,001 kg");
  await input.clear();
  await input.pressSequentially("1,5");
  await input.blur();
  await expect(dialog).toContainText("-0,5 kg");
  await save.click();
  await expect(dialog).not.toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0].items).toEqual([{ item_id: 1, expected_quantity: 2, expected_revision: 10, actual_quantity: 1.5 }]);
});

test("invalid single counts never reuse the prior value or imply out of stock", async ({ page }) => {
  const { dialog, save, writes, input } = await openStocktake(page, false);
  for (const text of ["-2", "1kg", "1,2.3", "1,", "1 5", "1e2", "9007199254740993", "1.00000000000000001", ""]) {
    await input.fill(text);
    await input.blur();
    await expect(input).toHaveValue(text);
    await expect(save).toBeDisabled();
    await expect(dialog.locator(".stock-adjustment-current")).toContainText("—");
  }
  expect(writes).toHaveLength(0);
  await expect(dialog).toContainText("Nhập số lượng không âm");
  await input.fill("0.0001");
  await expect(dialog).toContainText("-1,9999 kg");
  await dialog.getByRole("button", { name: "Hết hàng" }).click();
  await expect(input).toHaveValue("0");
  await expect(dialog).toContainText("-2 kg");
  await save.click();
  await expect(dialog).not.toBeVisible();
  expect(writes[0].items[0].actual_quantity).toBe(0);
});

test("bulk count distinguishes zero, decimals and cleared rows and retries exactly once", async ({ page }) => {
  const { dialog, save, writes, input } = await openStocktake(page, true, 4, true);
  const counts = dialog.getByPlaceholder("Chưa kiểm");
  await input.fill("1,5");
  await input.blur();
  await expect(input).toHaveValue("1,5");
  await expect(dialog).toContainText("-0,5 kg");
  await counts.nth(1).fill("0");
  await counts.nth(2).fill("5");
  await counts.nth(2).clear();
  await counts.nth(3).fill("2.25");
  await save.click();
  const retry = dialog.getByRole("button", { name: "Thử đồng bộ lại" });
  await expect(retry).toBeEnabled();
  await expect(input).toBeDisabled();
  await retry.click();
  await expect(dialog).not.toBeVisible();
  expect(writes).toHaveLength(2);
  expect(writes[0].client_sync_id).toBeTruthy();
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[0].items).toEqual([
    { item_id: 1, expected_quantity: 2, expected_revision: 10, actual_quantity: 1.5 },
    { item_id: 2, expected_quantity: 3, expected_revision: 11, actual_quantity: 0 },
    { item_id: 4, expected_quantity: 5, expected_revision: 13, actual_quantity: 2.25 }
  ]);
});

test("an invalid count blocks the whole batch even on another page", async ({ page }) => {
  const { dialog, save, writes, input } = await openStocktake(page, true, 31);
  await input.fill("1.25");
  await input.fill("1,25kg");
  await expect(save).toBeDisabled();
  await input.fill("-2");
  await input.blur();
  await expect(input).toHaveValue("-2");
  await dialog.locator(".ant-pagination-item-2").click();
  await expect(dialog).toContainText("Mặt hàng 31");
  await input.fill("1.5");
  await input.blur();
  await expect(save).toBeDisabled();
  await expect(dialog.getByRole("alert")).toContainText("Ốc hương");
  expect(writes).toHaveLength(0);
  await dialog.locator(".ant-pagination-item-1").click();
  await expect(input).toHaveValue("-2");
  await input.clear();
  await save.click();
  await expect(dialog).not.toBeVisible();
  expect(writes[0].items).toEqual([{ item_id: 31, expected_quantity: 32, expected_revision: 40, actual_quantity: 1.5 }]);
});
