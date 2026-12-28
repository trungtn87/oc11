import { openAsManager } from "./signedIn";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { MenuItemInput, ServiceOptionCostInput } from "../src/types";

async function ready(dialog: Locator) {
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toHaveClass(/ant-zoom-/);
}

async function openEditor(page: Page, section: "Món thực đơn" | "Chế biến & giá vốn", create = false) {
  const saves: (MenuItemInput | ServiceOptionCostInput)[] = [];
  const ingredient = { id: 1, item_id: 1, unit_id: 1, quantity: 0.5 };
  const option = {
    id: 1, name: "Hấp", is_active: true, display_order: 0,
    recipe: { id: 2, output_quantity: 1, output_unit_id: 1, output_unit_name: "kg", is_active: true,
      items: [ingredient], waste_percent: 0, alert_threshold_percent: 5, cost_complete: true, current_unit_cost: 50000 }
  };
  const dish = {
    id: 1, name: "Mực hấp", menu_group_id: 1, menu_group_name: "Món mực", sale_unit_id: 1,
    base_price: 100000, display_order: 1, is_active: true, ingredients: [ingredient],
    options: [{ id: 1, service_option_id: 1, extra_price: 0, display_order: 1, is_active: true,
      current_cost: 55000, components: [{ id: 1, component_type: "RECIPE", recipe_id: 2, quantity: 0.1 }] }]
  };
  await page.route("**/api/**", route => {
    const request = route.request();
    const reply = (json: unknown) => route.fulfill({ json });
    switch (new URL(request.url()).pathname) {
      case "/api/units": return reply([{ id: 1, name: "kg", is_active: true }]);
      case "/api/menu/groups": return reply([{ id: 1, name: "Món mực", is_active: true }]);
      case "/api/items": return reply([{ id: 1, name: "Mực", smallest_unit_name: "kg", is_active: true,
        conversions: [{ unit_id: 1, unit_name: "kg", quantity_in_smallest_unit: 1, is_active: true }] }]);
      case "/api/cost/ingredient-prices": return reply([{ item_id: 1, current_price_per_smallest_unit: 100000 }]);
      case "/api/menu/items": return reply([dish]);
      case "/api/cost/service-options":
      case "/api/cost/service-options/1":
      case "/api/menu/items/1": {
        if (request.method() === "GET") return reply([option]);
        const body = request.postDataJSON();
        saves.push(body);
        return reply({ ...body, id: 1 });
      }
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Thực đơn", { exact: true }).click();
  await menu.getByText(section, { exact: true }).click();
  await page.getByRole("button", { name: create ? /Thêm kiểu chế biến/ : /^Sửa$/ }).click();
  const dialog = page.getByRole("dialog", { name: create ? /Thêm kiểu chế biến/ : /^Sửa/ });
  await ready(dialog);
  return { dialog, saves, save: dialog.getByRole("button", { name: "Lưu" }) };
}

async function enter(field: Locator, text: string) {
  await field.fill(text);
  await field.blur();
}

function quantity(dialog: Locator) {
  return dialog.getByRole("textbox", { name: /^Số lượng/ });
}

test("base ingredients and extra recipe portions use decimal quantities for cost and stock", async ({ page }) => {
  const { dialog, saves, save } = await openEditor(page, "Món thực đơn");
  await dialog.getByRole("button", { name: /Nguyên liệu/ }).click();
  const base = page.getByRole("dialog", { name: "Nguyên liệu trừ kho" });
  await ready(base);
  await enter(quantity(base), "0,15");
  await expect(base.locator(".menu-component-total")).toContainText("15.000 đ");
  await base.getByRole("button", { name: "Xong" }).click();
  await expect(base).toBeHidden();
  await dialog.getByRole("button", { name: "1 thành phần" }).click();
  const extra = page.getByRole("dialog", { name: /Định lượng/ });
  await ready(extra);
  await enter(quantity(extra), "-0,25");
  await expect(extra.getByRole("button", { name: "Xong" })).toBeDisabled();
  await enter(quantity(extra), "0,25");
  await expect(extra.locator(".menu-component-total")).toContainText("27.500 đ");
  await extra.getByRole("button", { name: "Xong" }).click();
  await expect(extra).toBeHidden();
  await expect(dialog.getByText("27,5%", { exact: true })).toBeVisible();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves).toHaveLength(1);
  expect(saves[0]).toMatchObject({ ingredients: [{ quantity: 0.15 }], options: [
    { components: [{ component_type: "RECIPE", recipe_id: 2, quantity: 0.25 }] }
  ] });
});

test("closing a nested ingredient editor cannot commit an invalid quantity or fall back to an old value", async ({ page }) => {
  const { dialog, saves, save } = await openEditor(page, "Món thực đơn");
  const edit = dialog.getByRole("button", { name: /Nguyên liệu/ });
  await edit.click();
  const inner = page.getByRole("dialog", { name: "Nguyên liệu trừ kho" });
  await ready(inner);
  const input = quantity(inner);
  for (const text of ["0", "0.0000001", "1e2", "9007199254740993", "", "-0,5", "1,5kg", "0,1.5"]) {
    await enter(input, text);
    await expect(input).toHaveValue(text);
    await expect(inner.getByRole("button", { name: "Xong" })).toBeDisabled();
    await expect(inner.locator(".menu-component-total")).toContainText("Chưa đủ dữ liệu");
  }
  await inner.locator(".ant-modal-close").click();
  await expect(inner).toBeHidden();
  await expect(save).toBeDisabled();
  await edit.click();
  await ready(inner);
  await expect(input).toHaveValue("0,1.5");
  await enter(input, "0.000001");
  await inner.getByRole("button", { name: "Xong" }).click();
  await expect(inner).toBeHidden();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves).toHaveLength(1);
  expect(saves[0]).toMatchObject({ ingredients: [{ quantity: 0.000001 }] });
});

test("recipe cost uses the exact ingredient amount, yield, waste and threshold sent to the API", async ({ page }) => {
  const { dialog, saves, save } = await openEditor(page, "Chế biến & giá vốn");
  const output = dialog.getByLabel("Sản lượng thành phẩm");
  const waste = dialog.getByLabel("Hao phí (%)");
  const threshold = dialog.getByLabel("Cảnh báo khi Cost tăng");
  await enter(output, "1,5");
  await enter(quantity(dialog), "0,75");
  await enter(waste, "2,5");
  await enter(threshold, "3,5");
  const summary = dialog.locator(".cost-summary");
  await expect(summary).toContainText("75.000 đ");
  await expect(summary).toContainText("76.875 đ");
  await expect(summary).toContainText("51.250 đ");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves).toHaveLength(1);
  expect(saves[0]).toMatchObject({ recipe: { output_quantity: 1.5, waste_percent: 2.5,
    alert_threshold_percent: 3.5, items: [{ quantity: 0.75 }] } });
});

