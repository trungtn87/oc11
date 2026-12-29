import { apiRequest } from "../api";
import { escapeHtml, fmtDateTime, fmtQty, fmtVnd } from "../format";

interface InventoryResponse {
  as_of: string;
  counts: { all: number; negative: number; zero: number; positive: number; reorder: number };
  items: Array<{
    id: number;
    name: string;
    group_name: string;
    unit: string;
    smallest_unit: string;
    quantity: number;
    smallest_quantity: number;
    min_stock_quantity: number | null;
    last_purchase_unit_price: number | null;
    valuation: number | null;
    is_active: boolean;
    reorder_due: boolean;
    status: "NEGATIVE" | "ZERO" | "POSITIVE";
  }>;
}

let activeFilter = "ALL";
let search = "";

export async function renderInventoryPage(container: HTMLElement): Promise<void> {
  container.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Tồn kho hiện tại</h2>
        <p id="inv-sub">Theo dõi tồn âm, hết hàng và nguyên liệu chạm định mức</p>
      </div>
      <button class="btn btn-sm" id="inv-refresh">Làm mới</button>
    </div>
    <div id="inv-toolbar"></div>
    <div id="inv-body"><div class="card empty-state">Đang tải tồn kho…</div></div>
  `;

  const load = async () => {
    const body = container.querySelector("#inv-body") as HTMLElement;
    const toolbar = container.querySelector("#inv-toolbar") as HTMLElement;
    body.innerHTML = `<div class="card empty-state">Đang tải tồn kho…</div>`;
    try {
      const qs = new URLSearchParams({ filter: activeFilter });
      if (search.trim()) qs.set("q", search.trim());
      const data = await apiRequest<InventoryResponse>(`/api/manager/inventory?${qs.toString()}`);

      const sub = container.querySelector("#inv-sub");
      if (sub) sub.textContent = `Cập nhật lúc ${fmtDateTime(data.as_of)} · Tự đồng bộ cùng POS & Android`;

      toolbar.innerHTML = `
        <div class="toolbar">
          <input class="input search-box" id="inv-search" placeholder="Tìm nguyên liệu…" value="${escapeHtml(search)}" />
          <div class="chips">
            <button class="chip ${activeFilter === "ALL" ? "active" : ""}" data-f="ALL">Tất cả (${data.counts.all})</button>
            <button class="chip ${activeFilter === "NEGATIVE" ? "active" : ""}" data-f="NEGATIVE">Âm kho (${data.counts.negative})</button>
            <button class="chip ${activeFilter === "ZERO" ? "active" : ""}" data-f="ZERO">Hết hàng (${data.counts.zero})</button>
            <button class="chip ${activeFilter === "REORDER" ? "active" : ""}" data-f="REORDER">Cần nhập (${data.counts.reorder})</button>
            <button class="chip ${activeFilter === "POSITIVE" ? "active" : ""}" data-f="POSITIVE">Còn hàng (${data.counts.positive})</button>
          </div>
        </div>
      `;

      toolbar.querySelectorAll("[data-f]").forEach((btn) => {
        btn.addEventListener("click", () => {
          activeFilter = (btn as HTMLElement).dataset.f || "ALL";
          void load();
        });
      });

      const searchEl = toolbar.querySelector("#inv-search") as HTMLInputElement;
      searchEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          search = searchEl.value;
          void load();
        }
      });
      searchEl.addEventListener("blur", () => {
        if (search !== searchEl.value) {
          search = searchEl.value;
          void load();
        }
      });

      if (!data.items.length) {
        body.innerHTML = `<div class="card empty-state">Không có mặt hàng nào ở mục này.</div>`;
        return;
      }

      body.innerHTML = `
        <div class="card">
          <div class="table-wrap">
            <table class="tbl">
              <thead>
                <tr>
                  <th>Nguyên liệu</th>
                  <th>Nhóm</th>
                  <th class="r">Tồn kho</th>
                  <th class="r">Giá nhập gần nhất</th>
                  <th class="r">Giá trị ước tính</th>
                  <th>Trạng thái</th>
                </tr>
              </thead>
              <tbody>
                ${data.items
                  .map((it) => {
                    const badgeClass =
                      it.status === "NEGATIVE" ? "badge-danger" : it.status === "ZERO" ? "badge-warn" : "badge-ok";
                    const label =
                      it.status === "NEGATIVE" ? "Âm kho" : it.status === "ZERO" ? "Hết hàng" : "Còn hàng";
                    return `<tr>
                      <td><strong>${escapeHtml(it.name)}</strong>${it.reorder_due ? ` <span class="badge badge-accent">Cần nhập</span>` : ""}</td>
                      <td class="muted">${escapeHtml(it.group_name)}</td>
                      <td class="r num"><strong>${escapeHtml(fmtQty(it.quantity))}</strong> ${escapeHtml(it.unit)}</td>
                      <td class="r num">${it.last_purchase_unit_price !== null ? escapeHtml(fmtVnd(it.last_purchase_unit_price)) : `<span class="muted">Chưa có</span>`}</td>
                      <td class="r num">${it.valuation !== null ? escapeHtml(fmtVnd(it.valuation)) : `<span class="muted">Thiếu giá</span>`}</td>
                      <td><span class="badge ${badgeClass}">${label}</span></td>
                    </tr>`;
                  })
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>
      `;
    } catch (err) {
      body.innerHTML = `<div class="banner banner-danger">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
    }
  };

  container.querySelector("#inv-refresh")?.addEventListener("click", () => void load());
  await load();
}
