import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";

async function openDebts(page: Page) {
  const debt = {
    id: 7, receipt_code: "NK000007", receipt_time: "2026-10-05T08:00",
    supplier_id: 12, supplier_name: "Hải sản A", payment_status: "DEBT",
    goods_total: 200000, shipping_fee: 30000, total_amount: 230000, is_void: false
  };
  const another = { ...debt, id: 8, receipt_code: "NK000008", shipping_fee: 0, total_amount: 200000 };
  const posts: unknown[] = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const reply = (json: unknown) => route.fulfill({ json });
    switch (url.pathname) {
      case "/api/purchase-receipts/page":
        return reply({ items: [debt], page: 1, total_count: 1 });
      case "/api/purchase-receipts":
        expect(url.searchParams.get("supplier_id")).toBe("12");
        expect(url.searchParams.get("payment_status")).toBe("DEBT");
        return reply([debt, another, { ...another, id: 9, receipt_code: "NK000009" }]);
      case "/api/fund-accounts":
        return reply([{ id: 1, name: "Quỹ chính", type: "CASH", current_balance: 500000, is_active: true }]);
      case "/api/fund-transaction-categories":
        return reply([{ id: 3, name: "Thanh toán nhà cung cấp", direction: "OUT", is_active: true }]);
      case "/api/fund-transactions":
        if (request.method() === "POST") {
          posts.push(request.postDataJSON());
          return reply({ created_ids: [22], reference_codes: ["PC-001"] });
        }
        return reply({ items: [], total_in: 0, total_out: 0, opening_balance: 0, closing_balance: 0 });
      default:
        return reply([]);
    }
  });

  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Nhập hàng", { exact: true }).click();
  await menu.getByText("Phiếu nhập", { exact: true }).click();
  await page.getByRole("button", { name: "Trả nợ" }).click();
  return posts;
}

test("single receipt payment verifies the supplier and prefilled funds", async ({ page }) => {
  const posts = await openDebts(page);
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Tiếp tục" }).click();
  await expect(dialog).toContainText("Trả nợ phiếu nhập");
  const total = dialog.getByRole("spinbutton");
  await expect(total).toHaveValue("230.000");
  await expect(total).not.toBeEditable();
  await total.press("ArrowUp");
  await expect(total).toHaveValue("230.000");
  await dialog.getByRole("button", { name: "Xác nhận thanh toán" }).click();
  await expect(page.getByText("Đã tạo phiếu chi PC-001.")).toBeVisible();
  expect(posts).toEqual([expect.objectContaining({
    client_sync_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    expected_supplier_id: 12, source_type: "PURCHASE_RECEIPT", source_id: "7",
    fund_account_id: 1, shipping_fund_account_id: 1, amount: 230000
  })]);
});

test("pay selected receipts of one supplier with a single voucher", async ({ page }) => {
  const posts = await openDebts(page);
  const dialog = page.getByRole("dialog");
  const first = dialog.getByRole("checkbox", { name: "Chọn NK000007" });
  await expect(first).toBeChecked();
  await first.uncheck();
  await expect(dialog.getByRole("button", { name: "Tiếp tục" })).toBeDisabled();
  await first.check();
  await dialog.getByRole("checkbox", { name: "Chọn NK000008" }).check();
  await expect(dialog).toContainText("430.000 đ");
  await dialog.getByRole("button", { name: "Lập phiếu chi gộp" }).click();
  await expect(dialog).toContainText("Trả nợ gộp 2 phiếu nhập");
  await expect(dialog).toContainText("Tiền hàng · 400.000 đ");
  await expect(dialog).toContainText("Phí vận chuyển · 30.000 đ");
  await dialog.getByRole("button", { name: "Xác nhận thanh toán" }).click();
  await expect(page.getByText("Đã tạo phiếu chi PC-001.")).toBeVisible();
  expect(posts).toEqual([expect.objectContaining({
    client_sync_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    direction: "OUT", fund_account_id: 1, shipping_fund_account_id: 1,
    expected_shipping_fee: 30000, amount: 430000, source_type: "PURCHASE_RECEIPT_BATCH",
    purchase_batch: {
      supplier_id: 12,
      receipts: expect.arrayContaining([
        { id: 7, total_amount: 230000, shipping_fee: 30000 },
        { id: 8, total_amount: 200000, shipping_fee: 0 }
      ])
    }
  })]);
});

