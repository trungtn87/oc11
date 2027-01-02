import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";
import { pageTitles } from "../src/navigation";

test("manager exposes every page once and opens one group at a time", async ({ page }) => {
  await page.context().route("**/api/**", route => route.fulfill({ json: [] }));
  await openAsManager(page, "/");
  const nav = page.getByRole("navigation", { name: "Điều hướng quản lý" });
  await expect(nav.locator("[data-page]")).toHaveCount(3);
  const keys = await nav.locator("[data-page]").evaluateAll(links => links.map(node => node.getAttribute("data-page")));
  const groups = nav.getByRole("button", { expanded: false }).or(nav.getByRole("button", { expanded: true }));
  await expect(groups).toHaveCount(7);
  for (const group of await groups.all()) {
    await group.click();
    await expect(nav.getByRole("group")).toHaveCount(1);
    const links = nav.getByRole("group").locator("[data-page]");
    keys.push(...await links.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-page"))));
  }
  expect(keys.sort()).toEqual(Object.keys(pageTitles).sort());
  expect(await nav.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await nav.getByText("Hàng hóa & kho").click();
  await expect(nav.getByText("Danh sách hàng hóa")).toBeVisible();
  await nav.getByText("Tồn kho thực tế").click();
  await expect(page.getByRole("heading", { name: "Tồn kho thực tế", exact: true })).toBeVisible();
  await expect(page.locator(".topbar-title")).toHaveText("Tồn kho thực tế");
});

test("manager search supports Vietnamese, old ledger names, distinct reports and keyboard selection", async ({ page }) => {
  await page.context().route("**/api/**", route => route.fulfill({ json: [] }));
  await openAsManager(page, "/");
  const nav = page.locator(".main-menu");
  const search = nav.getByLabel("Tìm chức năng");
  await search.fill("TỒN kho");
  await expect(nav.locator("[data-page]")).toHaveCount(2);
  await expect(nav.getByText("Tồn kho thực tế")).toBeVisible();
  await expect(nav.getByText("Báo cáo tồn kho")).toBeVisible();
  await search.fill("tien gui");
  await expect(nav.getByText("Sổ quỹ")).toBeVisible();
  await search.fill("khongco");
  await expect(nav.getByRole("status")).toBeVisible();
  await search.press("Escape");
  await expect(nav.getByText("Cài đặt")).toBeVisible();
  await search.fill("don vi tinh");
  await search.press("Enter");
  await expect(search).toHaveValue("");
  await expect(page.locator(".topbar-title")).toHaveText("Đơn vị tính");
  const group = nav.getByRole("button", { name: "Hàng hóa & kho" });
  if (page.viewportSize()!.width <= 700) {
    await expect(group).toHaveAttribute("aria-expanded", "false");
    await group.click();
  }
  await expect(nav.locator('[aria-current="page"]')).toHaveText("Đơn vị tính");
  await search.fill("bang luong");
  await nav.getByText("Bảng lương").click();
  await expect(page.locator(".topbar-title")).toHaveText("Bảng lương");
});

test("POS utilities work with keyboard, pointer and a short screen", async ({ page }) => {
  await page.context().route("**/api/**", route => route.fulfill({ json: [] }));
  await openAsManager(page, "/?mode=pos");
  const trigger = page.getByRole("button", { name: "Menu", exact: true });
  const popup = page.getByRole("group", { name: "Tiện ích POS" });
  await trigger.press("ArrowDown");
  const buttons = popup.getByRole("button");
  await expect(buttons).toHaveCount(9);
  await expect(buttons.first()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(buttons.last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.getByRole("button", { name: "Sơ đồ", exact: true }).click();
  await expect(popup).toBeHidden();
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 320 });
  await trigger.click();
  await expect(popup).toBeInViewport({ ratio: 1 });
  await buttons.last().click();
  await expect(page.locator("body")).toHaveAttribute("data-pos-theme", "dark");
  const opened = page.context().waitForEvent("page");
  await popup.getByText("Đến Web quản lý").click();
  const manager = await opened;
  await expect(manager.locator(".main-menu")).toBeVisible();
  await expect(popup).toBeHidden();
  await manager.close();
});

test("each POS shortcut closes the popup and opens its original dialog", async ({ page }) => {
  await page.context().route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    const json = path === "/api/pos/attendance/day"
      ? { work_date: "2026-10-05", shift_start: "08:00", default_present: false, default_from: "2027-01-01", rows: [] }
      : path === "/api/pos/salary-advances/today"
        ? { work_date: "2026-10-05", employees: [], accounts: [], advances: [], total_amount: 0 }
        : path === "/api/pos/settings" ? { kitchen_printer_name: "", cashier_printer_name: "" }
        : [];
    return route.fulfill({ json });
  });
  await openAsManager(page, "/?mode=pos");
  const trigger = page.getByRole("button", { name: "Menu", exact: true });
  const popup = page.getByRole("group", { name: "Tiện ích POS" });
  for (const name of ["Chấm công", "Ứng lương", "Chuyển tiền đi chợ", "Nhập hàng nhanh", "Cấu hình in bếp", "Cài đặt máy in"]) {
    await trigger.click();
    await popup.getByRole("button", { name, exact: true }).click();
    await expect(popup).toBeHidden();
    const dialog = page.getByRole("dialog", { name, exact: false });
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toHaveClass(/ant-zoom-/);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();
  }
});
