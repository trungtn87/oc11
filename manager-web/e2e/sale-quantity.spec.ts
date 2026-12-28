import { openAsManager } from "./signedIn";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { SaleOrderInput } from "../src/types";
import fixture from "./fixtures/payment-qr.json" with { type: "json" };

async function openSale(page: Page, edit = false) {
  const writes: SaleOrderInput[] = [];
  const order = { ...fixture.order, version: 4 };
  await page.route("**/api/**", route => {
    const request = route.request();
    const reply = (json: unknown) => route.fulfill({ json });
    switch (new URL(request.url()).pathname) {
      case "/api/menu/items": return reply(["Mực hấp", "Ốc luộc"].map((name, i) => ({
        id: i + 1, name, sale_unit_name: "kg", menu_group_name: "Hải sản",
        base_price: i ? 100500 : 150000, options: [], is_active: true
      })));
      case "/api/fund-accounts": return reply([{ id: 1, name: "Quỹ bán hàng", type: "CASH", is_active: true }]);
      case "/api/sales/orders": return reply([order]);
      case "/api/sales/orders/1":
      case "/api/sales/checkout": {
        if (request.method() !== "GET") writes.push(request.postDataJSON());
        return reply(order);
      }
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText(edit ? "Đơn bán hàng" : "Tạo đơn bán", { exact: true }).click();
  const dish = page.locator(".sales-menu-card").filter({ hasText: "Mực hấp" });
  if (edit) await page.getByRole("button", { name: "Sửa", exact: true }).click();
  else await dish.click();
  const lines = page.locator(".sales-cart-line");
  await expect(lines).toHaveCount(1);
  return {
    writes, dish, lines, quantity: lines.first().locator(".sales-cart-qty input"),
    total: page.locator(".sales-total"), received: page.locator(".sales-actual-row input"),
    pay: page.getByRole("button", { name: "THANH TOÁN", exact: true })
  };
}

async function enter(input: Locator, value: string) {
  await input.fill(value);
  await input.blur();
}

test("cash sale keeps a decimal comma through blur and submits the displayed quantity and amount", async ({ page }) => {
  const { writes, quantity, lines, total, received, pay } = await openSale(page);
  await quantity.clear();
  await quantity.pressSequentially("1,5");
  await quantity.blur();
  await expect(total).toContainText("225.000 đ");
  await expect(lines.locator(".sales-cart-price strong")).toHaveText("225.000 đ");
  await expect(received).toHaveValue("225.000");
  await pay.click();
  await expect(lines).toHaveCount(0);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ settlement: "CASH", expected_total_amount: 225000,
    actual_received_amount: 225000, items: [{ menu_item_id: 1, quantity: 1.5 }] });
});

test("invalid quantities block all checkout modes without replacing a manual receipt or deleting the line", async ({ page }) => {
  const { writes, quantity, total, received, lines, dish } = await openSale(page);
  await enter(received, "149000");
  for (const text of ["", "0", "-1", "0,0009", "1e3", "1.2,3", "1,5kg", "9007199254740993", "999999999999"]) {
    await enter(quantity, text);
    await expect(quantity).toHaveValue(text);
    await expect(page.locator(".sales-checkout-choices button:disabled")).toHaveCount(3);
    await expect(total).toContainText("—");
    await expect(lines.locator(".sales-cart-price strong")).toHaveText("—");
  }
  await enter(quantity, "1,");
  await dish.click();
  await expect(quantity).toHaveValue("1,");
  await enter(quantity, "1.0");
  await expect(total).toContainText("150.000 đ");
  await expect(received).toHaveValue("149.000");
  await expect(page.locator(".sales-checkout-choices button:enabled")).toHaveCount(3);
  expect(writes).toEqual([]);
});

test("quantity controls preserve fractions and half-dong line totals round up before summing", async ({ page }) => {
  const { writes, quantity, lines, dish, total, received, pay } = await openSale(page);
  await enter(quantity, "0,001");
  await dish.click();
  const controls = lines.first().locator(".sales-cart-qty");
  await expect(quantity).toHaveValue("1.001");
  await controls.getByRole("button", { name: "−", exact: true }).click();
  await expect(quantity).toHaveValue("0.001");
  await controls.getByRole("button", { name: "+", exact: true }).click();
  await expect(quantity).toHaveValue("1.001");
  await expect(total).toContainText("150.150 đ");
  await page.locator(".sales-menu-card").filter({ hasText: "Ốc luộc" }).click();
  await enter(lines.last().locator(".sales-cart-qty input"), "1.001");
  await expect(lines.last().locator(".sales-cart-price strong")).toHaveText("100.601 đ");
  await expect(total).toContainText("250.751 đ");
  await expect(received).toHaveValue("250.751");
  await pay.click();
  await expect(lines).toHaveCount(0);
  expect(writes[0]).toMatchObject({ expected_total_amount: 250751, actual_received_amount: 250751,
    items: [{ quantity: 1.001 }, { quantity: 1.001 }] });
});

test("the cart rejects an unsafe sum even when individual lines fit and recovers after removal", async ({ page }) => {
  const { quantity, lines, total, received, pay } = await openSale(page);
  await enter(quantity, "60000000000");
  await page.locator(".sales-menu-card").filter({ hasText: "Ốc luộc" }).click();
  await enter(lines.last().locator(".sales-cart-qty input"), "100000000");
  await expect(total).toContainText("—");
  await expect(pay).toBeDisabled();
  await expect(received).toBeDisabled();
  await lines.last().getByRole("button", { name: "×", exact: true }).click();
  await enter(quantity, "0,5");
  await expect(total).toContainText("75.000 đ");
  await expect(received).toHaveValue("75.000");
  await lines.locator(".sales-cart-qty").getByRole("button", { name: "−" }).click();
  await expect(lines).toHaveCount(0);
  await expect(pay).toBeDisabled();
});

test("editing an order validates quantity and keeps item and order surcharges exactly once", async ({ page }) => {
  const { writes, quantity, total, lines } = await openSale(page, true);
  const save = page.getByRole("button", { name: "LƯU THAY ĐỔI" });
  await expect(total).toContainText("173.000 đ");
  await quantity.clear();
  await quantity.blur();
  await expect(save).toBeDisabled();
  await enter(quantity, "1,5");
  await expect(lines.locator(".sales-cart-price strong")).toHaveText("125.000 đ");
  await expect(total).toContainText("133.000 đ");
  await save.click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({
    expected_version: 4, settlement_target: "OPEN", actual_received_amount: null,
    items: [{ id: 1, quantity: 1.5, surcharges: [{ amount: 5000 }] }],
    surcharges: [{ amount: 8000 }]
  });
});
