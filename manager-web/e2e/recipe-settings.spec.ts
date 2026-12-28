import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";

test("manager opts into selling without recipes and opens the correct dish", async ({ page }) => {
  const dish = {
    id: 12, name: "Ốc hương", sale_unit_id: 1, sale_unit_name: "kg", base_price: 200000,
    menu_group_id: 1, menu_group_name: "Ốc", ingredients: [], options: [], is_active: true,
  };
  const settings = "/api/settings/recipes";
  let enabled = false;
  let failSave = true;
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === settings) {
      expect(request.headers()["x-oc11-local"]).toBe("1");
      if (request.method() === "PUT") {
        expect(request.postDataJSON()).toEqual({ allow_sale_without_recipe: true });
        if (failSave) {
          failSave = false;
          return route.fulfill({ status: 500, json: { detail: "Không lưu được cài đặt." } });
        }
        enabled = true;
      }
      return route.fulfill({ json: { allow_sale_without_recipe: enabled } });
    }
    if (path === settings + "/missing") return route.fulfill({ json: [{
      menu_item_id: dish.id, menu_item_option_id: null, name: dish.name,
      option_name: null, sold_quantity: 2.5, unit: "kg",
    }] });
    if (path === "/api/menu/items") return route.fulfill({ json: [{ ...dish, id: 7, name: "Nghêu" }, dish] });
    return route.fulfill({ json: [] });
  });
  const open = async () => {
    await openAsManager(page, "/");
    await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
    await page.getByRole("tab", { name: "Định lượng", exact: true }).click();
  };
  await open();
  const toggle = page.getByRole("switch", { name: "Cho bán món chưa có định lượng" });
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(page.getByText("Không lưu được cài đặt.")).toBeVisible();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await open();
  await expect(toggle).toBeChecked();
  await expect(page.getByText("Món đang bán chưa có định lượng")).toBeVisible();
  const row = page.getByRole("row").filter({ hasText: dish.name });
  await expect(row).toContainText("2,5 kg");
  await row.getByRole("button", { name: "Sửa món" }).click();
  const dialog = page.getByRole("dialog", { name: "Sửa món thực đơn" });
  await expect(dialog.getByLabel("Tên món")).toHaveValue(dish.name);
  await dialog.getByRole("button", { name: "Nguyên liệu" }).click();
  await expect(page.getByRole("button", { name: "Thêm nguyên liệu" })).toBeVisible();
});
