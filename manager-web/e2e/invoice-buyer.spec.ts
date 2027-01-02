import { expect, test, type Route } from "@playwright/test";
import { openAsManager } from "./signedIn";

type DeferredRoute = {
  route: Route;
  fulfill: (status: number, json: unknown) => Promise<void>;
};

function createGate() {
  let resolveHit!: (item: DeferredRoute) => void;
  const hit = new Promise<DeferredRoute>(resolve => { resolveHit = resolve; });
  return {
    hit,
    capture(route: Route) {
      let release!: () => void;
      const done = new Promise<void>(resolve => { release = resolve; });
      resolveHit({
        route,
        async fulfill(status: number, json: unknown) {
          await route.fulfill({ status, json }).catch(() => {});
          release();
        },
      });
      return done;
    },
  };
}

const sampleDraftRow = {
  id: 1,
  sales_order_id: 25,
  order_code: "BH000025",
  status: "DRAFT",
  created_at: "2027-01-01 05:00:00",
  sale_status: "PAID",
  settlement_status: "PAID",
  order_version: 2,
  provider: "",
  invoice_number: null,
  needs_review: 0,
  buyer: "Bán cho người tiêu dùng",
  tax_code: "",
  total_amount: 150000,
};

const samplePreview = {
  sales_order_id: 25,
  order_code: "BH000025",
  total_amount: 150000,
  warnings: [],
  customer: {
    type: "PERSON",
    name: "Bán cho người tiêu dùng",
    tax_code: null,
    address: "Bán cho người tiêu dùng",
    contact_name: "Bán cho người tiêu dùng",
    phone: null,
    email: null,
  },
  payment_method: "CASH",
  actual_received_amount: 150000,
  current_sale_status: "PAID",
  current_settlement_status: "PAID",
  current_order_version: 2,
  current_payment_method: "CASH",
  demo_run: null,
  items: [
    {
      id: 1,
      quantity: 1,
      item_name_snapshot: "Mực hấp",
      option_name_snapshot: null,
      unit_name_snapshot: "kg",
      unit_price: 150000,
      surcharges: [],
      line_total: 150000,
      surcharge_total: 0,
    },
  ],
  order_surcharges: [],
  invoice: { id: 1, status: "DRAFT", invoice_series: null, invoice_number: null, issued_at: null },
};

async function openEinvoicePage(page: import("@playwright/test").Page) {
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Bán hàng", { exact: true }).click();
  await menu.getByText("Hóa đơn điện tử", { exact: true }).click();
}

