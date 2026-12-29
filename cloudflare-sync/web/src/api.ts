export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(fn: () => void): void {
  unauthorizedHandler = fn;
}

export async function apiRequest<T>(
  path: string,
  options: { method?: string; body?: unknown; skipAuthRedirect?: boolean } = {},
): Promise<T> {
  const method = (options.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {
    Accept: "application/json",
    "X-OC11-Manager": "1",
  };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }

  const resp = await fetch(path, {
    method,
    headers,
    body,
    credentials: "same-origin",
  });

  let data: Record<string, unknown> = {};
  try {
    data = (await resp.json()) as Record<string, unknown>;
  } catch {
    data = {};
  }

  if (resp.status === 401 && !options.skipAuthRedirect && unauthorizedHandler) {
    unauthorizedHandler();
  }
  if (!resp.ok) {
    const detail = typeof data.detail === "string" ? data.detail : `Lỗi máy chủ (HTTP ${resp.status})`;
    throw new ApiClientError(resp.status, detail, data);
  }
  return data as T;
}

export interface ManagerUser {
  id: number;
  username: string;
  display_name: string;
  role: "OWNER" | "MANAGER";
}

export function showToast(message: string, kind: "info" | "ok" | "err" = "info"): void {
  const root = document.getElementById("toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = `toast ${kind === "info" ? "" : kind}`;
  el.textContent = message;
  root.appendChild(el);
  window.setTimeout(() => {
    el.remove();
  }, 3400);
}

export function openModal(html: string, onMount?: (backdrop: HTMLElement, close: () => void) => void): () => void {
  const root = document.getElementById("modal-root");
  if (!root) return () => {};
  root.innerHTML = "";
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `<div class="modal-sheet">${html}</div>`;
  const close = () => {
    backdrop.remove();
  };
  backdrop.addEventListener("click", (ev) => {
    if (ev.target === backdrop) close();
  });
  backdrop.querySelectorAll("[data-modal-close]").forEach((btn) => {
    btn.addEventListener("click", close);
  });
  root.appendChild(backdrop);
  if (onMount) onMount(backdrop, close);
  return close;
}
