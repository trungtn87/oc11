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
      case "/api/items": return reply([{ id: 8, name: "Cua", is_active: true,
        conversions: [{ unit_id: 3, unit_name: "kg", is_active: true }] }]);
      case "/api/fund-accounts": return reply([{ id: 1, name: "Quỹ chính", type: "CASH", is_active: true }]);
      default: return reply([]);
    }
  });
  await page.goto("/");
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
