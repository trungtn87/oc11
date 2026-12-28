import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";

test("manager filters and pages through read-only activity, then retries a failed load", async ({ page }) => {
  let fail = false;
  const requests: URLSearchParams[] = [];
  await page.route("**/api/**", route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (pathname !== "/api/audit-log") return route.fulfill({ json: [] });
    expect(request.method()).toBe("GET");
    expect(request.headers()["x-oc11-channel"]).toBe("MANAGER");
    requests.push(searchParams);
    if (fail) return route.fulfill({ status: 500, json: { detail: "Lỗi đọc nhật ký" } });
    const filtered = searchParams.has("document");
    const second = searchParams.get("page") === "2";
    const items = Array.from({ length: filtered && !second ? 25 : 1 }, (_, i) => ({
      id: i + 1, at: "2026-12-27T07:05:11.000000", action: filtered ? "ORDER_VOID" : "STOCK_ADJUST",
      channel: filtered ? "POS" : "ANDROID", actor: null, request_id: "req-" + i,
      entity_id: String(i + 1), entity_type: filtered ? "ORDER" : "STOCK",
      summary: { code: filtered ? (second ? "BH-026" : "BH-" + i) : "KK01", reason: "Nhập nhầm" },
    }));
    return route.fulfill({ json: { items, total: filtered ? 26 : 1 } });
  });
  await openAsManager(page, "/");
  await page.locator(".main-menu").getByText("Nhật ký thao tác").click();
  const table = page.getByRole("table").last();
  await expect(table).toContainText("KK01");
  await expect(table).toContainText("Android");
  await expect(table).toContainText("27/12/2026 07:05:11");
  await page.getByLabel("Từ ngày").fill("2026-12-01");
  await page.getByLabel("Đến ngày").fill("2026-12-28");
  await page.locator(".audit-filters .ant-select").click();
  await page.locator(".ant-select-item-option").getByText("Hủy đơn", { exact: true }).click();
  await page.getByLabel("Chứng từ").fill(" BH- ");
  await page.getByRole("button", { name: /Lọc$/ }).click();
  await expect(table).toContainText("BH-24");
  await page.locator(".ant-pagination-item-2").click();
  await expect(table).toContainText("BH-026");
  expect(Object.fromEntries(requests.at(-1)!)).toEqual({
    start: "2026-12-01", end: "2026-12-28", action: "ORDER_VOID", document: "BH-", page: "2", page_size: "25",
  });
  await page.locator(".ant-table-row-expand-icon").click();
  await expect(table).toContainText("Mã yêu cầu req-0");
  fail = true;
  await page.getByRole("button", { name: "Xóa lọc" }).click();
  await expect(page.getByText("Lỗi đọc nhật ký")).toBeVisible();
  fail = false;
  await page.getByRole("button", { name: "Làm mới" }).click();
  await expect(table).toContainText("KK01");
  expect(Object.fromEntries(requests.at(-1)!)).toEqual({ page: "1", page_size: "25" });
});

test("POS identifies its requests without opening the manager audit page", async ({ page }) => {
  await page.route("**/api/**", route => route.fulfill({ json: [] }));
  const menu = page.waitForRequest("**/api/pos/tables*");
  await openAsManager(page, "/?mode=pos");
  await page.getByRole("button", { name: /Sơ đồ/ }).click();
  expect((await menu).headers()["x-oc11-channel"]).toBe("POS");
  await expect(page.getByText("Nhật ký thao tác")).toHaveCount(0);
});
