import { openAsManager } from "./signedIn";
import { expect, test } from "@playwright/test";
import fixture from "./fixtures/payment-qr.json" with { type: "json" };

test("move a table across areas, keep the check and undo", async ({ page }) => {
  const areas = [{ id: 1, name: "Tầng 1" }, { id: 2, name: "Sân" }];
  const order = { ...fixture.order, version: 0, guest_count: 4 };
  const moves: Record<string, unknown>[] = [];
  const tables = [
    fixture.table,
    { ...fixture.table, id: 2, name: "Đang bận", open_order_id: 2 },
    { ...fixture.table, id: 3, name: "Bàn 03", open_order_id: null, seats: 2 },
    { ...fixture.table, id: 4, name: "Bàn 04", area_id: 2, area_name: "Sân", open_order_id: null }
  ];
  await page.route("**/api/**", async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const reply = (json: unknown) => route.fulfill({ json });
    if (path === "/api/backup/pos-reports") return reply({ status: "exists" });
    if (path === "/api/pos/tables") return reply(tables);
    if (path === "/api/pos/areas") return reply(areas);
    if (path === "/api/sales/orders") return reply([order]);
    if (path === "/api/sales/orders/1") return reply(order);
    if (path === "/api/pos/orders/1/kitchen-status") return reply({ sent_items: [], retry_pending: false });
    if (path === "/api/sales/table-moves") return reply(moves);
    if (path === "/api/sales/orders/1/move-table") {
      const input = req.postDataJSON();
      expect(input.expected_version).toBe(order.version);
      expect(input.from_table_id).toBe(order.table_id);
      expect(input.to_table_id).toBe(moves.length ? 1 : 4);
      expect(input.undo_of).toBe(moves.length ? 1 : undefined);
      expect(input.request_id).toBeTruthy();
      const from = tables[input.from_table_id - 1];
      const to = tables[input.to_table_id - 1];
      Object.assign(from, { open_order_id: null });
      to.open_order_id = order.id;
      order.version += 1;
      Object.assign(order, { table_id: to.id, table_name: to.name, area_id: to.area_id, area_name: to.area_name });
      const move = {
        ...input, id: moves.length + 1, order_id: order.id, order_code: order.order_code,
        order_version: order.version, to_area_id: to.area_id, to_table_name: to.name,
        from_table_name: from.name, from_area_name: from.area_name, to_area_name: to.area_name,
        moved_at: new Date().toISOString()
      };
      moves.unshift(move);
      return reply({ order, move });
    }
    if (req.method() !== "GET") throw new Error("Unexpected write " + path);
    return reply([]);
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const desk = (name: string) => page.locator(".pos-table").filter({ hasText: name });
  await openAsManager(page, "/?mode=pos");
  await button("Sơ đồ").click();
  await desk("Bàn QR Test").click();
  await button("Chuyển bàn").click();
  await expect(button("Xác nhận chuyển bàn")).toBeDisabled();
  await expect(desk("Đang bận")).toBeDisabled();
  await expect(desk("Bàn QR Test")).toBeDisabled();
  await page.getByRole("switch", { name: "Chỉ bàn trống" }).click();
  await expect(page.locator(".pos-table")).toHaveCount(1);
  await desk("Bàn 03").click();
  await button("Xác nhận chuyển bàn").click();
  await button("Chọn lại").click();
  expect(moves).toHaveLength(0);
  await page.getByRole("button", { name: /^Sân,/ }).click();
  await expect(button("Xác nhận chuyển bàn")).toBeDisabled();
  await page.getByRole("searchbox").fill("ban 4");
  await desk("Bàn 04").click();
  await expect(page.locator(".total")).toContainText("173.000");
  if (await button("Kiểm tra đơn").isVisible()) await button("Kiểm tra đơn").click();
  await button("Xác nhận chuyển bàn").click();
  await expect(page.locator(".notice")).toContainText("Sân · Bàn 04");
  await expect(desk("Bàn 04")).toContainText("173.000");
  await button("Hoàn tác").click();
  await expect(desk("Bàn QR Test")).toContainText("173.000");
  await button("Lịch sử chuyển bàn").click();
  await expect(page.locator(".pos-move-log")).toHaveCount(2);
});
