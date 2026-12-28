import { expect, test } from "@playwright/test";
import fixture from "./fixtures/payment-qr.json" with { type: "json" };

test("first local manager issues a cashier PIN and changes access without resetting it", async ({ page }) => {
  const manager = { id: 1, name: "Trung", role: "MANAGER", active: true };
  const accounts = [manager];
  let setup = true;
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/auth/setup") {
      expect(req.postDataJSON()).toEqual({ name: "Trung", pin: "012345" });
      setup = false;
    }
    if (path === "/api/auth/session" || path === "/api/auth/setup") {
      return route.fulfill({ json: { user: setup ? null : manager, local: true, setup_required: setup } });
    }
    if (path === "/api/auth/accounts/2" && req.method() === "PATCH") {
      expect(req.postDataJSON()).toEqual({ role: "MANAGER" });
      accounts[1] = { ...accounts[1], role: "MANAGER" };
      return route.fulfill({ json: accounts[1] });
    }
    if (path === "/api/auth/accounts") {
      if (req.method() === "POST") {
        expect(req.postDataJSON()).toEqual({ name: "Lan", pin: "001234", role: "CASHIER" });
        accounts.push({ id: 2, name: "Lan", role: "CASHIER", active: true });
        return route.fulfill({ json: accounts[1] });
      }
      return route.fulfill({ json: accounts });
    }
    return route.fulfill({ json: [] });
  });
  await page.goto("/");
  await page.getByLabel("Tên quản lý").fill("Trung");
  await page.getByLabel("Mã PIN", { exact: true }).fill("012345");
  const repeat = page.getByLabel("Nhập lại mã PIN");
  await repeat.fill("111111");
  await page.getByText("Tạo và đăng nhập").click();
  await expect(page.getByRole("alert")).toContainText("chưa khớp");
  await repeat.fill("012345");
  await page.getByText("Tạo và đăng nhập").click();
  await page.locator(".main-menu").getByText("Cài đặt").click();
  await page.getByRole("tab", { name: "Tài khoản & PIN" }).click();
  await page.getByRole("button", { name: /Thêm tài khoản/ }).click();
  await page.getByLabel("Tên tài khoản", { exact: true }).fill("Lan");
  await page.getByText("Tạo ngẫu nhiên").click();
  await expect(page.locator("#login-pin")).toHaveValue(/^[0-9]{6}$/);
  await page.locator("#login-pin").fill("001234");
  await page.getByRole("button", { name: "Tạo tài khoản", exact: true }).click();
  await expect(page.getByRole("button", { name: "Chỉnh sửa" })).toBeInViewport();
  await expect(page.locator("body")).not.toContainText("001234");
  const lan = page.getByRole("row").filter({ hasText: "Lan" });
  await expect(lan).toContainText("Thu ngân");
  await lan.getByRole("button", { name: "Chỉnh sửa" }).click();
  const editor = page.getByRole("dialog");
  await expect(editor.getByRole("radio", { name: "Thu ngân" })).toBeChecked();
  await expect(editor.getByText(/Chỉ dùng POS/)).toBeVisible();
  await editor.getByText("Quản lý", { exact: true }).click();
  await expect(editor.getByText(/Toàn quyền trên POS/)).toBeVisible();
  await expect(editor.locator("#login-pin")).toHaveValue("");
  await editor.getByRole("button", { name: "Lưu thay đổi" }).click();
  await expect(lan).toContainText("Quản lý");
});

test("PIN alone opens the table map, hides management and permits sign out", async ({ page }) => {
  let authenticated = false;
  const calls: string[] = [];
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    calls.push(path);
    if (path === "/api/auth/login") {
      expect(req.postDataJSON()).toEqual({ pin: expect.stringMatching(/^[0-9]{6}$/) });
      if (req.postDataJSON().pin !== "000123") {
        return route.fulfill({ status: 401, json: { detail: "Mã PIN không đúng." } });
      }
      authenticated = true;
    }
    if (path === "/api/auth/logout") authenticated = false;
    if (path.startsWith("/api/auth/")) return route.fulfill({ json: {
      user: authenticated ? { id: 2, name: "Lan", role: "CASHIER" } : null,
      setup_required: false, local: true,
    } });
    if (path === "/api/pos/areas") return route.fulfill({ json: [{ id: 1, name: "Sân" }] });
    if (path === "/api/pos/tables") return route.fulfill({ json: [fixture.table] });
    return route.fulfill({ json: [] });
  });

  await page.goto("/");
  const pin = page.getByLabel("Mã PIN", { exact: true });
  await expect(pin).toBeFocused();
  await expect(pin).toHaveAttribute("inputmode", "numeric");
  await expect(page.locator(".pin-panel button")).toHaveCount(0);
  await page.keyboard.type("12345");
  expect(calls).toEqual(["/api/auth/session"]);
  await page.keyboard.press("6");
  await expect(page.getByRole("alert")).toHaveText("Mã PIN không đúng.");
  await expect(pin).toHaveValue("");
  await expect(pin).toBeFocused();
  await page.keyboard.type("0004");
  await page.keyboard.press("Backspace");
  await expect(pin).toHaveValue("000");
  await page.keyboard.type("123");
  await expect(page.locator(".pos-table")).toBeVisible();
  await expect(page).toHaveURL(/mode=pos/);
  await expect(page.getByText("Tổng quan")).toHaveCount(0);
  await page.locator(".pos-table").click();
  await expect(page.getByText("Tiếp tục order")).toBeVisible();
  await expect(page.getByText("Hủy order")).toHaveCount(0);
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await expect(page.getByText("Lan · Thu ngân")).toBeVisible();
  await expect(page.getByText("Đến Web quản lý")).toHaveCount(0);
  expect(calls).toContain("/api/pos/payment-accounts");
  expect(calls).not.toContain("/api/fund-accounts");
  expect(calls).not.toContain("/api/dashboard/summary");
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Đăng xuất" }).click();
  await expect(pin).toBeVisible();
  await expect(page.locator(".pos-table")).toHaveCount(0);
});
