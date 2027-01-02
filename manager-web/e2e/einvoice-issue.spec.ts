import { expect, test } from "@playwright/test";
import { openAsManager } from "./signedIn";

test("#173 + #174: DEMO-issued order can be issued in PRODUCTION and modal shows seller name + MST", async ({ page }) => {
  let row = {
    id: 41,
    sales_order_id: 91,
    order_code: "BH000091",
    status: "ISSUED",
    created_at: "2027-01-01 09:00:00",
    sale_status: "PAID",
    settlement_status: "PAID",
    order_version: 2,
    provider: "MATBAO",
    environment: "DEMO" as string | null,
    template_code: "2",
    invoice_series: "C26MTT" as string | null,
    invoice_number: "88" as string | null,
    lookup_code: "OC11DEMO000000000088" as string | null,
    tax_authority_code: "M2-26-DEMO-88" as string | null,
    tax_status: 4,
    issued_at: "2026-12-30T10:00:00",
    needs_review: 0,
    buyer: "Bán cho người tiêu dùng",
    tax_code: "",
    total_amount: 250000,
  };
  let issueBody: Record<string, unknown> | null = null;

  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (path === "/api/einvoice/matbao-config") {
      return route.fulfill({
        json: {
          mode: "PRODUCTION",
          api_url: "https://api-hddt.matbao.in/api/",
          tax_code: "004087006348",
          seller_name: "HỘ KINH DOANH HẢI SẢN 11",
          seller_tax_code: "004087006348",
          template_code: "2",
          invoice_series: "C27MHS",
          ready: true,
          warning: null,
        },
      });
    }
    if (path === "/api/einvoice/records") {
      return route.fulfill({ json: { rows: [row], total: 1, providers: ["MATBAO"] } });
    }
    if (path === "/api/einvoice/records/41/issue" && req.method() === "POST") {
      issueBody = req.postDataJSON() as Record<string, unknown>;
      row = {
        ...row,
        status: "ISSUED",
        environment: "PRODUCTION",
        invoice_series: "C27MHS",
        invoice_number: "1201",
        lookup_code: "OC11PROD000000001201",
        tax_authority_code: "M2-27-PROD-1201",
      };
      return route.fulfill({
        json: {
          id: 41,
          status: "ISSUED",
          invoice_series: "C27MHS",
          invoice_number: "1201",
          tax_status: 4,
          tax_authority_code: "M2-27-PROD-1201",
          lookup_code: "OC11PROD000000001201",
        },
      });
    }
    return route.fulfill({ json: [] });
  });

  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();

  await expect(page.getByText("C26MTT-88", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Phát hành", exact: true }).click();

  const confirmDialog = page.locator(".ant-modal-confirm");
  await expect(confirmDialog).toContainText("HỘ KINH DOANH HẢI SẢN 11");
  await expect(confirmDialog).toContainText("004087006348");
  await expect(confirmDialog).toContainText("2 / C27MHS");
  await expect(confirmDialog).toContainText("250.000 đ");

  await confirmDialog.getByRole("button", { name: "Xác nhận phát hành", exact: true }).click();
  await expect.poll(() => issueBody).toEqual({
    mode: "PRODUCTION",
    template_code: "2",
    invoice_series: "C27MHS",
    total_amount: 250000,
  });
  await expect(page.getByText("C27MHS-1201", { exact: true })).toBeVisible();
});

