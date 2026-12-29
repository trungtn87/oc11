import { ApiClientError, apiRequest, openModal, showToast } from "../api";
import { escapeHtml, fmtVnd, vnFold } from "../format";

interface MenuOption {
  id: number;
  service_option_id: number;
  service_option_name: string;
  extra_price: number;
  sale_price: number;
  reference_cost: number | null;
  is_active: boolean;
}

interface MenuItem {
  id: number;
  name: string;
  menu_group_id: number;
  group_name: string;
  sale_unit_id: number;
  unit_name: string;
  base_price: number;
  reference_cost: number | null;
  display_order: number;
  is_active: boolean;
  note: string | null;
  sync_uid: string;
  row_version: number;
  updated_at: string | null;
  options: MenuOption[];
}

interface MenuGroup {
  id: number;
  name: string;
  display_order: number;
  is_active: boolean;
}

let selectedGroupId = 0;
let searchText = "";
let menuItems: MenuItem[] = [];
let menuGroups: MenuGroup[] = [];

function openEditModal(item: MenuItem, onSaved: (updated: MenuItem) => void): void {
  const optionsHtml = item.options.length
    ? `<div style="margin-top:12px;">
        <div style="font-size:13px;font-weight:700;margin-bottom:8px;">Kiểu chế biến / phụ thu</div>
        ${item.options
          .map(
            (opt) => `
          <div class="opt-edit-row" data-opt-id="${opt.id}">
            <span style="font-weight:600;">${escapeHtml(opt.service_option_name)}</span>
            <input class="input" type="number" min="0" step="1000" data-opt-price value="${opt.extra_price}" aria-label="Phụ thu ${escapeHtml(opt.service_option_name)}" />
            <label class="switch-row" style="font-size:12px;">
              <input type="checkbox" data-opt-active ${opt.is_active ? "checked" : ""} /> Bán
            </label>
          </div>`,
          )
          .join("")}
      </div>`
    : "";

  openModal(
    `
    <div class="modal-head">
      <h3>Sửa món & giá bán</h3>
      <button class="btn btn-sm" data-modal-close>Đóng</button>
    </div>
    <div class="banner banner-info" style="font-size:12px;">
      <span>Thay đổi sẽ tự đồng bộ về máy POS tại quán trong ~15 giây. (Phiên bản hiện tại: v${item.row_version})</span>
    </div>
    <div id="menu-edit-err"></div>
    <form id="menu-edit-form">
      <div class="field">
        <label for="edit-name">Tên món</label>
        <input class="input" id="edit-name" value="${escapeHtml(item.name)}" required maxlength="150" />
      </div>
      <div class="field">
        <label for="edit-price">Giá bán cơ bản (VNĐ / ${escapeHtml(item.unit_name)})</label>
        <input class="input num" id="edit-price" type="number" min="0" step="1000" value="${item.base_price}" required />
      </div>
      <div class="field">
        <label class="switch-row">
          <input type="checkbox" id="edit-active" ${item.is_active ? "checked" : ""} />
          <span>Đang mở bán trên POS</span>
        </label>
      </div>
      <div class="field">
        <label for="edit-note">Ghi chú món</label>
        <textarea class="textarea" id="edit-note" maxlength="500">${escapeHtml(item.note ?? "")}</textarea>
      </div>
      ${optionsHtml}
      <div class="modal-foot">
        <button type="button" class="btn" data-modal-close>Hủy</button>
        <button type="submit" class="btn btn-primary" id="edit-save">Lưu & đồng bộ POS</button>
      </div>
    </form>
    `,
    (backdrop, close) => {
      const form = backdrop.querySelector("#menu-edit-form") as HTMLFormElement;
      const errBox = backdrop.querySelector("#menu-edit-err") as HTMLElement;
      const saveBtn = backdrop.querySelector("#edit-save") as HTMLButtonElement;

      form.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        errBox.innerHTML = "";
        saveBtn.disabled = true;
        saveBtn.textContent = "Đang lưu…";

        const optRows = Array.from(backdrop.querySelectorAll("[data-opt-id]")) as HTMLElement[];
        const optionsPayload = optRows.map((row) => ({
          id: Number(row.dataset.optId),
          extra_price: Number((row.querySelector("[data-opt-price]") as HTMLInputElement).value || "0"),
          is_active: (row.querySelector("[data-opt-active]") as HTMLInputElement).checked,
        }));

        try {
          const res = await apiRequest<{ item: MenuItem; server_seq: number }>(
            `/api/manager/menu/items/${item.id}`,
            {
              method: "PATCH",
              body: {
                expected_version: item.row_version,
                name: (backdrop.querySelector("#edit-name") as HTMLInputElement).value.trim(),
                base_price: Number((backdrop.querySelector("#edit-price") as HTMLInputElement).value || "0"),
                is_active: (backdrop.querySelector("#edit-active") as HTMLInputElement).checked,
                note: (backdrop.querySelector("#edit-note") as HTMLTextAreaElement).value.trim() || null,
                options: optionsPayload,
              },
            },
          );
          onSaved(res.item);
          showToast(`Đã lưu "${res.item.name}" (sync #${res.server_seq}). POS sẽ cập nhật sau ~15s.`, "ok");
          close();
        } catch (err) {
          saveBtn.disabled = false;
          saveBtn.textContent = "Lưu & đồng bộ POS";
          if (err instanceof ApiClientError && err.status === 409 && err.data?.server_item) {
            const serverItem = err.data.server_item as MenuItem;
            errBox.innerHTML = `
              <div class="banner banner-danger">
                <div>
                  <strong>Xung đột phiên bản!</strong> Món vừa được sửa trên thiết bị khác (bản mới: v${serverItem.row_version}, giá ${escapeHtml(fmtVnd(serverItem.base_price))}).
                </div>
                <button type="button" class="btn btn-sm" id="reload-server-item">Nạp bản mới</button>
              </div>`;
            backdrop.querySelector("#reload-server-item")?.addEventListener("click", () => {
              onSaved(serverItem);
              openEditModal(serverItem, onSaved);
            });
          } else {
            errBox.innerHTML = `<div class="banner banner-danger">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
          }
        }
      });
    },
  );
}

export async function renderMenuPage(container: HTMLElement): Promise<void> {
  container.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Thực đơn & Đổi giá từ xa</h2>
        <p>Sửa giá có khóa phiên bản (chống ghi đè) và tự đẩy về máy POS</p>
      </div>
      <button class="btn btn-sm" id="menu-refresh">Tải lại</button>
    </div>
    <div id="menu-toolbar"></div>
    <div id="menu-list"><div class="card empty-state">Đang tải thực đơn…</div></div>
  `;

  const paintList = () => {
    const toolbar = container.querySelector("#menu-toolbar");
    const list = container.querySelector("#menu-list");
    if (!toolbar || !list) return;

    toolbar.innerHTML = `
      <div class="toolbar">
        <input class="input search-box" id="menu-search" placeholder="Tìm món (không dấu được)…" value="${escapeHtml(searchText)}" />
        <div class="chips">
          <button class="chip ${selectedGroupId === 0 ? "active" : ""}" data-grp="0">Tất cả (${menuItems.length})</button>
          ${menuGroups
            .map(
              (g) => `<button class="chip ${selectedGroupId === g.id ? "active" : ""}" data-grp="${g.id}">${escapeHtml(g.name)}</button>`,
            )
            .join("")}
        </div>
      </div>
    `;

    const searchInput = toolbar.querySelector("#menu-search") as HTMLInputElement;
    searchInput.addEventListener("input", () => {
      searchText = searchInput.value;
      paintGridOnly();
    });
    toolbar.querySelectorAll("[data-grp]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedGroupId = Number((btn as HTMLElement).dataset.grp || "0");
        paintList();
      });
    });

    paintGridOnly();
  };

  const paintGridOnly = () => {
    const list = container.querySelector("#menu-list");
    if (!list) return;
    const q = vnFold(searchText);
    const filtered = menuItems.filter((mi) => {
      if (selectedGroupId !== 0 && mi.menu_group_id !== selectedGroupId) return false;
      if (q && !vnFold(`${mi.name} ${mi.group_name}`).includes(q)) return false;
      return true;
    });

    if (!filtered.length) {
      list.innerHTML = `<div class="card empty-state">Không tìm thấy món phù hợp.</div>`;
      return;
    }

    list.innerHTML = `
      <div class="menu-grid">
        ${filtered
          .map(
            (mi) => `
          <div class="menu-card ${mi.is_active ? "" : "inactive"}">
            <div class="menu-card-head">
              <div>
                <div class="menu-card-title">${escapeHtml(mi.name)}</div>
                <div class="muted" style="font-size:12px;">
                  ${escapeHtml(mi.group_name)} · ${escapeHtml(mi.unit_name)} · v${mi.row_version}
                  ${mi.is_active ? `<span class="badge badge-ok" style="margin-left:4px;">Đang bán</span>` : `<span class="badge badge-muted" style="margin-left:4px;">Ngưng</span>`}
                </div>
              </div>
              <div class="menu-price">${escapeHtml(fmtVnd(mi.base_price))}</div>
            </div>
            ${
              mi.options.length
                ? `<div class="opt-pills">
                    ${mi.options
                      .map(
                        (o) => `<span class="opt-pill ${o.is_active ? "" : "off"}">${escapeHtml(o.service_option_name)}: ${escapeHtml(fmtVnd(o.sale_price))}</span>`,
                      )
                      .join("")}
                  </div>`
                : ""
            }
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:auto;padding-top:4px;">
              <span class="muted" style="font-size:12px;">${mi.reference_cost !== null ? `Cost tham chiếu: ${escapeHtml(fmtVnd(mi.reference_cost))}` : "Chưa có cost tham chiếu"}</span>
              <button class="btn btn-sm btn-primary" data-edit-id="${mi.id}">Sửa giá</button>
            </div>
          </div>`,
          )
          .join("")}
      </div>
    `;

    list.querySelectorAll("[data-edit-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number((btn as HTMLElement).dataset.editId);
        const item = menuItems.find((m) => m.id === id);
        if (!item) return;
        openEditModal(item, (updated) => {
          const idx = menuItems.findIndex((m) => m.id === updated.id);
          if (idx !== -1) menuItems[idx] = updated;
          paintGridOnly();
        });
      });
    });
  };

  const load = async () => {
    const list = container.querySelector("#menu-list");
    if (list) list.innerHTML = `<div class="card empty-state">Đang tải thực đơn…</div>`;
    try {
      const data = await apiRequest<{ groups: MenuGroup[]; items: MenuItem[] }>("/api/manager/menu");
      menuGroups = data.groups;
      menuItems = data.items;
      paintList();
    } catch (err) {
      if (list) {
        list.innerHTML = `<div class="banner banner-danger">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
      }
    }
  };

  container.querySelector("#menu-refresh")?.addEventListener("click", () => void load());
  await load();
}