test("review or cancel the entire purchase batch from the voucher book", async ({ page }) => {
  const batch = {
    reference_code: "PC-002", amount: 430000, supplier_name: "Hải sản A",
    fund_account_id: 1, fund_account_name: "Quỹ chính",
    receipts: [
      { id: 7, receipt_code: "NK000007", total_amount: 230000 },
      { id: 8, receipt_code: "NK000008", total_amount: 200000 }
    ]
  };
  const voucher = {
    ...batch, id: 22, account_type: "CASH", transaction_time: "2026-10-08T10:15",
    direction: "OUT", source_type: "PURCHASE_RECEIPT_BATCH", batch_receipts: batch.receipts,
    description: "Đặt hàng",
    can_edit: false, category_name: "Thanh toán nhà cung cấp"
  };
  let cancellations = 0;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const reply = (json: unknown) => route.fulfill({ json });
    switch (url.pathname) {
      case "/api/fund-transactions":
        return reply({ items: url.searchParams.get("account_type") === "CASH" && !cancellations ? [voucher] : [] });
      case "/api/fund-transactions/22/purchase-batch":
        expect(request.method()).toBe("GET");
        return reply(batch);
      case "/api/fund-transactions/22/void-purchase-batch":
        expect(request.method()).toBe("POST");
        cancellations++;
        return reply(batch);
      default:
        return reply([]);
    }
  });

  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Thu chi", { exact: true }).click();
  await menu.getByText("Sổ thu chi", { exact: true }).click();
  await page.getByPlaceholder("Tìm mã phiếu, nội dung...").fill("dat hang");
  await page.getByRole("button", { name: "Xem phiếu gộp" }).click();
  await expect(page.getByRole("dialog").getByLabel("Diễn giải")).toHaveValue("Đặt hàng");
  await expect(page.getByRole("dialog").getByLabel("Ngày chứng từ")).toHaveValue("2026-10-08T10:15");
  const cancel = page.getByRole("button", { name: "Hủy phiếu chi gộp" });
  await cancel.click();
  const review = page.getByRole("dialog", { name: "Hủy phiếu chi gộp PC-002?" });
  for (const label of ["Quỹ chính", "Hải sản A", "430.000 đ", "NK000007", "NK000008", "Chưa thanh toán"]) {
    await expect(review).toContainText(label);
  }
  await review.getByRole("button", { name: "Giữ phiếu" }).click();
  await expect(review).toBeHidden();
  expect(cancellations).toBe(0);
  await cancel.click();
  await review.getByRole("button", { name: "Xác nhận hủy" }).click();
  await expect(page.getByText("Không có phiếu thu/chi trong kỳ.")).toBeVisible();
  await expect(page.getByText(/Đã hoàn 430.000 đ vào Quỹ chính/)).toBeVisible();
  expect(cancellations).toBe(1);
});

