import { expect, test } from "@playwright/test";

test("pay selected receipts of one supplier with a single voucher", async ({ page }) => {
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

  await page.goto("/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Nhập hàng", { exact: true }).click();
  await menu.getByText("Phiếu nhập", { exact: true }).click();
  await page.getByRole("button", { name: "Trả nợ" }).click();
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
  await dialog.getByRole("button", { name: "Xác nhận thanh toán" }).click();
  await expect(page.getByText("Đã tạo phiếu chi PC-001.")).toBeVisible();
  expect(posts).toEqual([expect.objectContaining({
    direction: "OUT", fund_account_id: 1, amount: 430000, source_type: "PURCHASE_RECEIPT_BATCH",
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

  await page.goto("/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Thu chi", { exact: true }).click();
  await menu.getByText("Sổ thu chi", { exact: true }).click();
  await page.getByRole("button", { name: "Xem phiếu gộp" }).click();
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
