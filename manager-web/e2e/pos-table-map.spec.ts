import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";
import fixture from "./fixtures/payment-qr.json" with { type: "json" };

test("table map fits the last row and scrolls areas independently", async ({ page }, testInfo) => {
  const narrow = testInfo.project.name === "narrow";
  if (!narrow) await page.setViewportSize({ width: 1024, height: 600 });
  const areas = Array.from({ length: 20 }, (_, i) => ({
    id: i + 1, name: i === 1 ? "Ship" : "Tầng " + (i + 1)
  }));
  const tables = Array.from({ length: 8 }, (_, i) => ({
    ...fixture.table, id: i + 1, name: "Bàn " + (i + 1), open_order_id: null,
    pos_x: 5 + (i % 4) * 25, pos_y: i < 4 ? 0 : 84
  }));
  const ship = [
    { ...fixture.table, area_id: 2, id: 9, name: "Đang bận" },
    { ...fixture.table, area_id: 2, id: 10, name: "Bàn Ship", open_order_id: null }
  ];
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/backup/pos-reports") return route.fulfill({ json: { status: "exists" } });
    if (path === "/api/pos/areas") return route.fulfill({ json: areas });
    if (path === "/api/pos/tables") return route.fulfill({ json: [...tables, ...ship] });
    return route.fulfill({ json: [] });
  });

  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await openAsManager(page, "/?mode=pos");
  await button("Sơ đồ").click();
  await expect(page.getByRole("searchbox")).toHaveCount(0);
  await expect(button("Tầng 1, 8/8 bàn trống")).toHaveAttribute("aria-pressed", "true");
  const list = page.getByRole("group", { name: "Khu vực và số bàn trống" });
  await expect(list).toHaveCSS("flex-direction", narrow ? "row" : "column");
  expect(await list.evaluate(el => ({
    x: el.scrollWidth > el.clientWidth, y: el.scrollHeight > el.clientHeight
  }))).toEqual({ x: narrow, y: !narrow });

  for (const mode of ["Dạng lưới", "Theo vị trí"]) {
    await expect(page.locator(".pos-table")).toHaveCount(8);
    await expect(page.locator(".pos-table").last().locator(".chairs.low")).toBeInViewport({ ratio: 1 });
    await button(mode).click();
  }
  await button("Ship, 1/2 bàn trống").click();
  await expect(page.locator(".checkline")).toContainText("1/2 bàn trống");
  await page.getByRole("switch", { name: "Chỉ bàn trống" }).click();
  await expect(page.locator(".pos-table")).toHaveCount(1);
  await expect(page.locator(".pos-table")).toContainText("Bàn Ship");
  ship[0].open_order_id = null;
  await button("Làm mới").click();
  await expect(button("Ship, 2/2 bàn trống")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".pos-table")).toHaveCount(2);
  await button("Tầng 20, 0/0 bàn trống").click();
  await expect(page.getByText("Khu vực này chưa có bàn.")).toBeVisible();
  await expect(button("Làm mới")).toBeInViewport();
});
