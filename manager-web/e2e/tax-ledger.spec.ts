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
  const snapshot = {
    id: 9, period_start: period.start, period_end: period.end, grouping_mode: "DAILY",
    book_code: "S2a-HKD", recorded_at: "2026-03-31T23:00:00", header_info: { ...header },
    excluded_orders: 2, excluded_revenue: 300_000_000, ledger_revenue: 800_000_000,
    rows_snapshot: { rows: [] },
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
    if (url.pathname === base + "/snapshots") return route.fulfill({ json: [snapshot] });
    if (url.pathname === base + "/snapshots/9") return route.fulfill({ json: snapshot });
    if (url.pathname === base + "/orders") {
      const items = [
        { id: 1, order_code: "BH01", order_time: period.start, pos_amount: 900_000_000, decision: "INCLUDE", reason: "" },
        { id: 2, order_code: "BH02", order_time: period.start, pos_amount: 200_000_000, decision: "EXCLUDE", reason: "" },
      ];
      const filtered = url.searchParams.get("filter") === "missing_reason" ? items.slice(1) : items;
      return route.fulfill({ json: { items: filtered, total: filtered.length,
        counts: { all: 2, included: 1, excluded: 1, missing_reason: 1 } } });
    }
    if (url.pathname === base + "/orders/2/history") return route.fulfill({ json: [
      { id: 1, old_decision: null, new_decision: "EXCLUDE", changed_at: "2026-03-01 09:00:00", reason: "" }
    ] });
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Báo cáo", { exact: true }).click();
  await menu.getByText("Sổ S2a-HKD", { exact: true }).click();
  await expect(page.locator(".tl-metrics")).toBeVisible();
  await expect(page.locator(".tl .tl-book-table th", { hasText: "Số hiệu" })).toBeVisible();
  await expect(page.locator(".tl .tl-book-table th", { hasText: "Ngày, tháng" })).toBeVisible();
  await expect(page.locator(".tl .tl-book-table th", { hasText: "Diễn giải" })).toBeVisible();
  await expect(page.locator(".tl .tl-book-table th", { hasText: "Số tiền" })).toBeVisible();
  await expect(page.locator(".tl .tl-book-table")).toContainText("Thuế GTGT phải nộp");
  await expect(page.locator(".tl .tl-book-table")).toContainText("Thuế TNCN phải nộp");
  return writes;
}

test("annual threshold rejects malformed amounts without submitting the previous value", async ({ page }) => {
  const writes = await openLedger(page, false);
  await page.getByRole("tab", { name: /Cài đặt & Lịch sử chốt/ }).click();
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
  const ytd = page.locator(".tl-metric").filter({ hasText: "POS lũy kế" });
  await expect(ytd).toContainText("Ngưỡng 1.100.000.000 đ");
  await expect(ytd).toContainText("100.0%");
  expect(writes).toEqual([{
    business_name: "Ốc 11", tax_code: "", address: "", owner_name: "",
    industry_name: "Dịch vụ ăn uống", vat_rate: 3, pit_rate: 1.5,
    annual_threshold: 1_100_000_000, default_grouping: "DAILY", show_order_selection: false,
  }]);
});

test("annual threshold accepts the minimum and saves the exact grouped upper limit", async ({ page }) => {
  await openLedger(page);
  await page.getByRole("tab", { name: /Cài đặt & Lịch sử chốt/ }).click();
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
  expect((await sent).postDataJSON().annual_threshold).toBe(100_000_000_000);
  await expect(page.locator(".tl-metrics")).toContainText("Ngưỡng 100.000.000.000 đ");
  await expect(page.getByText("Doanh thu POS đã đạt hoặc vượt ngưỡng.")).toBeHidden();
});

test("single and bulk exclusions require five trimmed characters before submission", async ({ page }) => {
  await openLedger(page);
  await page.getByRole("tab", { name: /Chọn lọc đơn/ }).click();
  for (const bulk of [false, true]) {
    if (bulk) {
      await page.locator(".tl-panel thead .ant-checkbox-input").check();
      await page.getByRole("button", { name: "Loại khỏi sổ" }).click();
    } else {
      await page.getByRole("switch", { name: "Đưa đơn BH01 vào sổ" }).click();
    }
    const reason = page.getByLabel("Lý do loại đơn", { exact: false });
    const confirm = page.getByRole("button", { name: "Xác nhận loại" });
    await expect(confirm).toBeDisabled();
    await reason.fill("  1234  ");
    await expect(confirm).toBeDisabled();
    await reason.fill("  12345  ");
    const sent = page.waitForRequest("**" + base + (bulk ? "/orders/bulk" : "/orders/1"));
    await confirm.click();
    expect((await sent).postDataJSON()).toEqual({
      decision: "EXCLUDE", reason: "12345", ...(bulk ? { order_ids: [1, 2] } : {})
    });
    await expect(confirm).toBeHidden();
  }
});

test("missing reason filter and decision history support older exclusions", async ({ page }) => {
  await openLedger(page);
  await page.getByRole("tab", { name: /Chọn lọc đơn/ }).click();
  await page.getByText("Thiếu lý do (1)").click();
  await expect(page.locator(".tl-panel .ant-table-tbody")).not.toContainText("BH01");
  const save = page.getByRole("button", { name: "Lưu lý do hoặc ghi chú BH02" });
  await expect(save).toBeDisabled();
  await page.getByRole("button", { name: "Lịch sử", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Trước nâng cấp → Loại khỏi sổ");
  await page.getByRole("dialog").getByRole("button", { name: "Đóng" }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await page.getByLabel("Lý do hoặc ghi chú BH02", { exact: true }).fill("Đã đối chiếu");
  const sent = page.waitForRequest("**" + base + "/orders/2");
  await save.click();
  expect((await sent).postDataJSON()).toEqual({ decision: "EXCLUDE", reason: "Đã đối chiếu" });
});

test("hidden selection keeps POS threshold and prints live and saved exclusions separately", async ({ page }) => {
  await openLedger(page, false);
  await expect(page.getByRole("tab", { name: /Chọn lọc đơn/ })).toHaveCount(0);
  const card = page.locator(".tl-metric").filter({ hasText: "POS lũy kế" });
  await expect(card).toContainText("1.100.000.000 đ");
  await expect(card).toContainText("110.0%");
  await expect(page.locator(".tl-metrics")).toContainText("1 đơn đã loại");
  await expect(page.locator(".tl-metrics")).toContainText("1 đơn chưa vào sổ");
  const live = page.locator(".tl .tl-reconciliation");
  await page.emulateMedia({ media: "print" });
  await expect(live).toBeVisible();
  await expect(live).toContainText("Đã loại 1 đơn · Tổng tiền đã loại 200.000.000 đ");
  await expect(live).toContainText("Chưa có hóa đơn 1 đơn, 50.000.000 đ");
  await page.emulateMedia({ media: "screen" });
  await page.getByRole("tab", { name: /Cài đặt & Lịch sử chốt/ }).click();
  await page.getByRole("button", { name: "Xem / In lại" }).click();
  const saved = page.locator(".tl-snapshot-modal .tl-reconciliation");
  await expect(saved).toContainText("Đã loại 2 đơn · Tổng tiền đã loại 300.000.000 đ");
  await expect(saved).not.toContainText("Chưa có hóa đơn");
  await page.emulateMedia({ media: "print" });
  await expect(saved).toBeVisible();
  await expect(live).toBeHidden();
});
