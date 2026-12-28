import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";
import fixture from "./fixtures/payment-qr.json" with { type: "json" };

async function openNewOrder(page: Page) {
  const orderWrites: string[] = [];
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // Opening POS checks yesterday's export independently of order navigation.
    if (request.method() === "POST" && path === "/api/backup/pos-reports"
        && new URL(request.url()).search === "?check_yesterday=true") {
      return route.fulfill({ json: { status: "exists" } });
    }
    if (request.method() !== "GET") {
      orderWrites.push(path);
      return route.fulfill({ status: 500, json: { detail: `Unexpected write: ${path}` } });
    }
    if (path === "/api/pos/areas") {
      return route.fulfill({ json: [{ id: 1, name: "Tầng 1", is_active: true, display_order: 0 }] });
    }
    if (path === "/api/pos/tables") {
      return route.fulfill({ json: [{ ...fixture.table, open_order_id: null }] });
    }
    if (path === "/api/menu/items") {
      return route.fulfill({ json: [{
        id: 1, name: "Chân gà sốt thái", is_active: true,
        menu_group_id: 1, menu_group_name: "Ăn vặt", base_price: 12000, options: [],
      }] });
    }
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/?mode=pos");
  await page.getByRole("button", { name: /Sơ đồ/ }).click();
  await page.getByRole("button", { name: /Bàn QR Test/ }).click();
  await expect(page.getByText("Order mới", { exact: true })).toBeVisible();
  return orderWrites;
}

test("cancel returns an untouched empty order to the table map", async ({ page }) => {
  const orderWrites = await openNewOrder(page);
  for (const name of ["Gửi bếp", "Lưu", "Tính tiền"]) {
    await expect(page.getByRole("button", { name, exact: true })).toBeDisabled();
  }
  await page.getByRole("button", { name: "Huỷ", exact: true }).click();
  await expect(page.getByRole("button", { name: /Bàn QR Test/ })).toBeVisible();
  expect(orderWrites).toEqual([]);
});

for (const destination of ["Huỷ", "Order", "Sơ đồ", "Tổng quan"]) {
  test(`leaving an emptied new order via ${destination} needs no confirmation`, async ({ page }) => {
    const orderWrites = await openNewOrder(page);
    await page.getByRole("button", { name: /Chân gà sốt thái/ }).click();
    await page.getByTitle("Bỏ món").click();
    await expect(page.getByText(/Chọn món ở phần thực đơn/)).toBeVisible();

    const controls = destination === "Huỷ" ? page.locator(".pos-create-actions") : page.locator(".pos-topbar");
    await controls.getByRole("button", { name: new RegExp(`${destination}$`) }).click();
    await expect(page.locator(".pos-sale-view")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(orderWrites).toEqual([]);
  });
}

test("cancel keeps unsaved dishes until the user confirms discarding them", async ({ page }) => {
  const orderWrites = await openNewOrder(page);
  await page.getByRole("button", { name: /Chân gà sốt thái/ }).click();
  const cancel = page.getByRole("button", { name: "Huỷ", exact: true });
  await cancel.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Ở lại", exact: true }).click();
  await expect(page.getByTitle("Bỏ món")).toBeVisible();
  await cancel.click();
  await dialog.getByRole("button", { name: "Bỏ thay đổi", exact: true }).click();
  await expect(page.getByRole("button", { name: /Bàn QR Test/ })).toBeVisible();
  expect(orderWrites).toEqual([]);
});

for (const [scenario, snapshot, pending] of [
  ["renamed dish", { menu_item_id: 1, name: "Tên cũ" }, false],
  ["different dish with same name", { menu_item_id: 2, name: "Ốc luộc" }, true],
  ["legacy ticket", { name: "Ốc luộc" }, false],
] as const) {
  test(`kitchen send status reflects ${scenario}`, async ({ page }) => {
    await page.route("**/api/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      const responses: Record<string, unknown> = {
        "/api/pos/tables": [fixture.table],
        "/api/pos/areas": [{ id: 1, name: "Tầng 1", is_active: true, display_order: 0 }],
        "/api/sales/orders": [fixture.order],
        "/api/sales/orders/1": fixture.order,
        "/api/pos/orders/1/kitchen-status": {
          sent_items: [{ ...snapshot, option: null, quantity: 2 }],
          retry_pending: false,
        },
      };
      return route.fulfill({ json: responses[path] ?? [] });
    });
    await openAsManager(page, "/?mode=pos");
    await page.getByRole("button", { name: "Sơ đồ", exact: true }).click();
    await page.locator(".pos-table").filter({ hasText: "Bàn QR Test" }).click();
    await page.getByRole("button", { name: "Tiếp tục order" }).click();
    await expect(page.getByRole("button", { name: "Gửi bếp", exact: true })).toBeEnabled({ enabled: pending });
  });
}

test("POS theme persists without resetting the cart or styling the manager", async ({ page }) => {
  await openNewOrder(page);
  const body = page.locator("body");
  const menu = page.getByRole("button", { name: "Menu", exact: true });
  const toggle = page.locator(".pos-menu-popup").getByRole("button", { name: "Chế độ tối" });
  await expect(body).toHaveAttribute("data-pos-theme", "light");
  await page.getByRole("button", { name: /Chân gà sốt thái/ }).click();
  await menu.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(body).toHaveCSS("color-scheme", "dark");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await menu.click();
  await expect(page.getByTitle("Bỏ món")).toBeVisible();
  await page.getByRole("button", { name: "Huỷ", exact: true }).click();
  await expect(page.locator(".ant-modal-content")).toHaveCSS("background-color", "rgb(17, 24, 39)");

  await page.reload();
  await expect(body).toHaveAttribute("data-pos-theme", "dark");
  await openAsManager(page, "/");
  await expect(page.locator(".app-shell")).toBeVisible();
  await expect(body).not.toHaveAttribute("data-pos-theme");
  await openAsManager(page, "/?mode=pos");
  await menu.click();
  await toggle.click();
  await expect(body).toHaveAttribute("data-pos-theme", "light");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("oc11.pos.theme"))).toBe("light");
});
