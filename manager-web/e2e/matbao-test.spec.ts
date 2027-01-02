import { expect, test } from "@playwright/test";
import { openAsManager } from "./signedIn";

test("Mắt Bão DEMO confirms once, then reconciles a lost response by reference", async ({ page }) => {
  const base = "/api/einvoice/matbao-test";
  const ref = "OC110000000000000001";
  const run = {
    ref, day: "2026-12-29", phase: "READY", number: null,
    payload: { NMua_Ten: "Khách lẻ mẫu OC11 DEMO", TgTTTBSo: 310000, DSHHDVu: [
      { THHDVu: "Mực hấp", SLuong: 2, DVTinh: "kg", DGia: 150000, TgTien: 300000 },
      { THHDVu: "Phụ thu món Sốt", SLuong: 1, DVTinh: "Lần", DGia: 3000, TgTien: 3000 },
      { THHDVu: "Phụ thu Dịch vụ", SLuong: 1, DVTinh: "Lần", DGia: 7000, TgTien: 7000 },
    ] },
  };
  let sent = 0;
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (!path.startsWith(base)) return route.fulfill({ json: [] });
    if (path === base + "/login") {
      expect(req.postDataJSON()).toEqual({ MST: "test", TDNhap: "user", MKhau: "secret" });
      return route.fulfill({ json: { key: "local", history: [], valid_year: true, remaining: 2 } });
    }
    expect(req.headers()["x-oc11-matbao"]).toBe("local");
    if (path === base + "/runs") return route.fulfill({ json: run });
    if (path === base + "/runs/" + ref + "/issue") {
      expect(req.postDataJSON()).toEqual({ confirm: "2C26MTT" });
      sent++;
      return route.fulfill({ status: 502, json: { detail: "Mất kết nối" } });
    }
    if (path.endsWith("/files/xml")) return route.fulfill({ contentType: "application/xml", body: "<HDon/>" });
    return route.fulfill({ json: { ...run, phase: "NUMBERED", number: 88, tax_status: 4, tax_code: "M2-26-TEST" } });
  });
  await openAsManager(page, "/");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await page.getByRole("tab", { name: "Kết nối HĐĐT" }).click();
  await button("Thử Mắt Bão 2C26MTT").click();
  await page.getByLabel("MST DEMO").fill("test");
  await page.getByLabel("Tên đăng nhập API").fill("user");
  await page.getByLabel("Mật khẩu API DEMO").fill("secret");
  await button("Kết nối Mắt Bão DEMO").click();
  await button("Xem trước dữ liệu giả").click();
  await expect(page.getByText("310.000 đ", { exact: true })).toBeVisible();
  await button("Phát hành thử 2C26MTT").click();
  await expect(button("Xác nhận phát hành thử")).toBeVisible();
  expect(sent).toBe(0);
  await button("Xác nhận phát hành thử").click();
  await expect(page.getByText("Mất kết nối")).toBeVisible();
  await expect(button("Phát hành thử 2C26MTT")).toHaveCount(0);
  await button("Tra trạng thái").click();
  await expect(page.getByText("Đã cấp mã/tiếp nhận")).toBeVisible();
  const download = page.waitForEvent("download");
  await button("Tải XML").click();
  expect((await download).suggestedFilename()).toBe("OC11-DEMO-2C26MTT-88.xml");
  expect(sent).toBe(1);
});

test("Settings saves einvoice.env config locally and tests connection", async ({ page }) => {
  let cfg = {
    mode: "DEMO",
    api_url: "https://demo-api-hddt.matbao.in:11443/api/",
    tax_code: "",
    username: "",
    template_code: "2",
    invoice_series: "C26MTT",
    has_password: false,
    ready: false,
    env_path: "D:\\OC11\\data\\einvoice.env",
    file_exists: false,
  };
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/einvoice/settings") {
      return route.fulfill({ json: { enabled: true, seller_name: "Ốc 11", company_tax_code: "004087006348", seller_address: "Cao Bằng", connection_id: null } });
    }
    if (path === "/api/einvoice/matbao-config") {
      if (req.method() === "PUT") {
        const body = req.postDataJSON() as Record<string, unknown>;
        expect(body).toMatchObject({
          mode: "PRODUCTION",
          api_url: "https://api-hddt.matbao.in/api/",
          tax_code: "004087006348",
          username: "api_user",
          password: "secret",
          template_code: "2",
          invoice_series: "C26MHS",
        });
        cfg = { ...cfg, mode: "PRODUCTION", api_url: "https://api-hddt.matbao.in/api/", tax_code: "004087006348", username: "api_user", invoice_series: "C26MHS", has_password: true, ready: true, file_exists: true };
      }
      return route.fulfill({ json: cfg });
    }
    if (path === "/api/einvoice/matbao-config/test") {
      return route.fulfill({ json: { ok: true, mode: "PRODUCTION", api_url: cfg.api_url, template_code: "2", invoice_series: "C26MHS", year: "2026", remaining: 320 } });
    }
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await page.getByRole("tab", { name: "Kết nối HĐĐT" }).click();
  await expect(page.getByText("Cấu hình API Mắt Bão cục bộ (einvoice.env)")).toBeVisible();
  await page.locator(".ant-select-selector").filter({ hasText: "Thử nghiệm (DEMO)" }).click();
  await page.locator(".ant-select-item-option").filter({ hasText: "Chính thức (PRODUCTION)" }).click();
  await page.getByLabel("URL API Mắt Bão").fill("https://api-hddt.matbao.in/api/");
  await page.getByLabel("Ký hiệu").fill("C26MHS");
  await page.getByLabel("MST người bán").fill("004087006348");
  await page.getByLabel("Tên đăng nhập API").fill("api_user");
  await page.getByLabel("Mật khẩu API").fill("secret");
  await page.getByRole("button", { name: "Lưu vào einvoice.env", exact: true }).click();
  await expect(page.getByText("Đã cấu hình đủ")).toBeVisible();
  await page.getByRole("button", { name: "Kiểm tra kết nối", exact: true }).click();
  await expect(page.getByText(/còn 320 số hóa đơn/)).toBeVisible();
});
