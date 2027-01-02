import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";
import fixture from "./fixtures/payment-qr.json" with { type: "json" };
import type { FundAccount, PaymentQrInput, SaleOrder } from "../src/types";

// Synthetic QA data; every API is intercepted. No transfer or real print occurs.
async function mockPos(page: Page) {
  const state = {
    order: structuredClone(fixture.order) as SaleOrder,
    accounts: structuredClone(fixture.accounts) as FundAccount[],
    previews: [] as PaymentQrInput[],
    prints: [] as Array<{ path: string; body: Record<string, unknown> | null }>,
    payments: [] as Array<Record<string, unknown>>,
    failPrint: false,
    holdAccount: 0,
    qrGate: Promise.resolve(),
  };
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const body = req.postData() ? req.postDataJSON() : null;
    const reply = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (path === "/api/fund-accounts") return reply(state.accounts);
    if (path === "/api/pos/areas") return reply([{ id: 1, name: "Tầng 1", is_active: true, display_order: 0 }]);
    if (path === "/api/pos/tables") return reply([{ ...fixture.table,
      open_order_id: state.order.status === "OPEN" ? state.order.id : null,
      open_order_total: state.order.total_amount,
    }]);
    if (path === "/api/sales/orders") return reply(state.order.status === "OPEN" ? [state.order] : []);
    if (path === "/api/sales/orders/1") return reply(state.order);
    if (path.endsWith("/payment-qr")) {
      state.previews.push(body);
      // Capture before pausing to reproduce an old response arriving last.
      const account = state.accounts.find((row) => row.id === body.fund_account_id);
      const amount = state.order.total_amount;
      if (state.holdAccount === body.fund_account_id) await state.qrGate;
      if (!account?.bank_bin) return reply({ detail: "Cấu hình ngân hàng và số tài khoản trước khi tạo QR." }, 422);
      if (body.expected_total_amount !== amount) return reply({ detail: "Tổng tiền Order đã thay đổi. Hãy tải lại QR." }, 409);
      return reply({
        order_id: 1, order_code: "BH000001", fund_account_id: account.id,
        bank_bin: account.bank_bin, bank_name: account.bank_name,
        account_number: account.account_number, account_name: account.account_name,
        amount, transfer_content: "OC11 BH000001",
        qr_payload: fixture.qr_payloads[`${account.id}:${amount}` as keyof typeof fixture.qr_payloads],
      });
    }
    if (path.includes("/print-")) {
      state.prints.push({ path, body });
      if (path.endsWith("/print-payment-qr")) {
        if (body.expected_total_amount !== state.order.total_amount)
          return reply({ detail: "Tổng tiền Order đã thay đổi. Hãy tải lại QR." }, 409);
        const expected = fixture.qr_payloads[`${body.fund_account_id}:${state.order.total_amount}` as keyof typeof fixture.qr_payloads];
        if (body.expected_qr_payload !== expected)
          return reply({ detail: "Thông tin tài khoản nhận tiền đã thay đổi. Hãy tải lại QR." }, 409);
      }
      return reply({ order_id: 1, order_code: "BH000001",
        print_status: state.failPrint ? "FAILED" : "PRINTED",
        error_message: state.failPrint ? "Máy in hết giấy" : null, printer_results: [],
      });
    }
    if (path === "/api/sales/orders/1/pay") {
      state.payments.push(body);
      state.order = { ...state.order, status: "PAID", settlement_status: "PAID",
        actual_received_amount: body.actual_received_amount, fund_account_id: body.fund_account_id };
      return reply(state.order);
    }
    if (req.method() === "GET") return reply([]);
    return reply({ detail: `Unexpected mutation: ${path}` }, 500);
  });
  return state;
}

async function openCheckout(page: Page) {
  await openAsManager(page, "/?mode=pos");
  await page.getByRole("button", { name: "Sơ đồ", exact: true }).click();
  await page.locator(".pos-table").filter({ hasText: "Bàn QR Test" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Thanh toán", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Thanh toán · Tầng 1 / Bàn QR Test" })).toBeVisible();
}

