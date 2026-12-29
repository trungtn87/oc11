import { expect, test, type Page } from "@playwright/test";
import { openAsManager } from "./signedIn";

async function openEmployees(page: Page) {
  const employee = {
    id: "NV01", name: "Nguyễn An", start_date: "2025-01-01", is_active: true,
    monthly_salary: 9000000, upcoming_month: "2027-01-01", upcoming_salary: 0,
  };
  const stopped = {
    ...employee, id: "NV02", name: "Trần Lan", is_active: false, upcoming_month: null, upcoming_salary: null,
  };
  const writes: unknown[] = [];
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/employees" && req.method() === "GET") return route.fulfill({ json: [employee, stopped] });
    if (path.startsWith("/api/employees")) {
      writes.push({ method: req.method(), path, data: req.postDataJSON() });
      return route.fulfill({ json: employee });
    }
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Nhân viên", { exact: true }).click();
  await menu.getByText("Danh sách nhân viên", { exact: true }).click();
  const dialog = page.getByRole("dialog");
  const open = async (button: string) => {
    await page.getByRole("button", { name: button, exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toHaveClass(/ant-zoom-/);
  };
  return {
    open, dialog, writes, salary: dialog.getByRole("spinbutton"),
    name: dialog.getByLabel("Họ và tên"), save: dialog.getByRole("button", { name: "Lưu", exact: true }),
  };
}

test("creating an employee uses the corrected VND salary, never an older or malformed value", async ({ page }) => {
  const { open, dialog, writes, salary, name, save } = await openEmployees(page);
  await open("+ Thêm nhân viên");
  await dialog.getByLabel("Mã nhân viên").fill("NV03");
  await name.fill("Lê Hà");
  const start = await dialog.locator("input[type=date]").inputValue();
  await salary.fill("8000000");
  await salary.fill("9.000.000");
  await salary.blur();
  await expect(salary).toHaveValue("9.000.000");
  await expect(save).toBeEnabled();
  await salary.fill("1000000000001");
  await salary.blur();
  await expect(salary).toHaveValue("1.000.000.000.001");
  await expect(save).toBeDisabled();
  for (const text of ["9 000 000,00", "-9000000", "9e6", "9.00.000", "9tr", "9007199254740993", " ", ""]) {
    await salary.fill(text);
    await salary.blur();
    await expect(salary).toHaveValue(text);
    await expect(salary).toHaveAttribute("aria-invalid", "true");
    await expect(save).toBeDisabled();
  }
  await name.press("Enter");
  await expect(dialog).toBeVisible();
  expect(writes).toEqual([]);
  await salary.fill("9 000 000 đ");
  await salary.blur();
  await expect(salary).toHaveValue("9.000.000");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([{ method: "POST", path: "/api/employees",
    data: { code: "NV03", name: "Lê Hà", start_date: start, monthly_salary: 9000000 } }]);
});

test("scheduled zero survives cancel and a corrected salary can reach the allowed maximum", async ({ page }) => {
  const { open, dialog, writes, salary, save } = await openEmployees(page);
  await open("Nguyễn An");
  await expect(salary).toHaveValue("0");
  await expect(save).toBeEnabled();
  await salary.fill("-5000");
  await salary.blur();
  await expect(salary).toHaveValue("-5000");
  await expect(save).toBeDisabled();
  await dialog.getByRole("button", { name: "Hủy" }).click();
  await expect(dialog).toBeHidden();
  await open("Nguyễn An");
  await expect(salary).toHaveValue("0");
  await salary.fill("1.000.000.000.001");
  await expect(save).toBeDisabled();
  await salary.fill("1.000.000.000.000");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([{ method: "PUT", path: "/api/employees/NV01",
    data: { name: "Nguyễn An", monthly_salary: 1000000000000 } }]);
});

test("renaming an inactive employee preserves their locked salary", async ({ page }) => {
  const { open, dialog, writes, salary, name, save } = await openEmployees(page);
  await open("Trần Lan");
  await expect(salary).toBeDisabled();
  await expect(salary).toHaveValue("9.000.000");
  await name.fill("Trần Thị Lan");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([{ method: "PUT", path: "/api/employees/NV02",
    data: { name: "Trần Thị Lan", monthly_salary: 9000000 } }]);
});
