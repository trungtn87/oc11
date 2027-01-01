import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";

const base = "/api/reports/tax-ledger";
const period = { start: "2026-03-01", end: "2026-03-31" };

async function openLedger(page: Page, selection = true) {
  const header = {
    business_name: "Ốc 11", tax_code: "", address: "", owner_name: "",
    industry_name: "Dịch vụ ăn uống", vat_rate: 3, pit_rate: 1.5,
    annual_threshold: 1_000_000_000, default_grouping: "DAILY", show_order_selection: selection,
  };
  const writes: unknown[] = [];
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === base + "/settings" && route.request().method() === "PUT") {
      const data = route.request().postDataJSON();
      writes.push(data);
      Object.assign(header, data);
      return route.fulfill({ json: header });
    }
    const ratio = 1_100_000_000 / header.annual_threshold;
    if (url.pathname === base + "/summary") return route.fulfill({ json: {
      header, period, book_code: "S2a-HKD", rows: [],
      tax: {
        industry_name: header.industry_name, vat_rate: header.vat_rate, pit_rate: header.pit_rate,
        pit_exempt_annual: 500_000_000, vat_amount: 27_000_000, pit_amount: 13_500_000,
        total_tax: 40_500_000, ytd_vat_amount: 27_000_000, ytd_pit_taxable: 400_000_000,
        ytd_pit_amount: 6_000_000,
      },
      warnings: ratio >= 1 ? ["Doanh thu POS đã đạt hoặc vượt ngưỡng."] : [],
      totals: {
        pos_revenue: 1_100_000_000, ledger_revenue: 900_000_000, excluded_revenue: 200_000_000,
        total_orders: 3, included_orders: 1, excluded_orders: 1,
        uninvoiced_orders: 1, uninvoiced_revenue: 50_000_000,
      },
      ytd: {
        year: 2026, status: ratio >= 1 ? "EXCEEDED" : "SAFE", ratio, annual_threshold: header.annual_threshold,
        pos_revenue: 1_100_000_000, ledger_revenue: 900_000_000, excluded_revenue: 200_000_000,
      },
    } });
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Báo cáo", { exact: true }).click();
  await menu.getByText("Sổ S2a-HKD", { exact: true }).click();
  await expect(page.locator(".tl .tl-book-table th", { hasText: "Số hiệu" })).toBeVisible();
  await expect(page.locator(".tl .tl-book-table th", { hasText: "Ngày, tháng" })).toBeVisible();
  await expect(page.locator(".tl .tl-book-table th", { hasText: "Diễn giải" })).toBeVisible();
  await expect(page.locator(".tl .tl-book-table th", { hasText: "Số tiền" })).toBeVisible();
  await expect(page.locator(".tl .tl-book-table")).toContainText("Thuế GTGT phải nộp");
  await expect(page.locator(".tl .tl-book-table")).toContainText("Thuế TNCN phải nộp");
  await expect(page.locator(".tl-metrics")).toHaveCount(0);
  await expect(page.locator(".tl-reconciliation")).toHaveCount(0);
  await expect(page.getByText("Doanh thu POS đã đạt hoặc vượt ngưỡng.")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /Chọn lọc đơn/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Chốt sổ/ })).toHaveCount(0);
  return writes;
}

test("annual threshold rejects malformed amounts without submitting the previous value", async ({ page }) => {
  const writes = await openLedger(page, false);
  await page.getByRole("tab", { name: "Cài đặt", exact: true }).click();
  await expect(page.getByText("Hiển thị phần Chọn lọc đơn")).toHaveCount(0);
  await expect(page.getByText("Lịch sử chốt sổ")).toHaveCount(0);
  const threshold = page.getByLabel(/Ngưỡng doanh thu năm/);
  const save = page.getByRole("button", { name: "Lưu thông tin đầu sổ" });
  await expect(threshold).toHaveValue("1.000.000.000");
  await expect(save).toBeEnabled();
  for (const text of ["800000000.00", "8.00.000.000", "800.000.000,00", "8e8", "-500", "0", " ", ""]) {
    await threshold.fill(text);
    await threshold.blur();
    await expect(threshold).toHaveValue(text);
    await expect(threshold).toHaveAttribute("aria-invalid", "true");
    await expect(save).toBeDisabled();
  }
  await threshold.fill("100.000.000.001");
  await threshold.press("Enter");
  await expect(save).toBeDisabled();
  await expect(threshold).toHaveValue("100.000.000.001");
  expect(writes).toEqual([]);
  await threshold.fill("1 100 000 000 đ");
  await threshold.blur();
  await expect(threshold).toHaveValue("1.100.000.000");
  await save.click();
  await expect(threshold).toHaveValue("1.100.000.000");
  expect(writes).toEqual([{
    business_name: "Ốc 11", tax_code: "", address: "", owner_name: "",
    industry_name: "Dịch vụ ăn uống", vat_rate: 3, pit_rate: 1.5,
    annual_threshold: 1_100_000_000, default_grouping: "DAILY", show_order_selection: false,
  }]);
});

test("annual threshold accepts the minimum and saves the exact grouped upper limit", async ({ page }) => {
  await openLedger(page);
  await page.getByRole("tab", { name: "Cài đặt", exact: true }).click();
  const threshold = page.getByLabel(/Ngưỡng doanh thu năm/);
  const save = page.getByRole("button", { name: "Lưu thông tin đầu sổ" });
  await threshold.fill("1");
  await threshold.blur();
  await expect(save).toBeEnabled();
  await threshold.fill("99900000000");
  await threshold.press("ArrowUp");
  await expect(threshold).toHaveValue("100.000.000.000");
  await threshold.fill("100.000.000.000");
  const sent = page.waitForRequest("**" + base + "/settings");
  await save.click();
  const payload = (await sent).postDataJSON();
  expect(payload.annual_threshold).toBe(100_000_000_000);
  expect(payload.show_order_selection).toBe(true);
  await expect(page.getByText("Doanh thu POS đã đạt hoặc vượt ngưỡng.")).toBeHidden();
});

test("S2a-HKD keeps both CSV exports and prints cleanly without selection, summary, or snapshot UI", async ({ page }) => {
  await openLedger(page, true);
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect(page.getByRole("tab", { name: "Sổ S2a-HKD", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Cài đặt", exact: true })).toBeVisible();
  await expect(page.getByText("Tổng hợp doanh thu theo từng ngày.")).toBeVisible();
  await page.getByRole("button", { name: /Xuất CSV/ }).hover();
  await expect(page.getByText("Xuất sổ S2a-HKD (CSV)")).toBeVisible();
  await expect(page.getByText("Xuất bảng đối chiếu đơn (CSV)")).toBeVisible();

  await page.emulateMedia({ media: "print" });
  await expect(page.locator(".tl .tl-book-table")).toBeVisible();
  await expect(page.locator(".tl .tl-reconciliation")).toHaveCount(0);
  await page.emulateMedia({ media: "screen" });
});