test("#174: Settings shows warning immediately when saved MST differs from seller settings", async ({ page }) => {
  let envCfg = {
    mode: "PRODUCTION",
    api_url: "https://api-hddt.matbao.in/api/",
    tax_code: "004087006348",
    username: "api_user",
    template_code: "2",
    invoice_series: "C27MHS",
    has_password: true,
    ready: true,
    seller_name: "HỘ KINH DOANH HẢI SẢN 11",
    seller_tax_code: "004087006348",
    warning: null as string | null,
    notice: null as string | null,
    env_path: "D:\\OC11\\data\\einvoice.env",
    file_exists: true,
  };

  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/einvoice/settings") {
      return route.fulfill({
        json: {
          enabled: true,
          seller_name: "HỘ KINH DOANH HẢI SẢN 11",
          company_tax_code: "004087006348",
          seller_address: "Cao Bằng",
          connection_id: null,
          warning: envCfg.warning,
        },
      });
    }
    if (path === "/api/einvoice/matbao-config") {
      if (req.method() === "PUT") {
        const body = req.postDataJSON() as Record<string, string>;
        const mismatch =
          body.mode === "PRODUCTION" && body.tax_code && body.tax_code !== "004087006348"
            ? `MST trong einvoice.env (${body.tax_code}) không khớp MST người bán trong Cài đặt HĐĐT (004087006348).`
            : null;
        envCfg = { ...envCfg, ...body, warning: mismatch };
      }
      return route.fulfill({ json: envCfg });
    }
    return route.fulfill({ json: [] });
  });

  await openAsManager(page, "/");
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await page.getByRole("tab", { name: "Kết nối HĐĐT" }).click();

  await expect(page.getByText("Cấu hình API Mắt Bão cục bộ (einvoice.env)")).toBeVisible();
  await page.getByLabel("MST người bán").fill("0109999999");
  await page.getByRole("button", { name: "Lưu vào einvoice.env", exact: true }).click();

  await expect(page.getByText(/MST trong einvoice\.env \(0109999999\) không khớp/).first()).toBeVisible();
});

test("#175: Single issue reloads config and asks to re-confirm on 409 mismatch", async ({ page }) => {
  let series = "C27MHS";
  const issueBodies: Array<Record<string, unknown>> = [];
  let row = {
    id: 71,
    sales_order_id: 111,
    order_code: "BH000111",
    status: "DRAFT",
    created_at: "2027-01-01 11:00:00",
    sale_status: "PAID",
    settlement_status: "PAID",
    order_version: 1,
    provider: "",
    invoice_series: null as string | null,
    invoice_number: null as string | null,
    lookup_code: null as string | null,
    needs_review: 0,
    buyer: "Khách lẻ",
    tax_code: "",
    total_amount: 190000,
  };

  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (path === "/api/einvoice/matbao-config") {
      return route.fulfill({
        json: {
          mode: "PRODUCTION",
          api_url: "https://api-hddt.matbao.in/api/",
          tax_code: "004087006348",
          seller_name: "HỘ KINH DOANH HẢI SẢN 11",
          seller_tax_code: "004087006348",
          template_code: "2",
          invoice_series: series,
          ready: true,
          warning: null,
        },
      });
    }
    if (path === "/api/einvoice/records") {
      return route.fulfill({ json: { rows: [row], total: 1, providers: [] } });
    }
    if (path === "/api/einvoice/records/71/issue" && req.method() === "POST") {
      const body = req.postDataJSON() as Record<string, unknown>;
      issueBodies.push(body);
      if (body.invoice_series !== "C27MTT") {
        series = "C27MTT";
        return route.fulfill({
          status: 409,
          json: {
            detail:
              "Cấu hình phát hành đã thay đổi: ký hiệu (xác nhận: C27MHS, hiện tại: C27MTT). Vui lòng tải lại cấu hình và xác nhận lại.",
          },
        });
      }
      row = { ...row, status: "ISSUED", invoice_series: "C27MTT", invoice_number: "301", lookup_code: "OC1171" };
      return route.fulfill({
        json: {
          id: 71,
          status: "ISSUED",
          invoice_series: "C27MTT",
          invoice_number: "301",
          tax_status: 4,
          tax_authority_code: "M2-27-301",
          lookup_code: "OC1171",
        },
      });
    }
    return route.fulfill({ json: [] });
  });

  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();

  await expect(page.getByText("Mắt Bão · Chính thức (2/C27MHS)")).toBeVisible();
  await page.getByRole("button", { name: "Phát hành", exact: true }).click();
  await page.locator(".ant-modal-confirm").getByRole("button", { name: "Xác nhận phát hành", exact: true }).click();

  // Page reloads config to C27MTT and asks user to re-confirm.
  await expect(page.getByText("Mắt Bão · Chính thức (2/C27MTT)")).toBeVisible();
  await expect(page.getByText(/Đã tải lại cấu hình mới/).first()).toBeVisible();

  await page.getByRole("button", { name: "Phát hành", exact: true }).click();
  const confirmDialog = page.locator(".ant-modal-confirm");
  await expect(confirmDialog).toContainText("2 / C27MTT");
  await confirmDialog.getByRole("button", { name: "Xác nhận phát hành", exact: true }).click();
  await expect.poll(() => issueBodies.length).toBe(2);
  expect(issueBodies[1].invoice_series).toBe("C27MTT");
  await expect(page.getByText("C27MTT-301", { exact: true })).toBeVisible();
});

