import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

async function openCatalog(page: Page) {
  const group = { id: 1, name: "Đồ uống", is_active: true };
  const units = [{ id: 1, name: "lon", is_active: true }, { id: 2, name: "thùng", is_active: true }];
  const item = {
    id: 1, name: "Bia", item_group_id: 1, item_group_name: group.name, is_active: true, is_stock_tracked: true,
    default_unit_id: 2, default_unit_name: "thùng", smallest_unit_id: 1, smallest_unit_name: "lon",
    min_stock_quantity: 24, target_stock_quantity: 36,
    conversions: units.map(u => ({ unit_id: u.id, quantity_in_smallest_unit: u.id === 2 ? 24 : 1, is_active: true })),
  };
  const saves: unknown[] = [];
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/units") return route.fulfill({ json: units });
    if (path === "/api/item-groups") return route.fulfill({ json: [group] });
    if (path === "/api/items" && req.method() === "POST") {
      saves.push(req.postDataJSON());
      return route.fulfill({ status: 201, json: { id: 2, ...req.postDataJSON() } });
    }
    if (path === "/api/items") return route.fulfill({ json: [item] });
    if (path === "/api/items/1" && req.method() === "PUT") {
      saves.push(req.postDataJSON());
      return route.fulfill({ json: Object.assign(item, req.postDataJSON()) });
    }
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Hàng hóa & kho", { exact: true }).click();
  await menu.getByText("Danh sách hàng hóa").click();
  const edit = page.getByRole("button", { name: "Sửa", exact: true });
  return { edit, saves };
}

test("manager edits reorder levels in the default unit and can clear them", async ({ page }) => {
  const { edit, saves } = await openCatalog(page);
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "Sửa hàng hóa" });
  const min = dialog.getByLabel("Tồn tối thiểu (thùng)");
  const target = dialog.getByLabel("Tồn mục tiêu (thùng)");
  const save = dialog.getByRole("button", { name: /Lưu$/ });
  await expect(min).toHaveValue("1");
  await expect(target).toHaveValue("1.5");
  await min.fill("2");
  await save.click();
  await expect(page.getByText("Tồn mục tiêu phải lớn hơn hoặc bằng tồn tối thiểu.")).toBeVisible();
  expect(saves).toHaveLength(0);
  await target.fill("2.5");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves).toEqual([expect.objectContaining({ min_stock_quantity: 48, target_stock_quantity: 60 })]);
  await edit.click();
  await expect(min).toHaveValue("2");
  await min.clear();
  await target.clear();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves[1]).toMatchObject({ min_stock_quantity: null, target_stock_quantity: null });
});

test("comma reorder levels keep their quantities when the default pack changes", async ({ page }) => {
  const { edit, saves } = await openCatalog(page);
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "Sửa hàng hóa" });
  const min = dialog.getByLabel("Tồn tối thiểu (thùng)");
  const target = dialog.getByLabel("Tồn mục tiêu (thùng)");
  const save = dialog.getByRole("button", { name: /Lưu$/ });
  await min.clear();
  await min.pressSequentially("1,5");
  await target.fill("2,5");
  await target.blur();
  await expect(min).toHaveValue("1,5");
  await expect(target).toHaveValue("2,5");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves[0]).toMatchObject({ min_stock_quantity: 36, target_stock_quantity: 60 });
  await edit.click();
  await expect(min).toHaveValue("1.5");
  await expect(target).toHaveValue("2.5");
  await target.fill("3,5");
  const factor = dialog.getByLabel("Hệ số quy đổi thùng");
  await factor.clear();
  await expect(save).toBeDisabled();
  await factor.fill("12");
  await expect(min).toHaveValue("3");
  await expect(target).toHaveValue("7");
  await dialog.locator(".ant-select:has(#default_unit_id) .ant-select-selector").click();
  await page.locator(".ant-select-item-option:visible").filter({ hasText: /^lon$/ }).click();
  await expect(dialog.getByLabel("Tồn tối thiểu (lon)")).toHaveValue("36");
  await expect(dialog.getByLabel("Tồn mục tiêu (lon)")).toHaveValue("84");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves[1]).toMatchObject({ default_unit_id: 1, min_stock_quantity: 36, target_stock_quantity: 84 });
});

test("invalid stock levels cannot reuse saved numbers or clear a warning", async ({ page }) => {
  const { edit, saves } = await openCatalog(page);
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "Sửa hàng hóa" });
  const save = dialog.getByRole("button", { name: /Lưu$/ });
  const min = dialog.getByLabel("Tồn tối thiểu (thùng)");
  const target = dialog.getByLabel("Tồn mục tiêu (thùng)");
  for (const value of ["1,5x", "-1", "1,2.3", "1e3", "2,", "9007199254740993", "900719925474099", " "]) {
    await min.fill(value);
    await min.blur();
    await expect(min).toHaveValue(value);
    await expect(min).toHaveAttribute("aria-invalid", "true");
    await expect(save).toBeDisabled();
  }
  await min.fill("0");
  await target.fill("2 thùng");
  await target.press("Enter");
  await expect(target).toHaveAttribute("aria-invalid", "true");
  await expect(save).toBeDisabled();
  expect(saves).toEqual([]);
  await target.clear();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(saves).toEqual([expect.objectContaining({ min_stock_quantity: 0, target_stock_quantity: null })]);
});

