import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";

test("SePay requires explicit standard template choice and one confirmation before issue", async ({ page }) => {
  const base = "/api/einvoice/sepay-test";
  const series = "C26TSE";
  const posted: string[] = [];
  const run = {
    id: 1, reference_code: "test-ref-1", payload: {
      template_code: "2", invoice_series: series, issued_date: "2026-01-12 09:00:00",
      items: [{ item_name: "Món mẫu", unit_price: 160000 }], total_amount: 160000,
    },
  };
  const phases = ["READY", "CREATING", "DRAFT", "ISSUING", "ISSUED"];
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (!path.startsWith(base)) return route.fulfill({ json: [] });
    const url = path.slice(base.length);
    if (url === "/login") {
      expect(req.postDataJSON()).toEqual({ mode: "SANDBOX", client_id: "test-client", client_secret: "test-secret" });
      return route.fulfill({ json: { key: "local-session", mode: "SANDBOX", accounts: { a: "matbao" }, quota: 999 } });
    }
    expect(req.headers()["x-oc11-sepay"]).toBe("local-session");
    if (url === "/accounts/a") return route.fulfill({ json: {
      templates: [{ template: "2", series, kind: "STANDARD" }], history: [],
    } });
    if (url === "/runs/1/files/xml") return route.fulfill({ contentType: "application/xml", body: "<Invoice/>" });
    if (url === "/logout") return route.fulfill({ json: { closed: true } });
    if (url === "/runs") expect(req.postDataJSON()).toEqual({ account: "a", template: "2", series, kind: "STANDARD" });
    if (url.includes("/submit/")) expect(req.postDataJSON()).toEqual({ reference_code: run.reference_code, version: posted.length });
    posted.push(url);
    return route.fulfill({ json: { ...run, phase: phases[posted.length - 1], version: posted.length } });
  });
  await openAsManager(page, "/");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await page.getByRole("tab", { name: "Kết nối HĐĐT" }).click();
  await button("Thử SePay eInvoice").click();
  await page.getByLabel("Client ID của eInvoice sandbox").fill("test-client");
  await page.getByLabel("Client Secret của eInvoice sandbox").fill("test-secret");
  await button("Kết nối sandbox").click();
  await expect(page.getByText(/Chưa có ký hiệu máy tính tiền/)).toBeVisible();
  await expect(button("Xem trước dữ liệu giả")).toBeDisabled();
  await page.getByRole("combobox", { name: "Mẫu hóa đơn thử" }).press("ArrowDown");
  await page.getByText(/2 · Bán hàng · C26TSE/).last().click();
  await button("Xem trước dữ liệu giả").click();
  await button("Tạo nháp thử").click();
  await button("Tra trạng thái").click();
  await button("Phát hành thử").click();
  await button("Quay lại").click();
  expect(posted).toHaveLength(3);
  await button("Phát hành thử").click();
  await button("Xác nhận phát hành thử").click();
  await button("Tra trạng thái").click();
  const download = page.waitForEvent("download");
  await button("Tải XML").click();
  expect((await download).suggestedFilename()).toBe("OC11-SANDBOX-1.xml");
  expect(posted).toEqual(["/runs", "/runs/1/submit/create", "/runs/1/refresh", "/runs/1/submit/issue", "/runs/1/refresh"]);
});