test("invalid recipe values block saving while a preparation without a recipe remains valid", async ({ page }) => {
  const { dialog, saves, save } = await openEditor(page, "Chế biến & giá vốn");
  const fields = [
    [quantity(dialog), "0,5kg", "0.5"],
    [dialog.getByLabel("Sản lượng thành phẩm"), "0", "0,000001"],
    [dialog.getByLabel("Hao phí (%)"), "100,1", "0"],
    [dialog.getByLabel("Cảnh báo khi Cost tăng"), "0,009", "0,01"]
  ] as const;
  for (const [input, invalid, valid] of fields) {
    await enter(input, invalid);
    await expect(input).toHaveValue(invalid);
    await expect(save).toBeDisabled();
    await enter(input, valid);
    await expect(save).toBeEnabled();
  }
  await enter(quantity(dialog), "");
  await expect(save).toBeDisabled();
  await dialog.locator(".cost-recipe-card").getByRole("switch").click();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves).toHaveLength(1);
  expect(saves[0]).toMatchObject({ recipe: null });
});

test("a new recipe keeps its default percentages and accepts typed decimal quantities", async ({ page }) => {
  const { dialog, saves, save } = await openEditor(page, "Chế biến & giá vốn", true);
  await dialog.getByLabel("Tên kiểu chế biến").fill("Sốt mực");
  await dialog.locator(".cost-recipe-card").getByRole("switch").click();
  await enter(dialog.getByLabel("Sản lượng thành phẩm"), "1.5");
  await dialog.getByRole("button", { name: /Thêm nguyên liệu/ }).click();
  for (const [i, name] of ["kg", "Mực"].entries()) {
    await dialog.getByRole("combobox").nth(i).click();
    await page.locator(".ant-select-item-option:visible").filter({ hasText: name }).click();
    await expect(page.locator(".ant-select-dropdown:visible")).toHaveCount(0);
  }
  await quantity(dialog).pressSequentially("0,75");
  await expect(dialog.locator(".cost-summary")).toContainText("52.500 đ");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves[0]).toMatchObject({ recipe: { output_quantity: 1.5, waste_percent: 5,
    alert_threshold_percent: 5, items: [{ quantity: 0.75, item_id: 1, unit_id: 1 }] } });
});
