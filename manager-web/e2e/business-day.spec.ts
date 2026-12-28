import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";

test("Manager sets the cutoff and keeps the tax ledger on the calendar day", async ({ page }) => {
  let cutoff = "00:00";
  const requests: string[] = [];
  await page.route("**/api/**", (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === "/api/settings/business-day") {
      if (req.method() === "PUT") {
        cutoff = req.postDataJSON().business_day_cutoff;
        requests.push(cutoff);
      }
      return route.fulfill({ json: {
        business_day_cutoff: cutoff,
        business_day: cutoff === "04:00" ? "2026-01-31" : "2026-02-01",
        calendar_day: "2026-02-01",
        now: "2026-02-01T03:15:00+07:00",
      } });
    }
    if (url.pathname === "/api/reports/closing") {
      return route.fulfill({ json: {
        day: url.searchParams.get("day"), accounts: [], totals: {}, history: [],
        open_orders: [], is_closed: false, token: "x".repeat(64),
      } });
    }
    if (url.pathname.startsWith("/api/reports/tax-ledger/")) {
      return route.fulfill({ status: 503, json: { detail: "Không có dữ liệu thử nghiệm." } });
    }
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  const chip = page.locator(".today-chip");
  await expect(chip).toContainText("1/2/2026");
  await menu.getByText("Cài đặt", { exact: true }).click();
  await page.getByRole("tab", { name: "Ngày kinh doanh" }).press("Enter");
  const input = page.getByLabel("Giờ kết ngày", { exact: true });
  const save = page.getByRole("button", { name: "Lưu giờ kết ngày" });
  await expect(input).toHaveValue("00:00");
  await input.fill("08:01");
  await expect(save).toBeDisabled();
  await input.fill("04:00");
  await save.click();
  await expect(chip).toContainText("31/1/2026");
  expect(requests).toEqual(["04:00"]);

  await page.reload();
  await expect(chip).toContainText("31/1/2026");
  await menu.getByText("Báo cáo", { exact: true }).click();
  const closing = page.waitForRequest((req) => req.url().includes("/api/reports/closing?"));
  await menu.getByText("Chốt ngày", { exact: true }).click();
  expect(new URL((await closing).url()).searchParams.get("day")).toBe("2026-01-31");
  // On narrow screens selecting a report folds the group to make room for its contents.
  if (page.viewportSize()!.width <= 700) {
    await menu.getByRole("button", { name: "Báo cáo", expanded: false }).click();
  }
  const tax = page.waitForRequest((req) => req.url().includes("/api/reports/tax-ledger/summary?"));
  await menu.getByText("Sổ S1a-HKD", { exact: true }).click();
  expect(new URL((await tax).url()).searchParams.get("end")).toBe("2026-02-01");
  await expect(page.getByText(/Sổ S1a-HKD tính theo ngày lịch từ 00:00.*04:00/)).toBeVisible();
});
