import { openAsManager } from "./signedIn";
import { expect, test, type Page } from "@playwright/test";

async function openLedger(page: Page) {
  const attempts: { client_sync_id: string, amount: number, transaction_type: string }[] = [];
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const reply = (json: unknown) => route.fulfill({ json });
    const expense = attempts[0]?.transaction_type === "NORMAL" ? attempts[0] : null;
    const balance = 1000000 - (expense?.amount ?? 0);
    switch (new URL(request.url()).pathname) {
      case "/api/fund-accounts":
        return reply([
          { id: 1, name: "Quỹ quán", type: "CASH", current_balance: balance, is_active: true, is_default: true },
          { id: 2, name: "Tiền đi chợ", type: "CASH", current_balance: 0, is_active: true }
        ]);
      case "/api/fund-transaction-categories":
        return reply([{ id: 3, name: "Gas", direction: "OUT", is_active: true }]);
      case "/api/fund-transactions":
        if (request.method() === "POST") {
          const posted = request.postDataJSON();
          attempts.push(posted);
          if (attempts.length === 1) return route.abort("connectionreset");
          if (posted.amount !== attempts[0].amount) {
            return route.fulfill({ status: 409, json: { detail: "Đã ghi phiếu PC-01 với nội dung khác. Hãy đối chiếu sổ tiền." } });
          }
          if (attempts.length === 2) {
            return reply({ created_ids: [2, 3], reference_codes: ["PC-01", "PT-01"], replayed: true });
          }
          return reply({ created_ids: [4, 5], reference_codes: ["PC-02", "PT-02"] });
        }
        return reply({
          items: expense ? [{ ...expense, id: 2, reference_code: "PC-01", running_balance: balance }] : [],
          total_in: 0, total_out: expense?.amount ?? 0, opening_balance: 1000000, closing_balance: balance
        });
      default: return reply([]);
    }
  });
  await openAsManager(page, "/");
  const menu = page.locator(".main-menu");
  await menu.getByText("Thu chi", { exact: true }).click();
  await menu.getByText("Sổ quỹ", { exact: true }).click();
  await expect(page.locator("tbody").first()).toContainText("1.000.000");
  const open = page.getByRole("button", { name: /Phiếu chi/ }).first();
  const dialog = page.getByRole("dialog");
  const select = async (label: string, choice: string) => {
    await dialog.locator(".ant-form-item").filter({ hasText: label }).locator(".ant-select-selector").first().click();
    await page.locator(".ant-select-item-option").filter({ hasText: choice }).first().click();
  };
  return { attempts, open, dialog, select, save: dialog.getByRole("button", { name: "Lưu phiếu" }) };
}

test("lost transfer response reuses one request until a new form is opened", async ({ page }) => {
  const { attempts, open, dialog, select, save } = await openLedger(page);
  const submitTransfer = async () => {
    await open.click();
    await select("Loại giao dịch", "Chuyển quỹ");
    await select("Chuyển đến", "Tiền đi chợ");
    await dialog.getByRole("spinbutton").fill("300000");
    await save.click();
  };
  await submitTransfer();
  await expect(dialog.getByText(/Nếu mất kết nối/)).toBeInViewport();
  await save.click();
  await expect(page.getByText(/PC-01, PT-01 trước đó. Không tạo thêm phiếu/)).toBeVisible();
  await expect(dialog).toBeHidden();
  expect(attempts[0].client_sync_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(attempts[1]).toEqual(attempts[0]);

  await submitTransfer();
  await expect(page.getByText("Đã tạo phiếu chi PC-02, PT-02.")).toBeVisible();
  expect(attempts).toHaveLength(3);
  expect(attempts[2].client_sync_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(attempts[2].client_sync_id).not.toBe(attempts[0].client_sync_id);
});

test("editing a retry keeps the request ID and shows the original voucher on conflict", async ({ page }) => {
  const { attempts, open, dialog, select, save } = await openLedger(page);
  await open.click();
  await select("Loại thu/chi", "Gas");
  await dialog.getByPlaceholder("Nhập mục đích thu/chi...").fill("Đổi bình gas");
  await dialog.getByRole("spinbutton").fill("300000");
  await save.click();
  await expect(dialog).toContainText("Nếu mất kết nối");
  const amount = dialog.getByRole("spinbutton");
  await amount.clear();
  await amount.blur();
  await expect(amount).toHaveValue("");
  await expect(save).toBeDisabled();
  await amount.fill("400.000,00");
  await expect(save).toBeDisabled();
  expect(attempts).toHaveLength(1);
  await amount.fill("400000");
  await save.click();
  await expect(dialog).toContainText("Đã ghi phiếu PC-01 với nội dung khác");
  expect(attempts[0].client_sync_id).toBeTruthy();
  expect(attempts[1]).toEqual({ ...attempts[0], amount: 400000 });
  await dialog.getByRole("button", { name: "Hủy" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".money-ledger-table tbody").first()).toContainText("PC-01");
  await open.click();
  await expect(dialog).toContainText("700.000 đ");
  await expect(dialog).not.toContainText("PC-01");
});
