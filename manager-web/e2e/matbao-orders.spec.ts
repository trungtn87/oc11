import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";

test("Mắt Bão 2D previews a paid sale and never reissues a numbered run", async ({ page }) => {
  const base = "/api/einvoice/matbao-test";
  const sale = { id: 17, order_code: "BH000017", version: 9, paid_at: "2026-12-29T19:00:00",
    total_amount: 235000, payment_method: "BANK" };
  const run = { sales_order_id: sale.id, order_code: sale.order_code, day: "2026-12-29",
    ref: "OC110000000000000017", received: 234000, phase: "READY",
    payload: { HTTToan: "CK", NMua_Ten: "Khách lẻ mẫu OC11 DEMO", TgTTTBSo: 235000, DSHHDVu: [
      { THHDVu: "Mực hấp", SLuong: 1.5, DVTinh: "kg", DGia: 150000, TgTien: 225000 },
      { THHDVu: "Phụ thu món · Sốt", SLuong: 1, DVTinh: "Lần", DGia: 3000, TgTien: 3000 },
      { THHDVu: "Phụ thu đơn · Dịch vụ", SLuong: 1, DVTinh: "Lần", DGia: 7000, TgTien: 7000 },
    ] } };
  const issued = { ...run, number: 89, phase: "NUMBERED" };
  let writes = 0;
  await page.route("**/api/**", route => {
    const req = route.request();
    const uri = new URL(req.url());
    if (uri.pathname === "/api/einvoice/records") return route.fulfill({ json: { rows: [], total: 0, providers: [] } });
    if (!uri.pathname.startsWith(base)) return route.fulfill({ json: [] });
    const path = uri.pathname.slice(base.length);
    if (path === "/login") {
      expect(uri.searchParams.get("orders")).toBe("true");
      return route.fulfill({ json: { key: "local", valid_year: true, remaining: 2, history: [], orders: [sale] } });
    }
    expect(req.headers()["x-oc11-matbao"]).toBe("local");
    if (path === "/order-runs") {
      expect(req.postDataJSON()).toEqual({ order_id: sale.id, order_version: sale.version });
      return route.fulfill({ json: run });
    }
    if (path === "/runs/" + run.ref + "/issue") {
      writes++;
      expect(req.postDataJSON()).toEqual({ confirm: "2C26MTT", confirm_order_id: 17 });
      return route.fulfill({ json: issued });
    }
    if (path.endsWith("/refresh")) return route.fulfill({ json: { ...issued, tax_status: 4, tax_code: "M2-26-TEST" } });
    return route.fulfill({ json: {} });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();
  await button("Thử Mắt Bão từ đơn bán").click();
  await page.getByLabel("MST DEMO").fill("test");
  await page.getByLabel("Tên đăng nhập API").fill("user");
  await page.getByLabel("Mật khẩu API DEMO").fill("secret");
  await button("Kết nối Mắt Bão DEMO").click();
  await page.getByRole("combobox", { name: "Đơn đã thu tiền" }).fill(sale.order_code);
  await page.locator(".ant-select-item-option").filter({ hasText: sale.order_code }).click();
  await button("Xem trước đơn bán").click();
  await expect(page.getByText("1,5 kg")).toBeVisible();
  await expect(page.getByText(/Thực thu 234.000 đ/)).toBeVisible();
  await expect(page.getByText("235.000 đ", { exact: true })).toBeVisible();
  await button("Phát hành thử 2C26MTT").click();
  await button("Quay lại").click();
  expect(writes).toBe(0);
  await button("Phát hành thử 2C26MTT").click();
  await button("Xác nhận phát hành thử").click();
  await button("Tra trạng thái").click();
  await expect(page.getByText(/Mã CQT DEMO · M2-26-TEST/)).toBeVisible();
  await expect(button("Phát hành thử 2C26MTT")).toHaveCount(0);
  await expect(button("Tải PDF")).toBeVisible();
  expect(writes).toBe(1);
});
