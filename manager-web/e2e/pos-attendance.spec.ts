import { expect, test } from "@playwright/test";

test("cashier can record today's attendance (respecting Web locks) and salary advances on POS", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2027-01-02T10:00:00+07:00"));
  const writes: { method: string; path: string; data?: Record<string, unknown> }[] = [];
  let advances = [
    {
      id: 50,
      employee_id: "NV01",
      employee_name: "Ngân",
      business_day: "2027-01-02",
      transaction_time: "2027-01-02T09:15",
      amount: 200_000,
      reference_code: "PC-20270102-001",
      fund_account_id: 7,
      fund_name: "Két quầy",
      note: "Ứng sáng",
    },
  ];

  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();

    if (path === "/api/pos/attendance/day" && method === "GET") {
      return route.fulfill({
        json: {
          work_date: "2027-01-02",
          shift_start: "08:00",
          default_present: true,
          default_from: "2027-01-01",
          rows: [
            {
              employee_id: "NV01",
              employee_name: "Ngân",
              work_date: "2027-01-02",
              state: "UNRECORDED",
              clock_in: null,
              clock_out: null,
              paid_minutes: null,
              source: null,
              shift_start: "08:00",
              revision: 0,
              monthly_salary: 9_000_000,
              editable: true,
            },
            {
              employee_id: "NV02",
              employee_name: "Nhật Anh",
              work_date: "2027-01-02",
              state: "ABSENT",
              clock_in: null,
              clock_out: null,
              paid_minutes: 0,
              source: "WEB",
              shift_start: "08:00",
              revision: 1,
              monthly_salary: 6_000_000,
              editable: false,
            },
          ],
        },
      });
    }

    if (path === "/api/pos/attendance/day" && method === "PUT") {
      const data = req.postDataJSON();
      writes.push({ method, path, data });
      return route.fulfill({
        json: {
          work_date: "2027-01-02",
          shift_start: "08:00",
          default_present: true,
          default_from: "2027-01-01",
          rows: [
            {
              employee_id: "NV01",
              employee_name: "Ngân",
              work_date: "2027-01-02",
              state: "PRESENT",
              clock_in: "2027-01-02T08:30",
              clock_out: "2027-01-02T16:00",
              paid_minutes: 450,
              source: "POS",
              shift_start: "08:00",
              revision: 1,
              monthly_salary: 9_000_000,
              editable: true,
            },
            {
              employee_id: "NV02",
              employee_name: "Nhật Anh",
              work_date: "2027-01-02",
              state: "ABSENT",
              clock_in: null,
              clock_out: null,
              paid_minutes: 0,
              source: "WEB",
              shift_start: "08:00",
              revision: 1,
              monthly_salary: 6_000_000,
              editable: false,
            },
          ],
        },
      });
    }

    if (path === "/api/pos/salary-advances/today" && method === "GET") {
      return route.fulfill({
        json: {
          work_date: "2027-01-02",
          employees: [
            { id: "NV01", name: "Ngân" },
            { id: "NV02", name: "Nhật Anh" },
          ],
          accounts: [
            { id: 7, name: "Két quầy", type: "CASH", is_default: true, current_balance: 2_000_000 },
          ],
          advances,
          total_amount: advances.reduce((sum, item) => sum + item.amount, 0),
        },
      });
    }

    if (path === "/api/pos/salary-advances" && method === "POST") {
      const data = req.postDataJSON();
      writes.push({ method, path, data });
      advances = [
        {
          id: 51,
          employee_id: data.employee_id,
          employee_name: data.employee_id === "NV01" ? "Ngân" : "Nhật Anh",
          business_day: "2027-01-02",
          transaction_time: "2027-01-02T10:00",
          amount: data.amount,
          reference_code: "PC-20270102-002",
          fund_account_id: 7,
          fund_name: "Két quầy",
          note: data.note,
        },
        ...advances,
      ];
      return route.fulfill({ status: 201, json: { created_ids: [51], reference_codes: ["PC-20270102-002"] } });
    }

    if (path === "/api/pos/areas" || path === "/api/pos/tables" || path === "/api/pos/menu") {
      return route.fulfill({ json: [] });
    }
    return route.fulfill({ json: [] });
  });

  await page.route("**/api/auth/session", (route) => route.fulfill({
    json: {
      setup_required: false,
      local: true,
      user: { id: 2, name: "Thu ngân", role: "CASHIER" },
    },
  }));
  await page.goto("/?mode=pos");
  await page.getByRole("button", { name: "Menu" }).click();
  await expect(page.getByRole("button", { name: "Chấm công" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Ứng lương" })).toBeVisible();
  await page.getByRole("button", { name: "Chấm công" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("đã sửa Web")).toBeVisible();
  await expect(dialog.getByRole("group", { name: "Nhật Anh" }).getByRole("button", { name: "Nghỉ làm" })).toBeDisabled();
  await expect(dialog.getByText(/−200\.000\s*₫/)).toBeVisible();

  await dialog.getByRole("group", { name: "Ngân" }).getByRole("button", { name: "Đi muộn" }).click();
  await expect(dialog.getByText("Vào lúc 08:30")).toBeVisible();
  await expect(dialog.getByText(/−18\.750\s*₫/)).toBeVisible();
  await dialog.getByRole("button", { name: "Lưu chấm công" }).click();
  await expect(dialog.getByText(/Đã lưu chấm công/)).toBeVisible();

  expect(writes[0]).toEqual({
    method: "PUT",
    path: "/api/pos/attendance/day",
    data: {
      work_date: "2027-01-02",
      shift_start: "08:00",
      entries: [{
        employee_id: "NV01",
        expected_revision: 0,
        state: "PRESENT",
        clock_in: "2027-01-02T08:30",
        clock_out: "2027-01-02T16:00",
      }],
    },
  });

  await dialog.getByRole("button", { name: "Ứng lương · Ngân" }).click();
  await expect(dialog.getByText("PC-20270102-001")).toBeVisible();
  await dialog.getByLabel("Số tiền ứng").fill("500.000");
  await dialog.getByRole("button", { name: "Ứng và trừ quỹ" }).click();
  await expect(dialog.getByText("Đã ghi phiếu chi ứng lương và trừ vào Két quầy.")).toBeVisible();
  await expect(dialog.getByText("PC-20270102-002")).toBeVisible();
  expect(writes[1].data).toMatchObject({
    employee_id: "NV01",
    fund_account_id: 7,
    amount: 500_000,
    note: null,
  });
});