test("replacement receipt is prefilled and retries share one sync ID per form", async ({ page }) => {
  const receipt = {
    id: 7, receipt_code: "NK000007", receipt_time: "2026-10-05T08:00",
    supplier_id: 12, supplier_name: "Hải sản A", payment_status: "DEBT",
    goods_total: 301, shipping_fee: 0, total_amount: 301, is_void: true,
    items: [{ id: 1, item_id: 8, item_name: "Cua", unit_id: 3, quantity: 1.5, unit_price: 201 }]
  };
  const attempts: { client_sync_id: string }[] = [];
  await page.route("**/api/**", (route) => {
    const reply = (json: unknown) => route.fulfill({ json });
    switch (new URL(route.request().url()).pathname) {
      case "/api/purchase-receipts/page": return reply({ items: [receipt], page: 1, total_count: 1 });
      case "/api/suppliers": return reply([{ id: 12, name: "Hải sản A" }]);
      case "/api/items": return reply([{ id: 8, name: "Cua", is_active: true,
        conversions: [{ unit_id: 3, unit_name: "kg", is_active: true }] }]);
      case "/api/purchase-receipts":
        attempts.push(route.request().postDataJSON());
        if (attempts.length === 1) return route.abort();
        return reply({ receipt_code: "NK000008" });
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Nhập hàng", { exact: true }).click();
  await menu.getByText("Phiếu nhập", { exact: true }).click();
  const open = page.getByRole("button", { name: "Nhập lại", exact: true });
  const dialog = page.getByRole("dialog", { name: "Nhập lại phiếu đã hủy" });
  const save = dialog.getByRole("button", { name: /Lưu$/ });
  await open.click();
  await expect(dialog.getByLabel("Ngày nhập")).toHaveValue("2026-10-05T08:00");
  await expect(dialog).toContainText("Tổng phiếu 302 đ");
  const price = dialog.locator(".purchase-line").getByRole("spinbutton").last();
  await price.clear();
  await price.blur();
  await expect(save).toBeDisabled();
  await price.fill("201");
  await expect(dialog).toContainText("Tổng phiếu 302 đ");
  await save.click();
  await expect(page.locator(".ant-message-error")).toBeVisible();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(attempts[0].client_sync_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(attempts[1]).toEqual(attempts[0]);
  await open.click();
  await expect(save).not.toHaveClass(/ant-btn-loading/);
  await save.click();
  await expect(dialog).toBeHidden();
  expect(attempts[2].client_sync_id).not.toBe(attempts[0].client_sync_id);
});

test("debt receipt editor allows trimming odd goods change and uses payable amount", async ({ page }) => {
  const receipt = {
    id: 158, version: 0, receipt_code: "NK000158", receipt_time: "2026-12-28T08:00",
    supplier_id: 12, supplier_name: "Hải sản Bình Anh", payment_status: "DEBT",
    goods_total: 3765000, goods_rounding_amount: 0, payable_goods_amount: 3765000,
    shipping_fee: 80000, total_amount: 3845000, payable_amount: 3845000,
    actual_paid_amount: null, goods_paid_amount: null, is_void: false,
    items: [{ id: 1, item_id: 8, item_name: "Hàu", unit_id: 3, quantity: 10, unit_price: 376500, line_total: 3765000 }]
  };
  let savedPayload: Record<string, unknown> | null = null;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const reply = (json: unknown) => route.fulfill({ json });
    switch (url.pathname) {
      case "/api/purchase-receipts/page":
        return reply({ items: [receipt], page: 1, total_count: 1 });
      case "/api/purchase-receipts/158":
        if (request.method() === "PUT") {
          savedPayload = request.postDataJSON();
          return reply({ ...receipt, goods_rounding_amount: -5000, payable_goods_amount: 3760000, payable_amount: 3840000 });
        }
        return reply(receipt);
      case "/api/suppliers":
        return reply([{ id: 12, name: "Hải sản Bình Anh" }]);
      case "/api/items":
        return reply([{ id: 8, name: "Hàu", is_active: true, conversions: [{ unit_id: 3, unit_name: "Kg", is_active: true }] }]);
      default:
        return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Nhập hàng", { exact: true }).click();
  await menu.getByText("Phiếu nhập", { exact: true }).click();
  await page.getByRole("button", { name: "Sửa" }).click();
  const dialog = page.getByRole("dialog", { name: "Sửa phiếu NK000158" });
  const paidInput = dialog.getByRole("spinbutton", { name: "Tiền thực trả cho hàng" });
  await expect(paidInput).toHaveValue("3.765.000");
  await paidInput.fill("3760000");
  await expect(dialog).toContainText("-5.000 đ");
  await expect(dialog).toContainText("Tổng thực trả 3.840.000 đ");
  await dialog.getByRole("button", { name: "Lưu thay đổi" }).click();
  await expect(dialog).toBeHidden();
  expect(savedPayload).toMatchObject({
    payment_status: "DEBT",
    goods_paid_amount: null,
    goods_payable_amount: 3760000,
    shipping_fee: 80000
  });
});
