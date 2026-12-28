import { openAsManager } from "./signedIn";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { InventoryItemInput } from "../src/types";

async function waitForDialog(dialog: Locator) {
  // Clicking a select while Ant's modal is still moving can dismiss its dropdown.
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toHaveClass(/ant-zoom-/);
}

async function openCatalog(page: Page) {
  const units = ["kg", "túi"].map((name, i) => ({ id: i + 1, name, is_active: true }));
  const group = { id: 1, name: "Hải sản", is_active: true };
  const item = {
    id: 1, name: "Ốc hương", item_group_id: 1, item_group_name: group.name, is_active: true,
    is_stock_tracked: true, min_stock_quantity: 3, target_stock_quantity: 6,
    default_unit_id: 1, default_unit_name: "kg", smallest_unit_id: 1, smallest_unit_name: "kg",
    conversions: [{ unit_id: 1, unit_name: "kg", quantity_in_smallest_unit: 1, is_active: true }]
  };
  const saves: InventoryItemInput[] = [];
  await page.route("**/api/**", route => {
    const req = route.request();
    const reply = (json: unknown) => route.fulfill({ json });
    switch (new URL(req.url()).pathname) {
      case "/api/units": return reply(units);
      case "/api/item-groups": return reply([group]);
      case "/api/items": return reply([item]);
      case "/api/items/1": {
        const body: InventoryItemInput = req.postDataJSON();
        saves.push(body);
        Object.assign(item, body, { conversions: body.conversions.map(c => ({
          ...c, unit_name: units[c.unit_id - 1].name
        })) });
        return reply(item);
      }
      case "/api/purchase-receipts/page": return reply({ items: [], page: 1, total_count: 0 });
      case "/api/inventory/stock": return reply([{ item_id: 1, last_purchase_unit_id: 1,
        last_purchase_unit_price: 100000, last_purchase_price_per_smallest_unit: 100000 }]);
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  return { saves, menu: page.locator(".main-menu") };
}

async function editFactor(input: Locator, save: Locator, belowMin: string) {
  await input.fill("1.5");
  await input.blur();
  await expect(save).toBeEnabled();
  for (const value of ["-1", "0", "1,5kg", "1.2,3", "1e2", "9007199254740993", belowMin, ""]) {
    await input.fill(value);
    await input.blur();
    await expect(input).toHaveValue(value);
    await expect(save).toBeDisabled();
  }
  await input.pressSequentially("1,5");
  await input.blur();
  await expect(input).toHaveValue("1,5");
  await expect(save).toBeEnabled();
}

test("item editor keeps the original unit and saves a decimal factor without rescaling thresholds", async ({ page }) => {
  const { saves, menu } = await openCatalog(page);
  await menu.getByText(/^Hàng hóa/).click();
  await menu.getByText("Danh sách hàng hóa").click();
  const edit = page.getByRole("button", { name: "Sửa", exact: true });
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "Sửa hàng hóa" });
  await waitForDialog(dialog);
  await dialog.getByRole("button", { name: /Thêm quy đổi/ }).click();
  const input = dialog.locator(".conversion-factor input:enabled");
  const save = dialog.getByRole("button", { name: /Lưu$/ });
  await editFactor(input, save, "0.0000001");
  expect(saves).toHaveLength(0);
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves[0]).toMatchObject({ min_stock_quantity: 3, target_stock_quantity: 6, conversions: [
    { unit_id: 2, quantity_in_smallest_unit: 1.5 }, { unit_id: 1, quantity_in_smallest_unit: 1 }
  ] });
  await edit.click();
  await waitForDialog(dialog);
  await expect(input).toHaveValue("1.5");
  await input.fill("0.000001");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves[1].conversions[0].quantity_in_smallest_unit).toBe(0.000001);
});

test("quick conversion persists the factor and suggests the right unit price", async ({ page }) => {
  const { saves, menu } = await openCatalog(page);
  await menu.getByText("Nhập hàng", { exact: true }).click();
  await menu.getByText("Phiếu nhập", { exact: true }).click();
  await page.getByRole("button", { name: /Thêm phiếu nhập/ }).click();
  const receipt = page.getByRole("dialog", { name: "Thêm phiếu nhập hàng" });
  await waitForDialog(receipt);
  const line = receipt.locator(".purchase-line").first();
  await line.locator(".ant-select-selector").first().click();
  await page.locator(".ant-select-item-option:visible").getByText("Ốc hương").click();
  await line.getByTitle("Thêm nhanh quy đổi").click();
  const form = page.getByRole("dialog", { name: /Thêm quy đổi/ });
  await waitForDialog(form);
  await form.locator(".ant-select-selector").click();
  await page.locator(".ant-select-item-option:visible").getByText("túi").click();
  const save = form.getByRole("button", { name: "Lưu quy đổi" });
  await editFactor(form.getByLabel(/1 đơn vị nhập/), save, "0.0001");
  expect(saves).toHaveLength(0);
  await save.click();
  await expect(form).toBeHidden();
  expect(saves[0].conversions).toEqual([
    { unit_id: 1, quantity_in_smallest_unit: 1, is_active: true },
    { unit_id: 2, quantity_in_smallest_unit: 1.5, is_active: true }
  ]);
  await expect(line).toContainText("túi");
  await expect(line.getByRole("spinbutton").last()).toHaveValue("150.000");
});
