import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";

test("restore requires confirmation, remains pending after reload and can be cancelled", async ({ page }) => {
  const name = "oc11_2026-12-24.db";
  const file = {
    name, modified_at: "2026-12-24T21:00:00", size_bytes: 123456, user_version: 1,
    quick_check: "ok", error: null, order_count: 52, latest_order_date: "2026-12-24"
  };
  const posts: unknown[] = [];
  let pending: string | null = null;
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/backup/status") return route.fulfill({ json: { folder: "Local", pending_restore: pending } });
    if (path === "/api/backup/files") return route.fulfill({ json: [
      file, { ...file, name: "oc11_latest.db", error: "Tệp bị hỏng", quick_check: null }
    ] });
    if (path === "/api/backup/restore") {
      if (request.method() === "POST") {
        posts.push(request.postDataJSON());
        pending = name;
      } else if (request.method() === "DELETE") {
        pending = null;
      }
      return route.fulfill({ json: { pending_restore: pending } });
    }
    return route.fulfill({ json: [] });
  });
  const openSettings = async () => {
    await openAsManager(page, "/");
    await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
    await page.getByRole("tab", { name: "Sao lưu dữ liệu" }).click();
  };
  await openSettings();
  const restore = page.getByRole("row").filter({ hasText: name }).getByRole("button", { name: "Khôi phục" });
  await expect(page.getByRole("row").filter({ hasText: "Tệp bị hỏng" }).getByRole("button")).toBeDisabled();
  await restore.click();
  const modal = page.getByRole("dialog");
  await expect(modal).toContainText("Dữ liệu phát sinh sau thời điểm sao lưu sẽ không còn");
  const submit = modal.getByRole("button", { name: "Xác nhận khôi phục" });
  const input = modal.getByRole("textbox");
  await input.fill("KHOI");
  await expect(submit).toBeDisabled();
  await modal.getByRole("button", { name: "Quay lại" }).click();
  await expect(modal).toBeHidden();
  expect(posts).toEqual([]);
  await restore.click();
  await expect(input).toHaveValue("");
  await input.fill("KHOI PHUC");
  await submit.click();
  const notice = page.getByText("Đóng và mở lại OC11 để hoàn tất");
  await expect(notice).toBeVisible();
  expect(posts).toEqual([{ file: name, confirm: "KHOI PHUC" }]);
  await openSettings();
  await expect(notice).toBeVisible();
  await expect(restore).toBeDisabled();
  await page.getByRole("button", { name: "Hủy yêu cầu khôi phục" }).click();
  await expect(notice).toBeHidden();
  await expect(restore).toBeEnabled();
  expect(pending).toBeNull();
});

test("cashier downloads diagnostics and can retry after access is denied", async ({ page }) => {
  let allowed = false;
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/backup/diagnostics") {
      expect(route.request().headers()["x-oc11-local"]).toBe("1");
      if (!allowed) return route.fulfill({ status: 403, json: { detail: "Chỉ mở trên máy thu ngân." } });
      return route.fulfill({ contentType: "application/zip", body: Buffer.from("PK\x05\x06" + "\0".repeat(18)) });
    }
    if (path === "/api/backup/status") return route.fulfill({ json: { folder: "Local" } });
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await page.getByRole("tab", { name: "Sao lưu dữ liệu" }).click();
  const button = page.getByRole("button", { name: "Tải gói chẩn đoán" });
  await button.click();
  await expect(page.locator(".ant-message-error")).toHaveText("Chỉ mở trên máy thu ngân.");
  allowed = true;
  const download = page.waitForEvent("download");
  await button.click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("oc11-diagnostics.zip");
  expect(await file.failure()).toBeNull();
});