test("Slow tax lookup is ignored when switching orders or closing modals", async ({ page }) => {
  const gate1 = createGate();
  const gate2 = createGate();
  const gate3 = createGate();

  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (path === "/api/einvoice/records") return route.fulfill({ json: { rows: [sampleDraftRow], total: 1, providers: [] } });
    if (path === "/api/einvoice/orders/25/preview") return route.fulfill({ json: samplePreview });
    if (path === "/api/einvoice/orders") {
      return route.fulfill({
        json: [
          { sales_order_id: 81, order_code: "BH000081", total_amount: 120000, invoice_status: "NOT_REQUESTED", customer_name: null },
          { sales_order_id: 82, order_code: "BH000082", total_amount: 180000, invoice_status: "NOT_REQUESTED", customer_name: null },
        ],
      });
    }
    if (path === "/api/einvoice/tax-lookup/4800105746") return gate1.capture(route);
    if (path === "/api/einvoice/tax-lookup/4800105747") return gate2.capture(route);
    if (path === "/api/einvoice/tax-lookup/4800105748") return gate3.capture(route);
    return route.fulfill({ json: [] });
  });

  await openEinvoicePage(page);

  // 1) Switching order in "Thêm từ đơn đã bán" cancels the slow lookup for the first order.
  await page.getByRole("button", { name: "Thêm từ đơn đã bán" }).click();
  const addModal = page.getByRole("dialog", { name: "Thêm từ đơn đã bán" });
  const orderSelect = addModal.locator(".ant-select-selector").first();
  await orderSelect.click();
  await page.locator(".ant-select-item-option").filter({ hasText: "BH000081" }).click();

  await addModal.getByLabel("Mã số thuế").fill("4800105746");
  await addModal.getByRole("button", { name: "Tra cứu MST" }).click();
  const slow1 = await gate1.hit;

  await orderSelect.click();
  await page.locator(".ant-select-item-option").filter({ hasText: "BH000082" }).click();
  await expect(addModal.getByLabel("Mã số thuế")).toHaveValue("");
  await expect(addModal.getByLabel("Tên người mua")).toHaveValue("Bán cho người tiêu dùng");

  await slow1.fulfill(200, {
    tax_code: "4800105746",
    name: "CÔNG TY ĐƠN 81",
    address: "Địa chỉ đơn 81",
    status: "NNT đang hoạt động",
    source: "vietqr",
    cached: false,
  });
  await expect(addModal.getByLabel("Mã số thuế")).toHaveValue("");
  await expect(addModal.getByLabel("Tên người mua")).toHaveValue("Bán cho người tiêu dùng");
  await expect(addModal.getByRole("radio", { name: "Cá nhân" })).toBeChecked();
  await expect(addModal.locator(".invoice-tax-note")).toHaveCount(0);

  // 2) Closing the modal (without unmounting) cancels the in-flight lookup.
  await addModal.getByLabel("Mã số thuế").fill("4800105747");
  await addModal.getByRole("button", { name: "Tra cứu MST" }).click();
  const slow2 = await gate2.hit;
  await addModal.getByRole("button", { name: "Đóng", exact: true }).click();
  await expect(addModal).toBeHidden();

  await slow2.fulfill(200, {
    tax_code: "4800105747",
    name: "CÔNG TY ĐƠN 82",
    address: "Địa chỉ đơn 82",
    status: "NNT đang hoạt động",
    source: "vietqr",
    cached: false,
  });
  await page.getByRole("button", { name: "Thêm từ đơn đã bán" }).click();
  await expect(addModal.getByLabel("Mã số thuế")).toHaveValue("");
  await expect(addModal.getByLabel("Tên người mua")).toHaveValue("Bán cho người tiêu dùng");
  await addModal.getByRole("button", { name: "Đóng", exact: true }).click();
  await expect(addModal).toBeHidden();

  // 3) Canceling buyer edit (unmounting InvoiceBuyer) ignores the late lookup response.
  await page.getByRole("button", { name: "Xử lý", exact: true }).click();
  const detail = page.locator(".einv-detail-modal");
  await detail.getByRole("button", { name: "Sửa người mua" }).click();
  await detail.getByLabel("Mã số thuế").fill("4800105748");
  await detail.getByRole("button", { name: "Tra cứu MST" }).click();
  const slow3 = await gate3.hit;
  await detail.getByRole("button", { name: "Hủy", exact: true }).click();

  await slow3.fulfill(200, {
    tax_code: "4800105748",
    name: "CÔNG TY ĐÃ HỦY",
    address: "Địa chỉ đã hủy",
    status: "NNT đang hoạt động",
    source: "vietqr",
    cached: false,
  });
  await detail.getByRole("button", { name: "Sửa người mua" }).click();
  await expect(detail.getByLabel("Mã số thuế")).toHaveValue("");
  await expect(detail.getByLabel("Tên người mua")).toHaveValue("Bán cho người tiêu dùng");
});

test("Editing MST cancels pending lookup and user-edited fields are preserved while waiting", async ({ page }) => {
  const gateOld = createGate();
  const gateNew = createGate();

  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (path === "/api/einvoice/records") return route.fulfill({ json: { rows: [sampleDraftRow], total: 1, providers: [] } });
    if (path === "/api/einvoice/orders/25/preview") return route.fulfill({ json: samplePreview });
    if (path === "/api/einvoice/tax-lookup/4800105746") return gateOld.capture(route);
    if (path === "/api/einvoice/tax-lookup/4800105799") return gateNew.capture(route);
    return route.fulfill({ json: [] });
  });

  await openEinvoicePage(page);
  await page.getByRole("button", { name: "Xử lý", exact: true }).click();
  const detail = page.locator(".einv-detail-modal");
  await detail.getByRole("button", { name: "Sửa người mua" }).click();

  // Start slow lookup for old MST, then edit MST before it resolves.
  await detail.getByLabel("Mã số thuế").fill("4800105746");
  await detail.getByRole("button", { name: "Tra cứu MST" }).click();
  const slowOld = await gateOld.hit;

  await detail.getByLabel("Mã số thuế").fill("4800105799");
  await slowOld.fulfill(200, {
    tax_code: "4800105746",
    name: "CÔNG TY CŨ",
    address: "Địa chỉ cũ",
    status: "NNT đang hoạt động",
    source: "vietqr",
    cached: false,
  });
  await expect(detail.getByLabel("Mã số thuế")).toHaveValue("4800105799");
  await expect(detail.getByLabel("Tên người mua")).toHaveValue("Bán cho người tiêu dùng");

  // Start slow lookup for the new MST, edit name & email while waiting, leave address untouched.
  await detail.getByRole("button", { name: "Tra cứu MST" }).click();
  const slowNew = await gateNew.hit;

  await detail.getByLabel("Tên người mua").fill("Tên người dùng tự nhập");
  await detail.getByLabel("Email nhận hóa đơn").fill("ketoan@oc11.vn");

  await slowNew.fulfill(200, {
    tax_code: "4800105799",
    name: "CÔNG TY TỪ API",
    address: "Số 99 Đường Sông Bằng, Cao Bằng",
    status: "NNT đang hoạt động",
    source: "vietqr",
    cached: false,
  });

  await expect(detail.getByRole("radio", { name: "Doanh nghiệp" })).toBeChecked();
  await expect(detail.getByLabel("Tên đơn vị")).toHaveValue("Tên người dùng tự nhập");
  await expect(detail.getByLabel("Email nhận hóa đơn")).toHaveValue("ketoan@oc11.vn");
  await expect(detail.getByLabel("Địa chỉ xuất hóa đơn")).toHaveValue("Số 99 Đường Sông Bằng, Cao Bằng");
  await expect(detail.getByLabel("Người liên hệ")).toHaveValue("");
  await expect(detail.locator(".invoice-tax-note")).toContainText("giữ nguyên các ô bạn đã sửa");
});