test("#175: Batch issue stops remaining invoices and reloads config on 409 mismatch", async ({ page }) => {
  let configVersion = 1;
  const issueCalls: Array<{ id: number; body: Record<string, unknown> }> = [];
  const rows = [
    {
      id: 61,
      sales_order_id: 101,
      order_code: "BH000101",
      status: "DRAFT",
      created_at: "2027-01-01 10:00:00",
      sale_status: "PAID",
      settlement_status: "PAID",
      order_version: 1,
      provider: "",
      invoice_number: null,
      needs_review: 0,
      buyer: "Khách A",
      tax_code: "",
      total_amount: 150000,
    },
    {
      id: 62,
      sales_order_id: 102,
      order_code: "BH000102",
      status: "DRAFT",
      created_at: "2027-01-01 10:05:00",
      sale_status: "PAID",
      settlement_status: "PAID",
      order_version: 1,
      provider: "",
      invoice_number: null,
      needs_review: 0,
      buyer: "Khách B",
      tax_code: "",
      total_amount: 220000,
    },
  ];

  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (path === "/api/einvoice/matbao-config") {
      return route.fulfill({
        json: {
          mode: "PRODUCTION",
          api_url: "https://api-hddt.matbao.in/api/",
          tax_code: "004087006348",
          seller_name: "HỘ KINH DOANH HẢI SẢN 11",
          seller_tax_code: "004087006348",
          template_code: "2",
          invoice_series: configVersion === 1 ? "C27MHS" : "C27MTT",
          ready: true,
          warning: null,
        },
      });
    }
    if (path === "/api/einvoice/records") {
      return route.fulfill({ json: { rows, total: rows.length, providers: [] } });
    }
    if (path.endsWith("/issue") && req.method() === "POST") {
      const id = Number(path.split("/").slice(-2)[0]);
      const body = req.postDataJSON() as Record<string, unknown>;
      issueCalls.push({ id, body });
      if (body.invoice_series !== "C27MTT") {
        configVersion = 2;
        return route.fulfill({
          status: 409,
          json: {
            detail:
              "Cấu hình phát hành đã thay đổi: ký hiệu (xác nhận: C27MHS, hiện tại: C27MTT). Vui lòng tải lại cấu hình và xác nhận lại.",
          },
        });
      }
      return route.fulfill({
        json: {
          id,
          status: "ISSUED",
          invoice_series: "C27MTT",
          invoice_number: String(200 + id),
          tax_status: 4,
          tax_authority_code: `M2-27-${id}`,
          lookup_code: `OC11${id}`,
        },
      });
    }
    return route.fulfill({ json: [] });
  });

  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();

  await page.locator('tr[data-row-key="61"] input[type="checkbox"]').check();
  await page.locator('tr[data-row-key="62"] input[type="checkbox"]').check();
  await page.getByRole("button", { name: "Phát hành (2 hóa đơn)", exact: true }).click();

  const batchModal = page.locator(".ant-modal-content").filter({ hasText: "Phát hành hàng loạt hóa đơn chính thức" });
  await expect(batchModal).toContainText("HỘ KINH DOANH HẢI SẢN 11");
  await expect(batchModal).toContainText("004087006348");
  await expect(batchModal).toContainText("2 / C27MHS");

  await batchModal.getByRole("button", { name: "Xác nhận phát hành (2 đơn)", exact: true }).click();

  // First record returned 409 -> second record MUST NOT be called; config reloads to C27MTT.
  await expect(batchModal).toContainText("Đã dừng các hồ sơ còn lại và tải lại cấu hình mới");
  await expect(batchModal).toContainText("2 / C27MTT");
  expect(issueCalls).toHaveLength(1);
  expect(issueCalls[0]).toEqual({
    id: 61,
    body: { mode: "PRODUCTION", template_code: "2", invoice_series: "C27MHS", total_amount: 150000 },
  });

  // Re-confirming sends both orders with the freshly loaded C27MTT config.
  await batchModal.getByRole("button", { name: "Xác nhận lại và phát hành (2 đơn)", exact: true }).click();
  await expect.poll(() => issueCalls.length).toBe(3);
  expect(issueCalls[1].body.invoice_series).toBe("C27MTT");
  expect(issueCalls[2].body.invoice_series).toBe("C27MTT");
  await expect(batchModal.getByText("Số 261 · Đã cấp mã")).toBeVisible();
  await expect(batchModal.getByText("Số 262 · Đã cấp mã")).toBeVisible();
});

