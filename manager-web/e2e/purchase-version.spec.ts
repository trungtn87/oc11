import { openAsManager } from "./signedIn";
import { expect, test, type Locator, type Page } from "@playwright/test";

async function waitForDialog(dialog: Locator) {
  // Ant Design can paint the contents before the footer buttons reach their final positions.
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toHaveClass(/ant-zoom-/);
}

async function openReceipts(page: Page, paid: boolean, missingVersion = false) {
  const receipt = {
    id: 7, version: missingVersion ? undefined : 0, receipt_code: "NK000007", receipt_time: "2026-10-05T08:00",
    supplier_id: 12, supplier_name: "Hải sản A", payment_status: paid ? "PAID" : "DEBT",
    goods_total: 200000, shipping_fee: 30000, total_amount: 230000, is_void: false,
    actual_paid_amount: paid ? 229000 : null, payment_account_type: "CASH", payment_fund_account_id: 1,
    items: [{ id: 1, item_id: 8, item_name: "Cua", unit_id: 3, unit_name: "kg",
      quantity: 2, unit_price: 100000, line_total: 200000 }]
  };
  const edits: { expected_version: number, items: { quantity: number }[] }[] = [];
  const voids: (string | null)[] = [];
  const state = { failRead: false, receipt, edits, voids };
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const reply = (json: unknown, status = 200) => route.fulfill({ json, status });
    const conflict = () => reply({ detail: {
      code: "PURCHASE_RECEIPT_CHANGED", message: "Phiếu nhập NK000007 đã thay đổi. Hãy kiểm tra lại trước khi tiếp tục."
    } }, 409);
    switch (url.pathname) {
      case "/api/purchase-receipts/page": return reply({ items: [{ ...receipt, items: [] }], page: 1, total_count: 1 });
      case "/api/purchase-receipts/7":
        if (request.method() === "PUT") {
          const body = request.postDataJSON();
          edits.push(body);
          if (body.expected_version !== receipt.version) return conflict();
        } else if (state.failRead) {
          return reply({ detail: "Chưa tải được phiếu mới nhất." }, 503);
        }
        return reply(receipt);
      case "/api/purchase-receipts/7/void-for-reentry":
        voids.push(url.searchParams.get("expected_version"));
        if (voids.at(-1) !== String(receipt.version)) return conflict();
        receipt.is_void = true;
        return reply(receipt);
      case "/api/suppliers": return reply([{ id: 12, name: "Hải sản A" }]);
      case "/api/items": return reply([{ id: 8, name: "Cua", is_active: true, default_unit_id: 3, smallest_unit_id: 4,
        conversions: [
          { unit_id: 3, unit_name: "kg", quantity_in_smallest_unit: 1000, is_active: true },
          { unit_id: 4, unit_name: "g", quantity_in_smallest_unit: 1, is_active: true }
        ] }]);
      case "/api/inventory/stock": return reply([{ item_id: 8, last_purchase_unit_id: 3,
        last_purchase_unit_price: 100500, last_purchase_price_per_smallest_unit: 100.5 }]);
      case "/api/fund-accounts": return reply([{ id: 1, name: "Quỹ chính", type: "CASH", is_active: true }]);
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Nhập hàng", { exact: true }).click();
  await menu.getByText("Phiếu nhập", { exact: true }).click();
  const list = page.locator(".purchase-receipts-table");
  await expect(list).toContainText("230.000");
  return { state, list, detail: page.getByRole("dialog", { name: "Phiếu nhập NK000007" }) };
}

test("stale edit preserves draft until review and requires a new save with updated quantities", async ({ page }) => {
  const { state, list, detail } = await openReceipts(page, false);
  await list.getByRole("button", { name: "Sửa" }).click();
  const form = page.getByRole("dialog", { name: "Sửa phiếu NK000007" });
  const save = form.getByRole("button", { name: "Lưu thay đổi" });
  await waitForDialog(form);
  await form.getByLabel("Diễn giải").fill("Ghi chú chưa lưu");
  Object.assign(state.receipt, { version: 1, goods_total: 500000, total_amount: 530000 });
  Object.assign(state.receipt.items[0], { quantity: 5, line_total: 500000 });
  await save.click();
  await expect(form.getByText(/Phiếu nhập NK000007 đã thay đổi/)).toBeInViewport();
  await expect(save).toHaveCount(0);
  await expect(list).toContainText("530.000");
  const review = form.getByRole("button", { name: "Xem phiếu mới nhất" });
  state.failRead = true;
  await review.click();
  await expect(page.getByText("Chưa tải được phiếu mới nhất.")).toBeVisible();
  await expect(form.getByLabel("Diễn giải")).toHaveValue("Ghi chú chưa lưu");
  state.failRead = false;
  await review.click();
  await waitForDialog(detail);
  await expect(detail).toContainText("530.000 đ");
  expect(state.edits.map(e => e.expected_version)).toEqual([0]);
  await detail.getByRole("button", { name: "Sửa" }).click();
  await waitForDialog(form);
  await expect(form.locator(".purchase-line").getByRole("spinbutton").first()).toHaveValue("5");
  await form.getByLabel("Diễn giải").fill("Ghi chú mới");
  await save.click();
  await expect(form).toBeHidden();
  expect(state.edits.map(e => e.expected_version)).toEqual([0, 1]);
  expect(state.edits[1].items[0].quantity).toBe(5);
});

for (const fromDetail of [false, true]) {
  test(`stale purchase void from ${fromDetail ? "detail" : "list"} requires review of the new refund`, async ({ page }) => {
    const { state, list, detail } = await openReceipts(page, true);
    if (fromDetail) {
      await list.locator(".purchase-code-link").click();
      await waitForDialog(detail);
    }
    const cancel = { name: "Hủy", exact: true };
    await (fromDetail ? detail : list).getByRole("button", cancel).click();
    const confirmation = page.getByRole("dialog").filter({ hasText: "Hủy NK000007 để nhập lại?" });
    await waitForDialog(confirmation);
    await expect(confirmation).toContainText("229.000 đ");
    Object.assign(state.receipt, { version: 2, shipping_fee: 80000, total_amount: 280000, actual_paid_amount: 279000 });
    const confirm = confirmation.getByRole("button", { name: "Hủy và nhập lại" });
    await confirm.click();
    await expect(confirmation).toBeHidden();
    await expect(page.getByText(/Phiếu nhập NK000007 đã thay đổi/)).toBeVisible();
    await waitForDialog(detail);
    await expect(detail).toContainText("279.000 đ");
    await expect(list).toContainText("280.000");
    const replacement = page.getByRole("dialog", { name: "Nhập lại phiếu đã hủy" });
    await expect(replacement).toBeHidden();
    expect(state.voids).toEqual(["0"]);
    await detail.getByRole("button", cancel).click();
    await waitForDialog(confirmation);
    await expect(confirmation).toContainText("279.000 đ");
    await confirm.click();
    await expect(replacement).toBeVisible();
    expect(state.voids).toEqual(["0", "2"]);
  });
}

test("missing purchase version never falls back to an unguarded write", async ({ page }) => {
  const { state, list } = await openReceipts(page, true, true);
  await list.getByRole("button", { name: "Sửa" }).click();
  await expect(page.getByText(/Thiếu phiên bản phiếu nhập/)).toBeVisible();
  await list.getByRole("button", { name: "Hủy" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(state.edits).toHaveLength(0);
  expect(state.voids).toHaveLength(0);
});

test("debt edits reject malformed or cleared prices without changing supplier debt", async ({ page }) => {
  const { state, list } = await openReceipts(page, false);
  await list.getByRole("button", { name: "Sửa" }).click();
  const dialog = page.getByRole("dialog", { name: /Sửa phiếu/ });
  await waitForDialog(dialog);
  const price = dialog.locator(".purchase-line").getByRole("spinbutton").last();
  const save = dialog.getByRole("button", { name: "Lưu thay đổi" });
  await expect(price).toHaveValue("100.000");
  for (const value of ["50.000,00", "-50000", "", "50k", "9007199254740993"]) {
    await price.fill(value);
    await price.press("Tab");
    await expect(price).toHaveValue(value);
    await expect(save).toBeDisabled();
    await expect(dialog.locator(".purchase-footer-total")).toContainText(/đơn giá/i);
    await expect(dialog.locator(".purchase-line-total")).toContainText("—");
  }
  await price.fill("9007199254740991");
  await expect(save).toBeDisabled();
  expect(state.edits).toHaveLength(0);
  await price.fill("50 000 đ");
  await expect(dialog).toContainText("Tổng phiếu 130.000 đ");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(state.edits).toEqual([expect.objectContaining({
    expected_version: 0, payment_status: "DEBT", goods_paid_amount: null, payment: null,
    items: [expect.objectContaining({ quantity: 2, unit_price: 50000 })], shipping_fee: 30000, shipping_payment: null
  })]);
});

test("paid edits keep the actual goods payment separate from validated shipping", async ({ page }) => {
  const { state, list } = await openReceipts(page, true);
  await list.getByRole("button", { name: "Sửa" }).click();
  const dialog = page.getByRole("dialog", { name: /Sửa phiếu/ });
  await waitForDialog(dialog);
  const fee = dialog.getByLabel("Phí vận chuyển", { exact: true });
  const paid = dialog.locator(".purchase-actual-paid input");
  const save = dialog.getByRole("button", { name: "Lưu thay đổi" });
  await expect(dialog.locator(".purchase-line").getByRole("spinbutton").last()).toBeDisabled();
  await expect(paid).toHaveValue("199.000");
  for (const invalid of ["-50000", "50.000,00", ""]) {
    await fee.fill(invalid);
    await fee.blur();
    await expect(fee).toHaveValue(invalid);
    await expect(save).toBeDisabled();
    await expect(dialog.locator(".purchase-footer-total").getByRole("alert")).toBeVisible();
    await expect(dialog.locator(".purchase-totals .purchase-grand-total strong").last()).toHaveText("—");
  }
  await fee.fill("50.000 VND");
  await expect(dialog).toContainText("Tổng thực chi 249.000 đ");
  for (const invalid of ["5.000,00", "0", "9007199254740991", ""]) {
    await paid.fill(invalid);
    await paid.press("Tab");
    await expect(save).toBeDisabled();
    await expect(dialog.locator(".purchase-footer-total").getByRole("alert")).toBeVisible();
    await expect(dialog.locator(".purchase-totals .purchase-grand-total strong").last()).toHaveText("—");
  }
  expect(state.edits).toHaveLength(0);
  await paid.fill("195.000 ₫");
  await expect(dialog).toContainText("Tổng thực chi 245.000 đ");
  await expect(dialog.locator(".purchase-rounding-difference")).toContainText("-5.000 đ");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(state.edits).toEqual([expect.objectContaining({
    expected_version: 0, goods_paid_amount: 195000, shipping_fee: 50000,
    payment: { account_type: "CASH", fund_account_id: 1 }, shipping_payment: { account_type: "CASH", fund_account_id: 1 }
  })]);
});

async function startPurchase(page: Page) {
  await openReceipts(page, false);
  const writes: unknown[] = [];
  await page.route("**/api/purchase-receipts", route => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 201, json: { receipt_code: "NK000008" } });
  });
  await page.getByRole("button", { name: /Thêm phiếu nhập/ }).click();
  const dialog = page.getByRole("dialog", { name: "Thêm phiếu nhập hàng" });
  await waitForDialog(dialog);
  const choose = async (selector: Locator, text: string) => {
    await selector.click();
    await page.locator(".ant-select-item-option:visible").getByText(text, { exact: true }).click();
    // The next line can offer the same item while the previous popup is still fading out.
    await expect(page.locator(".ant-select-dropdown:visible")).toHaveCount(0);
  };
  await choose(dialog.locator(".purchase-head-grid .ant-select-selector").first(), "Hải sản A");
  const line = dialog.locator(".purchase-line").first();
  await choose(line.locator(".ant-select-selector").first(), "Cua");
  const quantity = line.getByRole("spinbutton").first();
  const price = line.getByRole("spinbutton").last();
  const paid = dialog.locator(".purchase-actual-paid input");
  const save = dialog.getByRole("button", { name: "Lưu", exact: true });
  return { dialog, line, quantity, price, paid, save, writes, choose };
}