async function openEstimate(page: Page) {
  await page.getByRole("button", { name: "In tạm tính", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "In phiếu tạm tính · BH000001" });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("QR is optional on the provisional bill; printer retry never takes payment", async ({ page }, testInfo) => {
  const state = await mockPos(page);
  await openCheckout(page);
  const dialog = await openEstimate(page);
  const includeQr = dialog.getByRole("checkbox", { name: "In QR chuyển khoản trên phiếu tạm tính" });
  await expect(includeQr).not.toBeChecked();
  await expect(dialog.locator(".pos-payment-qr")).toHaveCount(0);
  await dialog.getByRole("button", { name: "In tạm tính", exact: true }).click();
  await expect.poll(() => state.prints.length).toBe(1);
  expect(state.prints[0].path).toBe("/api/pos/orders/1/print-estimate");
  expect(state.previews).toHaveLength(0);

  await includeQr.check();
  const panel = dialog.getByRole("region", { name: "Mã QR chuyển khoản cho hóa đơn" });
  await expect(panel.getByText("00123456789", { exact: true })).toBeVisible();
  await expect(panel.locator("svg")).toBeVisible();
  await expect(panel.locator(".pos-payment-qr-amount")).toHaveText("173.000 đ");
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await dialog.screenshot({ path: testInfo.outputPath("estimate-with-qr.png") });

  state.failPrint = true;
  await panel.getByRole("button", { name: "In tạm tính có QR" }).click();
  await expect(panel.getByRole("alert")).toContainText("Máy in hết giấy");
  expect(state.payments).toHaveLength(0);
  expect(state.order.status).toBe("OPEN");
  state.failPrint = false;
  await panel.getByRole("button", { name: "In tạm tính có QR" }).click();
  await expect(panel.getByRole("status")).toContainText("Đơn vẫn chưa thanh toán");
  expect(state.prints[2].body).toMatchObject({
    fund_account_id: 2, expected_total_amount: 173000,
    expected_qr_payload: fixture.qr_payloads["2:173000"],
  });
  expect(state.payments).toHaveLength(0);
  await includeQr.uncheck();
  await expect(panel).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "In tạm tính", exact: true })).toBeVisible();
});

