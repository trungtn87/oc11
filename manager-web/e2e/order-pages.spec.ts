import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";
import fixture from "./fixtures/payment-qr.json" with { type: "json" };

test("orders load another page with the applied filter and retain full totals", async ({ page }) => {
  const requests: URLSearchParams[] = [];
  const orders = Array.from({ length: 31 }, (_, i) => ({
    ...fixture.order, id: 31 - i, order_code: "BH-" + (31 - i), version: 1
  }));
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/fund-accounts") return route.fulfill({ json: fixture.accounts });
    if (url.pathname !== "/api/sales/orders") return route.fulfill({ json: [] });
    const query = url.searchParams;
    requests.push(query);
    if (query.has("search")) return route.fulfill({ json: [] });
    if (query.has("before_id")) return route.fulfill({ json: orders.slice(30) });
    return route.fulfill({
      headers: {
        "X-Has-More": "1",
        "X-Order-Totals": JSON.stringify({ count: 31, total: 5363000, received: 10000 })
      },
      json: orders.slice(0, 30)
    });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Đơn bán hàng", { exact: true }).click();
  const totals = page.locator(".sales-order-summary");
  await expect(totals).toContainText("5.363.000");
  await expect(totals).toContainText("10.000");
  const first = requests.at(-1)!;
  expect(first.get("limit")).toBe("30");
  expect(first.get("include_totals")).toBe("true");
  const search = page.getByPlaceholder("Tìm mã đơn / khách hàng...");
  await search.fill("unsubmitted");
  const more = page.getByRole("button", { name: "Tải thêm đơn hàng" });
  await more.click();
  await expect(page.getByRole("button", { name: "BH-1", exact: true })).toBeVisible();
  const next = requests.at(-1)!;
  expect(next.get("before_id")).toBe("2");
  expect(next.get("from_date")).toBe(first.get("from_date"));
  expect(next.has("search")).toBe(false);
  await expect(more).toHaveCount(0);
  await expect(totals).toContainText("5.363.000");
  await search.press("Enter");
  await expect(page.locator(".sales-order-code")).toHaveCount(0);
  expect(requests.at(-1)?.has("before_id")).toBe(false);
  await expect(totals).not.toContainText("5.363.000");
});

test("dashboard insights show aggregate results without downloading order history", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    requests.push(url.pathname);
    if (url.pathname === "/api/dashboard/summary") return route.fulfill({ json: {
      from_date: url.searchParams.get("from_date"), to_date: url.searchParams.get("to_date"),
      as_of: new Date().toISOString(), sales: { count: 900, revenue: 900000, debt_count: 0, debt: 0 },
      purchases: { count: 0, total: 0, debt: 0 }, funds: { count: 0, balance: 0 },
      cash: { income: 0, expense: 0 }, stock: { positive: 0, zero: 0, negative: 0, estimated_value: 0 },
      accounts: [], alerts: [], recent_receipts: [], recent_transactions: []
    } });
    if (url.pathname === "/api/dashboard/insights") return route.fulfill({ json: {
      open_count: 3, debt_count: 1, customer_debt: 15000, purchase_count: 0, supplier_debt: 0,
      cash: 10000, bank: 21000, cost: null, trend: [], performance: [],
      top_items: [{ key: "1", name: "Mực hấp", amount: 900000, quantity: 900, cost: null }]
    } });
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  await page.getByRole("button", { name: "Xem phân tích" }).click();
  const insights = page.locator("#dashboard-insights");
  await expect(insights).toContainText("Mực hấp");
  await expect(insights).toContainText("Thực thu bán hàng trong kỳ: 31.000 đ");
  await expect(insights).toContainText("15.000 đ");
  expect(requests).not.toContain("/api/sales/orders");
});
