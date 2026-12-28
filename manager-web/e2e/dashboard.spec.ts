import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";

const start = "2025-11-01";
const end = "2025-11-12";
const detail = {
  revenue: 500000, cash: 390000, bank: 500000, collections: 500000, transfer: 100000,
  customer_debt: 100000, supplier_debt: 200000, debt_count: 1, purchase_count: 1, open_count: 1,
  cost: 200000, gross: 300000, operating: 20000, profit: 280000, missing: 0, no_lines: 0, unclassified: 0, excluded: 0,
  trend: Array.from({ length: 10 }, (_, i) => ({
    date: "2025-11-" + String(i + 1).padStart(2, "0"), amount: 50000, peak: 50000,
  })),
  top_items: [{ key: "4", name: "Ốc hương rang muối", unit: "Đĩa", amount: 500000, quantity: 5, cost: 200000 }],
  performance: [{ key: "4", name: "Ốc hương rang muối", unit: "Đĩa", amount: 500000, quantity: 5, cost: 200000 }],
};

async function mockOverview(page: Page) {
  const state = { mode: "normal", reads: [] as URL[], writes: [] as string[] };
  await page.route("**/api/**", async route => {
    const req = route.request();
    const url = new URL(req.url());
    state.reads.push(url);
    if (req.method() !== "GET") state.writes.push(url.pathname);
    const json = (body: unknown) => route.fulfill({ json: body });
    if (url.pathname === "/api/dashboard/summary") {
      if (state.mode === "offline") return route.fulfill({ status: 503, json: { detail: "Lỗi kết nối" } });
      return json({
        from_date: url.searchParams.get("from_date"), to_date: url.searchParams.get("to_date"), as_of: new Date().toISOString(),
        sales: { revenue: 500000, count: 2, collected: 390000, debt: 100000, debt_count: 1 },
        purchases: { count: 1, total: 230000, paid: 30000, debt: 200000, debt_count: 1 },
        cash: { income: 890000, expense: 280000 }, funds: { count: 1, balance: 1300000 },
        accounts: [{ id: 1, name: "Tài khoản HKD", type: "BANK", current_balance: 1300000, is_active: true }],
        stock: { positive: 2, zero: 1, negative: 1, estimated_value: 340000 }, reorder_count: 1,
        active_stock: { unpriced: 1, value: null },
        alerts: [{ id: 1, name: "Cua", unit: "kg", quantity: -0.25 }],
        recent_receipts: [], recent_transactions: [],
      });
    }
    if (url.pathname === "/api/dashboard/insights") {
      if (state.mode === "error") return route.fulfill({ status: 503, json: { detail: "Không tải được phân tích" } });
      if (state.mode === "missing") return json({ ...detail, cost: null, gross: null, profit: null, missing: 1 });
      if (state.mode === "changed") return json({ ...detail, revenue: 300000 });
      return json(detail);
    }
    if (url.pathname === "/api/reports/summary") return route.fulfill({ status: 503, json: { detail: "Test" } });
    return json([]);
  });
  return state;
}

test("overview separates business and cash dates, handles alerts and opens the same report period", async ({ page }) => {
  const state = await mockOverview(page);
  await page.addInitScript(() => localStorage.setItem("oc11.reports.operating", "[3]"));
  await openAsManager(page, "/");
  await page.locator(".dashboard-heading .ant-select").click();
  await page.locator(".ant-select-item-option").getByText("Tùy chọn").click();
  await page.getByLabel("Từ ngày").fill(start);
  await page.getByLabel("Đến ngày").fill(end);
  const overview = page.locator(".manager-overview");
  await expect(overview).toContainText("Thực thu bán hàng trong kỳ: 890.000 đ");
  await expect(overview).toContainText("390.000 đ");
  await expect(overview).toContainText("500.000 đ thu nợ");
  await expect(overview).toContainText("Tài khoản HKD");
  await expect(overview).toContainText("1 mặt hàng thiếu giá");
  await expect(overview).toContainText("-0,25 kg");
  await expect(overview).toContainText("280.000 đ");
  await expect(page.locator("#overview-debt")).toContainText("200.000 đ");
  await page.getByRole("link", { name: "1 mặt hàng âm kho" }).click();
  await expect(page.locator("#overview-stock")).toBeInViewport();
  await page.getByRole("button", { name: "Các ngày trước" }).click();
  await expect(page.locator("time").first()).toHaveText("01/11");
  await page.getByRole("button", { name: "Xem phân tích" }).click();
  await expect(page.locator("#overview-dishes")).toContainText("5 Đĩa");
  await expect(page.locator("#overview-dishes")).toContainText("300.000 đ");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(state.reads.some(u => u.pathname === "/api/dashboard/insights" && u.searchParams.get("categories") === "3"
    && u.searchParams.get("from_date") === start && u.searchParams.get("to_date") === end)).toBe(true);
  expect(state.reads.map(u => u.pathname)).not.toContain("/api/inventory/stock");
  const opened = page.waitForRequest(req => req.url().includes("/api/reports/summary?"));
  await page.getByRole("button", { name: "Xem lợi nhuận" }).click();
  const query = new URL((await opened).url()).searchParams;
  expect(Object.fromEntries(query)).toMatchObject({ report: "profit", start, end, categories: "3" });
  expect(state.writes).toEqual([]);
});

test("overview handles errors and suppresses unreliable profit without losing summary or old data on failed refresh", async ({ page }) => {
  const state = await mockOverview(page);
  state.mode = "error";
  await openAsManager(page, "/");
  const money = page.locator(".metric-green");
  await expect(money).toContainText("500.000");
  await expect(page.getByText("Không tải được phân tích")).toBeVisible();
  state.mode = "changed";
  await page.getByRole("button", { name: "Thử lại" }).click();
  await expect(page.getByText(/Đơn bán đã thay đổi/)).toBeVisible();
  state.mode = "missing";
  await page.getByRole("button", { name: "Thử lại" }).click();
  await expect(page.locator("#overview-reports")).toContainText("1 dòng thiếu giá vốn");
  await expect(page.locator("#overview-reports")).not.toContainText("280.000 đ");
  state.mode = "offline";
  await page.getByRole("button", { name: /Làm mới/ }).click();
  await expect(page.getByRole("status")).toContainText("Đang hiển thị dữ liệu cũ");
  await expect(money).toContainText("500.000");
  await page.reload();
  await expect(page.getByRole("status")).toContainText("Lỗi kết nối");
  await expect(money).toHaveCount(0);
  expect(state.writes).toEqual([]);
});