test("new purchases round each decimal line like the server before paying", async ({ page }) => {
  const { dialog, quantity, price, paid, save, writes, choose } = await startPurchase(page);
  await expect(price).toHaveValue("100.500");
  await expect(price).toBeInViewport();
  await quantity.fill("1.001");
  await expect(paid).toHaveValue("100.601");
  await dialog.getByRole("button", { name: /Thêm dòng/ }).click();
  const second = dialog.locator(".purchase-line").last();
  await choose(second.locator(".ant-select-selector").first(), "Cua");
  await second.getByRole("spinbutton").first().fill("1.001");
  await expect(dialog).toContainText("Tổng thực chi 201.202 đ");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([expect.objectContaining({ goods_paid_amount: 201202, shipping_fee: 0 })]);
});

test("manual goods payment stays cleared across changes and explicit zero allows free goods", async ({ page }) => {
  const { dialog, line, quantity, price, paid, save, writes, choose } = await startPurchase(page);
  await quantity.fill("2");
  await expect(paid).toHaveValue("201.000");
  await paid.clear();
  await paid.blur();
  await expect(save).toBeDisabled();
  await choose(line.locator(".ant-select-selector").last(), "g");
  await expect(price).toHaveValue("101");
  await quantity.fill("3");
  await expect(paid).toHaveValue("");
  await dialog.getByText("Chưa thanh toán", { exact: true }).click();
  await expect(dialog).toContainText("Tổng phiếu 303 đ");
  await expect(save).toBeEnabled();
  await dialog.getByText("Đã thanh toán", { exact: true }).click();
  await expect(paid).toHaveValue("");
  await expect(save).toBeDisabled();
  await price.fill("0");
  await expect(save).toBeDisabled();
  await paid.fill("0");
  await expect(dialog).toContainText("Tổng thực chi 0 đ");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([expect.objectContaining({
    goods_paid_amount: 0, shipping_payment: null, items: [expect.objectContaining({ unit_id: 4, unit_price: 0 })]
  })]);
});

test("decimal comma submits the correct quantity and rejects mixed separators", async ({ page }) => {
  const { dialog, quantity, price, paid, save, writes } = await startPurchase(page);
  await price.fill("50.000");
  await quantity.fill("1,5");
  await quantity.blur();
  await expect(paid).toHaveValue("75.000");
  for (const value of ["-1", "0", "1,2.5", "1 5", "1kg", "1,5,0", "1e2", "0.0001", ""]) {
    await quantity.fill(value);
    await quantity.blur();
    await expect(quantity).toHaveValue(value);
    await expect(save).toBeDisabled();
    await expect(dialog.getByRole("alert")).toContainText("số lượng");
  }
  expect(writes).toEqual([]);
  await quantity.pressSequentially("1,5");
  await expect(dialog).toContainText("Tổng thực chi 75.000 đ");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([expect.objectContaining({
    goods_paid_amount: 75000, items: [expect.objectContaining({ quantity: 1.5, unit_price: 50000 })]
  })]);
});
