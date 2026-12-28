import type { Page, Route } from "@playwright/test";

// Business scenarios start after PIN entry. Install after broad API mocks,
// including for the manager tab opened from the POS menu.
export async function openAsManager(page: Page, path: string) {
  const session = (route: Route) => route.fulfill({ json: {
    setup_required: false, local: true, user: { id: 1, name: "Quản lý", role: "MANAGER" },
  } });
  await page.context().route("**/api/auth/session", session);
  await page.route("**/api/auth/session", session);
  return page.goto(path);
}
