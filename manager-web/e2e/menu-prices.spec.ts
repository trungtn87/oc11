import { openAsManager } from "./signedIn";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { MenuItemInput } from "../src/types";

async function openMenu(page: Page) {
  const saves: MenuItemInput[] = [];
  const item = {
    id: 1, name: "Mực hấp", menu_group_id: 1, menu_group_name: "Món mực", sale_unit_id: 1,
    base_price: 150000, display_order: 1, is_active: true,
    ingredients: [{ id: 1, item_id: 1, unit_id: 1, quantity: 0.5 }],
    options: [{ id: 1, service_option_id: 1, extra_price: 1000, display_order: 1,
      is_active: true, components: [], current_cost: 11000 }]
  };
  await page.route("**/api/**", route => {
    const req = route.request();
    const reply = (json: unknown) => route.fulfill({ json });
    switch (new URL(req.url()).pathname) {
      case "/api/units": return reply([{ id: 1, name: "kg", is_active: true }]);
      case "/api/menu/groups": return reply([{ id: 1, name: "Món mực", is_active: true }]);
      case "/api/items": return reply([{ id: 1, name: "Mực", conversions: [
        { unit_id: 1, unit_name: "kg", quantity_in_smallest_unit: 1 }
      ] }]);
      case "/api/cost/ingredient-prices": return reply([{ item_id: 1, current_price_per_smallest_unit: 22000 }]);
      case "/api/cost/service-options": return reply(["Hấp", "Nướng"].map((name, i) => ({
        id: i + 1, name, is_active: true
      })));
      case "/api/settings/recipes": return reply({ allow_sale_without_recipe: true });
      case "/api/menu/items":
      case "/api/menu/items/1": {
        if (req.method() === "GET") return reply([item]);
        const body: MenuItemInput = req.postDataJSON();
        saves.push(body);
        if (req.method() === "PUT") {
          item.base_price = body.base_price;
          item.options[0].extra_price = body.options[0].extra_price;
        }
        return reply({ ...body, id: 1 });
      }
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Thực đơn", { exact: true }).click();
  await menu.getByText("Món thực đơn", { exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /món thực đơn/ });
  const open = async (name: RegExp) => {
    await page.getByRole("button", { name }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toHaveClass(/ant-zoom-/);
  };
  return {
    saves, open, dialog, base: dialog.getByLabel("Giá bán cơ bản"),
    options: dialog.locator(".menu-options-card"), save: dialog.getByRole("button", { name: "Lưu" })
  };
}

async function enter(input: Locator, text: string) {
  await input.fill(text);
  await input.blur();
}

test("editing a dish uses the full VND amount for the price, cost percentage and saved option", async ({ page }) => {
  const { saves, open, dialog, base, options, save } = await openMenu(page);
  await open(/^Sửa$/);
  const extra = options.getByRole("spinbutton", { name: "Phụ thu Hấp" });
  await base.clear();
  await base.pressSequentially("50.000");
  await base.blur();
  await enter(extra, "5.000");
  await expect(options.getByText("55.000 đ", { exact: true })).toBeInViewport();
  await expect(options.getByText("20%", { exact: true })).toBeVisible();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves[0]).toMatchObject({
    base_price: 50000, options: [{ service_option_id: 1, extra_price: 5000 }],
    ingredients: [{ item_id: 1, unit_id: 1, quantity: 0.5 }]
  });
  await open(/^Sửa$/);
  await expect(base).toHaveValue("50.000");
  await expect(extra).toHaveValue("5.000");
});

test("invalid edits block saving and clear price previews until corrected, including explicit zero", async ({ page }) => {
  const { saves, open, dialog, base, options, save } = await openMenu(page);
  await open(/^Sửa$/);
  const extra = options.getByRole("spinbutton");
  for (const input of [base, extra]) {
    for (const value of ["-5000", "5k", "5.00", "5.000,00", "9007199254740992", ""]) {
      await enter(input, value);
      await expect(input).toHaveValue(value);
      await expect(save).toBeDisabled();
      await expect(options.getByRole("cell", { name: "—", exact: true })).toHaveCount(2);
    }
    await enter(input, "0");
    await expect(save).toBeEnabled();
  }
  expect(saves).toHaveLength(0);
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves[0]).toMatchObject({ base_price: 0, options: [{ extra_price: 0 }] });
});

test("creating a dish validates each surcharge and the combined sale price", async ({ page }) => {
  const { saves, open, dialog, base, options, save } = await openMenu(page);
  await open(/Thêm món/);
  const select = async (control: Locator, name: string) => {
    await control.click();
    await page.locator(".ant-select-item-option:visible").filter({ hasText: name }).click();
    await expect(page.locator(".ant-select-dropdown:visible")).toHaveCount(0);
  };
  await dialog.getByLabel("Tên món").fill("Mực tươi");
  await select(dialog.getByLabel("Nhóm thực đơn"), "Món mực");
  await select(dialog.getByLabel("Đơn vị bán"), "kg");
  await enter(base, "50 000 đ");
  for (const name of ["Hấp", "Nướng"]) {
    await options.getByRole("button", { name: /Thêm kiểu chế biến/ }).click();
    await select(options.getByRole("combobox").last(), name);
  }
  const extra = options.getByRole("spinbutton", { name: "Phụ thu Nướng" });
  await enter(extra, "9007199254740991");
  await expect(save).toBeDisabled();
  await enter(extra, "5.000 ₫");
  await expect(options.getByText("50.000 đ", { exact: true })).toBeVisible();
  await expect(options.getByText("55.000 đ", { exact: true })).toBeVisible();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves).toHaveLength(1);
  expect(saves[0]).toMatchObject({ base_price: 50000, options: [
    { service_option_id: 1, extra_price: 0 }, { service_option_id: 2, extra_price: 5000 }
  ] });
});