test("Tax lookup supports 10-digit branch and 12-digit household codes without forcing organization", async ({ page }) => {
  const lookupCalls: string[] = [];

  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/einvoice/availability") return route.fulfill({ json: { enabled: true } });
    if (path === "/api/einvoice/records") return route.fulfill({ json: { rows: [sampleDraftRow], total: 1, providers: [] } });
    if (path === "/api/einvoice/orders/25/preview") return route.fulfill({ json: samplePreview });
    if (path.startsWith("/api/einvoice/tax-lookup/")) {
      const code = path.split("/").pop() ?? "";
      lookupCalls.push(code);
      if (code === "004087006348") {
        return route.fulfill({
          status: 404,
          json: { detail: "Dịch vụ tra cứu chưa có thông tin cho mã 12 số này. Vui lòng nhập tay thông tin người mua." },
        });
      }
      if (code === "004087006349") {
        return route.fulfill({
          json: {
            tax_code: "004087006349",
            name: "HỘ KINH DOANH NGUYỄN VĂN A",
            address: "Phường Sông Bằng, Cao Bằng",
            status: "Đang hoạt động",
            source: "vietqr",
            cached: false,
          },
        });
      }
      if (code === "4800105746-001") {
        return route.fulfill({
          json: {
            tax_code: "4800105746-001",
            name: "CHI NHÁNH CÔNG TY 3 - 10",
            address: "Lô 15 Cao Bằng",
            status: "NNT đang hoạt động",
            source: "vietqr",
            cached: false,
          },
        });
      }
    }
    return route.fulfill({ json: [] });
  });

  await openEinvoicePage(page);
  await page.getByRole("button", { name: "Xử lý", exact: true }).click();
  const detail = page.locator(".einv-detail-modal");
  await detail.getByRole("button", { name: "Sửa người mua" }).click();

  // Invalid 11-digit code is rejected locally without calling API.
  await detail.getByLabel("Mã số thuế").fill("12345678901");
  await detail.getByRole("button", { name: "Tra cứu MST" }).click();
  await expect(detail.locator(".invoice-tax-note")).toContainText("12 chữ số");
  expect(lookupCalls).toEqual([]);

  // 12-digit code with no upstream record shows clear manual-entry guidance and keeps PERSON.
  await detail.getByLabel("Mã số thuế").fill("004087006348");
  await detail.getByRole("button", { name: "Tra cứu MST" }).click();
  await expect(detail.locator(".invoice-tax-note")).toContainText("nhập tay");
  await expect(detail.getByRole("radio", { name: "Cá nhân" })).toBeChecked();

  // 12-digit code with upstream record fills name/address but does NOT auto-switch to ORGANIZATION.
  await detail.getByLabel("Mã số thuế").fill("004087006349");
  await detail.getByRole("button", { name: "Tra cứu MST" }).click();
  await expect(detail.getByLabel("Tên người mua")).toHaveValue("HỘ KINH DOANH NGUYỄN VĂN A");
  await expect(detail.getByLabel("Địa chỉ xuất hóa đơn")).toHaveValue("Phường Sông Bằng, Cao Bằng");
  await expect(detail.getByRole("radio", { name: "Cá nhân" })).toBeChecked();

  // 10-digit + branch MST fills name/address and switches to ORGANIZATION.
  await detail.getByLabel("Mã số thuế").fill("4800105746-001");
  await detail.getByRole("button", { name: "Tra cứu MST" }).click();
  await expect(detail.getByRole("radio", { name: "Doanh nghiệp" })).toBeChecked();
  await expect(detail.getByLabel("Tên đơn vị")).toHaveValue("CHI NHÁNH CÔNG TY 3 - 10");
  await expect(detail.getByLabel("Địa chỉ xuất hóa đơn")).toHaveValue("Lô 15 Cao Bằng");

  expect(lookupCalls).toEqual(["004087006348", "004087006349", "4800105746-001"]);
});
