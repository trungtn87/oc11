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

test("Web queue edits buyer on walk-in draft and pre-selects order in Mắt Bão DEMO", async ({ page }) => {
  const base = "/api/einvoice/matbao-test";
  const sale = { id: 25, order_code: "BH000025", version: 4, paid_at: "2026-12-30T19:00:00",
    total_amount: 150000, payment_method: "CASH" };
  let buyer: Record<string, unknown> = { type: "PERSON", name: "Khách lẻ", tax_code: null, address: null,
    contact_name: null, phone: null, email: null };
  let buyerSaved = false;
  await page.route("**/api/**", route => {
    const req = route.request();
    const uri = new URL(req.url());
    if (uri.pathname === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (uri.pathname === "/api/einvoice/records") {
      return route.fulfill({ json: {
        rows: [{
          id: 1, sales_order_id: sale.id, order_code: sale.order_code, status: "DRAFT",
          created_at: "2026-12-30 12:00:00", sale_status: "PAID", settlement_status: "PAID",
          order_version: sale.version, provider: "", invoice_number: null, needs_review: 0,
          buyer: buyer.name, tax_code: buyer.tax_code ?? "", total_amount: sale.total_amount,
        }],
        total: 1, providers: [],
      } });
    }
    if (uri.pathname === `/api/einvoice/orders/${sale.id}/preview`) {
      return route.fulfill({ json: {
        sales_order_id: sale.id, order_code: sale.order_code, total_amount: sale.total_amount,
        warnings: [], customer: buyer, payment_method: "CASH", actual_received_amount: sale.total_amount,
        current_sale_status: "PAID", current_settlement_status: "PAID", current_order_version: sale.version,
        current_payment_method: "CASH", demo_run: null,
        items: [{ id: 1, quantity: 1, item_name_snapshot: "Mực hấp", option_name_snapshot: null,
          unit_name_snapshot: "kg", unit_price: 150000, surcharges: [], line_total: 150000, surcharge_total: 0 }],
        order_surcharges: [],
        invoice: { id: 1, status: "DRAFT", invoice_series: null, invoice_number: null, issued_at: null },
      } });
    }
    if (uri.pathname === "/api/einvoice/records/1/buyer" && req.method() === "PUT") {
      const payload = req.postDataJSON();
      expect(payload).toMatchObject({
        customer_type: "ORGANIZATION",
        name: "Công ty ABC",
        tax_code: "0101234567",
        address: "Cao Bằng",
      });
      buyer = { ...payload, type: payload.customer_type };
      buyerSaved = true;
      return route.fulfill({ json: { id: 1, sales_order_id: sale.id, customer: buyer } });
    }
    if (uri.pathname === base + "/login") {
      return route.fulfill({ json: { key: "local", valid_year: true, remaining: 5, history: [], orders: [sale] } });
    }
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();
  await expect(page.getByRole("cell", { name: "Khách lẻ" })).toBeVisible();
  await button("Xử lý").click();
  await button("Sửa người mua").click();
  await page.getByRole("radio", { name: "Doanh nghiệp" }).check();
  await page.getByLabel("Tên đơn vị").fill("Công ty ABC");
  await page.getByLabel("Mã số thuế").fill("0101234567");
  await page.getByLabel("Địa chỉ xuất hóa đơn").fill("Cao Bằng");
  await button("Lưu người mua").click();
  await expect.poll(() => buyerSaved).toBe(true);
  await expect(page.getByText(/Công ty ABC.*0101234567/)).toBeVisible();
  await button("Phát hành Mắt Bão DEMO").click();
  await page.getByLabel("MST DEMO").fill("test");
  await page.getByLabel("Tên đăng nhập API").fill("user");
  await page.getByLabel("Mật khẩu API DEMO").fill("secret");
  await button("Kết nối Mắt Bão DEMO").click();
  await expect(page.locator(".ant-select-selection-item").filter({ hasText: sale.order_code })).toBeVisible();
  await expect(button("Xem trước đơn bán")).toBeEnabled();
});