test("new items accept decimal reorder levels with either separator", async ({ page }) => {
  const { saves } = await openCatalog(page);
  await page.getByRole("button", { name: /Thêm hàng hóa/ }).click();
  const dialog = page.getByRole("dialog", { name: "Thêm hàng hóa" });
  await dialog.getByLabel("Tên hàng hóa").fill("Nước cốt");
  await dialog.getByLabel("Tồn tối thiểu (lon)").fill("0,25");
  await dialog.getByLabel("Tồn mục tiêu (lon)").fill("1.5");
  await dialog.getByRole("button", { name: /Lưu$/ }).click();
  await expect(dialog).toBeHidden();
  expect(saves).toEqual([expect.objectContaining({ min_stock_quantity: 0.25, target_stock_quantity: 1.5 })]);
});

test("manager dashboard links to a read-only supplier list with text and CSV export", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const writes: string[] = [];
  const row = {
    item_id: 1, item_name: "Bia", stock_quantity: -2, min_stock_quantity: 0, target_stock_quantity: 23,
    smallest_unit_name: "lon", needed_quantity: 25, average_daily_usage: 2,
    last_purchase_unit_name: "thùng", last_purchase_conversion_factor: 24,
    last_purchase_unit_price: 240000, suggested_quantity: 2, supplier_id: 1, supplier_name: "Hà Nội",
  };
  let result = "rows";
  await page.route("**/api/**", route => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    if (request.method() !== "GET") writes.push(pathname);
    if (pathname === "/api/dashboard/summary") return route.fulfill({ json: {
      from_date: searchParams.get("from_date"), to_date: searchParams.get("to_date"), as_of: "2026-06-14T11:00",
      sales: { count: 0, revenue: 0, collected: 0, debt_count: 0, debt: 0 },
      purchases: { count: 0, total: 0, paid: 0, debt_count: 0, debt: 0 }, cash: { income: 0, expense: 0 },
      accounts: [], funds: { count: 0, balance: 0 }, stock: { positive: 1, zero: 1, negative: 1, estimated_value: 0 },
      recent_receipts: [], recent_transactions: [], alerts: [], reorder_count: 3,
    } });
    if (pathname === "/api/inventory/reorder") {
      if (result === "error") return route.fulfill({ status: 503, json: { detail: "Không đọc được kho" } });
      return route.fulfill({ json: result === "empty" ? [] : [
        row, { ...row, item_id: 2, item_name: "Nước ngọt" },
        { ...row, item_id: 3, item_name: '=Hàng,"thử"', supplier_id: null, supplier_name: null,
          last_purchase_unit_name: null, last_purchase_conversion_factor: null,
          last_purchase_unit_price: null, suggested_quantity: null, average_daily_usage: null },
      ] });
    }
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  await page.getByRole("button", { name: "3 mặt hàng sắp hết" }).click();
  const group = page.getByRole("region", { name: "Hà Nội" });
  await expect(group).toContainText("2 thùng");
  await expect(group).toContainText("240.000 đ/thùng");
  await expect(group).toContainText("-2 lon");
  await expect(group).toContainText("Nước ngọt");
  await expect(page.getByRole("region", { name: "Chưa có nhà cung cấp" })).toContainText("Thiếu 25 lon");
  await group.getByRole("button", { name: /Sao chép/ }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("Hà Nội\n- Bia · 2 thùng\n- Nước ngọt · 2 thùng");
  await page.getByRole("button", { name: /Sao chép tất cả/ }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("Chưa có nhà cung cấp");
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: /Xuất CSV/ }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("can-dat-hang.csv");
  const csv = await readFile(await download.path(), "utf8");
  expect(csv).toContain('"Hà Nội","Bia","lon","-2","0","23","25","2","thùng","24","240000","2"');
  expect(csv).toContain(`"'=Hàng,""thử"""`);
  result = "error";
  await page.getByRole("button", { name: /Làm mới/ }).click();
  await expect(page.getByText("Không đọc được kho")).toBeVisible();
  await expect(page.getByRole("button", { name: /Xuất CSV/ })).toBeDisabled();
  result = "empty";
  await page.getByRole("button", { name: /Làm mới/ }).click();
  await expect(page.getByText("Chưa có mặt hàng nào chạm mức tối thiểu.")).toBeVisible();
  expect(writes).toEqual([]);
});
