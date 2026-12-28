import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";
import fixture from "./fixtures/payment-qr.json" with { type: "json" };

const receipt = {
  id: 1, amount: 100000, transaction_time: "2026-12-09T09:00",
  fund_account_name: "Quỹ tiền mặt", reference_code: "PT-01",
};

async function openOrders(page: Page, initial: object) {
  let order = initial;
  const versions: (string | null)[] = [];
  await page.route("**/api/**", route => {
    const req = route.request();
    const url = new URL(req.url());
    const reply = (json: unknown) => route.fulfill({ json });
    switch (url.pathname) {
      case "/api/fund-accounts": return reply(fixture.accounts);
      case "/api/sales/orders": return reply([order]);
      case "/api/sales/orders/1": return reply(order);
      case "/api/sales/orders/1/void":
        expect(req.method()).toBe("POST");
        versions.push(url.searchParams.get("expected_version"));
        if (versions.length === 1) {
          return route.fulfill({ status: 409, json: { detail: "Đơn đã thay đổi. Vui lòng mở lại đơn để kiểm tra." } });
        }
        order = { ...order, status: "VOID", can_edit: false, can_delete: false, payments: [] };
        return reply(order);
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Đơn bán hàng", { exact: true }).click();
  await expect(page.locator(".sales-order-code")).toContainText("BH000001");
  return { versions, change: (next: object) => { order = next; } };
}

for (const fromDetail of [false, true]) {
  test(`manager rechecks a stale void from the ${fromDetail ? "detail" : "list"} before reversing money`, async ({ page }) => {
    const seen = {
      ...fixture.order, total_amount: 300000, version: fromDetail ? 7 : 0,
      status: fromDetail ? "PAID" : "OPEN", debt_remaining: fromDetail ? 300000 : 0,
      payments: [],
    };
    const state = await openOrders(page, seen);
    const detail = page.getByRole("dialog", { name: "Đơn bán BH000001" });
    const list = page.locator(".sales-orders-table");
    // Ant Design's fading icon can still add "loading" to the accessible name after the button is ready.
    const remove = fromDetail ? detail.getByRole("button").filter({ hasText: /^Xóa đơn$/ })
      : list.getByRole("button", { name: "Xóa", exact: true });
    if (fromDetail) await page.locator(".sales-order-code").click();
    await remove.click();
    const confirm = page.getByRole("dialog").filter({ hasText: "Xóa BH000001?" });
    await expect(confirm).toContainText("300.000 đ");
    await expect(confirm).toContainText(/hoàn kho/i);
    const updated = {
      ...seen, version: seen.version + 1, status: "PAID", settlement_status: fromDetail ? "DEBT" : "PAID",
      actual_received_amount: fromDetail ? 100000 : 300000, debt_remaining: fromDetail ? 200000 : 0,
      payments: fromDetail ? [
        { ...receipt, amount: 60000 },
        { ...receipt, id: 2, reference_code: "PT-02", fund_account_name: "Ngân hàng", amount: 40000 },
      ] : [{ ...receipt, amount: 300000 }],
    };
    state.change(updated);
    const ok = confirm.getByRole("button", { name: "Xóa đơn", exact: true });
    await ok.click();
    await expect(page.getByText(/Đơn đã thay đổi/)).toBeVisible();
    await expect(confirm).toBeHidden();
    await expect(list).toContainText(fromDetail ? "Nợ 200.000 đ" : "Đã thanh toán");
    if (fromDetail) await expect(detail).toContainText("PT-01");
    expect(state.versions).toEqual([String(seen.version)]);

    await expect(remove).not.toHaveClass(/ant-btn-loading/);
    await remove.click();
    await expect(confirm).toContainText(fromDetail ? "100.000 đ" : "300.000 đ");
    await expect(confirm).toContainText(fromDetail ? "Đảo 2 phiếu thu" : "Đảo 1 phiếu thu");
    if (fromDetail) await expect(confirm).toContainText("200.000 đ");
    await confirm.getByRole("button", { name: "Không", exact: true }).click();
    await expect(confirm).toBeHidden();
    expect(state.versions).toHaveLength(1);
    await remove.click();
    await ok.click();
    await expect(list).toContainText("Đã hủy");
    expect(state.versions).toEqual([String(seen.version), String(updated.version)]);
  });
}

test("manager never voids an order with no version", async ({ page }) => {
  const state = await openOrders(page, fixture.order);
  await page.getByRole("button", { name: "Xóa", exact: true }).click();
  await expect(page.getByText(/thiếu phiên bản/i)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(state.versions).toEqual([]);
});