test("a late QR cannot replace the selected account; incomplete accounts cannot print QR", async ({ page }) => {
  const state = await mockPos(page);
  let release = () => {};
  state.holdAccount = 2;
  state.qrGate = new Promise<void>((resolve) => { release = resolve; });
  await openCheckout(page);
  const dialog = await openEstimate(page);
  await dialog.getByRole("checkbox").check();
  await expect.poll(() => state.previews.length).toBeGreaterThan(0);
  await expect(dialog.getByRole("button", { name: "In tạm tính có QR" })).toHaveCount(0);
  await dialog.locator(".ant-select-selector").click();
  await page.locator(".ant-select-item-option").filter({ hasText: "ACB nhận tiền" }).click();
  await expect(dialog.locator(".pos-payment-qr-details")).toContainText("ACB");
  release();
  await expect(dialog.getByText("123456789", { exact: true })).toBeVisible();
  await expect(dialog.getByText("00123456789", { exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "In tạm tính có QR" }).click();
  await expect.poll(() => state.prints.length).toBe(1);
  expect(state.prints[0].body?.fund_account_id).toBe(3);

  await dialog.locator(".ant-select-selector").click();
  await page.locator(".ant-select-item-option").filter({ hasText: "Tài khoản thiếu cấu hình" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Cấu hình ngân hàng");
  await expect(dialog.getByRole("button", { name: "In tạm tính có QR" })).toHaveCount(0);
  expect(state.payments).toHaveLength(0);
});

test("reload picks up a changed invoice; only explicit confirmation records received money", async ({ page }) => {
  const state = await mockPos(page);
  await openCheckout(page);
  await page.locator(".pos-checkout-actions").getByRole("button", { name: "Thanh toán", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Thanh toán · BH000001" });
  await dialog.getByRole("button", { name: /Chuyển khoản/ }).click();
  const panel = dialog.locator(".pos-payment-qr");
  await expect(panel.locator(".pos-payment-qr-amount")).toHaveText("173.000 đ");
  state.order.total_amount = 181000;
  await panel.getByRole("button", { name: "In tạm tính có QR" }).click();
  await expect(panel.getByRole("alert")).toContainText("Tổng tiền Order đã thay đổi");
  await panel.getByRole("button", { name: "Tải lại QR" }).click();
  await expect(panel.locator(".pos-payment-qr-amount")).toHaveText("181.000 đ");
  await expect(dialog.locator("#pos-payment-received")).toHaveValue("181000");
  await dialog.locator("#pos-payment-received").fill("179000");
  await expect(panel.locator(".pos-payment-qr-amount")).toHaveText("181.000 đ");
  await panel.getByRole("button", { name: "In tạm tính có QR" }).click();
  await expect(panel.getByRole("status")).toContainText("Đơn vẫn chưa thanh toán");
  expect(state.payments).toHaveLength(0);
  await dialog.getByRole("button", { name: "Xác nhận đã nhận tiền" }).click();
  await expect.poll(() => state.payments.length).toBe(1);
  expect(state.payments[0]).toMatchObject({
    payment_method: "BANK", fund_account_id: 2,
    actual_received_amount: 179000, expected_total_amount: 181000,
  });
});

test("a failed print still allows a PNG download without another payment", async ({ page }) => {
  const state = await mockPos(page);
  state.failPrint = true;
  await page.route("**/api/sales/orders/1/receipt.png", async route => {
    expect(route.request().headers()["x-oc11-local"]).toBe("1");
    const data = await page.evaluate(() => document.createElement("canvas").toDataURL("image/png"));
    await route.fulfill({ contentType: "image/png", body: Buffer.from(data.split(",")[1], "base64") });
  });
  await openCheckout(page);
  await page.locator(".pos-checkout-actions").getByRole("button", { name: "Thanh toán", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Thanh toán · BH000001" });
  await dialog.getByRole("button", { name: /Chuyển khoản/ }).click();
  await dialog.getByRole("button", { name: "Xác nhận đã nhận tiền" }).click();
  await page.getByRole("button", { name: "Để sau" }).click();
  await page.getByRole("button", { name: "Ảnh hóa đơn BH000001" }).click();
  await expect(page.getByAltText("Phiếu thanh toán BH000001")).toBeVisible();
  const result = page.waitForEvent("download");
  await page.getByText("Tải ảnh PNG", { exact: true }).click();
  expect((await result).suggestedFilename()).toBe("OC11-BH000001.png");
  expect(state.payments).toHaveLength(1);
  expect(state.prints).toHaveLength(1);
});

for (const mode of ["off", "unavailable", "unchecked", "checked"] as const) {
  test("POS invoice " + mode + " keeps a single cash payment", async ({ page }, testInfo) => {
    const state = await mockPos(page);
    state.accounts.push({ ...state.accounts[0], id: 7, name: "Quỹ thu ngân", type: "CASH" });
    await page.route("**/api/einvoice/availability", route => mode === "unavailable"
      ? route.abort() : route.fulfill({ json: { enabled: mode !== "off" } }));
    await openCheckout(page);
    await page.locator(".pos-checkout-actions").getByRole("button", { name: "Thanh toán", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Thanh toán · BH000001" });
    const cashBtn = dialog.getByRole("button", { name: /Tiền mặt/ });
    const bankBtn = dialog.getByRole("button", { name: /Chuyển khoản/ });
    const debtBtn = dialog.getByRole("button", { name: /Ghi nợ/ });
    await expect(cashBtn).toBeVisible();
    await expect(bankBtn).toBeVisible();
    await expect(debtBtn).toBeVisible();
    // Wait for modal zoom/enter transition before measuring positions.
    await expect.poll(async () => {
      const [b1, b2, b3] = await Promise.all([cashBtn.boundingBox(), bankBtn.boundingBox(), debtBtn.boundingBox()]);
      if (!b1 || !b2 || !b3) return false;
      if (testInfo.project.name === "desktop") {
        return Math.abs(b1.y - b2.y) < 4 && Math.abs(b2.y - b3.y) < 4;
      }
      return b1.height > 0 && b2.height > 0 && b3.height > 0;
    }).toBe(true);

    const checkbox = dialog.getByRole("checkbox", { name: "Xuất hóa đơn điện tử" });
    if (mode === "off" || mode === "unavailable") {
      await expect(checkbox).toHaveCount(0);
    } else {
      await expect(checkbox).toBeVisible();
      await expect(checkbox).not.toBeChecked();
      await expect.poll(async () => {
        const [cbBox, cashBox, debtBox] = await Promise.all([
          checkbox.boundingBox(), cashBtn.boundingBox(), debtBtn.boundingBox(),
        ]);
        if (!cbBox || !cashBox || !debtBox) return false;
        const bottom = Math.max(cashBox.y + cashBox.height, debtBox.y + debtBox.height);
        return cbBox.y > bottom - 4;
      }).toBe(true);
      await checkbox.check();
      if (mode === "unchecked") await checkbox.uncheck();
    }
    await dialog.screenshot({ path: testInfo.outputPath("choice-" + mode + ".png") });
    await cashBtn.click();
    await dialog.screenshot({ path: testInfo.outputPath("cash-" + mode + ".png") });
    if (mode === "checked") {
      await expect(dialog.getByText("Sẽ đánh dấu chờ xuất HĐĐT để xử lý trên Web quản lý.")).toBeVisible();
      await expect(dialog.getByLabel("Tên người mua")).toHaveCount(0);
      await dialog.getByRole("button", { name: "Thanh toán & lưu yêu cầu HĐĐT" }).click();
    } else {
      await dialog.getByRole("button", { name: "Xác nhận thanh toán" }).click();
    }
    await expect.poll(() => state.payments.length).toBe(1);
    expect(state.payments[0]).toMatchObject({ request_einvoice: mode === "checked", payment_method: "CASH" });
    expect(state.payments[0]).not.toHaveProperty("invoice_buyer");
    if (mode === "checked") {
      expect(state.payments[0].invoice_request_id).toBeTruthy();
    }
  });
}
