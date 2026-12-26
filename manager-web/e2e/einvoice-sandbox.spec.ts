import { expect, test } from "@playwright/test";

test("offline invoice requires one confirmation and reconciles a lost send response", async ({ page }) => {
  const writes: unknown[] = [];
  const base = "/api/einvoice";
  const run = {
    id: 4, scenario: "SEND_TIMEOUT", series: ["MTT-DEMO-01"], guid: "mock-guid",
    connection_id: 6, connection_revision: 2, certificate: "MOCK-CERT-2418",
  };
  const invoice = {
    ...run, test_external_id: "TEST-4", payload: {
      serial: run.series[0], invoiceCustomer: { fullName: "Khách lẻ mẫu" },
      eInvoiceItems: [{ productName: "Món mẫu", amount: 100, vatAmount: 10, totalAmount: 110 }],
    }
  };
  await page.route("**/api/**", route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "POST") writes.push([path, req.postDataJSON()]);
    if (path.startsWith(base + "/")) expect(req.headers()["x-oc11-local"]).toBe("1");
    switch (path) {
      case base + "/sandbox/check":
        return route.fulfill({ json: { ...run, version: 1, phase: "READY" } });
      case base + "/connections/6/sandbox-runs":
        return route.fulfill({ json: { ...invoice, version: 2, phase: "CREATED" } });
      case base + "/dispatches/4/send":
        return route.fulfill({ json: { ...invoice, version: 3, phase: "SEND_UNKNOWN" } });
      case base + "/dispatches/4/refresh":
        return route.fulfill({ json: { ...invoice, version: 4, phase: "DONE" } });
      case base + "/dispatches/4/files/xml":
        return route.fulfill({ contentType: "application/xml", body: "<OC11MockInvoice/>" });
      default:
        return route.fulfill({ json: [] });
    }
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("/");
  await page.locator(".main-menu").getByText("Cài đặt", { exact: true }).click();
  await page.getByRole("tab", { name: "Kết nối HĐĐT" }).click();
  await button("Thử eHoaDon Online").click();
  await expect(page.getByText(/Mô phỏng ngoại tuyến/)).toBeVisible();
  await page.getByText("Thành công", { exact: true }).click();
  await page.getByText("Mất phản hồi khi gửi", { exact: true }).last().click();
  await button("Kiểm tra kết nối mẫu").click();
  await button("Tạo hóa đơn mẫu").click();
  await button("Gửi thử một hóa đơn").click();
  await expect(button("Xác nhận gửi thử")).toBeVisible();
  expect(writes).toHaveLength(2);
  await button("Xác nhận gửi thử").click();
  await expect(button("Đối soát")).toBeVisible();
  await expect(button("Gửi thử một hóa đơn")).toHaveCount(0);
  await expect(button("Tải XML mẫu")).toHaveCount(0);
  await button("Đối soát").click();
  const download = page.waitForEvent("download");
  await button("Tải XML mẫu").click();
  expect((await download).suggestedFilename()).toBe("OC11-MOCK-4.xml");
  expect(writes).toEqual([
    [base + "/sandbox/check", { scenario: "SEND_TIMEOUT" }],
    [base + "/connections/6/sandbox-runs", {
      revision: 2, guid: run.guid, serial: run.series[0], buyer: "PERSON",
    }],
    [base + "/dispatches/4/send", { version: 2, confirm_id: "TEST-4" }],
    [base + "/dispatches/4/refresh", { version: 3 }],
  ]);
});