test("#177: Add from paid order pre-fills order customer and sends walk-in buyer when chosen", async ({ page }) => {
  const postedRequests: Array<{ orderId: number; body: unknown }> = [];
  const paidOrders = [
    {
      sales_order_id: 201,
      order_code: "BH000201",
      total_amount: 320000,
      invoice_status: "NOT_REQUESTED",
      customer_id: 7,
      customer_type: "ORGANIZATION",
      customer_name: "Công ty TNHH Khách Quen",
      customer_tax_code: "4800105746",
      customer_address: "Phường Hợp Giang, Cao Bằng",
      customer_phone: "0912345678",
      customer_email: "kt@khachquen.vn",
      customer_contact_name: "Anh Minh",
    },
    {
      sales_order_id: 202,
      order_code: "BH000202",
      total_amount: 180000,
      invoice_status: "NOT_REQUESTED",
      customer_id: null,
      customer_type: null,
      customer_name: null,
      customer_tax_code: null,
      customer_address: null,
      customer_phone: null,
      customer_email: null,
      customer_contact_name: null,
    },
  ];

  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (path === "/api/einvoice/records") return route.fulfill({ json: { rows: [], total: 0, providers: [] } });
    if (path === "/api/einvoice/orders") return route.fulfill({ json: paidOrders });
    if (path.endsWith("/request") && req.method() === "POST") {
      const orderId = Number(path.split("/").slice(-2)[0]);
      postedRequests.push({ orderId, body: req.postDataJSON() });
      return route.fulfill({ status: 201, json: { id: 99, sales_order_id: orderId, status: "DRAFT" } });
    }
    return route.fulfill({ json: [] });
  });

  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();

  // 1) Order WITH customer -> form pre-fills customer, then clicking "Bán cho người tiêu dùng" sends walk-in buyer.
  await page.getByRole("button", { name: "Thêm từ đơn đã bán", exact: true }).click();
  const modal = page.locator(".ant-modal-content").filter({ hasText: "Thêm từ đơn đã bán" });
  await modal.locator(".ant-select-selector").first().click();
  await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option")
    .filter({ hasText: "BH000201" }).click();

  await expect(modal.getByLabel("Tên đơn vị")).toHaveValue("Công ty TNHH Khách Quen");
  await expect(modal.getByLabel("Mã số thuế")).toHaveValue("4800105746");
  await expect(modal).toContainText("Đã điền sẵn khách hàng của đơn (Công ty TNHH Khách Quen)");

  await modal.getByRole("button", { name: "Bán cho người tiêu dùng", exact: true }).click();
  await expect(modal.getByLabel("Tên người mua")).toHaveValue("Bán cho người tiêu dùng");
  await modal.getByRole("button", { name: "Lưu yêu cầu", exact: true }).click();

  await expect.poll(() => postedRequests.length).toBe(1);
  await expect(modal).toBeHidden();
  expect(postedRequests[0]).toEqual({
    orderId: 201,
    body: {
      customer_type: "PERSON",
      name: "Bán cho người tiêu dùng",
      phone: null,
      address: "Bán cho người tiêu dùng",
      email: null,
      contact_name: "Bán cho người tiêu dùng",
      tax_code: null,
    },
  });

  // 2) Order WITHOUT customer -> defaults to walk-in buyer and sends it explicitly.
  await page.getByRole("button", { name: "Thêm từ đơn đã bán", exact: true }).click();
  const modal2 = page.locator(".ant-modal-content").filter({ hasText: "Thêm từ đơn đã bán" });
  await modal2.locator(".ant-select-selector").first().click();
  await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option")
    .filter({ hasText: "BH000202" }).click();
  await expect(modal2.getByLabel("Tên người mua")).toHaveValue("Bán cho người tiêu dùng");
  await modal2.getByRole("button", { name: "Lưu yêu cầu", exact: true }).click();

  await expect.poll(() => postedRequests.length).toBe(2);
  expect(postedRequests[1]).toEqual({
    orderId: 202,
    body: {
      customer_type: "PERSON",
      name: "Bán cho người tiêu dùng",
      phone: null,
      address: "Bán cho người tiêu dùng",
      email: null,
      contact_name: "Bán cho người tiêu dùng",
      tax_code: null,
    },
  });
});

