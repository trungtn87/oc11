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
  let buyer: Record<string, unknown> = {
    type: "PERSON", name: "Bán cho người tiêu dùng", tax_code: null,
    address: "Bán cho người tiêu dùng", contact_name: "Bán cho người tiêu dùng",
    phone: null, email: null,
  };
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
    if (uri.pathname === "/api/einvoice/tax-lookup/4800105746") {
      return route.fulfill({ json: {
        tax_code: "4800105746",
        name: "CÔNG TY ĐẦU TƯ XÂY DỰNG VÀ THƯƠNG MẠI 3 - 10",
        address: "Lô 15, MB_TMDV, Tổ dân phố Phan Thanh, Phường Thục Phán, Cao Bằng",
        status: "NNT đang hoạt động",
        source: "vietqr",
        cached: false,
      } });
    }
    if (uri.pathname === "/api/einvoice/records/1/buyer" && req.method() === "PUT") {
      const payload = req.postDataJSON();
      expect(payload).toMatchObject({
        customer_type: "ORGANIZATION",
        name: "CÔNG TY ĐẦU TƯ XÂY DỰNG VÀ THƯƠNG MẠI 3 - 10",
        tax_code: "4800105746",
        address: "Lô 15, MB_TMDV, Tổ dân phố Phan Thanh, Phường Thục Phán, Cao Bằng",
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
  await expect(page.getByRole("cell", { name: "Bán cho người tiêu dùng" })).toBeVisible();
  await button("Xử lý").click();
  await button("Sửa người mua").click();
  await expect(page.getByLabel("Tên người mua")).toHaveValue("Bán cho người tiêu dùng");
  await page.getByLabel("Mã số thuế").fill("4800105746");
  await button("Tra cứu MST").click();
  await expect(page.getByRole("radio", { name: "Doanh nghiệp" })).toBeChecked();
  await expect(page.getByLabel("Tên đơn vị")).toHaveValue("CÔNG TY ĐẦU TƯ XÂY DỰNG VÀ THƯƠNG MẠI 3 - 10");
  await expect(page.getByLabel("Địa chỉ xuất hóa đơn")).toHaveValue(
    "Lô 15, MB_TMDV, Tổ dân phố Phan Thanh, Phường Thục Phán, Cao Bằng"
  );
  await button("Lưu người mua").click();
  await expect.poll(() => buyerSaved).toBe(true);
  await expect(page.locator(".einv-party-name").getByText(/CÔNG TY ĐẦU TƯ XÂY DỰNG VÀ THƯƠNG MẠI 3 - 10.*4800105746/)).toBeVisible();
  await button("Phát hành Mắt Bão DEMO").click();
  await page.getByLabel("MST DEMO").fill("test");
  await page.getByLabel("Tên đăng nhập API").fill("user");
  await page.getByLabel("Mật khẩu API DEMO").fill("secret");
  await button("Kết nối Mắt Bão DEMO").click();
  await expect(page.locator(".ant-select-selection-item").filter({ hasText: sale.order_code })).toBeVisible();
  await expect(button("Xem trước đơn bán")).toBeEnabled();
});

test("Web queue supports multi-select batch issuing on Mắt Bão DEMO", async ({ page }) => {
  const base = "/api/einvoice/matbao-test";
  const sales = [
    { id: 31, order_code: "BH000031", version: 2, paid_at: "2026-12-30T19:00:00", total_amount: 150000, payment_method: "CASH" },
    { id: 32, order_code: "BH000032", version: 3, paid_at: "2026-12-30T19:10:00", total_amount: 200000, payment_method: "BANK" },
  ];
  let writes = 0;
  let taxStatusByRef: Record<string, number> = {};
  await page.route("**/api/**", route => {
    const req = route.request();
    const uri = new URL(req.url());
    if (uri.pathname === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (uri.pathname === "/api/einvoice/records") {
      return route.fulfill({ json: {
        rows: [
          {
            id: 10, sales_order_id: 31, order_code: "BH000031", status: "DRAFT",
            created_at: "2026-12-30 12:00:00", sale_status: "PAID", settlement_status: "PAID",
            order_version: 2, provider: "", invoice_number: null, needs_review: 0,
            buyer: "Bán cho người tiêu dùng", tax_code: "", total_amount: 150000,
          },
          {
            id: 11, sales_order_id: 32, order_code: "BH000032", status: "DRAFT",
            created_at: "2026-12-30 12:10:00", sale_status: "PAID", settlement_status: "PAID",
            order_version: 3, provider: "", invoice_number: null, needs_review: 0,
            buyer: "Bán cho người tiêu dùng", tax_code: "", total_amount: 200000,
          },
          {
            id: 12, sales_order_id: 33, order_code: "BH000033", status: "ISSUED",
            created_at: "2026-12-30 12:20:00", sale_status: "PAID", settlement_status: "PAID",
            order_version: 1, provider: "MATBAO", invoice_series: "C26MTT", invoice_number: "90",
            environment: "DEMO", needs_review: 0, buyer: "Bán cho người tiêu dùng", tax_code: "", total_amount: 90000,
          },
          {
            id: 13, sales_order_id: 34, order_code: "BH000034", status: "DRAFT",
            created_at: "2026-12-30 12:30:00", sale_status: "PAID", settlement_status: "DEBT",
            order_version: 1, provider: "", invoice_number: null, needs_review: 0,
            buyer: "Bán cho người tiêu dùng", tax_code: "", total_amount: 120000,
          },
        ],
        total: 4, providers: ["MATBAO"],
      } });
    }
    if (uri.pathname === base + "/login") {
      return route.fulfill({ json: { key: "local", valid_year: true, remaining: 5, history: [], orders: sales } });
    }
    if (uri.pathname === base + "/order-runs") {
      const body = req.postDataJSON() as { order_id: number };
      const ref = `OC11BATCH${body.order_id}`;
      return route.fulfill({ json: {
        sales_order_id: body.order_id, order_code: `BH0000${body.order_id}`,
        day: "2026-12-30", ref, phase: "READY", number: null, tax_status: null, tax_code: null,
        payload: { HTTToan: "TM", NMua_Ten: "Khách lẻ mẫu OC11 DEMO", TgTTTBSo: 150000, DSHHDVu: [] },
      } });
    }
    if (uri.pathname.startsWith(base + "/runs/") && uri.pathname.endsWith("/issue")) {
      writes++;
      const ref = uri.pathname.split("/").slice(-2)[0];
      taxStatusByRef[ref] = 3;
      return route.fulfill({ json: {
        ref, day: "2026-12-30", phase: "NUMBERED", number: 100 + writes, tax_status: 3, tax_code: null,
        payload: { HTTToan: "TM", NMua_Ten: "Khách lẻ mẫu OC11 DEMO", TgTTTBSo: 150000, DSHHDVu: [] },
      } });
    }
    if (uri.pathname.startsWith(base + "/runs/") && uri.pathname.endsWith("/refresh")) {
      const ref = uri.pathname.split("/").slice(-2)[0];
      const next = taxStatusByRef[ref] === 3 ? 5 : 4;
      taxStatusByRef[ref] = next;
      return route.fulfill({ json: {
        ref, day: "2026-12-30", phase: "NUMBERED", number: ref.endsWith("31") ? 101 : 102,
        tax_status: next, tax_code: next === 4 ? `M2-26-${ref}` : null,
        payload: { HTTToan: "TM", NMua_Ten: "Khách lẻ mẫu OC11 DEMO", TgTTTBSo: 150000, DSHHDVu: [] },
      } });
    }
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();

  const issuedCheckbox = page.locator('tr[data-row-key="12"] input[type="checkbox"]');
  const debtCheckbox = page.locator('tr[data-row-key="13"] input[type="checkbox"]');
  await expect(issuedCheckbox).toBeDisabled();
  await expect(debtCheckbox).toBeDisabled();

  await page.locator('tr[data-row-key="10"] input[type="checkbox"]').check();
  await page.locator('tr[data-row-key="11"] input[type="checkbox"]').check();
  await button("Phát hành DEMO (2 hóa đơn)").click();
  await page.getByLabel("MST DEMO").fill("test");
  await page.getByLabel("Tên đăng nhập API").fill("user");
  await page.getByLabel("Mật khẩu API DEMO").fill("secret");
  await button("Kết nối Mắt Bão DEMO").click();
  await button("Phát hành hàng loạt (2 đơn)").click();
  await button("Xác nhận phát hành hàng loạt").click();
  await expect.poll(() => writes).toBe(2);
  await button("Tra trạng thái tất cả").click();
  await expect(page.getByText("Số 101 · Đã cấp mã")).toBeVisible();
  await expect(page.getByText("Số 102 · Đã cấp mã")).toBeVisible();
});

test("Web queue issues directly in PRODUCTION mode when einvoice.env is ready", async ({ page }) => {
  let row = {
    id: 21, sales_order_id: 51, order_code: "BH000051", status: "DRAFT",
    created_at: "2026-12-31 12:00:00", sale_status: "PAID", settlement_status: "PAID",
    order_version: 2, provider: "", invoice_series: null as string | null,
    invoice_number: null as string | null, lookup_code: null as string | null,
    environment: null as string | null, needs_review: 0,
    buyer: "Bán cho người tiêu dùng", tax_code: "", total_amount: 180000,
  };
  await page.route("**/api/**", route => {
    const req = route.request();
    const uri = new URL(req.url());
    if (uri.pathname === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (uri.pathname === "/api/einvoice/matbao-config") {
      return route.fulfill({ json: {
        mode: "PRODUCTION", api_url: "https://api-hddt.matbao.in/api/",
        template_code: "2", invoice_series: "C26MHS", ready: true,
      } });
    }
    if (uri.pathname === "/api/einvoice/records") {
      return route.fulfill({ json: { rows: [row], total: 1, providers: ["MATBAO"] } });
    }
    if (uri.pathname === "/api/einvoice/records/21/issue" && req.method() === "POST") {
      row = { ...row, provider: "MATBAO", environment: "PRODUCTION", invoice_series: "C26MHS", invoice_number: "1142", lookup_code: "OC11LIVE21" };
      return route.fulfill({ json: { id: 21, status: "DRAFT", invoice_series: "C26MHS", invoice_number: "1142", tax_status: 3, tax_authority_code: null, lookup_code: "OC11LIVE21" } });
    }
    if (uri.pathname === "/api/einvoice/records/21/refresh" && req.method() === "POST") {
      row = { ...row, status: "ISSUED" };
      return route.fulfill({ json: { id: 21, status: "ISSUED", invoice_series: "C26MHS", invoice_number: "1142", tax_status: 4, tax_authority_code: "M2-26-PROD-1142", lookup_code: "OC11LIVE21" } });
    }
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();
  await expect(page.getByText("Mắt Bão · Chính thức (2/C26MHS)")).toBeVisible();
  await page.getByRole("button", { name: "Phát hành", exact: true }).click();
  await page.getByRole("button", { name: "Xác nhận phát hành", exact: true }).click();
  await expect(page.getByRole("button", { name: "Tra trạng thái", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Tra trạng thái", exact: true }).click();
  await expect(page.getByText("C26MHS-1142", { exact: true })).toBeVisible();
});

test("A rejected invoice is shown as rejected, can be reopened, and an edited order can be resynced", async ({ page }) => {
  const calls: string[] = [];
  let invoice = {
    id: 22, status: "DRAFT", environment: "PRODUCTION" as string | null, invoice_series: "C27MHS" as string | null,
    invoice_number: "9" as string | null, lookup_code: "OC11LIVE22" as string | null, external_id: "MB-9" as string | null,
    tax_status: 6 as number | null, tax_authority_code: null, template_code: "2", issued_at: null, needs_review: 0,
  };
  let total = 180000;
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (path === "/api/einvoice/matbao-config") {
      return route.fulfill({ json: {
        mode: "PRODUCTION", api_url: "https://api-hddt.matbao.in/api/", template_code: "2",
        invoice_series: "C26MHS", ready: true, warning: "Ký hiệu C26MHS dành cho năm 2026",
      } });
    }
    if (path === "/api/einvoice/records") {
      return route.fulfill({ json: { rows: [{
        ...invoice, sales_order_id: 52, order_code: "BH000052", created_at: "2027-01-01 01:00:00",
        sale_status: "PAID", settlement_status: "PAID", order_version: 2, provider: "MATBAO",
        buyer: "Công ty A", tax_code: "", total_amount: total,
      }], total: 1, providers: ["MATBAO"] } });
    }
    if (path === "/api/einvoice/orders/52/preview") {
      return route.fulfill({ json: {
        sales_order_id: 52, order_code: "BH000052", total_amount: total, warnings: [], customer: { name: "Công ty A" },
        payment_method: "CASH", actual_received_amount: total, current_sale_status: "PAID",
        current_settlement_status: "PAID", items: [], order_surcharges: [], invoice,
      } });
    }
    if (path === "/api/einvoice/records/22/reopen") {
      calls.push("reopen");
      invoice = { ...invoice, environment: null, invoice_series: null, invoice_number: null, lookup_code: null, external_id: null, tax_status: null, needs_review: 1 };
      return route.fulfill({ json: { id: 22, status: "DRAFT" } });
    }
    if (path === "/api/einvoice/records/22/resync") {
      calls.push("resync");
      total = 200000;
      invoice = { ...invoice, needs_review: 0 };
      return route.fulfill({ json: { id: 22, total_amount: total } });
    }
    return route.fulfill({ json: [] });
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();
  await expect(page.getByText("Ký hiệu C26MHS dành cho năm 2026")).toBeVisible();
  await expect(page.getByText("Bị từ chối cấp mã").first()).toBeVisible();
  await page.getByRole("button", { name: "Xử lý", exact: true }).click();
  const detail = page.locator(".einv-detail-modal");
  await expect(detail.getByRole("button", { name: "Sửa người mua" })).toHaveCount(0);
  await detail.getByRole("button", { name: "Lập lại hóa đơn" }).click();
  await page.getByRole("button", { name: "Xác nhận lập lại" }).click();
  await expect(detail.getByRole("button", { name: "Sửa người mua" })).toBeVisible();
  await detail.getByRole("button", { name: "Cập nhật theo đơn" }).click();
  await expect(detail.locator(".einv-modal-total")).toContainText("200.000");
  await expect(detail.getByRole("button", { name: "Cập nhật theo đơn" })).toHaveCount(0);
  expect(calls).toEqual(["reopen", "resync"]);
});
