import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";
import type { checkoutSale } from "../src/api";

type Checkout = Parameters<typeof checkoutSale>[0];

async function openCart(page: Page, failure: "lost" | "rejected" | "server" = "lost") {
  const requests: Checkout[] = [];
  const writes: string[] = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const reply = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (request.method() === "POST") writes.push(path);
    switch (path) {
      case "/api/menu/items": return reply([{
        id: 1, name: "Mực hấp", menu_group_name: "Mực", sale_unit_name: "Phần",
        base_price: 150000, options: [], is_active: true
      }]);
      case "/api/fund-accounts": return reply([{ id: 3, name: "Quỹ bán hàng", type: "CASH", is_active: true }]);
      case "/api/pos/customers": return reply([{ id: 9, name: "Khách hàng A", customer_code: "KH01" }]);
      case "/api/sales/checkout": {
        const body: Checkout = request.postDataJSON();
        requests.push(body);
        if (requests.length === 1) {
          if (failure === "lost") return route.abort("connectionreset");
          if (failure === "server") return reply({ detail: "Lỗi máy chủ" }, 503);
          return reply({ detail: "Tiền thu thiếu vượt mức cho phép." }, 422);
        }
        if (body.client_sync_id === requests[0].client_sync_id && failure !== "rejected"
            && body.expected_total_amount !== requests[0].expected_total_amount) {
          return reply({ detail: {
            code: "SALE_CHECKOUT_CONFLICT", message: "Đã ghi đơn BH000001. Hãy đối chiếu trong Đơn bán hàng."
          } }, 409);
        }
        return reply({
          id: 1, order_code: "BH000001", status: body.settlement === "OPEN" ? "OPEN" : "PAID",
          settlement_status: body.settlement === "CASH" ? "PAID" : "DEBT"
        }, 201);
      }
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Tạo đơn bán", { exact: true }).click();
  const item = page.locator(".sales-menu-card").filter({ hasText: "Mực hấp" });
  const add = async () => {
    await item.click();
    await item.click();
    await expect(page.locator(".sales-total")).toContainText("300.000");
    await expect(page.locator(".sales-actual-row input")).toHaveValue("300.000");
  };
  await add();
  return { requests, writes, add, item, warning: page.locator(".sales-payment-box .ant-alert") };
}

for (const [label, settlement] of [
  ["LƯU CHỜ THANH TOÁN", "OPEN"], ["GHI NỢ", "DEBT"], ["THANH TOÁN", "CASH"]
] as const) {
  test(`Manager retries the same ${settlement} sale after a lost response`, async ({ page }) => {
    const { requests, writes, add, warning } = await openCart(page);
    const submit = page.getByRole("button", { name: label, exact: true });
    if (settlement === "DEBT") {
      await page.locator(".sales-actual-row input").clear();
      await page.locator(".sales-customer-selection .ant-select-selector").click();
      await page.locator(".ant-select-item-option").filter({ hasText: "Khách hàng A" }).click();
    }
    await submit.click();
    await expect(warning).toContainText("Chưa rõ kết quả");
    await expect(warning).toContainText(label);
    await expect(warning).toBeInViewport();
    await expect(submit).toBeInViewport();
    await expect(page.locator(".sales-cart-qty input")).toHaveValue("2");
    expect(requests[0]).toMatchObject({
      client_sync_id: expect.stringMatching(/^[0-9a-f-]{36}$/), settlement,
      customer_id: settlement === "DEBT" ? 9 : null, expected_total_amount: 300000,
      fund_account_id: settlement === "CASH" ? 3 : null, actual_received_amount: settlement === "CASH" ? 300000 : null,
      items: [{ menu_item_id: 1, quantity: 2 }]
    });
    await submit.click();
    await expect(page.locator(".sales-cart-empty")).toBeVisible();
    await expect(warning).toBeHidden();
    expect(requests[1]).toEqual(requests[0]);
    expect(writes).toEqual(["/api/sales/checkout", "/api/sales/checkout"]);
    if (settlement === "CASH") {
      await expect(page.getByRole("button", { name: "Ảnh hóa đơn BH000001" })).toBeVisible();
      await add();
      await submit.click();
      await expect(page.locator(".sales-cart-empty")).toBeVisible();
      expect(requests[2].client_sync_id).not.toBe(requests[0].client_sync_id);
    }
  });
}

test("Manager keeps the original key after a server error and shows the recorded sale on conflict", async ({ page }) => {
  const { requests, item, warning } = await openCart(page, "server");
  const submit = page.getByRole("button", { name: "THANH TOÁN", exact: true });
  await submit.click();
  await expect(warning).toContainText("Chưa rõ kết quả");
  await item.click();
  await expect(page.locator(".sales-total")).toContainText("450.000");
  await submit.click();
  await expect(warning).toContainText("BH000001");
  expect(requests[1].client_sync_id).toBe(requests[0].client_sync_id);
  await expect(page.locator(".sales-cart-qty input")).toHaveValue("3");
  await warning.getByRole("button", { name: "Xem đơn" }).click();
  await expect(page.locator(".sales-orders-toolbar")).toBeVisible();
  expect(requests).toHaveLength(2);
});

test("Manager can correct a rejected payment without saving an open order", async ({ page }) => {
  const { requests, writes, warning } = await openCart(page, "rejected");
  const amount = page.locator(".sales-actual-row input");
  const submit = page.getByRole("button", { name: "THANH TOÁN", exact: true });
  await amount.fill("250000");
  await submit.click();
  await expect(page.getByText("Tiền thu thiếu vượt mức cho phép.")).toBeVisible();
  await expect(warning).toBeHidden();
  await expect(amount).toHaveValue("250.000");
  await amount.fill("300000");
  await submit.click();
  await expect(page.locator(".sales-cart-empty")).toBeVisible();
  expect(requests.map(r => r.actual_received_amount)).toEqual([250000, 300000]);
  expect(writes).toEqual(["/api/sales/checkout", "/api/sales/checkout"]);
});

test("invalid cash entry blocks payment but still lets the manager save an open order", async ({ page }) => {
  const { requests, item } = await openCart(page);
  const amount = page.locator(".sales-actual-row input");
  const pay = page.getByRole("button", { name: "THANH TOÁN", exact: true });
  await amount.fill("50.000,00");
  await amount.blur();
  await expect(pay).toBeDisabled();
  await expect(amount).toHaveValue("50.000,00");
  await amount.clear();
  await item.click();
  await expect(amount).toHaveValue("");
  await expect(pay).toBeDisabled();
  expect(requests).toEqual([]);
  const save = page.getByRole("button", { name: "LƯU CHỜ THANH TOÁN", exact: true });
  await save.click();
  await expect(page.locator(".sales-payment-box .ant-alert")).toContainText("Chưa rõ kết quả");
  expect(requests[0]).toMatchObject({ settlement: "OPEN", actual_received_amount: null });
});
