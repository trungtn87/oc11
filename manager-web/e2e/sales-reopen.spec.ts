import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";
import fixture from "./fixtures/payment-qr.json" with { type: "json" };
import type { SaleOrderInput } from "../src/types";

for (const settlement of ["PAID", "DEBT"] as const) {
  test(`Manager requires confirmation to reopen a ${settlement} order`, async ({ page }) => {
    const order = {
      ...fixture.order, version: 7, status: "PAID", settlement_status: settlement,
      customer_id: 12, customer_name: "Khách hàng A",
      fund_account_id: settlement === "PAID" ? 2 : null,
      actual_received_amount: settlement === "PAID" ? 170000 : null
    };
    const saves: SaleOrderInput[] = [];
    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const reply = (json: unknown) => route.fulfill({ json });
      switch (new URL(request.url()).pathname) {
        case "/api/sales/orders": return reply([order]);
        case "/api/sales/orders/1":
          if (request.method() === "PUT") {
            saves.push(request.postDataJSON());
            return reply({ ...order, version: 8, status: "OPEN", settlement_status: "DEBT" });
          }
          return reply(order);
        case "/api/fund-accounts": return reply(fixture.accounts);
        default: return reply([]);
      }
    });

    await openAsManager(page, "/");
    const menu = page.locator(".main-menu");
    await menu.getByText("Bán hàng", { exact: true }).click();
    await menu.getByText("Đơn bán hàng", { exact: true }).click();
    await page.getByRole("button", { name: "Sửa", exact: true }).click();
    const save = page.getByRole("button", { name: "LƯU THAY ĐỔI" });
    await expect(save).toBeEnabled();
    await page.locator("label").filter({ hasText: "Trạng thái đơn" }).locator(".ant-select-selector").click();
    await page.locator(".ant-select-item-option").filter({ hasText: "Chờ thanh toán" }).click();
    await save.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Mở lại đơn BH000001?");
    await expect(dialog).toContainText(settlement === "PAID" ? "170.000 đ" : "công nợ");
    await dialog.getByRole("button", { name: "Giữ nguyên" }).click();
    await expect(dialog).toBeHidden();
    expect(saves).toHaveLength(0);
    await save.click();
    await dialog.getByRole("button", { name: "Mở lại đơn" }).click();
    await expect.poll(() => saves.length).toBe(1);
    expect(saves[0]).toMatchObject({
      expected_version: 7, allow_reopen_paid: true, settlement_target: "OPEN",
      fund_account_id: null, actual_received_amount: null, items: [{ id: 1 }]
    });
    expect(saves[0]).not.toHaveProperty("order_time");
  });
}
