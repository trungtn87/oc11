import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";

const units = [
  { unit_id: 10, unit_name: "kg", quantity_in_smallest_unit: 1000, is_active: true },
  { unit_id: 11, unit_name: "g", quantity_in_smallest_unit: 1, is_active: true }
];
const items = [
  { id: 1, name: "Sò huyết", is_active: true, is_stock_tracked: true },
  { id: 2, name: "Ngao trắng", is_active: true, is_stock_tracked: true },
  { id: 3, name: "Hàng không theo dõi", is_active: true, is_stock_tracked: false }
].map((item) => ({ ...item, smallest_unit_id: 11, default_unit_id: 10, conversions: units }));

async function mockPurchase(page: Page, stockFails = false) {
  let stockReads = 0;
  const receipts: Array<Record<string, unknown>> = [];
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    switch (url.pathname) {
      case "/api/fund-accounts":
        return route.fulfill({ json: [{
          id: 1, name: "Quỹ quán", type: "CASH", is_default: true,
          is_active: true, current_balance: 1_000_000
        }] });
      case "/api/suppliers":
        return route.fulfill({ json: [{ id: 1, name: "Hải sản An Bình" }] });
      case "/api/items":
        return route.fulfill({ json: items });
      case "/api/items/purchase-defaults":
        return route.fulfill({ json: [{
          item_id: 1, unit_prices: [{ unit_id: 10, suggested_unit_price: 97_000 }]
        }] });
      case "/api/inventory/stock":
        expect(url.searchParams.get("tracking")).toBe("TRACKED");
        stockReads += 1;
        return stockFails
          ? route.fulfill({ status: 503, json: { detail: "Kho tạm thời không khả dụng." } })
          : route.fulfill({ json: [
              { item_id: 1, stock_quantity: stockReads === 1 ? -2400 : 3200, smallest_unit_id: 11, is_stock_tracked: true },
              { item_id: 2, stock_quantity: 0, smallest_unit_id: 11, is_stock_tracked: true }
            ] });
      case "/api/purchase-receipts":
        expect(request.method()).toBe("POST");
        receipts.push(request.postDataJSON());
        return route.fulfill({ json: { id: 1, receipt_code: "PN00001" } });
      default:
        return route.fulfill({ json: [] });
    }
  });
  await openAsManager(page, "/?mode=pos");
  return { receipts };
}

async function openQuickPurchase(page: Page) {
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("button", { name: /Nhập hàng nhanh/ }).click();
  return page.getByRole("dialog", { name: "Nhập hàng nhanh" });
}

async function chooseItem(page: Page, name: string) {
  const item = page.getByRole("combobox", { name: "Hàng hóa dòng 1" });
  await item.fill(name);
  await expect(page.getByRole("option", { name, exact: true })).toHaveCount(1);
  await item.press("Enter");
}

async function clickVisibleOption(page: Page, name: string) {
  await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden)")
    .locator(".ant-select-item-option-content").getByText(name, { exact: true }).click();
}

test("quick purchase stock follows the selected unit and refreshes when reopened", async ({ page }) => {
  await mockPurchase(page);
  let dialog = await openQuickPurchase(page);
  await expect(dialog.getByText("Tồn kho", { exact: true })).toBeVisible();
  const stock = dialog.getByRole("status", { name: "Tồn kho dòng 1" });
  await expect(stock).toHaveText("—");

  await chooseItem(page, "Sò huyết");
  await expect(stock).toHaveText("-2,4 kg");
  await expect(stock).toHaveClass(/pos-quick-stock-negative/);
  await dialog.getByRole("combobox", { name: "Đơn vị dòng 1" }).press("ArrowDown");
  await clickVisibleOption(page, "g");
  await expect(stock).toHaveText(/^-2[.\s]?400 g$/);

  await chooseItem(page, "Ngao trắng");
  await expect(stock).toHaveText("0 kg");
  await chooseItem(page, "Hàng không theo dõi");
  await expect(stock).toHaveText("—");

  await dialog.getByRole("button", { name: "Đóng", exact: true }).click();
  dialog = await openQuickPurchase(page);
  await chooseItem(page, "Sò huyết");
  await expect(dialog.getByRole("status", { name: "Tồn kho dòng 1" })).toHaveText("3,2 kg");
});

test("a failed stock lookup leaves quick purchase usable", async ({ page }) => {
  const { receipts } = await mockPurchase(page, true);
  const dialog = await openQuickPurchase(page);
  await expect(dialog.getByText(/Không tải được tồn kho/)).toBeVisible();
  await dialog.getByRole("combobox").first().press("ArrowDown");
  await clickVisibleOption(page, "Hải sản An Bình");
  await chooseItem(page, "Sò huyết");
  await expect(dialog.getByRole("status", { name: "Tồn kho dòng 1" })).toHaveText("—");
  await dialog.getByRole("spinbutton", { name: "Số lượng dòng 1" }).fill("2");
  await dialog.getByRole("button", { name: "Lưu phiếu nhập" }).click();
  await expect.poll(() => receipts.length).toBe(1);
  expect(receipts[0]).toMatchObject({
    supplier_id: 1,
    items: [{ item_id: 1, unit_id: 10, quantity: 2, unit_price: 97_000 }]
  });
});

test("quick purchase retries the same payload after a lost response", async ({ page }) => {
  const { receipts } = await mockPurchase(page);
  await page.route("**/api/purchase-receipts", (route) => {
    receipts.push(route.request().postDataJSON());
    return route.abort();
  }, { times: 1 });
  const dialog = await openQuickPurchase(page);
  await dialog.getByRole("combobox").first().press("ArrowDown");
  await clickVisibleOption(page, "Hải sản An Bình");
  await chooseItem(page, "Sò huyết");
  await dialog.getByRole("spinbutton", { name: "Số lượng dòng 1" }).fill("2");
  const save = dialog.getByRole("button", { name: "Lưu phiếu nhập" });
  await page.clock.setFixedTime(new Date("2026-10-05T10:00:00Z"));
  await save.click();
  await expect(page.locator(".ant-message-error")).toBeVisible();
  await page.clock.setFixedTime(new Date("2026-10-05T10:01:00Z"));
  await save.click();
  await expect(dialog).toBeHidden();
  expect(receipts[0]).toMatchObject({ client_sync_id: expect.any(String), receipt_time: expect.any(String) });
  expect(receipts[1]).toEqual(receipts[0]);
});
