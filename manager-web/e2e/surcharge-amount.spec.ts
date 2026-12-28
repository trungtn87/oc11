import { openAsManager } from "./signedIn";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { SaleOrderInput, SurchargePresetInput } from "../src/types";

async function openPage(page: Page, section: "Tạo đơn bán" | "Phụ thu") {
  const presets = [{ id: 1, name: "Giao hàng", amount: 15000 }];
  const writes: { method: string; data: SurchargePresetInput }[] = [];
  const orders: SaleOrderInput[] = [];
  await page.route("**/api/**", route => {
    const request = route.request();
    const reply = (json: unknown) => route.fulfill({ json });
    switch (new URL(request.url()).pathname) {
      case "/api/menu/items": return reply([{
        id: 1, name: "Mực hấp", sale_unit_name: "kg", menu_group_name: "Hải sản",
        base_price: 150000, options: [], is_active: true
      }]);
      case "/api/fund-accounts": return reply([{ id: 1, name: "Quỹ bán hàng", type: "CASH", is_active: true }]);
      case "/api/sales/surcharges":
      case "/api/sales/surcharges/1": {
        const method = request.method();
        if (method === "GET") return reply(presets);
        const data = request.postDataJSON();
        writes.push({ method, data });
        const preset = { id: method === "POST" ? 2 : 1, ...data };
        presets[preset.id - 1] = preset;
        return reply(preset);
      }
      case "/api/sales/checkout":
        orders.push(request.postDataJSON());
        return reply({ id: 1, order_code: "BH000001", status: "PAID", settlement_status: "PAID" });
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText(section, { exact: true }).click();
  if (section === "Tạo đơn bán") await page.locator(".sales-menu-card").filter({ hasText: "Mực hấp" }).click();
  const dialog = page.getByRole("dialog", { name: /phụ thu/ });
  const open = async (button: Locator) => {
    await button.click();
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toHaveClass(/ant-zoom-/);
  };
  return {
    open, writes, orders, dialog, amount: dialog.getByRole("spinbutton"),
    name: dialog.getByPlaceholder(/VD: Thêm sốt/),
    confirm: dialog.getByRole("button", { name: section === "Phụ thu" ? /Lưu$/ : /^Thêm phụ thu$/ })
  };
}

async function checkInvalid(amount: Locator, confirm: Locator, text: string) {
  await amount.fill(text);
  await amount.blur();
  await expect(amount).toHaveValue(text);
  await expect(confirm).toBeDisabled();
  await expect(amount).toHaveAttribute("aria-invalid", "true");
}

test("invalid item and order fees cannot be added or saved with Enter", async ({ page }) => {
  const { open, writes, dialog, name, amount, confirm } = await openPage(page, "Tạo đơn bán");
  for (const selector of [".sales-add-surcharge", ".sales-order-surcharge-head button"]) {
    await open(page.locator(selector));
    await expect(amount).toHaveValue("");
    await expect(confirm).toBeDisabled();
    await name.fill("Thêm sốt");
    await amount.fill("5000");
    await expect(confirm).toBeEnabled();
    for (const text of ["", "0", "-5000", "20.000,00", "5k", "1e3", "1.23", "9007199254740993"]) {
      await checkInvalid(amount, confirm, text);
    }
    await name.press("Enter");
    await expect(dialog.getByText(/Nhập số đồng nguyên/)).toBeVisible();
    await dialog.getByRole("button", { name: "Hủy" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator(".sales-total")).toContainText("150.000 đ");
    await expect(page.locator(".sales-actual-row input")).toHaveValue("150.000");
  }
  expect(writes).toEqual([]);
});

test("checkout uses the new item fee and the order override without changing the saved default", async ({ page }) => {
  const { open, writes, orders, dialog, name, amount, confirm } = await openPage(page, "Tạo đơn bán");
  await open(page.locator(".sales-add-surcharge"));
  await name.fill("Thêm sốt");
  await amount.pressSequentially("5.000");
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".sales-cart-price strong")).toHaveText("155.000 đ");

  await open(page.locator(".sales-order-surcharge-head button"));
  const selectDelivery = async () => {
    await dialog.locator(".ant-select-selector").click();
    await page.locator(".ant-select-item-option:visible").filter({ hasText: "Giao hàng" }).click();
    await expect(name).toHaveValue("Giao hàng");
    await expect(amount).toHaveValue("15.000");
  };
  await selectDelivery();
  await checkInvalid(amount, confirm, "20.000,00");
  await dialog.getByRole("button", { name: "Tạo phụ thu mới" }).click();
  await expect(amount).toHaveValue("");
  await expect(name).toHaveValue("");
  await expect(confirm).toBeDisabled();
  await selectDelivery();
  await amount.fill("20 000 đ");
  await name.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(page.locator(".sales-total")).toContainText("175.000 đ");
  await expect(page.locator(".sales-actual-row input")).toHaveValue("175.000");
  await page.getByRole("button", { name: "THANH TOÁN", exact: true }).click();
  await expect(page.locator(".sales-cart-empty")).toBeVisible();
  const sauce = { name: "Thêm sốt", amount: 5000 };
  expect(writes).toEqual([{ method: "POST", data: sauce }]);
  expect(orders).toMatchObject([{
    items: [{ menu_item_id: 1, surcharges: [sauce] }],
    surcharges: [{ name: "Giao hàng", amount: 20000 }],
    expected_total_amount: 175000, actual_received_amount: 175000
  }]);
});

test("creating and editing presets validates the typed amount and restores the saved value after cancel", async ({ page }) => {
  const { open, writes, dialog, name, amount, confirm } = await openPage(page, "Phụ thu");
  await open(page.getByRole("button", { name: "+ Thêm phụ thu" }));
  await name.fill("Thêm sốt");
  await expect(confirm).toBeDisabled();
  await checkInvalid(amount, confirm, "-5000");
  await amount.fill("5.000");
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("row").filter({ hasText: "Thêm sốt" })).toContainText("5.000 đ");

  const delivery = page.getByRole("row").filter({ hasText: "Giao hàng" });
  const edit = delivery.getByRole("button", { name: "Sửa" });
  await open(edit);
  await expect(amount).toHaveValue("15.000");
  await expect(confirm).toBeEnabled();
  for (const text of ["", "0", "1e3", "9007199254740993", "20.000,00"]) {
    await checkInvalid(amount, confirm, text);
  }
  await dialog.getByRole("button", { name: "Hủy" }).click();
  await expect(dialog).toBeHidden();
  await open(edit);
  await expect(amount).toHaveValue("15.000");
  await expect(confirm).toBeEnabled();
  await amount.fill("20000");
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(delivery).toContainText("20.000 đ");
  expect(writes).toEqual([
    { method: "POST", data: { name: "Thêm sốt", amount: 5000 } },
    { method: "PUT", data: { name: "Giao hàng", amount: 20000 } }
  ]);
});
