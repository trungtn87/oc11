import { apiRequest, setUnauthorizedHandler, showToast, type ManagerUser } from "./api";
import { escapeHtml } from "./format";
import { renderDashboardPage } from "./pages/dashboard";
import { renderInventoryPage } from "./pages/inventory";
import { renderMenuPage } from "./pages/menu";
import { renderOrdersPage } from "./pages/orders";
import { renderPurchasesPage } from "./pages/purchases";
import { renderSyncPage, stopSyncPolling } from "./pages/sync";

const NAV_ITEMS = [
  { path: "/", label: "Tổng quan", icon: "📊" },
  { path: "/menu", label: "Thực đơn", icon: "🍜" },
  { path: "/inventory", label: "Kho", icon: "📦" },
  { path: "/purchases", label: "Nhập hàng", icon: "🧾" },
  { path: "/orders", label: "Đơn bán", icon: "💳" },
  { path: "/sync", label: "Đồng bộ", icon: "☁️" },
];

const MOBILE_NAV = [
  { path: "/", label: "Tổng quan", icon: "📊" },
  { path: "/menu", label: "Thực đơn", icon: "🍜" },
  { path: "/inventory", label: "Kho", icon: "📦" },
  { path: "/purchases", label: "Nhập hàng", icon: "🧾" },
  { path: "/sync", label: "Đồng bộ", icon: "☁️" },
];

let currentUser: ManagerUser | null = null;
let storeName = "Quán Ốc 11";

function normalizeRoute(pathname: string): string {
  const clean = pathname.replace(/\/+$/, "") || "/";
  return NAV_ITEMS.some((i) => i.path === clean) ? clean : "/";
}

function renderLogin(): void {
  stopSyncPolling();
  const app = document.getElementById("app")!;
  app.innerHTML = `
    <div class="login-page">
      <div class="login-card">
        <div class="login-head">
          <div class="brand-mark">11</div>
          <div>
            <h1>${escapeHtml(storeName)}</h1>
            <p>Manager Online — Theo dõi & điều hành từ xa</p>
          </div>
        </div>
        <div id="login-err"></div>
        <form id="login-form">
          <div class="field">
            <label for="login-user">Tên đăng nhập</label>
            <input class="input" id="login-user" autocomplete="username" placeholder="admin" required />
          </div>
          <div class="field">
            <label for="login-pass">Mật khẩu</label>
            <input class="input" id="login-pass" type="password" autocomplete="current-password" required />
          </div>
          <button type="submit" class="btn btn-primary btn-block" id="login-submit">Đăng nhập</button>
        </form>
        <p class="muted" style="font-size:12px;margin:16px 0 0;text-align:center;">
          Kết nối bảo mật HTTPS trực tiếp Cloudflare D1 · Cookie phiên 12 giờ
        </p>
      </div>
    </div>
  `;

  const form = app.querySelector("#login-form") as HTMLFormElement;
  const errEl = app.querySelector("#login-err") as HTMLElement;
  const btn = app.querySelector("#login-submit") as HTMLButtonElement;
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    errEl.innerHTML = "";
    btn.disabled = true;
    btn.textContent = "Đang xác thực…";
    try {
      const res = await apiRequest<{ user: ManagerUser; store_name: string }>(
        "/api/manager/auth/login",
        {
          method: "POST",
          skipAuthRedirect: true,
          body: {
            username: (app.querySelector("#login-user") as HTMLInputElement).value.trim(),
            password: (app.querySelector("#login-pass") as HTMLInputElement).value,
          },
        },
      );
      currentUser = res.user;
      storeName = res.store_name || storeName;
      showToast(`Xin chào ${currentUser.display_name}!`, "ok");
      renderShell(normalizeRoute(window.location.pathname));
    } catch (err) {
      btn.disabled = false;
      btn.textContent = "Đăng nhập";
      errEl.innerHTML = `<div class="banner banner-danger">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
    }
  });
}

function renderShell(route: string): void {
  const app = document.getElementById("app")!;
  app.innerHTML = `
    <div class="shell">
      <aside class="sidebar">
        <div class="sidebar-brand">
          <div class="brand-mark sm">11</div>
          <div>
            <strong>${escapeHtml(storeName)}</strong>
            <span>Manager Online</span>
          </div>
        </div>
        <nav class="side-nav">
          ${NAV_ITEMS.map(
            (n) => `<button data-nav="${n.path}" class="${route === n.path ? "active" : ""}"><span>${n.icon}</span><span>${escapeHtml(n.label)}</span></button>`,
          ).join("")}
        </nav>
        <div class="sidebar-foot">
          <strong>${escapeHtml(currentUser?.display_name ?? "")}</strong>
          <div>Cloudflare Free · D1 APAC</div>
        </div>
      </aside>

      <header class="topbar">
        <div class="topbar-brand">
          <div class="brand-mark sm">11</div>
          <div class="topbar-title">${escapeHtml(storeName)} Online</div>
        </div>
        <div class="topbar-actions">
          <button class="btn btn-sm" data-nav="/orders">Đơn bán</button>
        </div>
      </header>

      <main class="main-content" id="page-root"></main>

      <nav class="bottom-nav">
        ${MOBILE_NAV.map(
          (n) => `<button data-nav="${n.path}" class="${route === n.path ? "active" : ""}"><span class="nav-ico">${n.icon}</span><span>${escapeHtml(n.label)}</span></button>`,
        ).join("")}
      </nav>
    </div>
  `;

  app.querySelectorAll("[data-nav]").forEach((el) => {
    el.addEventListener("click", () => {
      const target = (el as HTMLElement).dataset.nav || "/";
      navigate(target);
    });
  });

  const root = app.querySelector("#page-root") as HTMLElement;
  stopSyncPolling();
  if (route === "/menu") void renderMenuPage(root);
  else if (route === "/inventory") void renderInventoryPage(root);
  else if (route === "/purchases") void renderPurchasesPage(root);
  else if (route === "/orders") void renderOrdersPage(root);
  else if (route === "/sync") void renderSyncPage(root, currentUser!, handleLogout);
  else void renderDashboardPage(root, navigate);
}

function navigate(path: string): void {
  const next = normalizeRoute(path);
  if (window.location.pathname !== next) {
    window.history.pushState({}, "", next);
  }
  renderShell(next);
}

async function handleLogout(): Promise<void> {
  try {
    await apiRequest("/api/manager/auth/logout", { method: "POST", skipAuthRedirect: true });
  } catch {
    // Ignore logout errors
  }
  currentUser = null;
  renderLogin();
}

setUnauthorizedHandler(() => {
  currentUser = null;
  renderLogin();
});

window.addEventListener("popstate", () => {
  if (currentUser) renderShell(normalizeRoute(window.location.pathname));
});

async function boot(): Promise<void> {
  try {
    const res = await apiRequest<{ user: ManagerUser; store_name: string }>(
      "/api/manager/auth/me",
      { skipAuthRedirect: true },
    );
    currentUser = res.user;
    storeName = res.store_name || storeName;
    renderShell(normalizeRoute(window.location.pathname));
  } catch {
    renderLogin();
  }
}

void boot();
