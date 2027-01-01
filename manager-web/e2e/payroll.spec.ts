import { expect, test } from "@playwright/test";
import { openAsManager } from "./signedIn";

test("a day is full by default; only the edited person is saved and an advance is paid from a fund", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2027-01-02T10:00:00+07:00"));
  const day = (employee_id: string, work_date: string) => ({
    employee_id, employee_name: employee_id, work_date, state: "UNRECORDED", clock_in: null, clock_out: null,
    paid_minutes: null, source: null, shift_start: "08:00", revision: 0,
  });
  const person = (id: string, name: string) => ({
    employee_id: id, employee_name: name, monthly_salary: 9_000_000, total_minutes: 960, pending_days: 0,
    amount: 600_000, minutes_days_1_to_30: 960, minutes_day_31: 0, attendance: [],
    days: [day(id, "2027-01-01"), day(id, "2027-01-02")], advances: [], advance_total: 0, remaining: 600_000,
  });
  const writes: { path: string; data: Record<string, unknown> }[] = [];
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() !== "GET") {
      writes.push({ path, data: req.postDataJSON() });
      return route.fulfill({ json: {} });
    }
    if (path === "/api/payroll") return route.fulfill({ json: {
      month: "2027-01", today: "2027-01-02", shift_start: "08:00", default_from: "2027-01-01",
      rows: [person("NV01", "Nguyễn An"), person("NV02", "Lê Hùng")], total_amount: 1_200_000, total_advance: 0,
    } });
    if (path === "/api/fund-accounts") return route.fulfill({ json: [
      { id: 7, name: "Két quầy", type: "CASH", current_balance: 2_000_000, is_active: true, is_default: true },
    ] });
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Nhân viên", { exact: true }).click();
  await menu.getByText("Bảng lương", { exact: true }).click();

  await page.getByRole("button", { name: "02/01/2027 · Đủ 2 người" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("group", { name: "Lê Hùng" }).getByRole("button", { name: "Đi muộn" }).click();
  await expect(dialog.getByText("Vào lúc 08:30")).toBeVisible();
  await dialog.getByRole("button", { name: "Lưu ngày này" }).click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([{ path: "/api/attendance/2027-01-02", data: { entries: [{
    employee_id: "NV02", expected_revision: 0, state: "PRESENT",
    clock_in: "2027-01-02T08:30", clock_out: "2027-01-02T16:00",
  }] } }]);

  await page.getByRole("button", { name: "Ứng lương", exact: true }).click();
  await dialog.getByRole("combobox", { name: "Nhân viên" }).click();
  await page.getByTitle("Lê Hùng · NV02").click();
  await dialog.getByLabel("Số tiền ứng").fill("500.000");
  await dialog.getByRole("button", { name: "Ứng và trừ quỹ" }).click();
  await expect(dialog.getByText("Đã ghi phiếu chi và trừ vào Két quầy.")).toBeVisible();
  expect(writes[1].path).toBe("/api/fund-transactions");
  expect(writes[1].data).toMatchObject({
    employee_id: "NV02", amount: 500_000, fund_account_id: 7, account_type: "CASH",
    direction: "OUT", transaction_type: "NORMAL", transaction_time: "2027-01-02T10:00",
  });
});