test("#181: Corrupted einvoice.env shows cause, asks confirmation before overwrite, and saves new UTF-8 config", async ({ page }) => {
  let envCfg = {
    mode: "DEMO",
    api_url: "https://demo-api-hddt.matbao.in:11443/api/",
    tax_code: "",
    username: "",
    template_code: "2",
    invoice_series: "C27MTT",
    has_password: false,
    ready: false,
    seller_name: "HỘ KINH DOANH HẢI SẢN 11",
    seller_tax_code: "004087006348",
    read_error: "File einvoice.env đang lưu ở mã hóa UTF-16 hoặc có dữ liệu nhị phân không hợp lệ (OC11 yêu cầu UTF-8)." as string | null,
    warning: "File einvoice.env đang lưu ở mã hóa UTF-16 hoặc có dữ liệu nhị phân không hợp lệ (OC11 yêu cầu UTF-8)." as string | null,
    notice: null as string | null,
    preserved_backup: null as string | null,
    env_path: "D:\\OC11\\data\\einvoice.env",
    file_exists: true,
    legacy_2c26mtt_active: false,
  };
  let putCalls = 0;

  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/einvoice/settings") {
      return route.fulfill({
        json: {
          enabled: true,
          seller_name: "HỘ KINH DOANH HẢI SẢN 11",
          company_tax_code: "004087006348",
          seller_address: "Cao Bằng",
          connection_id: null,
          warning: envCfg.read_error,
        },
      });
    }
    if (path === "/api/einvoice/matbao-config") {
      if (req.method() === "PUT") {
        putCalls++;
        const body = req.postDataJSON() as Record<string, string>;
        envCfg = {
          ...envCfg,
          ...body,
          has_password: true,
          ready: true,
          read_error: null,
          warning: null,
          preserved_backup: "einvoice.env.20270102-000555.bak",
        };
      }
      return route.fulfill({ json: envCfg });
    }
    return route.fulfill({ json: [] });
  });

  await openAsManager(page, "/");
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await page.getByRole("tab", { name: "Kết nối HĐĐT" }).click();

  await expect(page.getByText("File einvoice.env bị lỗi mã hóa / không đọc được")).toBeVisible();
  await expect(page.getByText("File lỗi mã hóa")).toBeVisible();

  await page.getByLabel("MST người bán").fill("0312770607");
  await page.getByLabel("Tên đăng nhập API").fill("demo_u");
  await page.getByLabel("Mật khẩu API").fill("demo_p");
  await page.getByRole("button", { name: "Lưu vào einvoice.env", exact: true }).click();

  const confirm = page.locator(".ant-modal-confirm");
  await expect(confirm).toContainText("Ghi đè file einvoice.env đang lỗi mã hóa?");
  expect(putCalls).toBe(0);
  await confirm.getByRole("button", { name: "Lưu cấu hình mới", exact: true }).click();

  await expect.poll(() => putCalls).toBe(1);
  await expect(page.getByText("Đã cấu hình đủ")).toBeVisible();
  await expect(page.getByText(/einvoice\.env\.20270102-000555\.bak/).first()).toBeVisible();
});

test("#180: In 2027 without einvoice.env, Phát hành DEMO guides to Settings instead of dead-end 2C26MTT", async ({ page }) => {
  const row = {
    id: 81,
    sales_order_id: 181,
    order_code: "BH000181",
    status: "DRAFT",
    created_at: "2027-01-02 09:00:00",
    sale_status: "PAID",
    settlement_status: "PAID",
    order_version: 1,
    provider: "",
    invoice_series: null,
    invoice_number: null,
    lookup_code: null,
    needs_review: 0,
    buyer: "Bán cho người tiêu dùng",
    tax_code: "",
    total_amount: 150000,
  };

  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (path === "/api/einvoice/settings") {
      return route.fulfill({
        json: {
          enabled: true,
          seller_name: "Ốc 11",
          company_tax_code: "004087006348",
          seller_address: "Cao Bằng",
          connection_id: null,
        },
      });
    }
    if (path === "/api/einvoice/matbao-config") {
      return route.fulfill({
        json: {
          mode: "DEMO",
          api_url: "https://demo-api-hddt.matbao.in:11443/api/",
          tax_code: "",
          username: "",
          template_code: "2",
          invoice_series: "C27MTT",
          has_password: false,
          ready: false,
          read_error: null,
          warning: null,
          env_path: "D:\\OC11\\data\\einvoice.env",
          file_exists: false,
          legacy_2c26mtt_active: false,
        },
      });
    }
    if (path === "/api/einvoice/records") {
      return route.fulfill({ json: { rows: [row], total: 1, providers: [] } });
    }
    return route.fulfill({ json: [] });
  });

  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();

  await expect(page.getByRole("button", { name: "Tra cứu lượt thử cũ (2C26MTT)", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Phát hành DEMO", exact: true }).click();

  const guide = page.locator(".ant-modal-confirm");
  await expect(guide).toContainText("Chưa cấu hình API Mắt Bão (einvoice.env)");
  await expect(guide).toContainText("C27MTT");
  await guide.getByRole("button", { name: "Mở Cài đặt → Kết nối HĐĐT", exact: true }).click();

  await expect(page.getByText("Cấu hình API Mắt Bão cục bộ (einvoice.env)")).toBeVisible();
});

test("#176: Detail modal warns on MST mismatch and surfaces backend MST error on PDF download", async ({ page }) => {
  const row = {
    id: 91,
    sales_order_id: 191,
    order_code: "BH000191",
    status: "ISSUED",
    created_at: "2027-01-02 10:00:00",
    sale_status: "PAID",
    settlement_status: "PAID",
    order_version: 1,
    provider: "MATBAO",
    environment: "PRODUCTION",
    seller_tax_code: "004087006348",
    template_code: "2",
    invoice_series: "C27MHS",
    invoice_number: "55",
    lookup_code: "OC11PROD000000000055",
    tax_authority_code: "M2-27-55",
    tax_status: 4,
    issued_at: "2027-01-02T10:00:00",
    needs_review: 0,
    buyer: "Công ty Khách",
    tax_code: "4800105746",
    total_amount: 300000,
  };

  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (path === "/api/einvoice/matbao-config") {
      return route.fulfill({
        json: {
          mode: "PRODUCTION",
          api_url: "https://api-hddt.matbao.in/api/",
          tax_code: "0109999999",
          seller_name: "Ốc 11",
          seller_tax_code: "0109999999",
          template_code: "2",
          invoice_series: "C27MHS",
          ready: true,
          warning: null,
          legacy_2c26mtt_active: false,
        },
      });
    }
    if (path === "/api/einvoice/records") {
      return route.fulfill({ json: { rows: [row], total: 1, providers: ["MATBAO"] } });
    }
    if (path === "/api/einvoice/orders/191/preview") {
      return route.fulfill({
        json: {
          sales_order_id: 191,
          order_code: "BH000191",
          total_amount: 300000,
          warnings: [],
          customer: { name: "Công ty Khách", tax_code: "4800105746" },
          payment_method: "CASH",
          actual_received_amount: 300000,
          current_sale_status: "PAID",
          current_settlement_status: "PAID",
          items: [],
          order_surcharges: [],
          invoice: row,
        },
      });
    }
    if (path === "/api/einvoice/records/91/files/pdf") {
      return route.fulfill({
        status: 409,
        json: {
          detail:
            "Hồ sơ này đã gửi bằng tài khoản MST 004087006348 (PRODUCTION), nhưng cấu hình hiện tại đang dùng MST 0109999999. Đổi lại tài khoản MST 004087006348 trong Cài đặt → Kết nối HĐĐT rồi thử lại.",
        },
      });
    }
    return route.fulfill({ json: [] });
  });

  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();

  await page.getByRole("button", { name: "Xử lý", exact: true }).click();
  const detail = page.locator(".einv-detail-modal");
  await expect(detail).toContainText("004087006348");
  await detail.getByRole("button", { name: "Tải PDF", exact: true }).click();
  await expect(page.getByText(/tài khoản MST 004087006348/).first()).toBeVisible();
});
